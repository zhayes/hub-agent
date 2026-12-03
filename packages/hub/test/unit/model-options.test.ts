import { describe, expect, it } from 'vitest'
import { parseModelOptions } from '../../src/tools/model-options'

describe('parseModelOptions', () => {
  it('解析扁平 select：按 provider 分组，value 原样保留', () => {
    const catalog = parseModelOptions([
      {
        id: 'model',
        type: 'select',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'DeepSeek Flash' },
          { value: '["suanli","deepseek-v4-pro"]', name: 'Suanli Pro' },
          { value: '["suanli","deepseek-v4-flash"]', name: 'Suanli Flash' },
        ],
      },
      {
        id: 'reasoning_effort',
        type: 'select',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ])

    expect(catalog.providers.map((provider) => provider.id)).toEqual([
      'deepseek-official',
      'suanli',
    ])
    const suanli = catalog.providers.find((provider) => provider.id === 'suanli')
    expect(suanli?.models.map((model) => model.model)).toEqual([
      'deepseek-v4-pro',
      'deepseek-v4-flash',
    ])
    expect(suanli?.models[0]?.value).toBe('["suanli","deepseek-v4-pro"]')
    expect(catalog.efforts.map((effort) => effort.value)).toEqual(['low', 'high'])
  })

  it('解析分组 select（options 里再嵌 options）', () => {
    const catalog = parseModelOptions([
      {
        id: 'model',
        type: 'select',
        options: [
          {
            name: 'Suanli',
            options: [{ value: '["suanli","deepseek-v4-flash"]', name: 'Flash' }],
          },
        ],
      },
    ])
    expect(catalog.providers).toHaveLength(1)
    expect(catalog.providers[0]?.models[0]?.model).toBe('deepseek-v4-flash')
  })

  it('支持 provider/model 形式的 value 与 effort 档位', () => {
    const catalog = parseModelOptions([
      {
        id: 'model',
        type: 'select',
        options: [
          { value: 'anthropic/claude-sonnet-5-5', name: 'Anthropic / Claude Sonnet' },
          { value: 'openrouter/anthropic/claude', name: 'OpenRouter / Claude' },
        ],
      },
      {
        id: 'effort',
        type: 'select',
        options: [{ value: 'high', name: 'High' }],
      },
    ])

    expect(catalog.providers.map((provider) => provider.id)).toEqual(['anthropic', 'openrouter'])
    expect(catalog.providers[0]?.models[0]).toMatchObject({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      value: 'anthropic/claude-sonnet-5-5',
    })
    /* model 部分允许再含 `/`。 */
    expect(catalog.providers[1]?.models[0]?.model).toBe('anthropic/claude')
    expect(catalog.efforts.map((effort) => effort.value)).toEqual(['high'])
  })

  it('非法/空输入返回空目录', () => {
    expect(parseModelOptions(undefined)).toEqual({ providers: [], efforts: [] })
    expect(parseModelOptions([])).toEqual({ providers: [], efforts: [] })
    expect(parseModelOptions([{ id: 'model', type: 'select', options: [{ value: 'x' }] }])).toEqual(
      {
        providers: [],
        efforts: [],
      },
    )
  })
})
