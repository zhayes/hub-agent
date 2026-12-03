import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  deleteProvider,
  listProviders,
  type ModelCatalogQuery,
  parseModelPatch,
  readModelConfig,
  writeModelConfig,
} from '../../src/brain/model-config/model-config'
import { HubError } from '../../src/shared/errors'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'hubagent-model-'))
}

const catalog: ModelCatalogQuery = {
  kind: (id) => (id === 'deepseek' ? 'builtin' : id === 'suanli' ? 'curated-custom' : 'custom'),
  hasModel: (id, modelId) =>
    id === 'deepseek' && (modelId === 'deepseek-flash' || modelId === 'deepseek-v4-pro'),
  defaults: (id) =>
    id === 'suanli'
      ? {
          baseUrl: 'https://api.suanli.com/v1',
          api: 'openai-completions',
          apiKey: '$SUANLI_API_KEY',
        }
      : undefined,
}

function providerJson(dir: string, providerId: string): Record<string, unknown> {
  const models = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8')) as {
    providers?: Record<string, Record<string, unknown>>
  }
  return models.providers?.[providerId] ?? {}
}

const basePatch = {
  providerId: 'local-proxy',
  modelId: 'qwen2.5-coder:7b',
  baseUrl: 'http://127.0.0.1:11434/v1',
  api: 'openai-completions',
  apiKey: 'sk-test-1234abcd',
  contextWindow: 128000,
  maxTokens: 16384,
  thinkingLevel: 'low',
} as const

describe('readModelConfig', () => {
  it('没有配置文件时返回空视图，不抛错', () => {
    const view = readModelConfig(tempDir())
    expect(view.apiKeySet).toBe(false)
    expect(view.apiKeyKind).toBe('none')
    expect(view.providerId).toBeUndefined()
    expect(view.modelId).toBeUndefined()
  })

  it('永不回传明文 key，只给后 4 位', () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    const view = readModelConfig(dir)
    expect(view.apiKeySet).toBe(true)
    expect(view.apiKeyKind).toBe('literal')
    expect(view.apiKeyHint).toBe('…abcd')
    expect(JSON.stringify(view)).not.toContain('sk-test-1234abcd')
  })

  it('$ENV / !command 形态标记来源，且不给 key 提示', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'p1', modelId: 'm1', apiKey: '$OPENAI_API_KEY' })
    expect(readModelConfig(dir).apiKeyKind).toBe('env')

    writeModelConfig(dir, { providerId: 'p1', modelId: 'm1', apiKey: '!op read op://x/key' })
    const command = readModelConfig(dir)
    expect(command.apiKeyKind).toBe('command')
    expect(command.apiKeyHint).toBeUndefined()
  })
})

describe('writeModelConfig', () => {
  it('写入后能读回全部字段', () => {
    const dir = tempDir()
    const view = writeModelConfig(dir, basePatch)
    expect(view.providerId).toBe('local-proxy')
    expect(view.modelId).toBe('qwen2.5-coder:7b')
    expect(view.baseUrl).toBe('http://127.0.0.1:11434/v1')
    expect(view.api).toBe('openai-completions')
    expect(view.contextWindow).toBe(128000)
    expect(view.maxTokens).toBe(16384)
    expect(view.thinkingLevel).toBe('low')
  })

  it('省略 apiKey 时保留旧 key', () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    const view = writeModelConfig(dir, {
      providerId: 'local-proxy',
      modelId: 'qwen2.5-coder:7b',
      baseUrl: 'https://proxy.example.com/v1',
    })
    expect(view.apiKeyHint).toBe('…abcd')
    expect(view.baseUrl).toBe('https://proxy.example.com/v1')
  })

  it("apiKey 传 '' 表示删除，回落到无 key", () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    const view = writeModelConfig(dir, {
      providerId: 'local-proxy',
      modelId: 'qwen2.5-coder:7b',
      apiKey: '',
    })
    expect(view.apiKeySet).toBe(false)
    expect(view.apiKeyKind).toBe('none')
  })

  it('保留其他 provider 与 settings 里无关的字段', () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    const modelsPath = join(dir, 'models.json')
    const settingsPath = join(dir, 'settings.json')

    // 模拟 Pi 自己写进去的另一份配置
    const models = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
      providers: Record<string, unknown>
    }
    models.providers.anthropic = { baseUrl: 'https://proxy.example.com' }
    writeFileSync(modelsPath, JSON.stringify(models), 'utf8')
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    settings.theme = 'dark'
    writeFileSync(settingsPath, JSON.stringify(settings), 'utf8')

    writeModelConfig(dir, { providerId: 'local-proxy', modelId: 'qwen2.5-coder:7b' })

    const nextModels = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
      providers: Record<string, unknown>
    }
    expect(nextModels.providers.anthropic).toBeDefined()
    const nextSettings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(nextSettings.theme).toBe('dark')
  })

  it('contextWindow 传 null 会从模型条目里移除', () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    const view = writeModelConfig(dir, {
      providerId: 'local-proxy',
      modelId: 'qwen2.5-coder:7b',
      contextWindow: null,
    })
    expect(view.contextWindow).toBeUndefined()
  })

  it('thinkingLevel 传 null 会移除默认值', () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    const view = writeModelConfig(dir, {
      providerId: 'local-proxy',
      modelId: 'qwen2.5-coder:7b',
      thinkingLevel: null,
    })
    expect(view.thinkingLevel).toBeUndefined()
  })

  it('两个文件都以 0600 落盘', () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    for (const name of ['models.json', 'settings.json']) {
      const mode = statSync(join(dir, name)).mode & 0o777
      expect(mode).toBe(0o600)
    }
  })

  it('拒绝非法 providerId / baseUrl / modelId', () => {
    const dir = tempDir()
    expect(() => writeModelConfig(dir, { providerId: 'Bad Id', modelId: 'm1' })).toThrow(HubError)
    expect(() => writeModelConfig(dir, { providerId: 'ok', modelId: 'has space' })).toThrow(
      HubError,
    )
    expect(() =>
      writeModelConfig(dir, { providerId: 'ok', modelId: 'm1', baseUrl: 'ftp://example.com' }),
    ).toThrow(HubError)
    expect(() =>
      writeModelConfig(dir, { providerId: 'ok', modelId: 'm1', baseUrl: 'not a url' }),
    ).toThrow(HubError)
  })

  it('损坏的 models.json 报错而不是被覆盖', () => {
    const dir = tempDir()
    writeModelConfig(dir, basePatch)
    const modelsPath = join(dir, 'models.json')
    writeFileSync(modelsPath, '{ "providers": ', 'utf8')
    expect(() =>
      writeModelConfig(dir, { providerId: 'local-proxy', modelId: 'qwen2.5-coder:7b' }),
    ).toThrow(HubError)
    // 没有被我们的写入覆盖掉：仍然是那段坏内容
    expect(readFileSync(modelsPath, 'utf8')).toBe('{ "providers": ')
  })
})

describe('内置 provider 写入与迁移', () => {
  it('内置 provider 只写 apiKey，参数进 modelOverrides', () => {
    const dir = tempDir()
    const view = writeModelConfig(
      dir,
      {
        providerId: 'deepseek',
        modelId: 'deepseek-flash',
        providerName: 'Should Ignore',
        api: 'should-ignore',
        apiKey: 'sk-test-1234abcd',
        contextWindow: 200000,
        maxTokens: 32768,
        supportsVision: true,
      },
      catalog,
    )
    const provider = providerJson(dir, 'deepseek')
    expect(provider.apiKey).toBe('sk-test-1234abcd')
    expect(provider.models).toBeUndefined()
    expect(provider.name).toBeUndefined()
    expect(provider.api).toBeUndefined()
    expect(provider.modelOverrides).toEqual({
      'deepseek-flash': { contextWindow: 200000, maxTokens: 32768, input: ['text', 'image'] },
    })
    expect(view.contextWindow).toBe(200000)
    expect(view.maxTokens).toBe(32768)
    expect(view.supportsVision).toBe(true)

    const list = listProviders(dir)
    expect(list[0]?.supportsVision).toBe(true)
    expect(list[0]?.contextWindow).toBe(200000)
    expect(list[0]?.maxTokens).toBe(32768)
  })

  it('影子 models 条目迁到 modelOverrides，重复写入幂等', () => {
    const dir = tempDir()
    writeFileSync(
      join(dir, 'models.json'),
      JSON.stringify({
        providers: {
          deepseek: {
            apiKey: 'sk-test-1234abcd',
            models: [{ id: 'deepseek-flash', contextWindow: 111111, maxTokens: 2222 }],
          },
        },
      }),
      'utf8',
    )

    writeModelConfig(dir, { providerId: 'deepseek', modelId: 'deepseek-flash' }, catalog)
    expect(providerJson(dir, 'deepseek').models).toBeUndefined()
    expect(providerJson(dir, 'deepseek').modelOverrides).toEqual({
      'deepseek-flash': { contextWindow: 111111, maxTokens: 2222 },
    })

    writeModelConfig(dir, { providerId: 'deepseek', modelId: 'deepseek-flash' }, catalog)
    expect(providerJson(dir, 'deepseek').modelOverrides).toEqual({
      'deepseek-flash': { contextWindow: 111111, maxTokens: 2222 },
    })
  })

  it('显式自定义 models 条目不被迁移', () => {
    const dir = tempDir()
    writeFileSync(
      join(dir, 'models.json'),
      JSON.stringify({
        providers: {
          deepseek: {
            apiKey: 'sk-test-1234abcd',
            models: [
              {
                id: 'deepseek-flash',
                api: 'openai-completions',
                baseUrl: 'https://proxy.example.com/v1',
                contextWindow: 111111,
              },
            ],
          },
        },
      }),
      'utf8',
    )

    writeModelConfig(
      dir,
      { providerId: 'deepseek', modelId: 'deepseek-flash', contextWindow: 222222 },
      catalog,
    )
    const provider = providerJson(dir, 'deepseek')
    expect(provider.modelOverrides).toBeUndefined()
    const entries = provider.models as Array<Record<string, unknown>>
    expect(entries[0]?.api).toBe('openai-completions')
    expect(entries[0]?.contextWindow).toBe(222222)
  })

  it('自定义 provider 的 supportsVision 写到模型 input', () => {
    const dir = tempDir()
    writeModelConfig(dir, {
      providerId: 'myproxy',
      modelId: 'vision-model',
      baseUrl: 'https://example.com/v1',
      api: 'openai-completions',
      apiKey: 'sk-test',
      supportsVision: true,
    })
    const provider = providerJson(dir, 'myproxy')
    const entries = provider.models as Array<Record<string, unknown>>
    expect(entries[0]?.input).toEqual(['text', 'image'])

    writeModelConfig(dir, {
      providerId: 'myproxy',
      modelId: 'vision-model',
      supportsVision: false,
    })
    const updated = providerJson(dir, 'myproxy').models as Array<Record<string, unknown>>
    expect(updated[0]?.input).toEqual(['text'])
  })

  it('精选自定义 provider 从目录默认值补齐 baseUrl / api', () => {
    const dir = tempDir()
    const view = writeModelConfig(
      dir,
      {
        providerId: 'suanli',
        modelId: 'deepseek-v4.1-flash',
        supportsVision: false,
      },
      catalog,
    )
    const provider = providerJson(dir, 'suanli')
    expect(provider['baseUrl']).toBe('https://api.suanli.com/v1')
    expect(provider['api']).toBe('openai-completions')
    expect(provider['apiKey']).toBe('$SUANLI_API_KEY')
    expect(view.apiKeyKind).toBe('env')
    const entries = provider.models as Array<Record<string, unknown>>
    expect(entries[0]?.input).toEqual(['text'])
  })

  it('内置 provider 的未知模型直接拒绝', () => {
    const dir = tempDir()
    expect(() =>
      writeModelConfig(dir, { providerId: 'deepseek', modelId: 'not-in-catalog' }, catalog),
    ).toThrow(HubError)
  })

  it('只在没有当前模型或 makeDefault=true 时切换当前模型', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'alpha', modelId: 'm-a' })
    writeModelConfig(dir, { providerId: 'beta', modelId: 'm-b' })
    expect(readModelConfig(dir).providerId).toBe('alpha')

    writeModelConfig(dir, { providerId: 'beta', modelId: 'm-b', makeDefault: true })
    expect(readModelConfig(dir).providerId).toBe('beta')

    const fresh = tempDir()
    writeModelConfig(fresh, { providerId: 'alpha', modelId: 'm-a', makeDefault: false })
    expect(readModelConfig(fresh).providerId).toBe('alpha')
  })
})

describe('provider 列表与删除', () => {
  it('默认 provider 排最前，并带 key 状态与模型', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'zzz', modelId: 'm-z', apiKey: 'sk-zzzzzzzz' })
    writeModelConfig(dir, {
      providerId: 'aaa',
      modelId: 'm-a',
      providerName: 'Alpha',
      contextWindow: 64000,
      makeDefault: true,
    })

    const list = listProviders(dir)
    expect(list.map((item) => item.providerId)).toEqual(['aaa', 'zzz'])
    expect(list[0]?.isDefault).toBe(true)
    expect(list[0]?.name).toBe('Alpha')
    expect(list[0]?.modelId).toBe('m-a')
    expect(list[0]?.contextWindow).toBe(64000)
    expect(list[0]?.apiKeySet).toBe(false)
    expect(list[1]?.apiKeySet).toBe(true)
    expect(list[1]?.apiKeyHint).toBe('…zzzz')
  })

  it('makeDefault=false 不抢默认', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'first', modelId: 'm1' })
    writeModelConfig(dir, { providerId: 'second', modelId: 'm2', makeDefault: false })
    expect(readModelConfig(dir).providerId).toBe('first')
  })

  it('删除当前 provider 时清空当前模型，不自动补选', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'alpha', modelId: 'm-a' })
    writeModelConfig(dir, { providerId: 'beta', modelId: 'm-b' })

    expect(readModelConfig(dir).providerId).toBe('alpha')
    const left = deleteProvider(dir, 'alpha')
    expect(left.map((item) => item.providerId)).toEqual(['beta'])
    expect(left[0]?.isDefault).toBe(false)
    expect(readModelConfig(dir).providerId).toBeUndefined()
  })

  it('删除非当前 provider 不影响当前模型', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'alpha', modelId: 'm-a' })
    writeModelConfig(dir, { providerId: 'beta', modelId: 'm-b' })

    deleteProvider(dir, 'beta')
    expect(readModelConfig(dir).providerId).toBe('alpha')
    expect(readModelConfig(dir).modelId).toBe('m-a')
  })

  it('删光则清掉默认值，且不影响其他 settings 字段', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'only', modelId: 'm1' })
    const settingsPath = join(dir, 'settings.json')
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    settings.theme = 'dark'
    writeFileSync(settingsPath, JSON.stringify(settings), 'utf8')

    expect(deleteProvider(dir, 'only')).toEqual([])
    expect(readModelConfig(dir).providerId).toBeUndefined()
    const next = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(next.defaultProvider).toBeUndefined()
    expect(next.defaultModel).toBeUndefined()
    expect(next.theme).toBe('dark')
  })

  it('删除不存在的 provider 报 NOT_FOUND', () => {
    const dir = tempDir()
    writeModelConfig(dir, { providerId: 'alpha', modelId: 'm-a' })
    expect(() => deleteProvider(dir, 'nope')).toThrow(HubError)
    try {
      deleteProvider(dir, 'nope')
    } catch (error) {
      expect((error as HubError).code).toBe('NOT_FOUND')
    }
  })
})

describe('parseModelPatch', () => {
  it('收窄合法请求体', () => {
    expect(parseModelPatch({ providerId: 'p', modelId: 'm', contextWindow: 1000 })).toEqual({
      providerId: 'p',
      modelId: 'm',
      contextWindow: 1000,
    })
  })

  it('拒绝非对象与缺失字段', () => {
    expect(() => parseModelPatch(null)).toThrow(HubError)
    expect(() => parseModelPatch([])).toThrow(HubError)
    expect(() => parseModelPatch({ providerId: 'p' })).toThrow(HubError)
    expect(() => parseModelPatch({ providerId: 'p', modelId: 'm', contextWindow: 1.5 })).toThrow(
      HubError,
    )
  })

  it('允许 null 表示清除可选字段', () => {
    expect(
      parseModelPatch({ providerId: 'p', modelId: 'm', maxTokens: null, thinkingLevel: null }),
    ).toEqual({ providerId: 'p', modelId: 'm', maxTokens: null, thinkingLevel: null })
  })

  it('接受 supportsVision，拒绝非布尔值', () => {
    expect(parseModelPatch({ providerId: 'p', modelId: 'm', supportsVision: true })).toEqual({
      providerId: 'p',
      modelId: 'm',
      supportsVision: true,
    })
    expect(() => parseModelPatch({ providerId: 'p', modelId: 'm', supportsVision: 'yes' })).toThrow(
      HubError,
    )
  })
})
