import type { AcpExecutionEvent } from '../adapters/acp/event'
import { createBrainFromEnv } from '../brain/create-brain'
import type {
  BrainAction,
  BrainBudget,
  BrainDeltaSink,
  ChatTurn,
  Clarification,
  DecisionRecord,
  OrchestratorBrain,
  RemotePeerSummary,
} from '../brain/types'
import type { Goal, Subtask, Task } from '../domain/entities'
import {
  asAgentId,
  asGoalId,
  asSubtaskId,
  asTaskId,
  asTimestamp,
  type SubtaskId,
  type TaskId,
} from '../domain/ids'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import type { Db } from '../storage/db'
import { loadState } from '../storage/queries/state'
import { appendEvent } from '../storage/write/events'
import { runAcpWithRetry } from './acp-retry'
import type { RunAcpTaskOptions, RunAcpTaskResult } from './acp-run'
import type { AgentRecord } from './agent-registry'
import { runBrainRound } from './brain-loop'
import { createClarification } from './clarify'
import { createAcpDispatchExecutor } from './dispatch/acp-executor'
import { enqueueDispatch, listDispatches } from './dispatch/queue'
import { drainDispatches } from './dispatch/runner'
import { verdictLabel } from './labels'
import { cancelTask } from './recovery/cancel'
import { failGoal } from './recovery/fail'
import { deriveIdempotencyKey } from './recovery/idempotency'
import {
  type ConnectRemote,
  createRemoteDispatchExecutor,
  type ResolvePeerEndpoint,
} from './remote-dispatch'
import { completeGoal, completeTaskAfterDelivery } from './workspace/finalize'

/**
 * M6 的 Brain 驱动入口：
 *   建 Goal → Brain 拆计划 → Brain 选 Agent → 执行 → Brain 接收结果。
 *
 * 默认走 Pi SDK Brain（HUBAGENT_BRAIN_MODE=pi）；显式 scripted 才用测试替身。
 * LLM 输出仍由 brain-loop/validate 做 schema/权限/预算/幂等校验。
 */

export type RunProgressStage =
  | 'thinking'
  | 'planned'
  | 'dispatching'
  | 'retrying'
  | 'waiting'
  | 'completed'
  | 'failed'

/** 执行过程的一个关键点；控制台把它落成 chat message（kind=progress）。 */
export interface RunProgressStep {
  stage: RunProgressStage
  text: string
  agent?: string
  /**
   * 这一步属于哪个子任务（派单 / 完成 / 失败 / 等待审批都带得上）。
   *
   * 并行调度的唯一稳定分组依据：同一个 Agent 可以同时跑两个子任务，
   * 所以按 agent 名字分组只能当降级兜底。
   */
  subtaskId?: string
  /** 完成 / 失败时指向具体执行，UI 可直接定位证据。 */
  executionId?: string
  /** 跨机派单的目标标签；这类步骤没有 agent 名。 */
  peer?: string
  /** 仅 completed / failed 带判定（没跑检查时是 `not_run`）。 */
  verdict?: NonNullable<RunAcpTaskResult['verdict']>
  /** 仅 planned：本次计划里的子任务（id 已落库），供 UI 排出尚未开跑的轨道。 */
  plan?: readonly { id: string; title: string }[]
}

export interface RunGoalWithBrainOptions
  extends Omit<RunAcpTaskOptions, 'goalId' | 'plan' | 'taskId' | 'subtaskId'> {
  brain?: OrchestratorBrain
  budget?: BrainBudget
  /** Chat 入口的最近若干轮对话；任务/CLI 路径不传 */
  conversation?: readonly ChatTurn[]
  /** Chat 的逐字回复：只在首个 Brain 回合转发增量。 */
  onBrainDelta?: BrainDeltaSink
  /** 可参与自动换 Agent 的候选；默认只有 options.agent */
  availableAgents?: readonly AgentRecord[]
  /**
   * 远程委托（A3）。给了才启用：Brain 快照里出现 `peers`，`delegate.peerId` 才有效。
   * 不给时 `peerId` 一律被校验拒绝，也不会退回本地 Agent。
   */
  remote?: {
    peers: readonly RemotePeerSummary[]
    /** peerId → 端点（token/tls 由组合根注入） */
    resolvePeer: ResolvePeerEndpoint
    /** 测试注入；缺省用真实 SDK 客户端 */
    connect?: ConnectRemote
    /** 远端任务截止时间（毫秒）；缺省 2h。 */
    timeoutMs?: number
    /** 发送前是否必须人工确认；缺省 `required`（测试可传 `skip`）。 */
    approval?: 'required' | 'skip'
  }
  /**
   * 本会话此前跑过的 task id（最近在前）。传入后 Brain 能看到历史原文目录，
   * 并用 `read_result` 按需读全文（ADR 0037）。非对话入口不传。
   */
  historyTaskIds?: readonly string[]
  /** 共享工作区完成即落 Task completed；worktree 由交付/merge 后 finalize */
  completeOnSuccess?: boolean
  /**
   * 用户中断信号：abort 后停止派发新子任务，并把在执行的 ACP 会话取消。
   * Runtime 只负责把状态收敛到 canceled，不判断“该不该停”。
   */
  signal?: AbortSignal
  /**
   * 同时执行的子任务上限（PRD §14.1 默认 3）。
   *
   * 普通并行只作用于 Brain 声明为互不依赖、且 Runtime 判定安全的子任务；
   * 写子任务无论上限多少都独占工作区（见 `runSubtaskBatch`）。
   */
  maxParallelSubtasks?: number
  /**
   * 带执行者名字的执行事件。
   *
   * 并行执行时多个 Agent 的 ACP 事件会交错到达，审计/展示必须按执行者归属，
   * 而不是回退成“这个会话的默认 Agent”。onEvent 保留给不需要归属的入口。
   */
  onAgentEvent?: (event: AcpExecutionEvent, agentName: string) => void
  /** 执行过程回调；只做展示，异常不得影响执行 */
  onProgress?: (step: RunProgressStep) => void
  /** Chat/HTTP 需要尽早拿到 goal/task id；回调不得抛错影响执行 */
  onGoalCreated?: (goalId: string) => void
  onTaskCreated?: (input: { goalId: string; taskId: string }) => void
}

export interface RunGoalWithBrainResult {
  ok: boolean
  goalId: string
  /** 只回复、没建任务时为空（对话路径）。 */
  taskId?: string
  /** Brain 给用户看的最终文本：reply / finish.summary。 */
  reply?: string
  subtaskId?: string
  executionId?: string
  sessionId?: string
  agent: { id: string; name: string }
  stopReason: string
  attempt?: number
  /** 没跑检查就没有判定（ADR 0038）：缺省表示「只看执行是否收尾」。 */
  verdict?: 'pass' | 'fail' | 'manual_required' | 'not_run'
  verification?: RunAcpTaskResult['verification']
  approval?: RunAcpTaskResult['approval']
  evidence?: RunAcpTaskResult['evidence']
  transcriptRef?: string
  updates?: number
  durationMs: number
  executions: RunAcpTaskResult[]
  decisions: DecisionRecord[]
  clarification?: Clarification
}

export async function runGoalWithBrain(
  options: RunGoalWithBrainOptions,
): Promise<RunGoalWithBrainResult> {
  const {
    brain = createBrainFromEnv(),
    budget,
    completeOnSuccess = true,
    maxParallelSubtasks = 3,
    onProgress,
    onGoalCreated,
    onTaskCreated,
    remote,
    onAgentEvent,
    signal,
    historyTaskIds,
    ...taskOptions
  } = options
  const goalId = asGoalId(newId())
  const now = asTimestamp(new Date().toISOString())
  const title =
    options.objective.length > 80 ? `${options.objective.slice(0, 77)}...` : options.objective
  const goal: Goal = {
    id: goalId,
    userId: 'local',
    title,
    intent: options.objective,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  }
  let state = loadState(options.db)
  state = appendEvent(options.db, state, { type: 'goal.created', goal }).state
  onGoalCreated?.(goalId)

  const report = (step: RunProgressStep): void => {
    try {
      onProgress?.(step)
    } catch {
      // 过程展示失败不能拖垮执行。
    }
  }
  const agentLabel = options.agent.name
  /* 用函数读取而是直接比字面量：TS 会把循环开头的提前返回当成收窄，误报“不可能为 true”。 */
  const aborted = (): boolean => signal?.aborted === true
  /* Brain 声明为只读的子任务 id：调度时用它决定能否与其他子任务并行，
     也用它把该次执行钉成只读沙箱（声明即强制，不是口头约定）。 */
  const readOnlySubtasks = new Set<string>()

  const availableAgents = options.availableAgents ?? [options.agent]
  const agentPool = availableAgents.length > 0 ? availableAgents : [options.agent]
  /* 没配置远程对端时，快照不带 peers，delegate.peerId 会被校验拒绝。 */
  const peersArg = remote === undefined || remote.peers.length === 0 ? {} : { peers: remote.peers }
  /* 让 Brain 知道“当前项目”就是会话工作区，而不是 daemon 的 cwd。 */
  const workspaceArg = { workspace: taskOptions.worktree }
  /* 会话历史原文目录（ADR 0037）；非对话入口为 undefined，行为不变。 */
  const historyArg =
    historyTaskIds === undefined || historyTaskIds.length === 0 ? {} : { historyTaskIds }
  const agentById = new Map<string, AgentRecord>(
    agentPool.map((agent) => [String(agent.id), agent]),
  )
  /* 进度文案用对端**显示名**；内部 peerId 不该出现在用户面前。 */
  const peersById = new Map<string, string>(
    (remote?.peers ?? []).map((peer) => [peer.id, peer.displayName]),
  )
  const peerLabel = (peerId: string): string => peersById.get(peerId) ?? peerId
  const pickSubtaskAgent = (
    _subtask: { requiredCapabilities: readonly string[] },
    requestedId: string | undefined,
  ): AgentRecord => {
    if (requestedId !== undefined) {
      const found = agentById.get(requestedId)
      if (found !== undefined && found.status !== 'offline' && found.status !== 'error')
        return found
    }
    /* 没点名时保持既有默认 Agent，把换 Agent 留给重试时的 Selection Engine。 */
    return options.agent
  }

  const agents = availableAgents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    status: agent.status,
    ...(agent.capabilities === undefined ? {} : { capabilities: agent.capabilities }),
  }))

  const conversation = options.conversation
  const decompose = await runBrainRound({
    db: options.db,
    brain,
    goalId,
    reason: 'plan_invalid',
    dedupeKey: `goal:${goalId}:decompose`,
    agents,
    ...peersArg,
    ...workspaceArg,
    ...historyArg,
    ...(budget === undefined ? {} : { budget }),
    ...(conversation === undefined ? {} : { conversation }),
    ...(options.onBrainDelta === undefined ? {} : { onDelta: options.onBrainDelta }),
  })
  if (decompose === undefined) {
    throw new HubError('ACTION_REJECTED', '初始计划决策点已被处理', { goalId })
  }
  const decisions = [decompose.record]
  let drafts = decompose.actions
    .filter((action) => action.type === 'revise_plan')
    .flatMap((action) => action.subtasks)
  if (drafts.length === 0) {
    /* 还没计划就先问人：把问题落成 Clarification，由控制台渲染成可点选项，
       而不是把一整轮对话判成失败。 */
    const human = decompose.actions.find((action) => action.type === 'request_human')
    if (human !== undefined) {
      report({
        stage: 'waiting',
        text: `需要你确认：${human.question.slice(0, 120)}`,
        ...(human.executionId === undefined ? {} : { executionId: human.executionId }),
      })
      return waitingResult({
        goalId,
        agent: { id: options.agent.id, name: options.agent.name },
        executions: [],
        decisions,
        clarification: createClarification(options.db, {
          goalId,
          kind: human.kind === 'clarify' && human.executionId !== undefined ? 'clarify' : 'decide',
          question: human.question,
          ...(human.options === undefined ? {} : { options: human.options }),
          ...(human.executionId === undefined ? {} : { executionId: human.executionId }),
        }),
      })
    }
    /* 只回答、不动手：直接回给用户，不建 Task。 */
    const reply = replyTextOf(decompose.actions)
    if (reply !== undefined) {
      completeGoal(options.db, goalId)
      return {
        ok: true,
        goalId,
        agent: { id: options.agent.id, name: options.agent.name },
        stopReason: 'replied',
        verdict: 'not_run',
        durationMs: 0,
        executions: [],
        decisions,
        reply,
      }
    }
    throw new HubError(
      'ACTION_REJECTED',
      'Brain 没有产出可执行动作（既没有 revise_plan 也没有 reply）',
      {
        goalId,
        actions: decompose.actions,
      },
    )
  }

  if (decompose.record.rationale !== '') {
    report({ stage: 'thinking', text: decompose.record.rationale.slice(0, 240) })
  }
  let createdPlan = createTaskPlan({
    db: options.db,
    goalId,
    objective: options.objective,
    drafts,
    agentId: options.agent.id,
    at: now,
  })
  let taskId = createdPlan.taskId
  let draftSubtasks = createdPlan.subtasks
  for (const id of createdPlan.readOnlySubtaskIds) readOnlySubtasks.add(id)
  onTaskCreated?.({ goalId, taskId })
  /*
   * 计划行上报放在建计划之后：这时子任务 id 已经落库，
   * UI 才能把「排队中」的步骤排进轨道，而不是等派单时才第一次出现。
   */
  report({
    stage: 'planned',
    text: `计划 ${drafts.length} 个步骤：${drafts
      .map((draft) => draft.title)
      .join(' / ')
      .slice(0, 120)}`,
    plan: draftSubtasks.map((subtask) => ({ id: String(subtask.id), title: subtask.title })),
  })

  const executions: RunAcpTaskResult[] = []
  let lastResult: RunAcpTaskResult | undefined
  let replyText: string | undefined
  let roundIndex = 0
  let replans = 0

  /* 随意图落库的执行规格：调度器从库里捞起意图后靠它重建上下文（provider 不存）。 */
  const dispatchPayload = {
    worktree: taskOptions.worktree,
    ...(taskOptions.checks === undefined ? {} : { checks: taskOptions.checks }),
    ...(taskOptions.networkMode === undefined ? {} : { networkMode: taskOptions.networkMode }),
    ...(taskOptions.allowedDomains === undefined
      ? {}
      : { allowedDomains: [...taskOptions.allowedDomains] }),
    ...(taskOptions.allowedWrite === undefined
      ? {}
      : { allowedWrite: [...taskOptions.allowedWrite] }),
    ...(taskOptions.transcriptDir === undefined
      ? {}
      : { transcriptDir: taskOptions.transcriptDir }),
    ...(taskOptions.clientVersion === undefined
      ? {}
      : { clientVersion: taskOptions.clientVersion }),
    ...(taskOptions.promptTimeoutMs === undefined
      ? {}
      : { promptTimeoutMs: taskOptions.promptTimeoutMs }),
    ...(taskOptions.initializeTimeoutMs === undefined
      ? {}
      : { initializeTimeoutMs: taskOptions.initializeTimeoutMs }),
  }

  /* 把执行事件绑到具体 Agent 名下：并行时事件会交错，不能让它们共用默认 Agent。 */
  const agentEventFor = (agentName: string): RunAcpTaskOptions['onEvent'] => {
    if (onAgentEvent === undefined) return taskOptions.onEvent
    return (event) => {
      taskOptions.onEvent?.(event)
      onAgentEvent(event, agentName)
    }
  }

  /* 远程执行器整个回合复用：它只负责“提交”，不阻塞等待远端结果。 */
  const remoteExecutor =
    remote === undefined
      ? undefined
      : createRemoteDispatchExecutor({
          db: options.db,
          provider: options.provider,
          approval: remote.approval ?? 'required',
          resolvePeer: remote.resolvePeer,
          ...(remote.connect === undefined ? {} : { connect: remote.connect }),
          ...(remote.timeoutMs === undefined ? {} : { remoteTaskTimeoutMs: remote.timeoutMs }),
        })

  while (roundIndex < 20) {
    const round = await runBrainRound({
      db: options.db,
      brain,
      goalId,
      reason: roundIndex === 0 ? 'plan_invalid' : 'subtask_terminal',
      dedupeKey: `goal:${goalId}:dispatch:${roundIndex}`,
      agents,
      ...peersArg,
      ...workspaceArg,
      ...historyArg,
      ...(budget === undefined ? {} : { budget }),
      ...(conversation === undefined ? {} : { conversation }),
    })
    roundIndex += 1
    if (round === undefined) break
    decisions.push(round.record)
    if (round.record.rationale !== '' && round.record.rationale !== 'no rationale') {
      report({ stage: 'thinking', text: round.record.rationale.slice(0, 240) })
    }
    const turnReply = replyTextOf(round.actions)
    if (turnReply !== undefined) replyText = turnReply

    /* 本轮动作全被校验拒（包括未知 peerId）：不要退回“自动派发所有 ready”，
       否则等于静默把远程委托降级成本地执行。 */
    if (round.validation.errors.length > 0 && round.actions.length === 0) break

    const human = round.actions.find((action) => action.type === 'request_human')
    if (human !== undefined) {
      report({
        stage: 'waiting',
        text: `需要你确认：${human.question.slice(0, 120)}`,
        ...(human.executionId === undefined ? {} : { executionId: human.executionId }),
      })
      const clarification = createClarification(options.db, {
        goalId,
        kind: human.kind ?? (human.executionId === undefined ? 'decide' : 'clarify'),
        question: human.question,
        ...(human.options === undefined ? {} : { options: human.options }),
        ...(human.executionId === undefined ? {} : { executionId: human.executionId }),
      })
      const current = loadState(options.db)
      if (current.tasks[taskId]?.status === 'running') {
        appendEvent(options.db, current, {
          type: 'task.status',
          taskId,
          to: 'waiting_input',
          at: asTimestamp(new Date().toISOString()),
        })
      }
      return waitingResult({
        goalId,
        taskId,
        agent: { id: options.agent.id, name: options.agent.name },
        executions,
        decisions,
        clarification,
        ...(lastResult === undefined ? {} : { last: lastResult }),
      })
    }

    const cancel = round.actions.find((action) => action.type === 'cancel')
    if (cancel !== undefined) {
      cancelTask(options.db, taskId)
      return waitingResult({
        goalId,
        taskId,
        agent: { id: options.agent.id, name: options.agent.name },
        executions,
        decisions,
        stopReason: 'canceled',
        ...(lastResult === undefined ? {} : { last: lastResult }),
      })
    }

    const executed = new Set(executions.map((item) => item.subtaskId))
    /* 已提交给远端的子任务不再当作“待派发”：结果由对账推进，本回合不该再碰。 */
    const remoteSubmittedIds = new Set(
      listDispatches(options.db, goalId)
        .filter((intent) => intent.target === 'remote-a2a')
        .map((intent) => intent.subtaskId),
    )
    const delegatedAgent = new Map<string, string>()
    const delegatedPeer = new Map<string, string>()
    for (const action of round.actions) {
      if (action.type !== 'delegate') continue
      if (action.request.agentId !== undefined) {
        delegatedAgent.set(action.request.subtaskId, action.request.agentId)
      }
      if (action.request.peerId !== undefined) {
        delegatedPeer.set(action.request.subtaskId, action.request.peerId)
      }
    }
    const requested = new Set(
      round.actions
        .filter((action) => action.type === 'delegate')
        .map((action) => action.request.subtaskId),
    )
    const ready = draftSubtasks.filter(
      (subtask) =>
        !executed.has(subtask.id) &&
        !remoteSubmittedIds.has(subtask.id) &&
        subtask.status === 'ready',
    )

    /*
     * 中途改计划：Brain 看到结果后想补步骤（例：“两个 review 都过了，但我要看正文再做对比，
     * 所以再加一个只读子任务”）。以前这里直接 break，动作被静默丢弃，
     * 于是界面上说了“新增子任务”却什么都没发生。
     * 只在“当前没有可派发子任务”时接受，避免顶掉正在跑的计划。
     */
    const revised = round.actions
      .filter((action) => action.type === 'revise_plan')
      .flatMap((action) => action.subtasks)
    if (ready.length === 0 && revised.length > 0) {
      if (replans >= 2) {
        report({ stage: 'thinking', text: '重规划次数已用尽，忽略本轮新增步骤' })
        break
      }
      replans += 1
      drafts = revised
      createdPlan = createTaskPlan({
        db: options.db,
        goalId,
        objective: options.objective,
        drafts,
        agentId: options.agent.id,
        at: asTimestamp(new Date().toISOString()),
      })
      taskId = createdPlan.taskId
      draftSubtasks = createdPlan.subtasks
      for (const id of createdPlan.readOnlySubtaskIds) readOnlySubtasks.add(id)
      onTaskCreated?.({ goalId, taskId })
      continue
    }

    const targets =
      requested.size === 0 ? ready : ready.filter((subtask) => requested.has(subtask.id))
    if (targets.length === 0) break

    /* 用户中断：不再派新活；在跑的会被各自的 abort 监听收尾。 */
    if (signal?.aborted === true) {
      cancelTask(options.db, taskId)
      report({ stage: 'waiting', text: '已中断；在跑的会话正在收尾' })
      return waitingResult({
        goalId,
        taskId,
        agent: { id: options.agent.id, name: options.agent.name },
        executions,
        decisions,
        stopReason: 'canceled',
        ...(lastResult === undefined ? {} : { last: lastResult }),
      })
    }

    let remoteSubmitted = 0
    const localTargets: Subtask[] = []
    for (const subtask of targets) {
      /* 远程目标：只提交、不等结果（ADR 0027 D1）。 */
      const peerId = delegatedPeer.get(subtask.id)
      if (peerId === undefined) {
        localTargets.push(subtask)
        continue
      }
      if (remoteExecutor === undefined) {
        throw new HubError('ACTION_REJECTED', '未配置远程对端，无法委托', {
          goalId,
          subtaskId: subtask.id,
          peerId,
        })
      }
      report({
        stage: 'dispatching',
        text: `委托远程对端 ${peerLabel(peerId)}：${subtask.title}`,
        subtaskId: subtask.id,
        peer: peerLabel(peerId),
      })
      const remoteKey = deriveIdempotencyKey({
        goalId,
        subtaskId: subtask.id,
        attempt: 1,
      })
      const { intent } = enqueueDispatch(options.db, {
        goalId,
        taskId,
        subtaskId: subtask.id,
        target: 'remote-a2a',
        objective: subtask.description,
        idempotencyKey: remoteKey,
        /* 验收规格随意图落库：对账（可能在重启后）要靠它重建本地验收上下文。 */
        payload: {
          peerId,
          verification: {
            worktree: taskOptions.worktree,
            ...(taskOptions.checks === undefined ? {} : { checks: taskOptions.checks }),
            ...(taskOptions.networkMode === undefined
              ? {}
              : { networkMode: taskOptions.networkMode }),
            ...(taskOptions.allowedDomains === undefined
              ? {}
              : { allowedDomains: [...taskOptions.allowedDomains] }),
            ...(taskOptions.allowedWrite === undefined
              ? {}
              : { allowedWrite: [...taskOptions.allowedWrite] }),
          },
        },
      })
      const drained = await drainDispatches(options.db, {
        goalId,
        intentId: intent.id,
        max: 1,
        executor: remoteExecutor,
      })
      if (drained.failed.length > 0) {
        report({
          stage: 'failed',
          text: `远程委托提交失败：${peerLabel(peerId)}`,
          subtaskId: subtask.id,
          peer: peerLabel(peerId),
        })
        throw new HubError('ACTION_REJECTED', '远程委托提交失败', {
          goalId,
          subtaskId: subtask.id,
          peerId,
        })
      }
      remoteSubmitted += 1
    }

    /*
     * 本地子任务：Brain 用 dependsOn 说明谁等谁，没有依赖就是可以同时做。
     * Runtime 只按安全边界放行——只读子任务彼此可并行；写子任务独占工作区
     * （同一 worktree 并发写会互相覆盖，PRD §6.5.6），只读也不与写重叠，
     * 否则读到的证据取决于谁先跑完，无法复现。
     */
    const planned: BatchEntry[] = localTargets.map((subtask) => ({
      subtask,
      agent: pickSubtaskAgent(subtask, delegatedAgent.get(subtask.id)),
      readOnly: readOnlySubtasks.has(subtask.id),
    }))

    const dispatchLocal = async (entry: BatchEntry): Promise<RunAcpTaskResult> => {
      const { subtask, agent: chosen, readOnly } = entry
      /*
       * 计划阶段所有子任务都挂的是默认 Agent；真正派单后把实际选择写回，
       * 否则“dsh 审阅”这条子任务在库里会一直显示归属 workbuddy。
       */
      if (subtask.assignedAgentId === undefined || subtask.assignedAgentId !== chosen.id) {
        appendEvent(options.db, loadState(options.db), {
          type: 'subtask.assigned',
          subtaskId: subtask.id,
          agentId: asAgentId(chosen.id),
          at: asTimestamp(new Date().toISOString()),
        })
      }
      report({
        stage: 'dispatching',
        text: `派给 ${chosen.name}：${subtask.title}`,
        agent: chosen.name,
        subtaskId: subtask.id,
      })

      /* 意图先落库再执行（ADR 0027 D4）；幂等键与 acp-run 首轮一致（attempt=1），
         这样重放会命中同一条契约与原 executionId，而不是再开一次会话。 */
      const idempotencyKey = deriveIdempotencyKey({ goalId, subtaskId: subtask.id, attempt: 1 })
      const { intent } = enqueueDispatch(options.db, {
        goalId,
        taskId,
        subtaskId: subtask.id,
        target: 'local-acp',
        agentId: String(chosen.id),
        objective: subtask.description,
        idempotencyKey,
        /* 只读声明随意图落库：调度器重启后重建执行时仍然是只读。 */
        payload: readOnly ? { ...dispatchPayload, permissionMode: 'read-only' } : dispatchPayload,
      })

      let result: RunAcpTaskResult | undefined
      let failure: unknown
      const eventSink = agentEventFor(chosen.name)
      const executor = createAcpDispatchExecutor({
        db: options.db,
        runTask: async (_item, executionId) => {
          try {
            result = await runAcpWithRetry({
              ...taskOptions,
              agent: chosen,
              goalId,
              taskId,
              subtaskId: subtask.id,
              objective: subtask.description,
              executionId,
              ...(readOnly ? { permissionMode: 'read-only' as const } : {}),
              ...(eventSink === undefined ? {} : { onEvent: eventSink }),
              ...(signal === undefined ? {} : { signal }),
            })
            return result
          } catch (error) {
            failure = error
            throw error
          }
        },
        /* 下一回合的决策点与循环自己的 dedupeKey 一致，避免留下没人领的重复点。 */
        decisionFor: () => ({
          reason: 'subtask_terminal',
          dedupeKey: `goal:${goalId}:dispatch:${roundIndex}`,
        }),
      })

      await drainDispatches(options.db, {
        goalId,
        intentId: intent.id,
        max: 1,
        executor,
      })

      if (failure !== undefined) {
        report({
          stage: 'failed',
          text: `${chosen.name} 启动失败：${
            failure instanceof Error ? failure.message : String(failure)
          }`,
          agent: chosen.name,
          subtaskId: subtask.id,
        })
        throw failure
      }
      if (result === undefined) {
        /* 只会在“该 subtask/attempt 已有执行”时发生：不重复派发，交给下一回合按真实状态决策。 */
        throw new HubError('ACTION_REJECTED', '该子任务已有执行，本轮不重复派发', {
          goalId,
          subtaskId: subtask.id,
          idempotencyKey,
        })
      }
      /*
       * 只陈述事实，不代替项目下结论（ADR 0038）。
       *
       * - 没有显式检查：只说改动规模。绝不能写「验收通过」——那正是假绿的来源
       *   （真实事故：Agent 文本里写着 HTTP 401，界面却报「验收 通过」）。
       * - 有显式检查（CLI / A2A 自带）：才谈判定，并标明是「自检」。
       */
      const verification = result.verification
      const files = result.evidence?.changedFiles?.length ?? 0
      const detail =
        verification === undefined
          ? files === 0
            ? '无文件改动'
            : `改动 ${files} 个文件`
          : verification.checks.some((check) => check.kind === 'command')
            ? `自检 ${verification.checks.length} 项通过`
            : `检查 ${verdictLabel(verification.verdict)}`
      report(
        result.ok
          ? {
              stage: 'completed',
              text: `${chosen.name} 执行完成（${detail}）`,
              agent: chosen.name,
              subtaskId: subtask.id,
              executionId: result.executionId,
              ...(result.verdict === undefined ? {} : { verdict: result.verdict }),
            }
          : {
              stage: 'failed',
              text: `${chosen.name} 执行未完成（${detail}）`,
              agent: chosen.name,
              subtaskId: subtask.id,
              executionId: result.executionId,
              ...(result.verdict === undefined ? {} : { verdict: result.verdict }),
            },
      )
      return result
    }

    const batch = await runSubtaskBatch(planned, {
      finished: new Set(executions.filter((item) => item.ok).map((item) => item.subtaskId)),
      maxParallel: maxParallelSubtasks,
      run: dispatchLocal,
    })
    executions.push(...batch.results)
    if (batch.error !== undefined) throw batch.error
    const failedResult = batch.results.find((item) => !item.ok)
    const awaiting = batch.results.find(
      (item) => item.approval !== undefined || item.stopReason === 'waiting_approval',
    )
    const settled = awaiting ?? failedResult ?? batch.results.at(-1)
    if (settled !== undefined) lastResult = settled
    if (batch.blocked > 0 && failedResult === undefined && awaiting === undefined) {
      report({ stage: 'waiting', text: `${batch.blocked} 个子任务的依赖未满足，停在待派发` })
    }

    if (remoteSubmitted > 0) {
      /* 远程委托只提交：本回合到此为止，等对账把远端终态带回来（ADR 0027 D1）。 */
      report({
        stage: 'waiting',
        text: `已提交 ${remoteSubmitted} 个远程子任务，等待远端结果`,
      })
      return waitingResult({
        goalId,
        taskId,
        agent: { id: options.agent.id, name: options.agent.name },
        executions,
        decisions,
        stopReason: 'waiting_remote',
        ...(lastResult === undefined ? {} : { last: lastResult }),
      })
    }
    if (lastResult !== undefined && !lastResult.ok) {
      if (lastResult.stopReason === 'canceled' || aborted()) {
        cancelTask(options.db, taskId)
        report({ stage: 'waiting', text: '已中断' })
        return waitingResult({
          goalId,
          taskId,
          agent: { id: options.agent.id, name: options.agent.name },
          executions,
          decisions,
          stopReason: 'canceled',
          last: lastResult,
        })
      }
      if (lastResult.approval !== undefined || lastResult.stopReason === 'waiting_approval') {
        report({
          stage: 'waiting',
          text: '等待你批准后继续',
          agent: agentLabel,
          subtaskId: lastResult.subtaskId,
          executionId: lastResult.executionId,
        })
        return { ...lastResult, executions, decisions }
      }
      if (lastResult.replanRequired === true && replans < 2) {
        replans += 1
        report({
          stage: 'retrying',
          text: `换一种做法重试（第 ${replans} 次）`,
          agent: agentLabel,
        })
        const replan = await runBrainRound({
          db: options.db,
          brain,
          goalId,
          reason: 'plan_invalid',
          dedupeKey: `goal:${goalId}:replan:${replans}`,
          agents,
          ...peersArg,
          ...workspaceArg,
          ...historyArg,
          ...(budget === undefined ? {} : { budget }),
        })
        if (replan !== undefined) decisions.push(replan.record)
        const revised =
          replan?.actions
            .filter((action) => action.type === 'revise_plan')
            .flatMap((action) => action.subtasks) ?? []
        drafts =
          revised.length > 0
            ? revised
            : drafts.map((draft) => ({
                ...draft,
                title: `${draft.title} [retry ${replans}]`,
              }))
        createdPlan = createTaskPlan({
          db: options.db,
          goalId,
          objective: options.objective,
          drafts,
          agentId: options.agent.id,
          at: asTimestamp(new Date().toISOString()),
        })
        taskId = createdPlan.taskId
        draftSubtasks = createdPlan.subtasks
        for (const id of createdPlan.readOnlySubtaskIds) readOnlySubtasks.add(id)
        onTaskCreated?.({ goalId, taskId })
        continue
      }
      failGoal(options.db, goalId)
      break
    }
  }

  if (lastResult === undefined) {
    /* 全部子任务都已提交给远端：本回合没有本地结果，但这不等于失败。 */
    const remotePending = listDispatches(options.db, goalId).some(
      (intent) => intent.target === 'remote-a2a',
    )
    if (remotePending) {
      return waitingResult({
        goalId,
        taskId,
        agent: { id: options.agent.id, name: options.agent.name },
        executions,
        decisions,
        stopReason: 'waiting_remote',
      })
    }
    throw new HubError('ACTION_REJECTED', 'Brain 计划没有可执行子任务', { goalId })
  }
  if (lastResult.ok && completeOnSuccess) {
    completeTaskAfterDelivery(options.db, lastResult.taskId, lastResult.goalId)
  }
  return {
    ...lastResult,
    executions,
    decisions,
    ...(replyText === undefined ? {} : { reply: replyText }),
  }
}

/** Brain 想直接对用户说话时返回文本；finish 也算（模型常拿它当回答）。 */
function replyTextOf(actions: readonly BrainAction[]): string | undefined {
  for (const action of actions) {
    if (action.type === 'reply') return action.text
    if (action.type === 'finish') return action.summary
  }
  return undefined
}

interface BatchEntry {
  subtask: Subtask
  agent: AgentRecord
  /** Brain 声明为只读：只读沙箱执行，可与其他只读子任务并行。 */
  readOnly: boolean
}

/**
 * 一轮本地子任务的并发调度。
 *
 * 三条边界缺一不可：
 *   1. 依赖：`dependsOn` 未完成的子任务不派（Brain 用它表达先后）；
 *   2. 工作区：写子任务独占——同一 worktree 并发写会互相覆盖（PRD §6.5.6），
 *      所以只在没有其它执行时开跑；只读之间可以同时跑；
 *   3. 资源：同时执行数受 `maxParallel` 限制，同一 Agent 默认只开一个会话
 *      （PRD §14.5：同一 Agent 能否并行取决于它是否支持多 Session）。
 *
 * 依赖或边界永远满足不了时不空转：把剩下的交回调用方（`blocked`）由 Brain 下一回合决策。
 */
async function runSubtaskBatch(
  entries: readonly BatchEntry[],
  options: {
    finished: ReadonlySet<string>
    maxParallel: number
    run: (entry: BatchEntry) => Promise<RunAcpTaskResult>
  },
): Promise<{ results: RunAcpTaskResult[]; error?: unknown; blocked: number }> {
  const pending = [...entries]
  const planIds = new Set(entries.map((entry) => entry.subtask.id))
  const finished = new Set<string>(options.finished)
  const results: RunAcpTaskResult[] = []
  const perAgent = new Map<string, number>()
  let activeReaders = 0
  let activeWriters = 0
  let error: unknown
  let aborted = false
  let wake: (() => void) | undefined

  const dependencyMet = (entry: BatchEntry): boolean =>
    entry.subtask.dependencies.every((id) => finished.has(id) || !planIds.has(id))

  const canStart = (entry: BatchEntry): boolean => {
    if (activeReaders + activeWriters >= options.maxParallel) return false
    if ((perAgent.get(String(entry.agent.id)) ?? 0) >= 1) return false
    /* 写独占：只要有别的东西在跑就不开写子任务；只读只避开写。 */
    return entry.readOnly ? activeWriters === 0 : activeReaders + activeWriters === 0
  }

  const launch = (entry: BatchEntry): void => {
    if (entry.readOnly) activeReaders += 1
    else activeWriters += 1
    const key = String(entry.agent.id)
    perAgent.set(key, (perAgent.get(key) ?? 0) + 1)
    void options
      .run(entry)
      .then((result) => {
        results.push(result)
        /* 只有成功才算「已完成」：依赖失败的子任务不该继续跑。 */
        if (result.ok) finished.add(entry.subtask.id)
      })
      .catch((cause: unknown) => {
        /* 硬错误（沙箱/启动/协议）：不再开新的，等在跑的收尾后由调用方抛出。 */
        error = cause
        aborted = true
      })
      .finally(() => {
        if (entry.readOnly) activeReaders -= 1
        else activeWriters -= 1
        const remaining = (perAgent.get(key) ?? 1) - 1
        if (remaining <= 0) perAgent.delete(key)
        else perAgent.set(key, remaining)
        const resume = wake
        wake = undefined
        resume?.()
      })
  }

  for (;;) {
    if (!aborted) {
      for (;;) {
        const index = pending.findIndex((entry) => dependencyMet(entry) && canStart(entry))
        if (index < 0) break
        const [entry] = pending.splice(index, 1)
        if (entry === undefined) break
        launch(entry)
      }
    }
    if (activeReaders + activeWriters === 0) break
    await new Promise<void>((resolve) => {
      wake = resolve
    })
  }

  return {
    results,
    ...(error === undefined ? {} : { error }),
    blocked: pending.length,
  }
}

function createTaskPlan(input: {
  db: Db
  goalId: string
  objective: string
  drafts: readonly {
    title: string
    description: string
    requiredCapabilities: string[]
    maxAttempts?: number
    dependsOn?: readonly string[]
    readOnly?: boolean
  }[]
  agentId: string
  at: string
}): { taskId: TaskId; subtasks: Subtask[]; readOnlySubtaskIds: string[] } {
  let state = loadState(input.db)
  const taskId = asTaskId(newId())
  state = appendEvent(input.db, state, {
    type: 'task.created',
    task: {
      id: taskId,
      goalId: asGoalId(input.goalId),
      title: input.drafts[0]?.title ?? input.objective,
      description: input.objective,
      status: 'draft',
      priority: 0,
      acceptanceCriteria: ['每个子任务执行完成并产出可核验的 diff'],
      createdAt: asTimestamp(input.at),
      updatedAt: asTimestamp(input.at),
    } satisfies Task,
  }).state
  for (const to of ['planning', 'ready', 'running'] as const) {
    state = appendEvent(input.db, state, {
      type: 'task.status',
      taskId,
      to,
      at: asTimestamp(new Date().toISOString()),
    }).state
  }
  /* 先把 id 定下来，再解析 dependsOn：同一次 revise_plan 里按 title 互相引用，
     声明顺序不应该影响依赖关系。 */
  const ids = input.drafts.map(() => asSubtaskId(newId()))
  const idsByTitle = new Map<string, SubtaskId>()
  for (const [index, draft] of input.drafts.entries()) {
    const id = ids[index]
    if (id !== undefined) idsByTitle.set(draft.title, id)
  }
  const subtasks = input.drafts.map((draft, index) => {
    const id = ids[index] ?? asSubtaskId(newId())
    const dependencies = [
      ...new Set(
        (draft.dependsOn ?? [])
          .map((title) => idsByTitle.get(title))
          .filter((dep): dep is SubtaskId => dep !== undefined && dep !== id),
      ),
    ]
    const subtask: Subtask = {
      id,
      taskId,
      title: draft.title,
      description: draft.description,
      status: 'ready',
      required: true,
      dependencies,
      requiredCapabilities: draft.requiredCapabilities,
      assignedAgentId: asAgentId(input.agentId),
      priority: 0,
      maxAttempts: draft.maxAttempts ?? 1,
      createdAt: asTimestamp(input.at),
      updatedAt: asTimestamp(input.at),
    }
    state = appendEvent(input.db, state, { type: 'subtask.created', subtask }).state
    return subtask
  })
  const readOnlySubtaskIds = input.drafts.flatMap((draft, index) => {
    const id = ids[index]
    return draft.readOnly === true && id !== undefined ? [String(id)] : []
  })
  return { taskId, subtasks, readOnlySubtaskIds }
}

function waitingResult(input: {
  goalId: string
  taskId?: string
  agent: { id: string; name: string }
  executions: RunAcpTaskResult[]
  decisions: DecisionRecord[]
  clarification?: Clarification
  stopReason?: string
  last?: RunAcpTaskResult
}): RunGoalWithBrainResult {
  const stopReason = input.stopReason ?? 'waiting_input'
  if (input.last !== undefined) {
    return {
      ...input.last,
      ok: false,
      stopReason,
      executions: input.executions,
      decisions: input.decisions,
      ...(input.clarification === undefined ? {} : { clarification: input.clarification }),
    }
  }
  return {
    ok: false,
    goalId: input.goalId,
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    agent: input.agent,
    stopReason,
    verdict: 'not_run',
    durationMs: 0,
    executions: input.executions,
    decisions: input.decisions,
    ...(input.clarification === undefined ? {} : { clarification: input.clarification }),
  }
}
