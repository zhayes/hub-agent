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
  listChatMessages,
  listChatThreads,
  updateChatThread,
} from '../storage/queries/chat'
import type { ChatMessage, ChatRunSettings, ChatThread, ChatThreadId } from './types'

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
  before?: string
}

export function getThread(
  db: Db,
  id: string,
  page: ThreadPage = {},
): { thread: ChatThread; messages: ChatMessage[]; hasMore: boolean } | undefined {
  const thread = getChatThread(db, id)
  if (thread === undefined) return undefined
  const limit = page.limit ?? 100
  /* 多取一条判断是否还有更早的，避免「刚好一页」被当成「还有」。 */
  const rows = listChatMessages(db, thread.id, {
    limit: limit + 1,
    ...(page.before === undefined ? {} : { before: page.before }),
  })
  const hasMore = rows.length > limit
  return { thread, messages: hasMore ? rows.slice(1) : rows, hasMore }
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

export function setRunSettings(db: Db, id: string, settings: ChatRunSettings): ChatThread {
  const thread = requireThread(db, id)
  updateChatThread(db, thread.id, { runSettings: settings })
  return getChatThread(db, thread.id) ?? thread
}

export function removeThread(db: Db, id: string): void {
  const thread = requireThread(db, id)
  deleteChatThread(db, thread.id)
}

export function threadIdOf(thread: ChatThread): ChatThreadId {
  return thread.id
}
