import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createModelCatalog } from '../../src/brain/pi/model-catalog'
import { HubError } from '../../src/shared/errors'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-model-catalog-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function okFetch(entries: unknown[]) {
  return async (): Promise<{
    ok: boolean
    status: number
    json: () => Promise<unknown>
  }> => ({
    ok: true,
    status: 200,
    json: async () => ({ data: entries }),
  })
}

describe('model catalog', () => {
  it('推荐区是 12 个 Pi 内置 + Suanli，且不带默认模型字段', async () => {
    const catalog = createModelCatalog(tempDir(), { env: {} })
    const view = await catalog.list()
    expect(view.error).toBeUndefined()
    expect(view.recommended.map((item) => item.id)).toEqual([
      'deepseek',
      'openrouter',
      'anthropic',
      'openai',
      'google',
      'groq',
      'mistral',
      'xai',
      'moonshotai',
      'zai',
      'minimax',
      'together',
      'suanli',
    ])
    const deepseek = view.recommended.find((item) => item.id === 'deepseek')
    expect(deepseek?.modelCount).toBe(2)
    expect(deepseek?.source).toBe('pi-builtin')
    expect(Object.keys(deepseek ?? {})).not.toContain('defaultModelId')
    const suanli = view.recommended.find((item) => item.id === 'suanli')
    expect(suanli?.source).toBe('curated-custom')
    expect(suanli?.modelCount).toBe(3)
    expect(view.more.length).toBeGreaterThan(0)
  })

  it('内置 provider 的完整模型列表与视觉标记来自 Pi 目录', async () => {
    const catalog = createModelCatalog(tempDir(), { env: {} })
    const result = await catalog.listModels('deepseek')
    expect(result.source).toBe('pi-catalog')
    expect(result.total).toBe(2)
    const flash = result.models.find((model) => model.id === 'deepseek-flash')
    const pro = result.models.find((model) => model.id === 'deepseek-v4-pro')
    expect(flash?.supportsVision).toBe(true)
    expect(pro?.supportsVision).toBe(false)
  })

  it('大目录支持服务端搜索与分页', async () => {
    const catalog = createModelCatalog(tempDir(), { env: {} })
    const first = await catalog.listModels('openrouter', {
      q: 'claude',
      offset: 0,
      limit: 5,
    })
    expect(first.total).toBeGreaterThan(5)
    expect(first.models).toHaveLength(5)
    expect(
      first.models.every((model) => `${model.id} ${model.name}`.toLowerCase().includes('claude')),
    ).toBe(true)

    const second = await catalog.listModels('openrouter', {
      q: 'claude',
      offset: 5,
      limit: 5,
    })
    expect(second.total).toBe(first.total)
    expect(second.models[0]?.id).not.toBe(first.models[0]?.id)
  })

  it('Suanli 未配置 key 时回退到 3 个静态模型', async () => {
    const catalog = createModelCatalog(tempDir(), { env: {} })
    const result = await catalog.listModels('suanli')
    expect(result.source).toBe('curated')
    expect(result.total).toBe(3)
    expect(result.models.map((model) => model.id)).toEqual([
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-1017',
      'deepseek-v4-pro',
    ])
    expect(result.error).toContain('SUANLI_API_KEY')
  })

  it('Suanli /models 成功后合并静态元数据', async () => {
    const catalog = createModelCatalog(tempDir(), {
      env: {},
      fetchImpl: okFetch([
        { id: 'deepseek-v4.1-flash' },
        {
          id: 'extra-model',
          name: 'Extra Model',
          context_length: 64000,
          max_output_tokens: 8192,
          capabilities: { vision: true },
        },
      ]),
    })
    const result = await catalog.preview('suanli', { apiKey: 'sk-test' })
    expect(result.source).toBe('provider-api')
    expect(result.total).toBe(2)
    const known = result.models.find((model) => model.id === 'deepseek-v4.1-flash')
    expect(known?.contextWindow).toBe(1_000_000)
    expect(known?.maxTokens).toBe(393_000)
    const extra = result.models.find((model) => model.id === 'extra-model')
    expect(extra?.name).toBe('Extra Model')
    expect(extra?.contextWindow).toBe(64000)
    expect(extra?.maxTokens).toBe(8192)
    expect(extra?.supportsVision).toBe(true)
  })

  it('Suanli /models 失败时回退静态模型并带错误', async () => {
    const catalog = createModelCatalog(tempDir(), {
      env: {},
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        json: async () => ({}),
      }),
    })
    const result = await catalog.preview('suanli', { apiKey: 'bad-key' })
    expect(result.source).toBe('curated')
    expect(result.total).toBe(3)
    expect(result.error).toContain('HTTP 401')
  })

  it('Suanli 配置了 $SUANLI_API_KEY 时按环境变量判断 configured', async () => {
    const dir = tempDir()
    writeFileSync(
      join(dir, 'models.json'),
      JSON.stringify({
        providers: {
          suanli: {
            baseUrl: 'https://api.suanli.com/v1',
            api: 'openai-completions',
            apiKey: '$SUANLI_API_KEY',
            models: [{ id: 'deepseek-v4.1-flash' }],
          },
        },
      }),
      'utf8',
    )

    const withoutEnv = await createModelCatalog(dir, { env: {} }).list()
    const suanliWithout = withoutEnv.recommended.find((item) => item.id === 'suanli')
    expect(suanliWithout?.configured).toBe(false)
    expect(suanliWithout?.envPresent).toBe(false)

    const withEnv = await createModelCatalog(dir, {
      env: { SUANLI_API_KEY: 'sk-test' },
    }).list()
    const suanliWith = withEnv.recommended.find((item) => item.id === 'suanli')
    expect(suanliWith?.configured).toBe(true)
    expect(suanliWith?.configuredSource).toBe('environment')
    expect(suanliWith?.envPresent).toBe(true)
  })

  it('读取目录不创建 auth.json / models-store.json', async () => {
    const dir = tempDir()
    await createModelCatalog(dir, { env: {} }).list()
    expect(existsSync(join(dir, 'auth.json'))).toBe(false)
    expect(existsSync(join(dir, 'models-store.json'))).toBe(false)
  })

  it('snapshot 提供内置目录校验与精选默认值', async () => {
    const catalog = createModelCatalog(tempDir(), { env: {} })
    const builtin = await catalog.snapshot('deepseek')
    expect(builtin?.kind('deepseek')).toBe('builtin')
    expect(builtin?.hasModel('deepseek', 'deepseek-flash')).toBe(true)
    expect(builtin?.hasModel('deepseek', 'not-in-catalog')).toBe(false)

    const suanli = await catalog.snapshot('suanli')
    expect(suanli?.kind('suanli')).toBe('curated-custom')
    expect(suanli?.defaults('suanli')).toEqual({
      baseUrl: 'https://api.suanli.com/v1',
      api: 'openai-completions',
    })

    const suanliWithEnv = createModelCatalog(tempDir(), {
      env: { SUANLI_API_KEY: 'sk-test' },
    })
    expect((await suanliWithEnv.snapshot('suanli'))?.defaults('suanli')).toEqual({
      baseUrl: 'https://api.suanli.com/v1',
      api: 'openai-completions',
      apiKey: '$SUANLI_API_KEY',
    })

    const custom = await catalog.snapshot('local-proxy')
    expect(custom?.kind('local-proxy')).toBe('custom')

    const moreBuiltin = await catalog.snapshot('cerebras')
    expect(moreBuiltin?.kind('cerebras')).toBe('builtin')
    expect(moreBuiltin?.hasModel('cerebras', 'gpt-oss-120b')).toBe(true)
  })

  it('未知 provider 返回 NOT_FOUND', async () => {
    const catalog = createModelCatalog(tempDir(), { env: {} })
    await expect(catalog.listModels('nope')).rejects.toBeInstanceOf(HubError)
  })
})
