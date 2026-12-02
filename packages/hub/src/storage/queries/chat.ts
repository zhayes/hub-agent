/**
 * `chat_threads` / `chat_messages` 的读写。
 *
 * 消息写入遵循「方案 B」（docs/REFACTOR-RUNS.md §Step 3）：
 *   - 一行一段，边流边就地更新；
 *   - `finalized_at` 为 NULL 表示还在流；
 *   - `seq` 由每 thread 单写者分配（唯一索引 `uq_messages_thread_seq` 兜底）。
 */

import {
  type ChatMessage,
  type ChatMessageId,
  type ChatMessageKind,
  type ChatRole,
  type ChatRunSettings,
  type ChatThread,
  type ChatThreadId,
  type ChatThreadStatus,
  DEFAULT_RUN_SETTINGS,
  parseRunSettings,
  serializeRunSettings,
} from '../../chat/types'
import { isPermissionMode, type PermissionMode } from '../../policy/permission-mode'
import { newId } from '../../shared/id'
import type { Db } from '../db'

interface ThreadRow {
  id: string
  title: string
  job_id: string | null
  status: string
  worktree: string | null
  permission_mode: string
  run_settings: string | null
  archived_at: string | null
  created_at: string
  updated_at: string
}

interface MessageRow {
  id: string
  thread_id: string
  run_id: string | null
  seq: number
  turn_seq: number
  role: string
  kind: string
  content: string
  detail: string | null
  agent_name: string | null
  status: string | null
  finalized_at: string | null
  created_at: string
  updated_at: string
}

export interface ChatThreadSummary extends ChatThread {
  messageCount: number
  lastMessage?: string
}

function toThread(row: ThreadRow): ChatThread {
  return {
    id: row.id,
    title: row.title,
    ...(row.job_id === null ? {} : { jobId: row.job_id }),
    status: row.status as ChatThreadStatus,
    ...(row.worktree === null ? {} : { worktree: row.worktree }),
    permissionMode: isPermissionMode(row.permission_mode) ? row.permission_mode : 'workspace-write',
    runSettings: parseRunSettings(row.run_settings),
    ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    seq: row.seq,
    turnSeq: row.turn_seq,
    role: row.role as ChatRole,
    kind: row.kind as ChatMessageKind,
    content: row.content,
    ...(row.detail === null ? {} : { detail: row.detail }),
    ...(row.agent_name === null ? {} : { agentName: row.agent_name }),
    ...(row.status === null ? {} : { status: row.status as ChatMessage['status'] }),
    ...(row.finalized_at === null ? {} : { finalizedAt: row.finalized_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export interface CreateThreadInput {
  title: string
  worktree?: string
  permissionMode?: PermissionMode
  runSettings?: ChatRunSettings
}

export function createChatThread(db: Db, input: CreateThreadInput): ChatThread {
  const now = new Date().toISOString()
  const id = newId()
  const permissionMode: PermissionMode = input.permissionMode ?? 'workspace-write'
  const runSettings = input.runSettings ?? DEFAULT_RUN_SETTINGS
  db.prepare(
    `INSERT INTO chat_threads (id, title, job_id, status, worktree, permission_mode, run_settings, archived_at, created_at, updated_at)
     VALUES (?, ?, NULL, 'idle', ?, ?, ?, NULL, ?, ?)`,
  ).run(
    id,
    input.title,
    input.worktree ?? null,
    permissionMode,
    serializeRunSettings(runSettings),
    now,
    now,
  )
  return {
    id,
    title: input.title,
    status: 'idle',
    ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
    permissionMode,
    runSettings,
    createdAt: now,
    updatedAt: now,
  }
}

export interface UpdateThreadPatch {
  title?: string
  jobId?: string | null
  status?: ChatThreadStatus
  worktree?: string
  permissionMode?: PermissionMode
  runSettings?: ChatRunSettings
  /** 传 null 表示取消归档。 */
  archivedAt?: string | null
}

export function updateChatThread(db: Db, id: ChatThreadId, patch: UpdateThreadPatch): void {
  const current = getChatThread(db, id)
  if (current === undefined) return
  const now = new Date().toISOString()
  db.prepare(
    `UPDATE chat_threads
     SET title = ?, job_id = ?, status = ?, worktree = ?, permission_mode = ?, run_settings = ?, archived_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.title ?? current.title,
    patch.jobId === undefined ? (current.jobId ?? null) : patch.jobId,
    patch.status ?? current.status,
    patch.worktree ?? current.worktree ?? null,
    patch.permissionMode ?? current.permissionMode,
    serializeRunSettings(patch.runSettings ?? current.runSettings),
    patch.archivedAt === undefined ? (current.archivedAt ?? null) : patch.archivedAt,
    now,
    id,
  )
}

export function deleteChatThread(db: Db, id: ChatThreadId): boolean {
  const write = db.transaction(() => {
    db.prepare('DELETE FROM chat_messages WHERE thread_id = ?').run(id)
    db.prepare('DELETE FROM runs WHERE thread_id = ?').run(id)
    return db.prepare('DELETE FROM chat_threads WHERE id = ?').run(id).changes > 0
  })
  return write()
}

export function getChatThread(db: Db, id: ChatThreadId): ChatThread | undefined {
  const row = db.prepare('SELECT * FROM chat_threads WHERE id = ?').get(id) as ThreadRow | undefined
  return row === undefined ? undefined : toThread(row)
}

/** 单条消息（回答 ask_user 时用来保留原有 detail，例如计划卡片）。 */
export function getChatMessage(db: Db, id: ChatMessageId): ChatMessage | undefined {
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as
    | MessageRow
    | undefined
  return row === undefined ? undefined : toMessage(row)
}

const THREAD_SUMMARY_COLUMNS = `SELECT t.*,
        (SELECT COUNT(*) FROM chat_messages m WHERE m.thread_id = t.id) AS message_count,
        (SELECT m.content FROM chat_messages m WHERE m.thread_id = t.id ORDER BY m.seq DESC LIMIT 1) AS last_message
       FROM chat_threads t`

type ThreadSummaryRow = ThreadRow & { message_count: number; last_message: string | null }

function toSummary(row: ThreadSummaryRow): ChatThreadSummary {
  return {
    ...toThread(row),
    messageCount: row.message_count,
    ...(row.last_message === null ? {} : { lastMessage: row.last_message }),
  }
}

export function listChatThreads(db: Db, limit = 50): ChatThreadSummary[] {
  const rows = db
    .prepare(
      `${THREAD_SUMMARY_COLUMNS}
       WHERE t.archived_at IS NULL
       ORDER BY t.updated_at DESC
       LIMIT ?`,
    )
    .all(limit) as ThreadSummaryRow[]
  return rows.map(toSummary)
}

/** 会话摘要的增量游标：`(updated_at, id)` 元组，同一毫秒内多条变更也不会漏。 */
export interface ThreadChangeCursor {
  readonly updatedAt: string
  readonly id: string
}

/** 当前所有未归档会话的最大游标（连上流时用它做基线，不重发已有快照）。 */
export function maxThreadChangeCursor(db: Db): ThreadChangeCursor | undefined {
  const row = db
    .prepare(
      `SELECT updated_at, id FROM chat_threads
       WHERE archived_at IS NULL
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
    )
    .get() as { updated_at: string; id: string } | undefined
  return row === undefined ? undefined : { updatedAt: row.updated_at, id: row.id }
}

/**
 * 拉取指定游标之后变更的会话摘要（升序）。
 *
 * `chat_threads.updated_at` 在每条消息落库/定稿与状态变更时都会前进，
 * 所以一个水位线就能覆盖「新消息 / 流式追加 / 回合状态 / 改标题」。
 */
export function listChatThreadsChangedAfter(
  db: Db,
  cursor: ThreadChangeCursor | undefined,
  limit = 100,
): ChatThreadSummary[] {
  const rows = (
    cursor === undefined
      ? db
          .prepare(
            `${THREAD_SUMMARY_COLUMNS}
             WHERE t.archived_at IS NULL
             ORDER BY t.updated_at ASC, t.id ASC
             LIMIT ?`,
          )
          .all(limit)
      : db
          .prepare(
            `${THREAD_SUMMARY_COLUMNS}
             WHERE t.archived_at IS NULL
               AND (t.updated_at > ? OR (t.updated_at = ? AND t.id > ?))
             ORDER BY t.updated_at ASC, t.id ASC
             LIMIT ?`,
          )
          .all(cursor.updatedAt, cursor.updatedAt, cursor.id, limit)
  ) as ThreadSummaryRow[]
  return rows.map(toSummary)
}

function nextSeq(db: Db, threadId: ChatThreadId): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM chat_messages WHERE thread_id = ?')
    .get(threadId) as { next: number }
  return row.next
}

/** 下一个回合号（用户每发一条消息 +1）。 */
export function nextTurnSeq(db: Db, threadId: ChatThreadId): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(turn_seq), 0) + 1 AS next FROM chat_messages WHERE thread_id = ?')
    .get(threadId) as { next: number }
  return row.next
}

export interface AppendMessageInput {
  threadId: ChatThreadId
  role: ChatRole
  kind: ChatMessageKind
  content: string
  runId?: string
  turnSeq?: number
  agentName?: string
  status?: ChatMessage['status']
  detail?: string
  /** 立即定稿（默认 false：视为流中）。 */
  finalize?: boolean
  /** 覆盖 seq（默认分配 max+1）。 */
  seq?: number
}

export function appendChatMessage(db: Db, input: AppendMessageInput): ChatMessage {
  const now = new Date().toISOString()
  const id = newId()
  const write = db.transaction((): ChatMessage => {
    const seq = input.seq ?? nextSeq(db, input.threadId)
    const turnSeq =
      input.turnSeq ??
      (
        db
          .prepare(
            'SELECT COALESCE(MAX(turn_seq), 0) AS value FROM chat_messages WHERE thread_id = ?',
          )
          .get(input.threadId) as { value: number }
      ).value
    db.prepare(
      `INSERT INTO chat_messages (id, thread_id, run_id, seq, turn_seq, role, kind, content, detail, agent_name, status, finalized_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.threadId,
      input.runId ?? null,
      seq,
      turnSeq,
      input.role,
      input.kind,
      input.content,
      input.detail ?? null,
      input.agentName ?? null,
      input.status ?? null,
      input.finalize === true ? now : null,
      now,
      now,
    )
    db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(now, input.threadId)
    return {
      id,
      threadId: input.threadId,
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      seq,
      turnSeq,
      role: input.role,
      kind: input.kind,
      content: input.content,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      ...(input.agentName === undefined ? {} : { agentName: input.agentName }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.finalize === true ? { finalizedAt: now } : {}),
      createdAt: now,
      updatedAt: now,
    }
  })
  return write()
}

export interface UpdateMessagePatch {
  content?: string
  detail?: string
  status?: ChatMessage['status']
  kind?: ChatMessageKind
  /** 关联的 run；run 行必须先存在（外键 `chat_messages.run_id → runs.id`）。 */
  runId?: string
  /** 传 null 显式清空 detail。 */
  clearDetail?: boolean
}

/** 原地更新（流式/工具状态）；不动 finalized_at。 */
export function updateChatMessage(
  db: Db,
  id: ChatMessageId,
  patch: UpdateMessagePatch,
): ChatMessage | undefined {
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as
    | MessageRow
    | undefined
  if (row === undefined) return undefined
  const now = new Date().toISOString()
  const content = patch.content ?? row.content
  const detail = patch.clearDetail === true ? null : (patch.detail ?? row.detail)
  const status = patch.status ?? row.status
  const kind = patch.kind ?? row.kind
  const runId = patch.runId ?? row.run_id
  db.prepare(
    'UPDATE chat_messages SET content = ?, detail = ?, status = ?, kind = ?, run_id = ?, updated_at = ? WHERE id = ?',
  ).run(content, detail, status, kind, runId, now, id)
  db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(now, row.thread_id)
  return toMessage({ ...row, content, detail, status, kind, run_id: runId, updated_at: now })
}

/** 定稿：写 finalized_at，并顺带补最后一片内容。 */
export function finalizeChatMessage(
  db: Db,
  id: ChatMessageId,
  patch: UpdateMessagePatch = {},
): ChatMessage | undefined {
  const row = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as
    | MessageRow
    | undefined
  if (row === undefined) return undefined
  const now = new Date().toISOString()
  const content = patch.content ?? row.content
  const detail = patch.clearDetail === true ? null : (patch.detail ?? row.detail)
  const status = patch.status ?? row.status
  const kind = patch.kind ?? row.kind
  db.prepare(
    'UPDATE chat_messages SET content = ?, detail = ?, status = ?, kind = ?, finalized_at = COALESCE(finalized_at, ?), updated_at = ? WHERE id = ?',
  ).run(content, detail, status, kind, now, now, id)
  db.prepare('UPDATE chat_threads SET updated_at = ? WHERE id = ?').run(now, row.thread_id)
  return toMessage({
    ...row,
    content,
    detail,
    status,
    kind,
    finalized_at: row.finalized_at ?? now,
    updated_at: now,
  })
}

export interface MessagePage {
  limit?: number
  /** 只取 seq 严格小于该值的消息（加载更早）。 */
  beforeSeq?: number
  /** 只取 created_at 不晚于该时间的消息（兼容旧前端按时间戳翻页）。 */
  before?: string
}

/** 按时间正序返回（内部按 seq 倒序取再反转）。 */
export function listChatMessages(
  db: Db,
  threadId: ChatThreadId,
  page: number | MessagePage = {},
): ChatMessage[] {
  const limit = typeof page === 'number' ? page : (page.limit ?? 100)
  const beforeSeq = typeof page === 'number' ? undefined : page.beforeSeq
  const before = typeof page === 'number' ? undefined : page.before
  const rows = (
    beforeSeq !== undefined
      ? db
          .prepare(
            'SELECT * FROM chat_messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
          )
          .all(threadId, beforeSeq, limit)
      : before !== undefined
        ? db
            .prepare(
              'SELECT * FROM chat_messages WHERE thread_id = ? AND created_at <= ? ORDER BY seq DESC LIMIT ?',
            )
            .all(threadId, before, limit)
        : db
            .prepare('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY seq DESC LIMIT ?')
            .all(threadId, limit)
  ) as MessageRow[]
  return rows.reverse().map(toMessage)
}

/**
 * 同一回合内、`seq` 早于游标的消息（升序）。
 *
 * 分页按行截断会把一个回合切成两半：回看时顶部出现「没有提问的回答」。
 * 这里用来把最老那一回合的开头补回来。
 */
export function listChatMessagesInTurnBefore(
  db: Db,
  threadId: ChatThreadId,
  turnSeq: number,
  beforeSeq: number,
  limit = 500,
): ChatMessage[] {
  const rows = db
    .prepare(
      'SELECT * FROM chat_messages WHERE thread_id = ? AND turn_seq = ? AND seq < ? ORDER BY seq ASC LIMIT ?',
    )
    .all(threadId, turnSeq, beforeSeq, limit) as MessageRow[]
  return rows.map(toMessage)
}

/** 是否还有比 `seq` 更早的消息（给「加载更早」判 hasMore）。 */
export function hasChatMessagesBefore(db: Db, threadId: ChatThreadId, seq: number): boolean {
  return (
    db
      .prepare('SELECT 1 AS one FROM chat_messages WHERE thread_id = ? AND seq < ? LIMIT 1')
      .get(threadId, seq) !== undefined
  )
}

/** SSE 增量：seq 严格大于游标，升序。 */
export function listChatMessagesAfter(
  db: Db,
  threadId: ChatThreadId,
  afterSeq: number | undefined,
  limit = 100,
): Array<{ seq: number; message: ChatMessage }> {
  const rows = (
    afterSeq === undefined
      ? db
          .prepare('SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY seq ASC LIMIT ?')
          .all(threadId, limit)
      : db
          .prepare(
            'SELECT * FROM chat_messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
          )
          .all(threadId, afterSeq, limit)
  ) as MessageRow[]
  return rows.map((row) => ({ seq: row.seq, message: toMessage(row) }))
}

/** SSE 原地更新：updated_at 严格大于水位线。 */
export function listChatMessagesUpdatedAfter(
  db: Db,
  threadId: ChatThreadId,
  after: string,
  limit = 100,
): ChatMessage[] {
  const rows = db
    .prepare(
      `SELECT * FROM chat_messages
       WHERE thread_id = ? AND updated_at > ?
       ORDER BY updated_at ASC, seq ASC LIMIT ?`,
    )
    .all(threadId, after, limit) as MessageRow[]
  return rows.map(toMessage)
}

export function maxChatUpdatedAt(db: Db, threadId: ChatThreadId): string | undefined {
  const row = db
    .prepare('SELECT MAX(updated_at) AS value FROM chat_messages WHERE thread_id = ?')
    .get(threadId) as { value: string | null }
  return row.value ?? undefined
}

/**
 * 启动恢复：把遗留的「流中」消息收敛。
 * - 文本/思考：补定稿时间；
 * - 工具：置 error + 定稿（进程被杀，工具不会再回来）。
 * @returns 被收敛的消息数
 */
export function sweepUnfinalizedMessages(db: Db, now = new Date().toISOString()): number {
  const result = db.transaction((): number => {
    const text = db
      .prepare(
        `UPDATE chat_messages SET finalized_at = ?, updated_at = ?
         WHERE finalized_at IS NULL AND kind IN ('text', 'thought', 'notice')`,
      )
      .run(now, now)
    const tool = db
      .prepare(
        `UPDATE chat_messages SET finalized_at = ?, updated_at = ?, status = 'error'
         WHERE finalized_at IS NULL AND kind = 'tool'`,
      )
      .run(now, now)
    return Number(text.changes) + Number(tool.changes)
  })
  return result()
}
