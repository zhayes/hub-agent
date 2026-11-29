import { useNavigate, useParams } from '@solidjs/router'
import { createEffect } from 'solid-js'
import { type SettingsSection, settings } from '../app/settings'

/**
 * `/settings` 与 `/settings/:section` 是**深链别名**，不是设置页面（ADR 0033 §2.5）。
 *
 * 设置是当前页面上的全局弹框：这里只打开弹框，再 replace 回上一个真实页面，
 * 于是打开设置不会把底层页面换掉，也不会因为重挂载而闪。
 * 从侧栏 / 命令面板进入时不经过路由（见 app/settings.ts）。
 */
export function SettingsRoute() {
  const params = useParams()
  const navigate = useNavigate()

  const section = (): SettingsSection => {
    const value = params.section
    return value === 'model' || value === 'agents' || value === 'connections' ? value : 'general'
  }

  createEffect(
    () => section(),
    (value) => {
      settings.show(value)
      navigate(settings.previousPath(), { replace: true })
    },
  )

  return null
}
