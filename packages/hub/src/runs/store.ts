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

/**
 * 本 thread 最近用过的**会话**（同一 `agent_id + session_id` 只留最新一条）。
 *
 * 给 Brain 判断「续用还是新开」用：它需要知道上个会话是谁、什么状态、
 * 上次为什么结束，才能决定要不要把 `sessionId` 传给 `agent_start`。
 */
export function listRecentSessions(db: Db, threadId: string, limit = 5): RunRecord[] {
  const rows = db
    .prepare(
      `SELECT r.* FROM runs r
         JOIN (
           SELECT agent_id, session_id, MAX(step_seq) AS step_seq
             FROM runs
            WHERE thread_id = ? AND session_id IS NOT NULL
            GROUP BY agent_id, session_id
         ) latest
           ON latest.agent_id = r.agent_id
          AND latest.session_id = r.session_id
          AND latest.step_seq = r.step_seq
        ORDER BY r.step_seq DESC
        LIMIT ?`,
    )
    .all(threadId, limit) as Row[]
  return rows.map((row) => toRunRecord(row as never))
}

/** 按 `agent + session` 找最近一次用到它的 run（用于校验续用参数）。 */
export function findRunBySession(
  db: Db,
  agentId: string,
  sessionId: string,
): RunRecord | undefined {
  const row = db
    .prepare(
      'SELECT * FROM runs WHERE agent_id = ? AND session_id = ? ORDER BY step_seq DESC LIMIT 1',
    )
    .get(agentId, sessionId) as Row | undefined
  return row === undefined ? undefined : toRunRecord(row as never)
}
