/**
 * Agent 标识类型。
 *
 * 原 `domain/ids.ts` 的品牌类型随任务域一起删除；这里保留最小定义，
 * 让注册表/探测层不必知道领域模型。
 */
export type AgentId = string

export function asAgentId(value: string): AgentId {
  return value
}
