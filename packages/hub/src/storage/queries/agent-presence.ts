import type { Db } from '../db'

/**
 * Agent presence 读模型（PLAN-AGENT-OFFICE §3.1 / §3.2，runs-first 版）。
 *
 * 只读：联 agents × runs（活跃 run），派生出 UI 需要的 presence。
 * **不写库、不改 agents.status**（R5 与「数据诚实」）。
 *
 * 派生规则见 §3.2：disabled > error > degraded > offline > starting/initializing
 * > 无握手记录 → discovered > 有活跃 run → busy > 其余 online。
 */

export const PRESENCE_STATES = [
  'discovered',
  'starting',
  'initializing',
  'online',
  'busy',
  'degraded',
  'offline',
  'error',
  'disabled',
] as const

export type PresenceState = (typeof PRESENCE_STATES)[number]

const ACTIVE_RUN_STATUSES: readonly string[] = ['starting', 'running']

export interface AgentActivityView {
  /** 一次派活（run）。字段名沿用旧契约以便 UI 复用。 */
  executionId: string
  executionStatus: string
  taskId: string
  taskTitle: string
  subtaskId: string
  subtaskTitle: string
  step?: number
  steps?: number
  attempt: number
  startedAt?: string
  waitingOn: 'permission' | 'input' | null
}

export interface AgentApprovalView {
  id: string
  resource: string
  riskLevel: string
  requestedAt: string
}

export interface AgentLastEventView {
  type: string
  at: string
}

export interface AgentPresenceView {
  id: string
  name: string
  /** agents 表的原始 status（不派生、不修改）。 */
  status: string
  presence: PresenceState
  lastSeenAt?: string
  networkMode: string
  allowedWrite: string[]
  allowedDomains: string[]
  capabilities: string[]
  activity?: AgentActivityView
  parallelCount: number
  pendingApprovals: AgentApprovalView[]
  lastEvent?: AgentLastEventView
}

export interface AgentPresenceSnapshot {
  asOf: string
  agents: AgentPresenceView[]
}

export interface DerivePresenceInput {
  status: string
  lastSeenAt?: string
  hasActiveExecution: boolean
}

/** 纯派生：给定 agents.status + 是否握手过 + 是否有活跃 run，得出 presence。 */
export function derivePresence(input: DerivePresenceInput): PresenceState {
  const status = input.status
  if (status === 'disabled') return 'disabled'
  if (status === 'error') return 'error'
  if (status === 'degraded') return 'degraded'
  if (status === 'offline') return 'offline'
  if (status === 'starting') return 'starting'
  if (status === 'initializing') return 'initializing'
  if (input.lastSeenAt === undefined) return 'discovered'
  if (input.hasActiveExecution) return 'busy'
  return 'online'
}

interface AgentRow {
  id: string
  name: string
  status: string
  network_mode: string | null
  allowed_domains: string | null
  allowed_write: string | null
  capabilities: string | null
  created_at: string
  last_seen_at: string | null
}

interface RunRow {
  id: string
  thread_id: string
  agent_id: string
  step_seq: number
  status: string
  started_at: string
}

function parseStringArray(value: string | null): string[] {
  if (value === null) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

export function listAgentPresence(db: Db, now: Date = new Date()): AgentPresenceSnapshot {
  const agentRows = db
    .prepare('SELECT * FROM agents ORDER BY created_at ASC, id ASC')
    .all() as AgentRow[]

  if (agentRows.length === 0) {
    return { asOf: now.toISOString(), agents: [] }
  }

  const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(', ')
  const runRows = db
    .prepare(
      `SELECT id, thread_id, agent_id, step_seq, status, started_at
       FROM runs WHERE status IN (${placeholders})
       ORDER BY started_at DESC`,
    )
    .all(...ACTIVE_RUN_STATUSES) as RunRow[]

  const runsByAgent = new Map<string, RunRow[]>()
  for (const run of runRows) {
    const bucket = runsByAgent.get(run.agent_id)
    if (bucket === undefined) runsByAgent.set(run.agent_id, [run])
    else bucket.push(run)
  }

  const agents = agentRows.map((row): AgentPresenceView => {
    const runs = runsByAgent.get(row.id) ?? []
    const primary = runs[0]
    const lastSeenAt = row.last_seen_at ?? undefined
    const presence = derivePresence({
      status: row.status,
      ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
      hasActiveExecution: runs.length > 0,
    })

    const activity: AgentActivityView | undefined =
      primary === undefined
        ? undefined
        : {
            executionId: primary.id,
            executionStatus: primary.status,
            taskId: primary.thread_id,
            taskTitle: '',
            subtaskId: primary.thread_id,
            subtaskTitle: '',
            step: primary.step_seq,
            attempt: primary.step_seq,
            startedAt: primary.started_at,
            waitingOn: null,
          }

    return {
      id: row.id,
      name: row.name,
      status: row.status,
      presence,
      ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
      networkMode: row.network_mode ?? 'agent-managed',
      allowedWrite: parseStringArray(row.allowed_write),
      allowedDomains: parseStringArray(row.allowed_domains),
      capabilities: parseStringArray(row.capabilities),
      ...(activity === undefined ? {} : { activity }),
      parallelCount: Math.max(0, runs.length - (primary === undefined ? 0 : 1)),
      pendingApprovals: [],
      ...(primary === undefined
        ? {}
        : { lastEvent: { type: `run.${primary.status}`, at: primary.started_at } }),
    }
  })

  return { asOf: now.toISOString(), agents }
}
