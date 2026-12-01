/** `runs` 的只读查询。写一律走 ledger。 */
import type { Db } from '../storage/db'
import { toRunRecord } from './ledger'
import type { RunRecord } from './types'

interface Row {
  [key: string]: unknown
}

export function getRun(db: Db, runId: string): RunRecord | undefined {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Row | undefined
  return row === undefined ? undefined : toRunRecord(row as never)
}

export function listRunsByThread(db: Db, threadId: string, limit = 50): RunRecord[] {
  const rows = db
    .prepare('SELECT * FROM runs WHERE thread_id = ? ORDER BY step_seq ASC LIMIT ?')
    .all(threadId, limit) as Row[]
  return rows.map((row) => toRunRecord(row as never))
}

export function listRunsByJob(db: Db, jobId: string): RunRecord[] {
  const rows = db
    .prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY step_seq ASC')
    .all(jobId) as Row[]
  return rows.map((row) => toRunRecord(row as never))
}

export function countRunsByJob(db: Db, jobId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE job_id = ?').get(jobId) as {
    n: number
  }
  return row.n
}

export function lastRunOfThread(db: Db, threadId: string): RunRecord | undefined {
  const row = db
    .prepare('SELECT * FROM runs WHERE thread_id = ? ORDER BY step_seq DESC LIMIT 1')
    .get(threadId) as Row | undefined
  return row === undefined ? undefined : toRunRecord(row as never)
}
