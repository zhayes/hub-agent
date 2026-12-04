/**
 * 会话服务（交互模式）：会话本体 CRUD + 一次对话回合。
 *
 * 一轮对话的具体执行在 `chat/turn.ts`（与批处理共用）；这里只负责
 * 「谁在跑、能否再发、怎么取消、提问怎么等回答」。
 */

import { createBrainFromEnv } from '../brain/create-brain'
import type { OrchestratorBrain } from '../brain/types'
import type { JobRecord } from '../jobs/types'
import type { PermissionMode } from '../policy/permission-mode'
import type { RunExecutor } from '../runs/executor'
import { LocalRunExecutor } from '../runs/executor-local'
import type { SandboxProvider } from '../sandbox/types'
import { HubError } from '../shared/errors'
import { hubDir } from '../shared/paths'
import type { Db } from '../storage/db'
import {
  appendChatMessage,
  getChatMessage,
  listChatMessages,
  nextTurnSeq,
  updateChatMessage,
  updateChatThread,
} from '../storage/queries/chat'
import {
  archiveThread,
  type CreateThreadInput,
  createThread,
  getThread,
  listThreads,
  removeThread,
  renameThread,
  requireThread,
  setPermissionMode,
  setRunSettings,
  setWorkspace,
  type ThreadPage,
} from './threads'
import { runTurn, type TurnDeps } from './turn'
import type { ChatMessage, ChatRunSettingsPatch, ChatThread, ChatThreadId } from './types'

const HISTORY_MESSAGES = 40
const HISTORY_TURNS = 24
const HISTORY_CHARS = 6_000

export interface ChatServiceOptions {
  db: Db
  provider: SandboxProvider
  clientVersion: string
  worktree?: string
  home?: string
  brain?: OrchestratorBrain
  /** 与 jobs 共享同一个执行器时传入；缺省自建。 */
  executor?: RunExecutor
  /** 回合里新建 job（`run_in_background`）时通知订阅者（SSE）。 */
  onJobCreated?: (job: JobRecord) => void
  /** 可用的远端连接（agent_list 展示）。 */
  peers?: () => Array<{ id: string; displayName: string; enabled: boolean }>
}

interface PendingQuestion {
  threadId: ChatThreadId
  resolve: (answer: string) => void
}

export class ChatService {
  private readonly db: Db
  private readonly home: string
  private readonly deps: TurnDeps
  private readonly active = new Set<string>()
  private readonly cancels = new Map<string, AbortController>()
  private readonly pending = new Map<string, PendingQuestion>()

  constructor(options: ChatServiceOptions) {
    this.db = options.db
    this.home = options.home ?? hubDir()
    const executor =
      options.executor ??
      new LocalRunExecutor({
        db: this.db,
        provider: options.provider,
        clientVersion: options.clientVersion,
      })
    this.deps = {
      db: this.db,
      provider: options.provider,
      executor,
      brain: options.brain ?? createBrainFromEnv(),
      clientVersion: options.clientVersion,
      home: this.home,
      ...(options.onJobCreated === undefined ? {} : { onJobCreated: options.onJobCreated }),
      ...(options.peers === undefined ? {} : { peers: options.peers }),
    }
  }

  /** 供 jobs 复用同一个执行器（避免同 thread 两个执行器视图）。 */
  get runExecutor(): RunExecutor {
    return this.deps.executor
  }

  /** 这条会话是不是正在跑一轮（交互回合）——jobs 的 tick 据此让路。 */
  isRunning(id: string): boolean {
    return this.active.has(id)
  }

  createThread(input: CreateThreadInput = {}): ChatThread {
    return createThread(this.db, input)
  }

  listThreads(limit = 50) {
    return listThreads(this.db, limit)
  }

  getThread(id: string, page: ThreadPage = {}) {
    return getThread(this.db, id, page)
  }

  renameThread(id: string, title: string): ChatThread {
    return renameThread(this.db, id, title)
  }

  archiveThread(id: string): ChatThread {
    this.assertIdle(id)
    return archiveThread(this.db, id)
  }

  setPermissionMode(id: string, mode: PermissionMode): ChatThread {
    return setPermissionMode(this.db, id, mode)
  }

  setWorkspace(id: string, worktree: string): ChatThread {
    this.assertIdle(id)
    return setWorkspace(this.db, id, worktree)
  }

  setRunSettings(id: string, settings: ChatRunSettingsPatch): ChatThread {
    return setRunSettings(this.db, id, settings)
  }

  deleteThread(id: string): void {
    this.assertIdle(id)
    removeThread(this.db, id)
  }

  private assertIdle(id: string): void {
    if (this.active.has(id)) {
      throw new HubError('ACTION_REJECTED', 'thread already has an active run', { threadId: id })
    }
  }

  async postMessage(id: string, input: { text: string }): Promise<ChatThread> {
    const thread = requireThread(this.db, id)
    const text = input.text.trim()
    if (text.length === 0) {
      throw new HubError('ACTION_REJECTED', 'message text is empty', { threadId: id })
    }
    if (this.active.has(thread.id)) {
      throw new HubError('ACTION_REJECTED', 'thread already has an active run', { threadId: id })
    }
    if (thread.worktree === undefined || thread.worktree === '') {
      throw new HubError('CONFIG_INVALID', '该会话还没有工作区，请先选择文件夹再发送', {})
    }

    const conversation = this.conversationOf(thread.id)
    const turnSeq = nextTurnSeq(this.db, thread.id)
    appendChatMessage(this.db, {
      threadId: thread.id,
      role: 'user',
      kind: 'text',
      content: text,
      turnSeq,
      finalize: true,
    })
    if (thread.title === 'New thread') {
      updateChatThread(this.db, thread.id, { title: text.slice(0, 72) })
    }
    this.startTurn(thread, text, conversation, turnSeq)
    return requireThread(this.db, thread.id)
  }

  async resume(id: string): Promise<ChatThread> {
    const thread = requireThread(this.db, id)
    if (this.active.has(thread.id)) {
      throw new HubError('ACTION_REJECTED', 'thread already has an active run', { threadId: id })
    }
    if (thread.worktree === undefined || thread.worktree === '') {
      throw new HubError('CONFIG_INVALID', '该会话还没有工作区，请先选择文件夹再发送', {})
    }
    const messages = listChatMessages(this.db, thread.id, { limit: HISTORY_MESSAGES })
    const index = messages.findLastIndex((message) => message.role === 'user')
    const lastUser = index === -1 ? undefined : messages[index]
    if (lastUser === undefined) {
      throw new HubError('ACTION_REJECTED', 'thread has no user message', { threadId: id })
    }
    const conversation = this.conversationOfMessages(messages.slice(0, index))
    const turnSeq = nextTurnSeq(this.db, thread.id)
    this.startTurn(thread, lastUser.content, conversation, turnSeq)
    return requireThread(this.db, thread.id)
  }

  answer(id: string, messageId: string, answer: string): ChatThread {
    const thread = requireThread(this.db, id)
    const pending = this.pending.get(messageId)
    if (pending === undefined || pending.threadId !== thread.id) {
      throw new HubError('NOT_FOUND', `没有等待回答的问题：${messageId}`, { messageId })
    }
    this.pending.delete(messageId)
    /*
     * 回答属于**当前回合**，不再另起一条用户消息。
     *
     * 以前这里会 `nextTurnSeq` + 追加一行 user text，于是：
     *   1. 消息流里凭空多出一条「我的提问」（问题卡上已经显示了回答）；
     *   2. 新 turnSeq 让后续流式输出仍落在旧回合，UI 却开了一个空回合，
     *      表现为「刚回复完就出现一次初始化会话的动画」；
     *   3. 刷新后同一句话既在问题卡里又在正文里。
     * 模型上下文由 `conversationOfMessages` 从问题卡的 `detail.answer` 还原，
     * 所以不需要那条回声消息。
     */
    try {
      updateChatMessage(this.db, messageId, {
        status: 'ok',
        detail: this.mergeAnswerDetail(messageId, answer),
      })
    } catch {
      // 问题行更新失败不影响回答
    }
    pending.resolve(answer)
    return requireThread(this.db, thread.id)
  }

  /**
   * 回答只追加 `answer`，**保留**原有 detail（计划确认卡片依赖 detail 里的 plan/why）。
   */
  private mergeAnswerDetail(messageId: string, answer: string): string {
    const existing = getChatMessage(this.db, messageId)
    if (existing?.detail !== undefined) {
      try {
        const parsed: unknown = JSON.parse(existing.detail)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return JSON.stringify({ ...(parsed as Record<string, unknown>), answer })
        }
      } catch {
        // 坏 detail：退回只存 answer
      }
    }
    return JSON.stringify({ answer })
  }

  cancel(id: string): boolean {
    const controller = this.cancels.get(id)
    if (controller !== undefined) controller.abort()
    void this.deps.executor.cancelThread(id)
    /* 待答问题也是回合的一部分：取消时一并收尾，否则刷新后仍会“等待你处理”。 */
    this.releasePending(id, '', 'cancelled')
    if (controller !== undefined) {
      try {
        updateChatThread(this.db, id, { status: 'completed' })
      } catch {
        // 线程已不存在：取消无需失败
      }
    }
    return controller !== undefined
  }

  private releasePending(
    threadId: string,
    answer: string,
    outcome: 'answered' | 'cancelled' = 'answered',
  ): void {
    for (const [messageId, pending] of this.pending) {
      if (pending.threadId !== threadId) continue
      this.pending.delete(messageId)
      if (outcome === 'cancelled') {
        try {
          updateChatMessage(this.db, messageId, {
            status: 'error',
            detail: JSON.stringify({ cancelled: true }),
          })
        } catch {
          // 问题行更新失败不影响取消
        }
      }
      pending.resolve(answer)
    }
  }

  private startTurn(
    thread: ChatThread,
    message: string,
    conversation: Array<{ role: 'user' | 'assistant'; content: string }>,
    turnSeq: number,
  ): void {
    const threadId = thread.id
    this.active.add(threadId)
    const controller = new AbortController()
    this.cancels.set(threadId, controller)
    updateChatThread(this.db, threadId, { status: 'active' })
    void runTurn(this.deps, {
      thread,
      message,
      conversation,
      turnSeq,
      signal: controller.signal,
      onQuestion: (messageId) =>
        new Promise<string>((resolve) => {
          this.pending.set(messageId, { threadId, resolve })
        }),
    }).finally(() => {
      this.active.delete(threadId)
      this.cancels.delete(threadId)
      this.releasePending(threadId, '', 'cancelled')
    })
  }

  private conversationOf(
    threadId: ChatThreadId,
  ): Array<{ role: 'user' | 'assistant'; content: string }> {
    return this.conversationOfMessages(
      listChatMessages(this.db, threadId, { limit: HISTORY_MESSAGES }),
    )
  }

  private conversationOfMessages(
    messages: readonly ChatMessage[],
  ): Array<{ role: 'user' | 'assistant'; content: string }> {
    const turns: Array<{ role: 'user' | 'assistant'; content: string }> = []
    for (const message of messages) {
      if (message.role === 'system') continue
      /* 问题的回答存在 `detail.answer` 里（不再单独落一行 user 消息）。
         还原成一条 user 发言，顺序仍跟随问题卡在时间线上的位置。 */
      if (message.kind === 'ask_user') {
        const answer = readAnswerDetail(message.detail)
        const content = answer.trim()
        if (content !== '') turns.push({ role: 'user', content: content.slice(0, 4_000) })
        continue
      }
      if (message.kind !== 'text') continue
      const content = message.content.trim()
      if (content === '') continue
      turns.push({ role: message.role, content: content.slice(0, 4_000) })
    }
    const windowed = turns.slice(-HISTORY_TURNS)
    while (
      windowed.length > 0 &&
      windowed.reduce((total, turn) => total + turn.content.length, 0) > HISTORY_CHARS
    ) {
      windowed.shift()
    }
    return windowed
  }

  async dispose(): Promise<void> {
    await this.deps.executor.dispose()
  }
}

export function createChatService(options: ChatServiceOptions): ChatService {
  return new ChatService(options)
}

/** 读问题卡里的回答（`detail.answer`）；坏了/没有就返回空串。 */
function readAnswerDetail(detail: string | undefined): string {
  if (detail === undefined || detail === '') return ''
  try {
    const parsed: unknown = JSON.parse(detail)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
    const answer = (parsed as Record<string, unknown>)['answer']
    return typeof answer === 'string' ? answer : ''
  } catch {
    return ''
  }
}
