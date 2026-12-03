import type { MessageKey } from './i18n'

/**
 * 从工具卡的 `detail` 里判断该显示哪个「会话接续」徽标。
 *
 * 规则只在这里定义一次，折叠头（AgentLane）和展开步骤（StepRow）共用：
 *   - `resume` → 已接续会话
 *   - `load`   → 已接续会话（历史）
 *   - `new` 且调用方请求过续用 → 上下文已重置
 *   - 其它（首次派活 / agent 内部工具行）→ 不显示
 */
export function sessionBadgeKey(detail: unknown): MessageKey | undefined {
  if (typeof detail !== 'object' || detail === null) return undefined
  const record = detail as Record<string, unknown>
  if (record.restored === 'resume') return 'sessionResumed'
  if (record.restored === 'load') return 'sessionResumedHistory'
  if (record.restored === 'new' && record.sessionRequested === true) return 'sessionReset'
  return undefined
}
