import type { AttentionItem } from '../../shared/attention'
import type { Translator } from '../../shared/i18n'

export interface RunDockProps {
  approvals: AttentionItem[]
  open: boolean
  onToggle: () => void
  onApprove: (approvalId: string) => void
  onReject: (approvalId: string) => void
  t: Translator
}

/**
 * 输入框上方的决策体。
 *
 * runs-first 下没有 approval 实体：需要人介入走 `ask_user` 工具，问题会作为
 * 一条 `ask_user` 消息出现在正文里，不再需要独立的 dock。保留组件签名以免
 * 调用方大改，渲染为空。
 */
export function RunDock(_props: RunDockProps) {
  return null
}
