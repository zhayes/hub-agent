import type { Locale, Translator } from '../shared/i18n'

/**
 * 右栏：一次运行的完整报告。
 *
 * runs-first 下任务详情页已删除；运行的证据/过程在会话的工具卡里，
 * 完整过程由 `GET /api/v1/runs/:id/transcript` 提供。右栏先留空，
 * 等 Step 5 再接到 run 视图上（避免在这里再造一套任务详情）。
 */
export function InspectorPanel(_props: { locale: Locale; t: Translator }) {
  return null
}
