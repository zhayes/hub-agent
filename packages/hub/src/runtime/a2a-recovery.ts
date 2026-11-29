import { TaskState } from '@a2a-js/sdk'
import type { Db } from '../storage/db'

/**
 * 入站任务启动恢复（PLAN-A2A-CONNECTIONS §4.9）。
 *
 * `a2a_tasks` 里停在 `SUBMITTED` / `WORKING` 的行，只可能来自“上一个进程没跑完就没了”。
 * 进程重启后没有任何调用栈能继续它们，对端会看到永久 `WORKING` 并一直轮询，
 * 所以在监听面启动前把它们收敛成 `FAILED`，消息说明原因。
 *
 * `INPUT_REQUIRED` 不在此列：它是可续状态，对端可能正在问人。
 */

const INTERRUPTED_STATES = new Set(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'])

export interface FailInterruptedOptions {
  now?: Date
}

export interface FailInterruptedReport {
  failed: string[]
}

export function failInterruptedA2aTasks(
  db: Db,
  options: FailInterruptedOptions = {},
): FailInterruptedReport {
  const at = (options.now ?? new Date()).toISOString()
  const rows = db
    .prepare('SELECT id, state, task_json FROM a2a_tasks WHERE state IN (?, ?)')
    .all('TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING') as Array<{
    id: string
    state: string
    task_json: string
  }>

  const failed: string[] = []
  if (rows.length === 0) return { failed }

  const update = db.prepare(
    'UPDATE a2a_tasks SET state = ?, task_json = ?, updated_at = ? WHERE id = ?',
  )

  db.transaction(() => {
    for (const row of rows) {
      if (!INTERRUPTED_STATES.has(row.state)) continue
      update.run('TASK_STATE_FAILED', rewriteAsFailed(row.task_json, at), at, row.id)
      failed.push(row.id)
    }
  })()

  return { failed }
}

/**
 * 把存储的 Task JSON 的 status.state 改成 FAILED。
 *
 * `Task.toJSON` 存下来的枚举字段是**名字**（protobufjs 的默认行为），但也有历史/外部
 * 写入可能是数字，两种都处理；其余字段原样保留，避免破坏 SDK 反序列化。
 */
function rewriteAsFailed(taskJson: string, at: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(taskJson)
  } catch {
    return taskJson
  }
  if (typeof parsed !== 'object' || parsed === null) return taskJson
  const record = parsed as Record<string, unknown>
  const status =
    typeof record['status'] === 'object' && record['status'] !== null
      ? (record['status'] as Record<string, unknown>)
      : {}
  const state =
    typeof status['state'] === 'number' ? TaskState.TASK_STATE_FAILED : 'TASK_STATE_FAILED'
  return JSON.stringify({
    ...record,
    status: { ...status, state, timestamp: at },
  })
}
