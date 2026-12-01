import { describe, expect, it } from 'vitest'
import {
  agentSlots,
  clockLabel,
  computeMetrics,
  epochMinutes,
  layerWidth,
  MAX_CRATE_W,
  MAX_WINDOW_MIN,
  MIN_CRATE_W,
  NOW_RATIO,
  SLOT_MIN,
  slotAnchor,
  slotOf,
  WINDOW_MIN,
  windowMinutes,
  xOf,
} from '../src/features/agents/stage/geometry'

describe('epochMinutes / clockLabel', () => {
  it('ISO 转纪元分钟，非法输入是 NaN', () => {
    expect(epochMinutes('1970-01-01T00:00:00.000Z')).toBe(0)
    expect(epochMinutes('1970-01-01T00:10:00.000Z')).toBe(10)
    expect(Number.isNaN(epochMinutes('not-a-date'))).toBe(true)
  })

  it('纪元分钟按本地时区回显 HH:MM', () => {
    const minutes = epochMinutes('2026-12-01T12:28:00.000Z')
    const date = new Date(Date.parse('2026-12-01T12:28:00.000Z'))
    const expected = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    expect(clockLabel(minutes)).toBe(expected)
  })
})

describe('货位', () => {
  it('按绝对 10 分钟对齐，跨窗口滑动不漂', () => {
    expect(slotOf(1234)).toBe(1230)
    expect(slotOf(1239.9)).toBe(1230)
    expect(slotOf(1240)).toBe(1240)
  })

  it('锚点落在格口开头，保证新货运从落料口进入', () => {
    expect(slotAnchor(1234)).toBe(1233)
    expect(slotAnchor(1240)).toBe(1243)
  })

  it('x 由「现在」的像素位置和 ppm 推出', () => {
    /* 比现在早 10 分钟 → 现在左边 10 × ppm */
    expect(xOf(90, 100, 800, 20)).toBe(600)
    expect(xOf(110, 100, 800, 20)).toBe(1000)
  })
})

describe('windowMinutes', () => {
  it('没有活跃 run 时用默认窗口', () => {
    expect(windowMinutes(1000)).toBe(WINDOW_MIN)
  })

  it('有更早开始的 run 时按 10 分钟档拉长，上限 120', () => {
    expect(windowMinutes(1000, 1000 - 45)).toBe(50)
    expect(windowMinutes(1000, 1000 - 41)).toBe(50)
    expect(windowMinutes(1000, 1000 - 300)).toBe(MAX_WINDOW_MIN)
    expect(windowMinutes(1000, 1000 - 20)).toBe(WINDOW_MIN)
  })
})

describe('computeMetrics', () => {
  it('「现在」固定在 76%，货箱宽度被夹在上下限之间', () => {
    const metrics = computeMetrics({ width: 1000, height: 700 }, WINDOW_MIN)
    expect(metrics.nowX).toBe(Math.round(1000 * NOW_RATIO))
    expect(metrics.ppm).toBeGreaterThan(0)
    expect(metrics.crateW).toBeGreaterThanOrEqual(MIN_CRATE_W)
    expect(metrics.crateW).toBeLessThanOrEqual(MAX_CRATE_W)
  })

  it('机身高度随窗口高度变化但夹在 96–180', () => {
    expect(computeMetrics({ width: 800, height: 200 }, WINDOW_MIN).fasciaH).toBe(96)
    expect(computeMetrics({ width: 800, height: 2000 }, WINDOW_MIN).fasciaH).toBe(180)
  })

  it('尺寸为 0 时不除零', () => {
    const metrics = computeMetrics({ width: 0, height: 0 }, WINDOW_MIN)
    expect(metrics.ppm).toBe(0)
    expect(metrics.windowMin).toBe(WINDOW_MIN)
  })

  it('窗口越长方块越窄，但不会细过下限', () => {
    const short = computeMetrics({ width: 1000, height: 700 }, WINDOW_MIN)
    const long = computeMetrics({ width: 1000, height: 700 }, MAX_WINDOW_MIN)
    expect(long.crateW).toBeLessThanOrEqual(short.crateW)
    expect(long.crateW).toBeGreaterThanOrEqual(MIN_CRATE_W)
  })
})

describe('agentSlots / layerWidth', () => {
  it('一个 Agent 居中，多个均匀铺开且等距', () => {
    expect(agentSlots(1, 1000)).toEqual([500])
    const slots = agentSlots(5, 1000)
    expect(slots).toHaveLength(5)
    expect(slots[0]).toBeLessThan(slots[4] ?? Number.POSITIVE_INFINITY)
    const gaps = slots.slice(1).map((value, index) => value - (slots[index] ?? 0))
    for (const gap of gaps) expect(gap).toBeCloseTo(gaps[0] ?? 0, 5)
  })

  it('没有 Agent 或宽度为 0 时返回空', () => {
    expect(agentSlots(0, 1000)).toEqual([])
    expect(agentSlots(3, 0)).toEqual([])
  })

  it('一摞往上每层窄 7px，但不会窄过 55%', () => {
    expect(layerWidth(158, 0)).toBe(158)
    expect(layerWidth(158, 2)).toBe(144)
    expect(layerWidth(158, 30)).toBe(Math.round(158 * 0.55))
  })
})

describe('常量', () => {
  it('一格 10 分钟，默认窗口 4 格', () => {
    expect(SLOT_MIN).toBe(10)
    expect(WINDOW_MIN).toBe(40)
  })
})
