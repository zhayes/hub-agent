import { type AgentRecord, listAgents } from '../agent/registry'
import type { Db } from '../storage/db'

/**
 * 会话级 Agent 范围：`allowedAgents` 为空表示不限（与会话 run settings 同一口径）。
 */
export function scopedAgents(db: Db, allowed: string[]): AgentRecord[] {
  /* 远端 peer 的占位行（status='remote'）不是本地可派活的 agent。 */
  const all = listAgents(db).filter((agent) => agent.status !== 'remote')
  if (allowed.length === 0) return all
  return all.filter((agent) => allowed.includes(agent.name))
}

/** 在范围内按名解析；未指定时取第一个（多 agent 时不猜）。 */
export function resolveScopedAgent(
  db: Db,
  name: string | undefined,
  allowed: string[],
): AgentRecord | undefined {
  const scoped = scopedAgents(db, allowed)
  if (name === undefined) return scoped[0]
  return scoped.find((agent) => agent.name === name)
}
