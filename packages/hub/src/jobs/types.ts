/** 批处理对象（runs-first）。 */

export type JobStatus = 'queued' | 'running' | 'paused' | 'blocked' | 'done' | 'canceled'

export const ACTIVE_JOB_STATUSES: readonly JobStatus[] = ['queued', 'running']

/** 预算：没有 token 预算，只按 runs / 墙钟 / 并发。 */
export interface JobBudget {
  maxRuns: number
  maxWallClockSec: number
  maxParallel: number
}

export interface JobRecord {
  id: string
  prompt: string
  projectId: string
  threadId: string
  /** Pi 私有 todo；runtime 不解析。 */
  planJson?: string
  status: JobStatus
  blockedReason?: string
  budget: JobBudget
  requireVerify: boolean
  deadlineAt?: string
  notifyJson?: string
  createdAt: string
  startedAt?: string
  endedAt?: string
  lastTickAt?: string
  tickOwner?: string
}

export const DEFAULT_BUDGET: JobBudget = {
  maxRuns: 30,
  maxWallClockSec: 8 * 3600,
  maxParallel: 5,
}

/** 软阈值：80% 只通知不打断。 */
export const SOFT_THRESHOLD = 0.8
