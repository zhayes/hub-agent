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
import { asAgentId, asGoalId, asSubtaskId, asTaskId, asTimestamp, type TaskId } from '../domain/ids'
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
  }
  /** 共享工作区完成即落 Task completed；worktree 由交付/merge 后 finalize */
  completeOnSuccess?: boolean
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
  verdict: 'pass' | 'fail' | 'manual_required' | 'not_run'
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
    onProgress,
    onGoalCreated,
    onTaskCreated,
    remote,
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

  const availableAgents = options.availableAgents ?? [options.agent]
  const agentPool = availableAgents.length > 0 ? availableAgents : [options.agent]
  /* 没配置远程对端时，快照不带 peers，delegate.peerId 会被校验拒绝。 */
  const peersArg = remote === undefined || remote.peers.length === 0 ? {} : { peers: remote.peers }
  /* 让 Brain 知道“当前项目”就是会话工作区，而不是 daemon 的 cwd。 */
  const workspaceArg = { workspace: taskOptions.worktree }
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
      report({ stage: 'waiting', text: `需要你确认：${human.question.slice(0, 120)}` })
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
  report({
    stage: 'planned',
    text: `计划 ${drafts.length} 个步骤：${drafts
      .map((draft) => draft.title)
      .join(' / ')
      .slice(0, 120)}`,
  })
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
  onTaskCreated?.({ goalId, taskId })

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

  /* 远程执行器整个回合复用：它只负责“提交”，不阻塞等待远端结果。 */
  const remoteExecutor =
    remote === undefined
      ? undefined
      : createRemoteDispatchExecutor({
          db: options.db,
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
      report({ stage: 'waiting', text: `需要你确认：${human.question.slice(0, 120)}` })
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
      onTaskCreated?.({ goalId, taskId })
      continue
    }

    const targets =
      requested.size === 0 ? ready : ready.filter((subtask) => requested.has(subtask.id))
    if (targets.length === 0) break

    let remoteSubmitted = 0
    for (const subtask of targets) {
      /* 远程目标：只提交、不等结果（ADR 0027 D1）。 */
      const peerId = delegatedPeer.get(subtask.id)
      if (peerId !== undefined) {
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
          report({ stage: 'failed', text: `远程委托提交失败：${peerLabel(peerId)}` })
          throw new HubError('ACTION_REJECTED', '远程委托提交失败', {
            goalId,
            subtaskId: subtask.id,
            peerId,
          })
        }
        remoteSubmitted += 1
        continue
      }

      /* Brain 点名了 Agent 就听它的；没点名再过 Selection Engine，而不是永远吃默认值。 */
      const chosen = pickSubtaskAgent(subtask, delegatedAgent.get(subtask.id))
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
        payload: dispatchPayload,
      })

      let result: RunAcpTaskResult | undefined
      let failure: unknown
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
      report(
        result.ok
          ? {
              stage: 'completed',
              text: `${chosen.name} 执行完成（验收 ${verdictLabel(result.verdict)}）`,
              agent: chosen.name,
            }
          : {
              stage: 'failed',
              text: `${chosen.name} 执行未通过（验收 ${verdictLabel(result.verdict)}）`,
              agent: chosen.name,
            },
      )
      executions.push(result)
      lastResult = result
      if (!result.ok) break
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
      if (lastResult.approval !== undefined || lastResult.stopReason === 'waiting_approval') {
        report({ stage: 'waiting', text: '等待你批准后继续', agent: agentLabel })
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

function createTaskPlan(input: {
  db: Db
  goalId: string
  objective: string
  drafts: readonly {
    title: string
    description: string
    requiredCapabilities: string[]
    maxAttempts?: number
  }[]
  agentId: string
  at: string
}): { taskId: TaskId; subtasks: Subtask[] } {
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
  const subtasks = input.drafts.map((draft) => {
    const subtask: Subtask = {
      id: asSubtaskId(newId()),
      taskId,
      title: draft.title,
      description: draft.description,
      status: 'ready',
      required: true,
      dependencies: [],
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
  return { taskId, subtasks }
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
