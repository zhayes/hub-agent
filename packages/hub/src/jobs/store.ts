/** `jobs` 表读写 + claim/release（防双 daemon 同一 job 跑两遍）。 */
import { newId } from '../shared/id'
import type { Db } from '../storage/db'
import {
  ACTIVE_JOB_STATUSES,
  DEFAULT_BUDGET,
  type JobBudget,
  type JobRecord,
  type JobStatus,
  type PlanItem,
} from './types'

interface JobRow {
  id: string
  prompt: string
  project_id: string
  thread_id: string
  plan_json: string | null
  status: string
  blocked_reason: string | null
  budget_json: string
  require_verify: number
  deadline_at: string | null
  notify_json: string | null
  created_at: string
  started_at: string | null
  ended_at: string | null
  last_tick_at: string | null
  tick_owner: string | null
}

function normalizeBudget(value: unknown): JobBudget {
  if (value === null || typeof value !== 'object') return DEFAULT_BUDGET
  const record = value as Record<string, unknown>
  const num = (key: keyof JobBudget, fallback: number): number => {
    const raw = record[key]
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : fallback
  }
  return {
    maxRuns: Math.floor(num('maxRuns', DEFAULT_BUDGET.maxRuns)),
    maxWallClockSec: Math.floor(num('maxWallClockSec', DEFAULT_BUDGET.maxWallClockSec)),
    maxParallel: Math.floor(num('maxParallel', DEFAULT_BUDGET.maxParallel)),
  }
}

function parseBudget(raw: string): JobBudget {
  try {
    return normalizeBudget(JSON.parse(raw))
  } catch {
    return DEFAULT_BUDGET
  }
}

function parsePlan(raw: string | null): PlanItem[] {
  if (raw === null || raw === '') return []
  try {
    const value: unknown = JSON.parse(raw)
    /* 兼容两种形态：直接的数组，或 `{ items: [...] }`。 */
    const list = Array.isArray(value)
      ? value
      : typeof value === 'object' &&
          value !== null &&
          Array.isArray((value as { items?: unknown }).items)
        ? (value as { items: unknown[] }).items
        : []
    return list
      .map((item, index): PlanItem | undefined => {
        if (typeof item === 'string') return { id: `p${index + 1}`, title: item }
        if (typeof item !== 'object' || item === null) return undefined
        const record = item as { id?: unknown; title?: unknown }
        const title = typeof record.title === 'string' ? record.title.trim() : ''
        if (title === '') return undefined
        const id = typeof record.id === 'string' && record.id !== '' ? record.id : `p${index + 1}`
        return { id, title: title.slice(0, 120) }
      })
      .filter((item): item is PlanItem => item !== undefined)
  } catch {
    return []
  }
}

function toRecord(row: JobRow): JobRecord {
  return {
    id: row.id,
    prompt: row.prompt,
    projectId: row.project_id,
    threadId: row.thread_id,
    ...(row.plan_json === null ? {} : { planJson: row.plan_json }),
    plan: parsePlan(row.plan_json),
    status: row.status as JobStatus,
    ...(row.blocked_reason === null ? {} : { blockedReason: row.blocked_reason }),
    budget: parseBudget(row.budget_json),
    requireVerify: row.require_verify === 1,
    ...(row.deadline_at === null ? {} : { deadlineAt: row.deadline_at }),
    ...(row.notify_json === null ? {} : { notifyJson: row.notify_json }),
    createdAt: row.created_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    ...(row.last_tick_at === null ? {} : { lastTickAt: row.last_tick_at }),
    ...(row.tick_owner === null ? {} : { tickOwner: row.tick_owner }),
  }
}

export interface CreateJobInput {
  prompt: string
  projectId: string
  threadId: string
  budget?: Partial<JobBudget>
  requireVerify?: boolean
  deadlineAt?: string
  notify?: unknown
}

export function createJob(db: Db, input: CreateJobInput): JobRecord {
  const now = new Date().toISOString()
  const id = newId()
  const budget: JobBudget = {
    maxRuns: input.budget?.maxRuns ?? DEFAULT_BUDGET.maxRuns,
    maxWallClockSec: input.budget?.maxWallClockSec ?? DEFAULT_BUDGET.maxWallClockSec,
    maxParallel: input.budget?.maxParallel ?? DEFAULT_BUDGET.maxParallel,
  }
  db.prepare(
    `INSERT INTO jobs (id, prompt, project_id, thread_id, plan_json, status, blocked_reason, budget_json, require_verify, deadline_at, notify_json, created_at, started_at, ended_at, last_tick_at, tick_owner)
     VALUES (?, ?, ?, ?, NULL, 'queued', NULL, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
  ).run(
    id,
    input.prompt,
    input.projectId,
    input.threadId,
    JSON.stringify(budget),
    input.requireVerify === false ? 0 : 1,
    input.deadlineAt ?? null,
    input.notify === undefined ? null : JSON.stringify(input.notify),
    now,
  )
  return getJob(db, id) as JobRecord
}

export function getJob(db: Db, id: string): JobRecord | undefined {
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined
  return row === undefined ? undefined : toRecord(row)
}

export interface ListJobsFilter {
  status?: JobStatus | readonly JobStatus[]
  limit?: number
}

export function listJobs(db: Db, filter: ListJobsFilter = {}): JobRecord[] {
  const limit = filter.limit ?? 100
  const statuses =
    filter.status === undefined
      ? undefined
      : Array.isArray(filter.status)
        ? (filter.status as readonly JobStatus[])
        : [filter.status as JobStatus]
  if (statuses === undefined || statuses.length === 0) {
    const rows = db
      .prepare('SELECT * FROM jobs ORDER BY created_at ASC LIMIT ?')
      .all(limit) as JobRow[]
    return rows.map(toRecord)
  }
  const placeholders = statuses.map(() => '?').join(', ')
  const rows = db
    .prepare(`SELECT * FROM jobs WHERE status IN (${placeholders}) ORDER BY created_at ASC LIMIT ?`)
    .all(...statuses, limit) as JobRow[]
  return rows.map(toRecord)
}

export function activeJobs(db: Db, limit = 100): JobRecord[] {
  return listJobs(db, { status: ACTIVE_JOB_STATUSES, limit })
}

export function countRunningJobs(db: Db): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").get() as {
    n: number
  }
  return row.n
}

/** 占位：只有持有者或已过期的 claim 能被抢。 */
export function claimJob(db: Db, id: string, owner: string, now: string, staleMs: number): boolean {
  const staleBefore = new Date(Date.parse(now) - staleMs).toISOString()
  const result = db
    .prepare(
      `UPDATE jobs SET tick_owner = ?, last_tick_at = ?
       WHERE id = ? AND (tick_owner IS NULL OR tick_owner = ? OR last_tick_at IS NULL OR last_tick_at < ?)`,
    )
    .run(owner, now, id, owner, staleBefore)
  return result.changes > 0
}

export function releaseJob(db: Db, id: string, owner: string, now: string): void {
  db.prepare(
    'UPDATE jobs SET tick_owner = NULL, last_tick_at = ? WHERE id = ? AND tick_owner = ?',
  ).run(now, id, owner)
}

export interface UpdateJobPatch {
  status?: JobStatus
  blockedReason?: string | null
  startedAt?: string
  endedAt?: string
  planJson?: string | null
}

export function updateJob(db: Db, id: string, patch: UpdateJobPatch): JobRecord | undefined {
  const current = getJob(db, id)
  if (current === undefined) return undefined
  db.prepare(
    `UPDATE jobs SET status = ?, blocked_reason = ?, started_at = ?, ended_at = ?, plan_json = ? WHERE id = ?`,
  ).run(
    patch.status ?? current.status,
    patch.blockedReason === undefined ? (current.blockedReason ?? null) : patch.blockedReason,
    patch.startedAt ?? current.startedAt ?? null,
    patch.endedAt ?? current.endedAt ?? null,
    patch.planJson === undefined ? (current.planJson ?? null) : patch.planJson,
    id,
  )
  return getJob(db, id)
}

/** 某条会话上「还没结束」的最新 job（按钮/恢复用）。 */
export function latestJobOfThread(db: Db, threadId: string): JobRecord | undefined {
  const row = db
    .prepare(
      `SELECT * FROM jobs
       WHERE thread_id = ? AND status IN ('queued', 'running', 'paused', 'blocked')
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(threadId) as JobRow | undefined
  return row === undefined ? undefined : toRecord(row)
}

/**
 * 这条会话是否还被一个**会继续产出**的 job 推动（queued / running）。
 *
 * 会话 SSE 用它决定「回合写完了要不要留住流」：job 在跑时，agent 的思考 / 工具
 * 是在两次 tick 之间由 run 写进消息表的，流一断就看不到。
 */
export function isJobRunningForThread(db: Db, threadId: string): boolean {
  const job = latestJobOfThread(db, threadId)
  return job !== undefined && ACTIVE_JOB_STATUSES.includes(job.status)
}

/** 写任务清单（`update_plan`）：整份替换，不做增量。 */
export function setJobPlan(db: Db, id: string, items: readonly PlanItem[]): JobRecord | undefined {
  const job = getJob(db, id)
  if (job === undefined) return undefined
  updateJob(db, id, { planJson: JSON.stringify({ items }) })
  return getJob(db, id)
}

/** 加预算（阻塞后「一键加预算」）。 */
export function addJobBudget(db: Db, id: string, delta: Partial<JobBudget>): JobRecord | undefined {
  const job = getJob(db, id)
  if (job === undefined) return undefined
  const next: JobBudget = {
    maxRuns: Math.max(job.budget.maxRuns, (delta.maxRuns ?? 0) + job.budget.maxRuns),
    maxWallClockSec: Math.max(
      job.budget.maxWallClockSec,
      (delta.maxWallClockSec ?? 0) + job.budget.maxWallClockSec,
    ),
    maxParallel: Math.max(job.budget.maxParallel, delta.maxParallel ?? job.budget.maxParallel),
  }
  db.prepare('UPDATE jobs SET budget_json = ? WHERE id = ?').run(JSON.stringify(next), id)
  return getJob(db, id)
}
