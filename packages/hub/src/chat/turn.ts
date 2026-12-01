/**
 * 一次「对话回合」的公共实现：落用户消息由调用方负责，这里跑一轮 Pi（带真工具），
 * 把流式文本/思考、工具卡、ask_user 落到会话里。
 *
 * 交互（chat/run.ts）与批处理（jobs/tick.ts）共用本文件，区别只在：
 *   - 交互：ask_user 阻塞等用户回答；
 *   - 批处理：ask_user 不阻塞，标记 needsHuman，由 job 置 blocked。
 */

import { listAgents } from '../agent/registry'
import { buildSystemPrompt, buildUserPrompt } from '../brain/pi/prompt'
import type { BrainDelta, OrchestratorBrain } from '../brain/types'
import type { JobRecord } from '../jobs/types'
import type { RunExecutor } from '../runs/executor'
import type { SandboxProvider } from '../sandbox/types'
import type { Db } from '../storage/db'
import {
  appendChatMessage,
  finalizeChatMessage,
  updateChatMessage,
  updateChatThread,
} from '../storage/queries/chat'
import { createTools } from '../tools/registry'
import type { ChatWriter, ToolBudget, ToolContext } from '../tools/types'
import { scopeAgents } from './run-settings'
import type { ChatMessage, ChatThread } from './types'

const TEXT_CHARS = 20_000
const THOUGHT_CHARS = 2_000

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
    open: (message) =>
      appendChatMessage(db, {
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
      }).id,
    update: (id, patch) => {
      updateChatMessage(db, id, {
        ...(patch.content === undefined ? {} : { content: patch.content }),
        ...(patch.detail === undefined ? {} : { detail: patch.detail }),
        ...(patch.status === undefined ? {} : { status: patch.status as ChatMessage['status'] }),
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

  const askUser = (question: string, options?: string[]): Promise<string> => {
    const messageId = appendChatMessage(db, {
      threadId,
      role: 'assistant',
      kind: 'ask_user',
      content: question,
      turnSeq: input.turnSeq,
      status: 'pending',
      ...(options === undefined ? {} : { detail: JSON.stringify({ options }) }),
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
    permissionMode: input.thread.permissionMode,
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
        userPrompt: buildUserPrompt({ conversation: input.conversation, message: input.message }),
        tools,
        cwd: worktree,
      },
      sink,
    )
    const finalText = (result.text.trim() === '' ? text : result.text).trim()
    clearTimer()
    if (textId !== undefined) {
      finalizeChatMessage(db, textId, { content: finalText.slice(0, TEXT_CHARS) })
    } else if (finalText !== '') {
      appendChatMessage(db, {
        threadId,
        role: 'assistant',
        kind: 'text',
        content: finalText.slice(0, TEXT_CHARS),
        turnSeq: input.turnSeq,
        finalize: true,
      })
    }
    if (thoughtId !== undefined) {
      finalizeChatMessage(db, thoughtId, { content: thought.slice(0, THOUGHT_CHARS) })
    }
    updateChatThread(db, threadId, { status: 'completed' })
    return { ok: true, text: finalText, needsHuman }
  } catch (cause) {
    clearTimer()
    if (textId !== undefined) {
      finalizeChatMessage(db, textId, { content: text.slice(0, TEXT_CHARS) })
    }
    if (thoughtId !== undefined) {
      finalizeChatMessage(db, thoughtId, { content: thought.slice(0, THOUGHT_CHARS) })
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
    return { ok: false, text, needsHuman }
  }
}
