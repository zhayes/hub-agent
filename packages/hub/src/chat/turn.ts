/**
 * 一次「对话回合」的公共实现：落用户消息由调用方负责，这里跑一轮 Pi（带真工具），
 * 把流式文本/思考、工具卡、ask_user 落到会话里。
 *
 * 交互（chat/run.ts）与批处理（jobs/tick.ts）共用本文件，区别只在：
 *   - 交互：ask_user 阻塞等用户回答；
 *   - 批处理：ask_user 不阻塞，标记 needsHuman，由 job 置 blocked。
 */

import type { AgentRecord } from '../agent/registry'
import { listAgents } from '../agent/registry'
import { buildSystemPrompt, buildUserPrompt, type SessionHint } from '../brain/pi/prompt'
import type { BrainDelta, OrchestratorBrain } from '../brain/types'
import type { JobRecord, PlanItem } from '../jobs/types'
import type { PermissionMode } from '../policy/permission-mode'
import type { RunExecutor } from '../runs/executor'
import { listRecentSessions } from '../runs/store'
import type { SandboxProvider } from '../sandbox/types'
import type { Db } from '../storage/db'
import {
  appendChatMessage,
  finalizeChatMessage,
  getChatThread,
  updateChatMessage,
  updateChatThread,
} from '../storage/queries/chat'
import { createTools } from '../tools/registry'
import type { ChatWriter, ToolBudget, ToolContext } from '../tools/types'
import { scopeAgents } from './run-settings'
import type { ChatMessage, ChatThread } from './types'

const TEXT_CHARS = 20_000
/** 流式刷新时每次写库的思考长度：每 80ms 一次，必须小。 */
const THOUGHT_CHARS = 2_000
/**
 * 收尾时落库的思考长度：一次写完，不需要节流。
 *
 * 流式阶段的 2k 只用于「先看到」，不能当成最终内容——一个跑了十几分钟的回合，
 * 推理早就不止 2k，按流式上限收尾就等于把中间的思考静默删掉。
 */
const THOUGHT_FINAL_CHARS = 200_000

export interface TurnDeps {
  db: Db
  provider: SandboxProvider
  executor: RunExecutor
  brain: OrchestratorBrain
  clientVersion: string
  home: string
  /** 回合里新建 job（`run_in_background`）时通知订阅者。 */
  onJobCreated?: (job: JobRecord) => void
  /** 可用的远端连接（agent_list 展示）。 */
  peers?: () => Array<{ id: string; displayName: string; enabled: boolean }>
}

export interface TurnInput {
  thread: ChatThread
  message: string
  conversation: Array<{ role: 'user' | 'assistant'; content: string }>
  turnSeq: number
  signal?: AbortSignal
  jobId?: string
  budget?: ToolBudget
  batch?: boolean
  /** 额外的系统提示（批处理追加「完成就总结、未完成就派活」的指示）。 */
  systemExtra?: string
  /**
   * ask_user 的落地：turn 先写好 ask_user 消息并给出 id，再交给调用方决定怎么等答案。
   * 交互模式注册到待答表；批处理模式立即返回哨兵并置 needsHuman。
   */
  onQuestion?: (messageId: string, question: string, options?: string[]) => Promise<string>
}

export interface TurnOutcome {
  ok: boolean
  text: string
  needsHuman: boolean
}

export async function runTurn(deps: TurnDeps, input: TurnInput): Promise<TurnOutcome> {
  const db = deps.db
  const threadId = input.thread.id
  const worktree = input.thread.worktree
  if (worktree === undefined || worktree === '') {
    throw new Error('会话没有工作区，无法执行')
  }

  const allowed = scopeAgents(listAgents(db), input.thread.runSettings)
  if (allowed.length === 0) {
    appendChatMessage(db, {
      threadId,
      role: 'assistant',
      kind: 'error',
      content: '运行设置里允许的 Agent 都已不存在，请重新选择可用 Agent。',
      turnSeq: input.turnSeq,
      finalize: true,
    })
    updateChatThread(db, threadId, { status: 'failed' })
    return { ok: false, text: '', needsHuman: false }
  }

  let needsHuman = false
  let textId: string | undefined
  let text = ''
  let thoughtId: string | undefined
  let thought = ''
  /** 上一次封口的正文；用于避免收尾时把同一段再落一遍。 */
  let sealedText = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const flush = (): void => {
    clearTimer()
    if (textId !== undefined) updateChatMessage(db, textId, { content: text.slice(0, TEXT_CHARS) })
    if (thoughtId !== undefined) {
      updateChatMessage(db, thoughtId, { content: thought.slice(0, THOUGHT_CHARS) })
    }
  }
  const schedule = (): void => {
    if (timer === undefined) timer = setTimeout(flush, 80)
  }
  /**
   * 封口「当前这一段」思考/正文。
   *
   * 与 agent 侧 `tools/fold.ts` 同一条规则（思考 → 工具 → 思考 → 工具）：
   * 一段思考导向一次派活，下一段思考新开一行。否则整轮推理挤成一行，
   * 时间线上读不出「哪段思考对应哪次派活」，也看不出中途改了主意。
   */
  const seal = (): void => {
    clearTimer()
    if (textId !== undefined) {
      finalizeChatMessage(db, textId, { content: text.slice(0, TEXT_CHARS) })
      sealedText = text.slice(0, TEXT_CHARS)
      textId = undefined
      text = ''
    }
    if (thoughtId !== undefined) {
      finalizeChatMessage(db, thoughtId, { content: thought.slice(0, THOUGHT_FINAL_CHARS) })
      thoughtId = undefined
      thought = ''
    }
  }
  const sink = (delta: BrainDelta): void => {
    try {
      if (delta.kind === 'thinking') {
        thought += delta.text
        if (thoughtId === undefined) {
          thoughtId = appendChatMessage(db, {
            threadId,
            role: 'assistant',
            kind: 'thought',
            content: thought.slice(0, THOUGHT_CHARS),
            turnSeq: input.turnSeq,
          }).id
        } else {
          schedule()
        }
        return
      }
      text += delta.text
      if (textId === undefined) {
        textId = appendChatMessage(db, {
          threadId,
          role: 'assistant',
          kind: 'text',
          content: text.slice(0, TEXT_CHARS),
          turnSeq: input.turnSeq,
        }).id
      } else {
        schedule()
      }
    } catch {
      // 流式展示失败不影响回合
    }
  }

  const writer: ChatWriter = {
    open: (message) => {
      /*
       * 只有编排者自己的卡（派活 / 继续 / 提示）才切段。
       * agent 侧的行（带 `runId`，由 `tools/fold.ts` 写入）不切段：
       * 一个早先派出的 agent 可能在 Pi 正在想下一歩时冒出工具行，
       * 那会把正在流式的一段思考从中间截开。
       */
      if (message.runId === undefined) seal()
      return appendChatMessage(db, {
        threadId,
        role: 'assistant',
        kind: message.kind,
        content: message.content,
        turnSeq: input.turnSeq,
        ...(message.runId === undefined ? {} : { runId: message.runId }),
        ...(message.agentName === undefined ? {} : { agentName: message.agentName }),
        ...(message.detail === undefined ? {} : { detail: message.detail }),
        ...(message.status === undefined
          ? {}
          : { status: message.status as ChatMessage['status'] }),
      }).id
    },
    update: (id, patch) => {
      updateChatMessage(db, id, {
        ...(patch.content === undefined ? {} : { content: patch.content }),
        ...(patch.detail === undefined ? {} : { detail: patch.detail }),
        ...(patch.status === undefined ? {} : { status: patch.status as ChatMessage['status'] }),
        ...(patch.runId === undefined ? {} : { runId: patch.runId }),
      })
    },
    finalize: (id, patch) => {
      finalizeChatMessage(db, id, {
        ...(patch?.content === undefined ? {} : { content: patch.content }),
        ...(patch?.detail === undefined ? {} : { detail: patch.detail }),
        ...(patch?.status === undefined ? {} : { status: patch.status as ChatMessage['status'] }),
      })
    },
  }

  const askUser = (
    question: string,
    options?: string[],
    extra?: { form?: 'plan'; plan?: PlanItem[]; why?: string },
  ): Promise<string> => {
    /* 问题卡也是「一段」：先封口前面的思考，卡片才不会被归到下一段里。 */
    seal()
    const detail = {
      ...(options === undefined ? {} : { options }),
      ...(extra?.form === undefined ? {} : { form: extra.form }),
      ...(extra?.plan === undefined ? {} : { plan: extra.plan }),
      ...(extra?.why === undefined ? {} : { why: extra.why }),
    }
    const messageId = appendChatMessage(db, {
      threadId,
      role: 'assistant',
      kind: 'ask_user',
      content: question,
      turnSeq: input.turnSeq,
      status: 'pending',
      ...(Object.keys(detail).length === 0 ? {} : { detail: JSON.stringify(detail) }),
    }).id
    finalizeChatMessage(db, messageId, { status: 'pending' })
    if (input.onQuestion === undefined) {
      needsHuman = true
      return Promise.resolve('（批处理模式无法等待人工回答）')
    }
    return input.onQuestion(messageId, question, options)
  }

  const ctx: ToolContext = {
    db,
    provider: deps.provider,
    executor: deps.executor,
    threadId,
    turnSeq: input.turnSeq,
    worktree,
    /*
     * 按需读库，而不是在回合开始时拍快照：会话中途改权限档要立刻对
     * **后续**的工具调用生效（已经跑起来的 agent 进程不受影响，
     * 沙箱档位在 spawn 时定死）。直接写死 `input.thread.permissionMode`
     * 会让“改成完全权限”在下一轮之前完全无效。
     */
    get permissionMode(): PermissionMode {
      return getChatThread(db, threadId)?.permissionMode ?? input.thread.permissionMode
    },
    allowedAgents: allowed.map((agent) => agent.name),
    clientVersion: deps.clientVersion,
    home: deps.home,
    writer,
    askUser,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
    ...(input.budget === undefined ? {} : { budget: input.budget }),
    ...(input.batch === true ? { batch: true } : {}),
    ...(deps.onJobCreated === undefined ? {} : { onJobCreated: deps.onJobCreated }),
    ...(deps.peers === undefined ? {} : { peers: deps.peers }),
  }
  const { tools } = createTools(ctx)

  /* 把本 thread 最近的会话交给 Brain：它自己判断这次续用还是新开。 */
  const sessions = recentSessionHints(db, threadId, worktree, allowed)

  const baseSystem = buildSystemPrompt({
    worktree,
    agents: allowed.map((agent) => agent.name),
  })
  const systemPrompt =
    input.systemExtra === undefined ? baseSystem : `${baseSystem}\n\n${input.systemExtra}`

  try {
    const result = await deps.brain.run(
      {
        systemPrompt,
        userPrompt: buildUserPrompt({
          conversation: input.conversation,
          message: input.message,
          sessions,
        }),
        tools,
        cwd: worktree,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.thread.runSettings.model === undefined
          ? {}
          : { model: input.thread.runSettings.model }),
        ...(input.thread.runSettings.thinkingLevel === undefined
          ? {}
          : { thinkingLevel: input.thread.runSettings.thinkingLevel }),
      },
      sink,
    )
    const finalText = (result.text.trim() === '' ? text : result.text).trim()
    if (textId !== undefined) {
      /* 收尾用 brain 的最终文本覆盖这一段正文：流式可能少了结尾。 */
      clearTimer()
      finalizeChatMessage(db, textId, { content: finalText.slice(0, TEXT_CHARS) })
      textId = undefined
      text = ''
    } else if (finalText !== '' && finalText !== sealedText) {
      /* 本轮没有在流的正文（最后一句话在派活之前就收口了）：补一条主回答。 */
      appendChatMessage(db, {
        threadId,
        role: 'assistant',
        kind: 'text',
        content: finalText.slice(0, TEXT_CHARS),
        turnSeq: input.turnSeq,
        finalize: true,
      })
    }
    /* 思考段收口（正文已经单独处理过）。 */
    seal()
    /* 用户取消：收尾但不算错误（不落 failed 行）。 */
    if (input.signal?.aborted === true) {
      appendChatMessage(db, {
        threadId,
        role: 'assistant',
        kind: 'notice',
        content: '已取消',
        turnSeq: input.turnSeq,
        finalize: true,
      })
      updateChatThread(db, threadId, { status: 'completed' })
      return { ok: false, text: finalText, needsHuman }
    }
    updateChatThread(db, threadId, { status: 'completed' })
    return { ok: true, text: finalText, needsHuman }
  } catch (cause) {
    /* 封口前留住部分文本：取消/失败要把「已经说出口的」带回去。 */
    const partial = text
    seal()
    /* 取消不是失败：写一条 notice，不写 error 卡，也不把会话标成 failed。 */
    if (input.signal?.aborted === true) {
      appendChatMessage(db, {
        threadId,
        role: 'assistant',
        kind: 'notice',
        content: '已取消',
        turnSeq: input.turnSeq,
        finalize: true,
      })
      updateChatThread(db, threadId, { status: 'completed' })
      return { ok: false, text: partial, needsHuman }
    }
    const message = cause instanceof Error ? cause.message : String(cause)
    appendChatMessage(db, {
      threadId,
      role: 'assistant',
      kind: 'error',
      content: `本轮失败：${message}`,
      turnSeq: input.turnSeq,
      finalize: true,
    })
    updateChatThread(db, threadId, { status: 'failed' })
    return { ok: false, text: partial, needsHuman }
  }
}

/** 最多展示几个候选会话；太多会挤占 prompt，而且模型也选不过来。 */
const MAX_SESSION_HINTS = 5
const SESSION_SUMMARY_CHARS = 200

/**
 * 从本 thread 的 runs 里取「可续用会话」快照。
 *
 * 只保留当前工作区、且 agent 仍在可派活范围内的记录：换目录/换 agent 的
 * 会话本来就接不上，列出来只会干扰判断。
 */
function recentSessionHints(
  db: Db,
  threadId: string,
  worktree: string,
  allowed: readonly AgentRecord[],
): SessionHint[] {
  const nameById = new Map(allowed.map((agent) => [agent.id as string, agent.name]))
  return listRecentSessions(db, threadId, 20)
    .filter((run) => run.cwd === worktree && run.sessionId !== undefined)
    .slice(0, MAX_SESSION_HINTS)
    .map((run) => {
      const summary =
        run.resultText === undefined ? '' : oneLine(run.resultText).slice(0, SESSION_SUMMARY_CHARS)
      return {
        agent: nameById.get(run.agentId) ?? run.agentId,
        sessionId: run.sessionId as string,
        status: run.status,
        ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
        ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
        ...(run.label === undefined ? {} : { label: run.label.slice(0, 60) }),
        ...(summary === '' ? {} : { summary }),
      }
    })
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}
