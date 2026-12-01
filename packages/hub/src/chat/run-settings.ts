import type { ChatRunSettings } from '../../domain/chat'
import type { AgentRecord } from '../agent/registry'

/**
 * 会话级运行设置 → 运行时参数。
 *
 * 只剩扇出范围（ADR 0038）：验收命令已从会话契约删除。
 * 执行完成由 Agent 自己收尾（`stopReason === 'end_turn'`）与证据决定；
 * 显式要求检查的调用方（CLI `--verify-command`、A2A 请求方自带 checks）
 * 走各自路径，不经过这里。
 */

/**
 * 扇出范围：设置里选了哪些 Agent，Brain 就只在这些 Agent 里派单。
 * 空 = 不限制（全部已注册 Agent）。
 */
export function scopeAgents(
  agents: readonly AgentRecord[],
  settings: ChatRunSettings,
): AgentRecord[] {
  if (settings.agents.length === 0) return [...agents]
  const allowed = new Set(settings.agents)
  return agents.filter((agent) => allowed.has(agent.name))
}
