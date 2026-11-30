import { useParams } from '@solidjs/router'
import { isSettingsSection, SettingsView } from '../features/settings/SettingsView'

/**
 * `/settings` 与 `/settings/:section` 是**真实页面**（ADR 0039），不再是弹框 + replace 的深链别名。
 *
 * 未知分区回落 general：书签写错也不该变成 404。
 */
export function SettingsRoute() {
  const params = useParams()

  const section = () => (isSettingsSection(params.section) ? params.section : 'general')

  return <SettingsView section={section()} />
}
