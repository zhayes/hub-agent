/** 批处理对象（runs-first）。 */

export type JobStatus = 'queued' | 'running' | 'paused' | 'blocked' | 'done' | 'canceled'

export const ACTIVE_JOB_STATUSES: readonly JobStatus[] = ['queued', 'running']

/** 预算：没有 token 预算，只按 runs / 墙钟 / 并发。 */
export interface JobBudget {
  maxRuns: number
  maxWallClockSec: number
  maxParallel: number
}

/** 任务清单的一项：Pi 声明的人类可读步骤，runtime 不解释、只用于展示与绑定 run。 */
export interface PlanItem {
  id: string
  title: string
}

export interface JobRecord {
  id: string
  prompt: string
  projectId: string
  threadId: string
  /** Pi 私有 todo；runtime 不解析。 */
  planJson?: string
  /** `planJson` 解析后的清单（空数组 = 还没声明计划）。 */
  plan: PlanItem[]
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
