import { createSignal } from 'solid-js'

/**
 * 设置的全局开关（ADR 0033 §2.5）。
 *
 * 设置是**当前页面上的弹框**，不是路由：从侧栏 / 命令面板打开时地址栏不变，
 * 底层页面（对话、任务、Agent 现场）原样留在后面。`/settings` 与 `/settings/:section`
 * 只作为深链别名：打开弹框后 replace 回上一个真实页面（见 routes/SettingsRoute）。
 */
export type SettingsSection = 'general' | 'model' | 'agents' | 'connections'

const [open, setOpen] = createSignal(false)
const [section, setSection] = createSignal<SettingsSection>('general')

/** 深链打开时回到的那一页；只在真实页面上更新，跳过 settings / registry。 */
let previousPath = '/chat'

export const settings = {
  open,
  section,
  setSection,
  /** 在当前页面上打开设置；带分区时同时切换分区。 */
  show: (next?: SettingsSection): void => {
    if (next !== undefined) setSection(next)
    setOpen(true)
  },
  close: (): void => {
    setOpen(false)
  },
  rememberPath: (path: string): void => {
    previousPath = path
  },
  previousPath: (): string => previousPath,
}
