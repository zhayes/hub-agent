import { describe, expect, it } from 'vitest'
import { normalizeRunSettings, parseRunSettingsPatch } from '../../src/chat/types'

describe('chat run settings：模型与思考档', () => {
  it('normalize 保留 agents / model / thinkingLevel', () => {
    expect(
      normalizeRunSettings({
        agents: ['dsh'],
        model: { providerId: 'suanli', modelId: 'deepseek-v4.1-flash' },
        thinkingLevel: 'high',
      }),
    ).toEqual({
      agents: ['dsh'],
      model: { providerId: 'suanli', modelId: 'deepseek-v4.1-flash' },
      thinkingLevel: 'high',
    })
  })

  it('patch 只带走传了的字段', () => {
    expect(parseRunSettingsPatch({ model: { providerId: 'p', modelId: 'm' } })).toEqual({
      model: { providerId: 'p', modelId: 'm' },
    })
    expect(parseRunSettingsPatch({ thinkingLevel: 'low' })).toEqual({ thinkingLevel: 'low' })
    expect(parseRunSettingsPatch({})).toEqual({})
  })

  it('null 清空；非法模型/思考档按清空处理', () => {
    expect(parseRunSettingsPatch({ model: null })).toEqual({ model: null })
    expect(parseRunSettingsPatch({ model: { providerId: '', modelId: '' } })).toEqual({ model: null })
    expect(parseRunSettingsPatch({ thinkingLevel: 'bogus' })).toEqual({ thinkingLevel: null })
  })

  it('缺省 agents 时 normalize 回落到空数组', () => {
    expect(normalizeRunSettings({})).toEqual({ agents: [] })
  })
})
