import { createSignal } from 'solid-js'

/**
 * 三栏外壳的折叠状态（UI-SPEC §12.3 / ADR 0033 §2.3）。
 *
 * 折叠是**桌面宽度下的手动能力**，不是窄屏兜底：纸不移动、不加遮罩、不做抽屉。
 * 左栏 264 ↔ 56（图标条），右栏 420 ↔ 0；宽度过渡由容器的 `.hx-collapse` 负责，
 * 栏内内容先淡出（90ms 收起 / 110ms 展开）。
 *
 * 状态放模块级 signal：外壳、侧栏、对话页的页头开关都要读它。持久化只记“收起没有”，
 * 不记宽度——右栏宽度仍归 `inspector` 管（ADR 0032 §2 的拖拽保留）。
 */
const LEFT_KEY = 'hubagent.shell.leftCollapsed'
const RIGHT_KEY = 'hubagent.shell.rightCollapsed'

export const SIDEBAR_WIDTH = 264
export const RAIL_WIDTH = 56

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true'
  } catch {
    return false
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // 隐私模式：记不住折叠状态而已。
  }
}

const [leftCollapsed, setLeftCollapsed] = createSignal(readFlag(LEFT_KEY))
const [rightCollapsed, setRightCollapsed] = createSignal(readFlag(RIGHT_KEY))
const [instant, setInstant] = createSignal(false)

/**
 * 键盘触发不加过渡（§6：键盘动作不加动画 / §12.3）：给外壳挂一帧 `data-instant`，
 * 让这次宽度变化直接落到终点，再撤掉标记给鼠标触发留回 200ms。
 */
function applyInstant(apply: () => void): void {
  if (typeof window === 'undefined') {
    apply()
    return
  }
  setInstant(true)
  apply()
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => setInstant(false))
  })
}

export const shell = {
  leftCollapsed,
  rightCollapsed,
  /** 挂到外壳上：为真时所有 transition 关闭。 */
  instant,
  setLeftCollapsed: (value: boolean): void => {
    setLeftCollapsed(value)
    writeFlag(LEFT_KEY, value)
  },
  setRightCollapsed: (value: boolean): void => {
    setRightCollapsed(value)
    writeFlag(RIGHT_KEY, value)
  },
  toggleLeft: (fromKeyboard = false): void => {
    const apply = (): void => shell.setLeftCollapsed(!leftCollapsed())
    if (fromKeyboard) applyInstant(apply)
    else apply()
  },
  toggleRight: (fromKeyboard = false): void => {
    const apply = (): void => shell.setRightCollapsed(!rightCollapsed())
    if (fromKeyboard) applyInstant(apply)
    else apply()
  },
}
