import type { Db } from '../db'

/**
 * Agent 活动读模型（调度台）。
 *
 * 只读：联 agents × runs × chat_threads，给出「谁在做什么、做到哪一步、做了多久」
 * 需要的全部字段。**不写库、不改 agents.status**（R5 与「数据诚实」）。
 *
 * 与旧 presence 读模型的区别：不再伪造 `taskTitle: ''` / `pendingApprovals: []` /
 * `subtaskId = thread_id`，只返回库里真有的东西；标题取 run 的 label（派活首行），
 * 没有就回退会话标题，再没有就由前端显示短 id。
 */

/** 仍在进行的 run 状态；这些 run 无论多旧都要返回（否则长时间任务会从看板上消失）。 */
const ACTIVE_RUN_STATUSES: readonly string[] = ['starting', 'running']

/** 终态 run 的回溯窗口：只给最近两小时的已完成/失败，避免全表扫描。 */
const HISTORY_MINUTES = 120

const RUN_LIMIT = 200

export interface ActivityAgentView {
  id: string
  name: string
  /** agents 表的原始 status（不派生、不修改）。 */
  status: string
}

export interface ActivityRunView {
  id: string
  agentId: string
  agentName: string
  threadId: string
  /** 会话标题；会话被删时缺省。 */
  threadTitle?: string
  /** starting / running / succeeded / failed / canceled / interrupted */
  status: string
  /** 派活 prompt 的首行；缺省表示这次 run 没写标题。 */
  label?: string
  startedAt: string
  endedAt?: string
}

export interface AgentActivitySnapshot {
  asOf: string
  agents: ActivityAgentView[]
  runs: ActivityRunView[]
}

interface AgentRow {
  id: string
  name: string
  status: string
}

interface RunRow {
  id: string
  agent_id: string
  agent_name: string
  thread_id: string
  thread_title: string | null
  status: string
  label: string | null
  started_at: string
  ended_at: string | null
}

function optional(value: string | null): string | undefined {
  return value === null || value.trim() === '' ? undefined : value
}

export function listAgentActivity(db: Db, now: Date = new Date()): AgentActivitySnapshot {
  const agents = db
    .prepare('SELECT id, name, status FROM agents ORDER BY created_at ASC, id ASC')
    .all() as AgentRow[]

  const since = new Date(now.getTime() - HISTORY_MINUTES * 60_000).toISOString()
  const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT r.id, r.agent_id, a.name AS agent_name, r.thread_id, t.title AS thread_title,
              r.status, r.label, r.started_at, r.ended_at
       FROM runs r
       JOIN agents a ON a.id = r.agent_id
       LEFT JOIN chat_threads t ON t.id = r.thread_id
       WHERE r.status IN (${placeholders}) OR r.started_at >= ?
       ORDER BY r.started_at DESC
       LIMIT ?`,
    )
    .all(...ACTIVE_RUN_STATUSES, since, RUN_LIMIT) as RunRow[]

  const runs = rows.map((row): ActivityRunView => {
    const threadTitle = optional(row.thread_title)
    const label = optional(row.label)
    const endedAt = optional(row.ended_at)
    return {
      id: row.id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      threadId: row.thread_id,
      ...(threadTitle === undefined ? {} : { threadTitle }),
      status: row.status,
      ...(label === undefined ? {} : { label }),
      startedAt: row.started_at,
      ...(endedAt === undefined ? {} : { endedAt }),
    }
  })

  return { asOf: now.toISOString(), agents, runs }
}
