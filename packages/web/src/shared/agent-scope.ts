import type { AgentRow } from './api'

/**
 * 「可派给」列表的可见范围。
 *
 * 只列在线 agent：连接失败 / 未接入的派了也跑不起来。
 * 但已勾选的必须保留——否则它掉线后会从列表里消失，没法单独取消。
 */
export function visibleDispatchAgents(
  agents: readonly AgentRow[],
  selected: readonly string[],
): readonly AgentRow[] {
  const chosen = new Set(selected)
  return agents.filter((agent) => agent.status === 'online' || chosen.has(agent.name))
}
