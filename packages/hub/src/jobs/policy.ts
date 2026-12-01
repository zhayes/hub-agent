/** 批处理策略：预算、空转闸、验收闸、给 Pi 的 run 摘要。 */
import type { Db } from '../storage/db'
import type { JobRecord } from './types'

interface RunRow {
  id: string
  step_seq: number
  status: string
  error_code: string | null
  changed_files: string | null
  result_text: string | null
  verify_verdict: string | null
  agent_name: string | null
}

export interface JobRunSummary {
  runId: string
  stepSeq: number
  agent: string
  status: string
  errorCode?: string
  changedFiles: string[]
  verifyVerdict?: string
  resultPreview?: string
}

function parseFiles(raw: string | null): string[] {
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

export function listJobRunSummaries(db: Db, jobId: string, limit = 30): JobRunSummary[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.step_seq, r.status, r.error_code, r.changed_files, r.result_text,
              r.verify_verdict, a.name AS agent_name
       FROM runs r LEFT JOIN agents a ON a.id = r.agent_id
       WHERE r.job_id = ?
       ORDER BY r.step_seq ASC LIMIT ?`,
    )
    .all(jobId, limit) as RunRow[]
  return rows.map((row) => ({
    runId: row.id,
    stepSeq: row.step_seq,
    agent: row.agent_name ?? '(unknown)',
    status: row.status,
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    changedFiles: parseFiles(row.changed_files),
    ...(row.verify_verdict === null ? {} : { verifyVerdict: row.verify_verdict }),
    ...(row.result_text === null ? {} : { resultPreview: row.result_text.slice(0, 600) }),
  }))
}

export interface BudgetEvaluation {
  exhausted: boolean
  reason?: 'max_runs' | 'max_wall_clock'
  runCount: number
}

export function evaluateBudget(db: Db, job: JobRecord, now: number = Date.now()): BudgetEvaluation {
  const row = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE job_id = ?').get(job.id) as {
    n: number
  }
  const runCount = row.n
  if (runCount >= job.budget.maxRuns) return { exhausted: true, reason: 'max_runs', runCount }
  if (job.startedAt !== undefined) {
    const started = Date.parse(job.startedAt)
    if (Number.isFinite(started) && now - started >= job.budget.maxWallClockSec * 1000) {
      return { exhausted: true, reason: 'max_wall_clock', runCount }
    }
  }
  return { exhausted: false, runCount }
}

/**
 * 空转闸：最近 N 个 run 都没有改动、且错误码相同（含同为 null 的“无错误”）。
 * 只在 N 个 run 全部终态且都无 diff 时判定，避免误伤刚开始的 job。
 */
export function detectNoProgress(db: Db, jobId: string, threshold = 3): boolean {
  const rows = db
    .prepare(
      `SELECT status, error_code, changed_files FROM runs
       WHERE job_id = ? ORDER BY step_seq DESC LIMIT ?`,
    )
    .all(jobId, threshold) as Array<{
    status: string
    error_code: string | null
    changed_files: string | null
  }>
  if (rows.length < threshold) return false

  const terminal = ['succeeded', 'failed', 'canceled', 'interrupted']
  if (!rows.every((row) => terminal.includes(row.status))) return false
  if (!rows.every((row) => parseFiles(row.changed_files).length === 0)) return false

  const firstError = rows[0]?.error_code ?? null
  return rows.every((row) => (row.error_code ?? null) === firstError)
}

export interface GateResult {
  ok: boolean
  reason?: 'no_run' | 'verify_failed' | 'not_succeeded'
}

/**
 * 完成闸：
 *   1. 最近一个 run 必须已经成功（不采信自述）；
 *   2. `require_verify` 时，若跑过 `verify_run` 且结论是 fail，则拦下。
 */
export function completionGate(db: Db, job: JobRecord): GateResult {
  const latest = db
    .prepare(
      `SELECT status, verify_verdict FROM runs WHERE job_id = ? ORDER BY step_seq DESC LIMIT 1`,
    )
    .get(job.id) as { status: string; verify_verdict: string | null } | undefined
  if (latest === undefined) return { ok: false, reason: 'no_run' }
  if (job.requireVerify && latest.verify_verdict === 'fail') {
    return { ok: false, reason: 'verify_failed' }
  }
  if (latest.status !== 'succeeded') return { ok: false, reason: 'not_succeeded' }
  return { ok: true }
}

/** 给 Pi 的「上一轮进展」摘要（jobs 模式下一轮 stateless，需要它来决定继续/收尾）。 */
export function renderRunSummary(summaries: readonly JobRunSummary[]): string {
  if (summaries.length === 0) return '（还没有任何 run）'
  return summaries
    .map((run) => {
      const files = run.changedFiles.length === 0 ? '无改动' : run.changedFiles.join(', ')
      const error = run.errorCode === undefined ? '' : `，错误 ${run.errorCode}`
      const verify = run.verifyVerdict === undefined ? '' : `，验收 ${run.verifyVerdict}`
      return `#${run.stepSeq} [${run.agent}] ${run.status}${error}${verify}，改动：${files}`
    })
    .join('\n')
}
