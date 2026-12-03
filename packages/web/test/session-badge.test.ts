import { describe, expect, it } from 'vitest'
import { sessionBadgeKey } from '../src/shared/session-badge'

describe('sessionBadgeKey', () => {
  it('resume / load 分别对应两个文案', () => {
    expect(sessionBadgeKey({ restored: 'resume' })).toBe('sessionResumed')
    expect(sessionBadgeKey({ restored: 'load' })).toBe('sessionResumedHistory')
  })

  it('只有请求过续用、却降级成新会话时才提示「上下文已重置」', () => {
    expect(sessionBadgeKey({ restored: 'new', sessionRequested: true })).toBe('sessionReset')
    expect(sessionBadgeKey({ restored: 'new' })).toBeUndefined()
  })

  it('没有该字段的卡（agent 内部工具行）不显示', () => {
    expect(sessionBadgeKey({ command: 'ls' })).toBeUndefined()
    expect(sessionBadgeKey(undefined)).toBeUndefined()
    expect(sessionBadgeKey(null)).toBeUndefined()
    expect(sessionBadgeKey('not-json-object')).toBeUndefined()
  })
})
