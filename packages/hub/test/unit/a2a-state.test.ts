import { describe, expect, it } from 'vitest'
import {
  isWireInterrupted,
  isWireTerminal,
  runStatusToWire,
  wireStateOf,
  wireToRunOutcome,
} from '../../src/a2a/state'

describe('A2A wire 状态映射', () => {
  it('认数值与 SDK 名字两种写法', () => {
    expect(wireStateOf(2)).toBe('working')
    expect(wireStateOf(4)).toBe('completed')
    expect(wireStateOf('TASK_STATE_INPUT_REQUIRED')).toBe('input-required')
    expect(wireStateOf('working')).toBe('working')
    expect(wireStateOf(999)).toBe('unknown')
    expect(wireStateOf(undefined)).toBe('unknown')
  })

  it('终态与可续状态分开', () => {
    expect(isWireTerminal('completed')).toBe(true)
    expect(isWireTerminal('failed')).toBe(true)
    expect(isWireTerminal('input-required')).toBe(false)
    expect(isWireInterrupted('input-required')).toBe(true)
    expect(isWireInterrupted('auth-required')).toBe(true)
    expect(isWireInterrupted('working')).toBe(false)
  })

  it('input-required 不是失败：本地保持 running 并标记 needsHuman', () => {
    expect(wireToRunOutcome('input-required')).toEqual({ status: null, needsHuman: true })
    expect(wireToRunOutcome('completed')).toEqual({ status: 'succeeded', needsHuman: false })
    expect(wireToRunOutcome('failed')).toEqual({ status: 'failed', needsHuman: false })
    expect(wireToRunOutcome('rejected')).toEqual({ status: 'failed', needsHuman: false })
    expect(wireToRunOutcome('canceled')).toEqual({ status: 'canceled', needsHuman: false })
    expect(wireToRunOutcome('working')).toEqual({ status: null, needsHuman: false })
  })

  it('入站：本地 run 结果 → 对外状态', () => {
    expect(runStatusToWire('succeeded')).toBe('completed')
    expect(runStatusToWire('failed')).toBe('failed')
    expect(runStatusToWire('canceled')).toBe('canceled')
    expect(runStatusToWire('interrupted')).toBe('canceled')
    expect(runStatusToWire('running')).toBe('working')
    expect(runStatusToWire('running', { needsHuman: true })).toBe('input-required')
  })
})
