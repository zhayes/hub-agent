/**
 * 会话本体：创建/列表/改名/归档/工作区/权限档。
 *
 * 不负责「跑一轮」——那是 `chat/run.ts`；也不懂进程——那是 `agent/executor.ts`。
 */
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { PermissionMode } from '../policy/permission-mode'
import { HubError } from '../shared/errors'
import type { Db } from '../storage/db'
import {
  type ChatThreadSummary,
  createChatThread,
  deleteChatThread,
  getChatThread,
  hasChatMessagesBefore,
  listChatMessages,
  listChatMessagesInTurnBefore,
  listChatThreads,
  updateChatThread,
} from '../storage/queries/chat'
import type {
  ChatMessage,
  ChatRunSettings,
  ChatRunSettingsPatch,
  ChatThread,
  ChatThreadId,
} from './types'

export type { ChatThreadSummary }

/** 工作区必须是绝对路径且已存在的目录。 */
export function assertWorkspace(worktree: string): string {
  if (!isAbsolute(worktree)) {
    throw new HubError('CONFIG_INVALID', `工作区必须是绝对路径：${worktree}`, { worktree })
  }
  try {
    if (!statSync(worktree).isDirectory()) {
      throw new HubError('CONFIG_INVALID', `工作区不是目录：${worktree}`, { worktree })
    }
  } catch (error) {
    if (error instanceof HubError) throw error
    throw new HubError('CONFIG_INVALID', `工作区不存在：${worktree}`, { worktree })
  }
  return worktree
}

export interface CreateThreadInput {
  title?: string
  worktree?: string
  permissionMode?: PermissionMode
  runSettings?: ChatRunSettings
}

export function createThread(db: Db, input: CreateThreadInput = {}): ChatThread {
  const raw = input.worktree?.trim()
  /* 给了就必须是合法目录；没给则允许创建，但这样的会话不能执行（fail-closed）。 */
  const worktree = raw === undefined || raw === '' ? undefined : assertWorkspace(raw)
  return createChatThread(db, {
    title: input.title?.trim().slice(0, 120) || 'New thread',
    ...(worktree === undefined ? {} : { worktree }),
    ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    ...(input.runSettings === undefined ? {} : { runSettings: input.runSettings }),
  })
}

export function listThreads(db: Db, limit = 50): ChatThreadSummary[] {
  return listChatThreads(db, limit)
}

export function requireThread(db: Db, id: string): ChatThread {
  const thread = getChatThread(db, id)
  if (thread === undefined) {
    throw new HubError('NOT_FOUND', `thread not found: ${id}`, { threadId: id })
  }
  return thread
}

export interface ThreadPage {
  limit?: number
  /** 只取 `seq` 严格小于该值的消息（「加载更早」的游标）。 */
  beforeSeq?: number
  /** 兼容旧前端：按 `created_at` 翻页。 */
  before?: string
}

/** 补齐回合开头时每次回看的行数。 */
const TURN_HEAD_PAGE = 500

export function getThread(
  db: Db,
  id: string,
  page: ThreadPage = {},
):
  | { thread: ChatThread; messages: ChatMessage[]; hasMore: boolean; oldestSeq?: number }
  | undefined {
  const thread = getChatThread(db, id)
  if (thread === undefined) return undefined
  const limit = Math.min(Math.max(page.limit ?? 100, 1), 1_000)
  let messages = listChatMessages(db, thread.id, {
    limit,
    ...(page.beforeSeq === undefined ? {} : { beforeSeq: page.beforeSeq }),
    ...(page.beforeSeq === undefined && page.before !== undefined ? { before: page.before } : {}),
  })
  /*
   * 按行截断会切在回合中间：一个回合有几十上百行（每个 agent 的思考/工具/输出各一行），
   * 于是回看时顶部只有「后续步骤」而没有提问，看起来像历史丢了一段。
   * 这里把最老那一回合的开头补齐，游标仍然指向更早的回合。
   */
  const oldest = messages[0]
  if (oldest !== undefined) {
    const head: ChatMessage[] = []
    let cursor = oldest.seq
    for (;;) {
      const batch = listChatMessagesInTurnBefore(
        db,
        thread.id,
        oldest.turnSeq,
        cursor,
        TURN_HEAD_PAGE,
      )
      if (batch.length === 0) break
      head.unshift(...batch)
      cursor = batch[0]?.seq ?? cursor
      if (batch.length < TURN_HEAD_PAGE) break
    }
    if (head.length > 0) messages = [...head, ...messages]
  }
  const first = messages[0]
  return {
    thread,
    messages,
    hasMore: first !== undefined && hasChatMessagesBefore(db, thread.id, first.seq),
    ...(first === undefined ? {} : { oldestSeq: first.seq }),
  }
}

export function renameThread(db: Db, id: string, title: string): ChatThread {
  const thread = requireThread(db, id)
  const value = title.trim().slice(0, 120)
  if (value.length === 0) {
    throw new HubError('ACTION_REJECTED', 'thread title is empty', { threadId: id })
  }
  updateChatThread(db, thread.id, { title: value })
  return getChatThread(db, thread.id) ?? thread
}

export function archiveThread(db: Db, id: string): ChatThread {
  const thread = requireThread(db, id)
  if (thread.archivedAt === undefined) {
    updateChatThread(db, thread.id, { archivedAt: new Date().toISOString() })
  }
  return getChatThread(db, thread.id) ?? thread
}

export function setPermissionMode(db: Db, id: string, mode: PermissionMode): ChatThread {
  const thread = requireThread(db, id)
  if (thread.permissionMode !== mode) {
    updateChatThread(db, thread.id, { permissionMode: mode })
  }
  return getChatThread(db, thread.id) ?? thread
}

export function setWorkspace(db: Db, id: string, worktree: string): ChatThread {
  const thread = requireThread(db, id)
  const value = assertWorkspace(worktree.trim())
  if (thread.worktree !== value) {
    updateChatThread(db, thread.id, { worktree: value })
  }
  return getChatThread(db, thread.id) ?? thread
}

export function setRunSettings(db: Db, id: string, patch: ChatRunSettingsPatch): ChatThread {
  const thread = requireThread(db, id)
  const current = thread.runSettings
  const next: ChatRunSettings = { agents: patch.agents ?? current.agents }
  const model =
    patch.model === undefined ? current.model : patch.model === null ? undefined : patch.model
  if (model !== undefined) next.model = model
  const thinkingLevel =
    patch.thinkingLevel === undefined
      ? current.thinkingLevel
      : patch.thinkingLevel === null
        ? undefined
        : patch.thinkingLevel
  if (thinkingLevel !== undefined) next.thinkingLevel = thinkingLevel
  updateChatThread(db, thread.id, { runSettings: next })
  return getChatThread(db, thread.id) ?? thread
}

export function removeThread(db: Db, id: string): void {
  const thread = requireThread(db, id)
  deleteChatThread(db, thread.id)
}

export function threadIdOf(thread: ChatThread): ChatThreadId {
  return thread.id
}
