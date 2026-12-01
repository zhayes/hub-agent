/**
 * A2A `TaskStore` 的 SQLite 实现（对外视图，不是本地真相）。
 *
 * 与旧版一致：按 taskId 覆盖、owner 隔离；新增 `run_id` 指回本机为它创建的 run，
 * 让「对端任务 ↔ 本地 run」可双向查。
 */
import { Task, TaskState } from '@a2a-js/sdk'
import { resolveUserScope, type ServerCallContext, type TaskStore } from '@a2a-js/sdk/server'
import type { Db } from '../storage/db'

interface TaskRow {
  task_json: string
}

export function createSqliteTaskStore(db: Db): TaskStore {
  return {
    async save(task: Task, context: ServerCallContext): Promise<void> {
      const now = new Date().toISOString()
      db.prepare(
        `INSERT INTO a2a_tasks (id, context_id, state, task_json, owner, direction, created_at, updated_at)
         VALUES (@id, @contextId, @state, @taskJson, @owner, 'inbound', @now, @now)
         ON CONFLICT(id) DO UPDATE SET
           context_id = excluded.context_id,
           state      = excluded.state,
           task_json  = excluded.task_json,
           updated_at = excluded.updated_at`,
      ).run({
        id: task.id,
        contextId: task.contextId ?? null,
        state: TaskState[task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED] ?? 'UNSPECIFIED',
        taskJson: JSON.stringify(Task.toJSON(task)),
        owner: resolveUserScope(context),
        now,
      })
    },

    async load(taskId: string, context: ServerCallContext): Promise<Task | undefined> {
      const row = db
        .prepare('SELECT task_json FROM a2a_tasks WHERE id = ? AND owner = ?')
        .get(taskId, resolveUserScope(context)) as TaskRow | undefined
      return row === undefined ? undefined : Task.fromJSON(JSON.parse(row.task_json))
    },

    async list(params, context) {
      const owner = resolveUserScope(context)
      const pageSize = Math.min(Math.max(params.pageSize ?? 50, 1), 100)
      const offset =
        params.pageToken === undefined || params.pageToken === '' ? 0 : Number(params.pageToken)
      const start = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0

      const filters: string[] = ['owner = @owner']
      const values: Record<string, unknown> = { owner }
      if (params.contextId !== undefined && params.contextId !== '') {
        filters.push('context_id = @contextId')
        values['contextId'] = params.contextId
      }
      if (params.status !== undefined && params.status !== TaskState.TASK_STATE_UNSPECIFIED) {
        filters.push('state = @state')
        values['state'] = TaskState[params.status]
      }
      const where = filters.join(' AND ')

      const total = (
        db.prepare(`SELECT COUNT(*) AS n FROM a2a_tasks WHERE ${where}`).get(values) as {
          n: number
        }
      ).n
      const rows = db
        .prepare(
          `SELECT task_json FROM a2a_tasks WHERE ${where}
           ORDER BY updated_at DESC, id ASC LIMIT @limit OFFSET @offset`,
        )
        .all({ ...values, limit: pageSize, offset: start }) as TaskRow[]

      const next = start + rows.length
      return {
        tasks: rows.map((row) => Task.fromJSON(JSON.parse(row.task_json))),
        nextPageToken: next < total ? String(next) : '',
        pageSize,
        totalSize: total,
      }
    },
  }
}

/** 入站任务创建本地 run 后回填（对端 taskId → 本机 runId）。 */
export function setTaskRun(db: Db, taskId: string, runId: string, peerId?: string): void {
  db.prepare('UPDATE a2a_tasks SET run_id = ?, peer_id = COALESCE(?, peer_id) WHERE id = ?').run(
    runId,
    peerId ?? null,
    taskId,
  )
}

export function getTaskRunId(db: Db, taskId: string): string | undefined {
  const row = db.prepare('SELECT run_id FROM a2a_tasks WHERE id = ?').get(taskId) as
    | { run_id: string | null }
    | undefined
  return row?.run_id ?? undefined
}

/**
 * 启动恢复：上一个进程没跑完的入站任务（SUBMITTED/WORKING）收敛为 FAILED，
 * 否则对端会永远看到 WORKING 并一直轮询。`INPUT_REQUIRED` 是可续状态，不动。
 */
export function failInterruptedTasks(db: Db, now: string = new Date().toISOString()): string[] {
  const rows = db
    .prepare(
      "SELECT id FROM a2a_tasks WHERE state IN ('TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING')",
    )
    .all() as Array<{ id: string }>
  if (rows.length === 0) return []

  const update = db.prepare(
    `UPDATE a2a_tasks SET state = 'TASK_STATE_FAILED', task_json = ?, updated_at = ? WHERE id = ?`,
  )
  db.transaction(() => {
    for (const row of rows) {
      update.run(rewriteAsFailedState(db, row.id, now), now, row.id)
    }
  })()
  return rows.map((row) => row.id)
}

function rewriteAsFailedState(db: Db, taskId: string, at: string): string {
  const row = db.prepare('SELECT task_json FROM a2a_tasks WHERE id = ?').get(taskId) as
    | { task_json: string }
    | undefined
  if (row === undefined) return '{}'
  let parsed: unknown
  try {
    parsed = JSON.parse(row.task_json)
  } catch {
    return row.task_json
  }
  if (typeof parsed !== 'object' || parsed === null) return row.task_json
  const record = parsed as Record<string, unknown>
  const status =
    typeof record['status'] === 'object' && record['status'] !== null
      ? (record['status'] as Record<string, unknown>)
      : {}
  const state =
    typeof status['state'] === 'number' ? TaskState.TASK_STATE_FAILED : 'TASK_STATE_FAILED'
  return JSON.stringify({ ...record, status: { ...status, state, timestamp: at } })
}
