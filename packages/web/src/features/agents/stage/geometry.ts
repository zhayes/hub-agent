/**
 * 调度台（`/agents`）的几何换算。纯函数、不碰 DOM，便于单测。
 *
 * 坐标系：x 向右；「现在」固定在画面 76% 处，左边是过去、右边是未来（空带）。
 * 一格 = 10 分钟 = 一个货位；同一格里落下的任务竖直叠成一摞。
 */

/** 默认回看窗口（分钟）。 */
export const WINDOW_MIN = 40
/** 有长时间未结束的 run 时，窗口最多拉长到这里（仍保证货箱不至于细成一条）。 */
export const MAX_WINDOW_MIN = 120
/** 货位宽度：一格 10 分钟。 */
export const SLOT_MIN = 10
/** 「现在」在画面宽度中的位置。 */
export const NOW_RATIO = 0.76
/** 单个货箱高度（px）。 */
export const CRATE_H = 64
/** 传送带台面厚度（px）。 */
export const SURFACE_H = 15
export const MIN_CRATE_W = 96
export const MAX_CRATE_W = 158

export interface StageSize {
  width: number
  height: number
}

export interface StageMetrics {
  width: number
  height: number
  /** 皮带下方机身（含刻度）的高度。 */
  fasciaH: number
  /** 皮带上沿的 y。 */
  beltTop: number
  /** 货箱落座线（台面之上）。 */
  deckY: number
  /** 每分钟对应的像素。 */
  ppm: number
  /** 「现在」的 x。 */
  nowX: number
  crateW: number
  windowMin: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** ISO 时间 → 纪元分钟（UTC 连续刻度，跨午夜也不会错位）。 */
export function epochMinutes(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? Number.NaN : ms / 60_000
}

/** 纪元分钟 → 本地时钟 `HH:MM`。 */
export function clockLabel(minutes: number): string {
  const date = new Date(Math.round(minutes) * 60_000)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

/** 落位格：按绝对 10 分钟对齐，窗口左右滑动时格子不会跟着漂。 */
export function slotOf(minutes: number): number {
  return Math.floor(minutes / SLOT_MIN) * SLOT_MIN
}

/** 货位锚点：落在格口开头一点点，保证新货运从落料口进入、往左走。 */
export function slotAnchor(minutes: number): number {
  return slotOf(minutes) + 3
}

export function xOf(minutes: number, now: number, nowX: number, ppm: number): number {
  return nowX + (minutes - now) * ppm
}

/**
 * 回看窗口：默认 40 分钟；有更早开始、仍未结束的 run 时按 10 分钟档拉长，
 * 上限 120 分钟——不让一个卡住的任务从看板上消失。
 */
export function windowMinutes(now: number, oldestActiveStart?: number): number {
  if (oldestActiveStart === undefined || !Number.isFinite(oldestActiveStart)) return WINDOW_MIN
  const age = now - oldestActiveStart
  if (!Number.isFinite(age) || age <= WINDOW_MIN) return WINDOW_MIN
  const grown = Math.ceil(age / SLOT_MIN) * SLOT_MIN
  return clamp(grown, WINDOW_MIN, MAX_WINDOW_MIN)
}

export function computeMetrics(size: StageSize, windowMin: number): StageMetrics {
  const width = Math.max(0, size.width)
  const height = Math.max(0, size.height)
  const fasciaH = Math.round(clamp(height * 0.2, 96, 180))
  const beltTop = Math.round(height - fasciaH - 60)
  const deckY = beltTop - SURFACE_H
  const safeWindow = Math.max(WINDOW_MIN, windowMin)
  const ppm = width === 0 ? 0 : (width * NOW_RATIO) / safeWindow
  return {
    width,
    height,
    fasciaH,
    beltTop,
    deckY,
    ppm,
    nowX: Math.round(width * NOW_RATIO),
    crateW: Math.round(clamp(SLOT_MIN * ppm - 10, MIN_CRATE_W, MAX_CRATE_W)),
    windowMin: safeWindow,
  }
}

/** Agent 站位：均匀铺开；只有一个时居中。 */
export function agentSlots(count: number, width: number): number[] {
  if (count <= 0 || width <= 0) return []
  if (count === 1) return [width / 2]
  const pad = Math.max(62, width * 0.085)
  const span = width - pad * 2
  if (span <= 0) return Array.from({ length: count }, () => width / 2)
  return Array.from({ length: count }, (_, index) => pad + (index * span) / (count - 1))
}

/** 货箱在一摞里的横向收窄：每层窄 7px，读起来是「叠起来的行李」。 */
export function layerWidth(crateW: number, index: number): number {
  return Math.max(Math.round(crateW * 0.55), crateW - index * 7)
}
