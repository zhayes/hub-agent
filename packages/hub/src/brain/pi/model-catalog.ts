import { join } from 'node:path'
import { HubError } from '../../shared/errors'
import {
  listProviders,
  type ModelCatalogQuery,
  readProviderApiKey,
} from '../model-config/model-config'

/**
 * 只读的模型目录投影。
 *
 * 数据源分两类：
 * - Pi 内置 provider：`ModelRuntime.getModels()`；
 * - Hub 精选自定义 provider（Suanli）：OpenAI 兼容的 `GET {baseUrl}/models`，
 *   失败时回退到静态兜底。不预设默认模型，选择权交给用户。
 *
 * 这个模块是 `brain/pi/**` 内唯一需要 import Pi 的目录适配器；不要从 HTTP 层
 * 直接 import Pi SDK。
 */

export interface CatalogModel {
  id: string
  name: string
  supportsVision: boolean
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  /** 支持的思考档（按 off→max 排序）；缺省表示未知。 */
  thinkingLevels?: string[]
}

export type ConfiguredSource = 'models_json_key' | 'environment' | 'stored' | 'runtime' | 'command'

export type ModelSource = 'pi-catalog' | 'provider-api' | 'curated' | 'models-json'

export interface CatalogProvider {
  id: string
  name: string
  baseUrl?: string
  envVar?: string
  envPresent?: boolean
  source: 'pi-builtin' | 'curated-custom'
  configured: boolean
  configuredSource?: ConfiguredSource
  modelCount: number
  modelSource: ModelSource
  requiresExtraConfig: boolean
}

export interface CatalogProviderSummary {
  id: string
  name: string
  configured: boolean
  modelCount: number
  requiresExtraConfig: boolean
}

export interface ModelCatalogView {
  recommended: CatalogProvider[]
  more: CatalogProviderSummary[]
  error?: string
}

export interface ProviderModelsOptions {
  q?: string
  offset?: number
  limit?: number
  refresh?: boolean
}

export interface ProviderModelsPreviewInput extends ProviderModelsOptions {
  apiKey?: string
  baseUrl?: string
  api?: string
}

export interface ProviderModelsResult {
  providerId: string
  total: number
  source: ModelSource
  fetchedAt?: string
  error?: string
  models: CatalogModel[]
}

/** composer 选择器用：已配置的 provider 及其全部模型。 */
export interface AvailableProvider {
  id: string
  name: string
  models: CatalogModel[]
}

export interface ModelCatalog {
  list(): Promise<ModelCatalogView>
  listModels(providerId: string, options?: ProviderModelsOptions): Promise<ProviderModelsResult>
  preview(providerId: string, input?: ProviderModelsPreviewInput): Promise<ProviderModelsResult>
  /** 已配置 provider 及其全部模型（不拉网络）。 */
  available(): Promise<AvailableProvider[]>
  snapshot(providerId: string): Promise<ModelCatalogQuery | undefined>
  invalidate(): void
}

/* ---------- Pi SDK 的最小结构类型（动态 import，避免启动即加载 SDK） ---------- */

interface PiModel {
  id: string
  name?: string
  input?: readonly string[]
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  thinkingLevelMap?: Record<string, string | null>
}

interface PiProvider {
  id: string
  name: string
  baseUrl?: string
  getModels(): readonly PiModel[]
}

interface PiRuntime {
  getProviders(): readonly PiProvider[]
  getProvider(id: string): PiProvider | undefined
  getProviderAuthStatus(id: string): { configured: boolean; source?: string }
}

interface PiSdk {
  ModelRuntime: {
    create(options: {
      modelsPath: string
      authPath: string
      allowModelNetwork: boolean
      credentials?: CredentialStoreLike
      modelsStore?: ModelsStoreLike
    }): Promise<PiRuntime>
  }
}

interface CredentialLike {
  type: 'api_key' | 'oauth'
  [key: string]: unknown
}

interface CredentialStoreLike {
  read(providerId: string): Promise<CredentialLike | undefined>
  list(): Promise<readonly { providerId: string; type: CredentialLike['type'] }[]>
  modify(
    providerId: string,
    fn: (current: CredentialLike | undefined) => Promise<CredentialLike | undefined>,
  ): Promise<CredentialLike | undefined>
  delete(providerId: string): Promise<void>
}

interface ModelsStoreLike {
  read(providerId: string): Promise<unknown | undefined>
  write(providerId: string, entry: unknown): Promise<void>
  delete(providerId: string): Promise<void>
}

interface FetchResponseLike {
  ok: boolean
  status: number
  json(): Promise<unknown>
}

type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<FetchResponseLike>

interface CuratedProvider {
  id: string
  name: string
  envVar?: string
  source: 'pi-builtin' | 'curated-custom'
  requiresExtraConfig: boolean
  baseUrl?: string
  api?: string
  fallbackModels?: readonly CatalogModel[]
}

interface RawModelEntry {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  supportsVision?: boolean
}

interface CachedModels {
  models: CatalogModel[]
  source: ModelSource
  fetchedAt?: string
  error?: string
}

const SUANLI_FALLBACK: readonly CatalogModel[] = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    supportsVision: false,
    contextWindow: 1_000_000,
    maxTokens: 393_000,
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high'],
  },
  {
    id: 'deepseek-v4.1-flash-1017',
    name: 'DeepSeek V4.1 Flash 1017',
    supportsVision: false,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high'],
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro (0813)',
    supportsVision: false,
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high'],
  },
]

/**
 * 推荐区顺序：12 个 Pi 内置 + Suanli（精选自定义）。
 * 这里只定义 provider 元数据，不定义“默认模型”。
 */
const RECOMMENDED: readonly CuratedProvider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    envVar: 'DEEPSEEK_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    envVar: 'OPENROUTER_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    envVar: 'OPENAI_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'google',
    name: 'Google',
    envVar: 'GEMINI_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'groq',
    name: 'Groq',
    envVar: 'GROQ_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'mistral',
    name: 'Mistral',
    envVar: 'MISTRAL_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'xai',
    name: 'xAI',
    envVar: 'XAI_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'moonshotai',
    name: 'Moonshot AI',
    envVar: 'MOONSHOT_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'zai',
    name: 'Z.AI',
    envVar: 'ZAI_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    envVar: 'MINIMAX_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'together',
    name: 'Together',
    envVar: 'TOGETHER_API_KEY',
    source: 'pi-builtin',
    requiresExtraConfig: false,
  },
  {
    id: 'suanli',
    name: 'Suanli AI（算力网）',
    envVar: 'SUANLI_API_KEY',
    source: 'curated-custom',
    requiresExtraConfig: false,
    baseUrl: 'https://api.suanli.com/v1',
    api: 'openai-completions',
    fallbackModels: SUANLI_FALLBACK,
  },
]

const EXTRA_CONFIG_PROVIDERS = new Set([
  'amazon-bedrock',
  'azure',
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai',
  'google-vertex',
])

/** Pi 1.6.0 内置 provider；新增/删除时随 Pi 升级同步，目录契约测试会兜底。 */
const PI_BUILTIN_IDS = new Set([
  'amazon-bedrock',
  'ant-ling',
  'anthropic',
  'azure',
  'baseten',
  'cerebras',
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai',
  'deepseek',
  'fireworks',
  'github-copilot',
  'google',
  'google-vertex',
  'groq',
  'huggingface',
  'kimi-coding',
  'meta',
  'minimax',
  'minimax-cn',
  'mistral',
  'moonshotai',
  'moonshotai-cn',
  'nvidia',
  'openai',
  'openai-codex',
  'opencode',
  'opencode-go',
  'openrouter',
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'qwen-token-plan-individual',
  'qwen-token-plan-individual-cn',
  'radius',
  'together',
  'typesafe',
  'vercel-ai-gateway',
  'xai',
  'xiaomi',
  'xiaomi-token-plan-ams',
  'xiaomi-token-plan-cn',
  'xiaomi-token-plan-sgp',
  'zai',
  'zai-coding-cn',
])

const FETCH_TIMEOUT_MS = 10_000
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

export interface ModelCatalogDeps {
  fetchImpl?: FetchLike
  env?: NodeJS.ProcessEnv
  now?: () => string
}

export function createModelCatalog(agentDir: string, deps: ModelCatalogDeps = {}): ModelCatalog {
  const env = deps.env ?? process.env
  const fetchImpl = deps.fetchImpl ?? defaultFetch()
  const now = deps.now ?? (() => new Date().toISOString())

  let runtimePromise: Promise<PiRuntime> | undefined
  const providerCache = new Map<string, CachedModels>()

  const getRuntime = (): Promise<PiRuntime> => {
    if (runtimePromise === undefined) {
      const created = import('@earendil-works/pi-coding-agent').then((sdk) =>
        (sdk as unknown as PiSdk).ModelRuntime.create({
          modelsPath: join(agentDir, 'models.json'),
          authPath: join(agentDir, 'auth.json'),
          allowModelNetwork: false,
          credentials: inMemoryCredentials(),
          modelsStore: inMemoryModelsStore(),
        }),
      )
      created.catch(() => {
        if (runtimePromise === created) runtimePromise = undefined
      })
      runtimePromise = created
    }
    return runtimePromise
  }

  const invalidate = (): void => {
    runtimePromise = undefined
    providerCache.clear()
  }

  const list = async (): Promise<ModelCatalogView> => {
    try {
      const runtime = await getRuntime()
      const recommended = RECOMMENDED.map((definition) =>
        summarize(definition, runtime, agentDir, env, providerCache),
      )
      const recommendedIds = new Set(RECOMMENDED.map((definition) => definition.id))
      const more = runtime
        .getProviders()
        .filter((provider) => !recommendedIds.has(provider.id))
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((provider) => summarizeMore(provider, runtime))
      return { recommended, more }
    } catch (error) {
      return { recommended: [], more: [], error: messageOf(error) }
    }
  }

  const listModels = async (
    providerId: string,
    options: ProviderModelsOptions = {},
  ): Promise<ProviderModelsResult> => {
    const definition = RECOMMENDED.find((item) => item.id === providerId)
    if (definition?.source === 'pi-builtin') {
      const runtime = await getRuntime()
      const provider = runtime.getProvider(definition.id)
      if (provider === undefined) throw notFound(providerId)
      return paginate(providerId, provider.getModels().map(toCatalogModel), 'pi-catalog', options)
    }
    if (definition?.source === 'curated-custom') {
      return listCurated(definition, options)
    }

    const runtime = await getRuntime()
    const provider = runtime.getProvider(providerId)
    if (provider === undefined) throw notFound(providerId)
    return paginate(providerId, provider.getModels().map(toCatalogModel), 'pi-catalog', options)
  }

  const listCurated = async (
    definition: CuratedProvider,
    options: ProviderModelsOptions,
  ): Promise<ProviderModelsResult> => {
    const cached = providerCache.get(definition.id)
    if (options.refresh !== true && cached !== undefined) {
      return paginate(
        definition.id,
        cached.models,
        cached.source,
        options,
        cached.error,
        cached.fetchedAt,
      )
    }

    const fetched = await fetchCurated(definition)
    if (fetched.ok) {
      const fetchedAt = now()
      providerCache.set(definition.id, {
        models: fetched.models,
        source: 'provider-api',
        fetchedAt,
      })
      return paginate(definition.id, fetched.models, 'provider-api', options, undefined, fetchedAt)
    }

    const models = cached?.models ?? definition.fallbackModels ?? []
    const source = cached?.source ?? 'curated'
    const fetchedAt = cached?.fetchedAt
    if (cached === undefined) {
      providerCache.set(definition.id, {
        models: [...models],
        source,
        ...(fetched.error === undefined ? {} : { error: fetched.error }),
      })
    }
    return paginate(definition.id, models, source, options, fetched.error, fetchedAt)
  }

  const fetchCurated = async (
    definition: CuratedProvider,
  ): Promise<{ ok: true; models: CatalogModel[] } | { ok: false; error: string }> => {
    if (definition.baseUrl === undefined) {
      return { ok: false, error: '缺少 baseUrl' }
    }
    const stored = resolveKey(readProviderApiKey(agentDir, definition.id), env)
    if (stored.error !== undefined) return { ok: false, error: stored.error }
    const envKey = definition.envVar === undefined ? undefined : env[definition.envVar]
    const apiKey = stored.key ?? (envKey === undefined || envKey === '' ? undefined : envKey)
    if (apiKey === undefined) {
      return {
        ok: false,
        error: `缺少 ${definition.envVar ?? 'API Key'}，显示兜底模型`,
      }
    }
    return fetchModels(definition.baseUrl, apiKey, definition.fallbackModels ?? [], fetchImpl)
  }

  const preview = async (
    providerId: string,
    input: ProviderModelsPreviewInput = {},
  ): Promise<ProviderModelsResult> => {
    const definition = RECOMMENDED.find((item) => item.id === providerId)
    if (definition?.source === 'pi-builtin') {
      return listModels(providerId, input)
    }

    const baseUrl = input.baseUrl ?? definition?.baseUrl
    if (baseUrl === undefined) {
      throw new HubError('CONFIG_INVALID', '自定义 provider 需要 baseUrl')
    }

    const bodyKey = resolveKey(input.apiKey, env)
    if (bodyKey.error !== undefined) {
      return paginate(providerId, [], 'curated', input, bodyKey.error)
    }

    let apiKey = bodyKey.key
    if (apiKey === undefined && definition !== undefined) {
      const stored = resolveKey(readProviderApiKey(agentDir, definition.id), env)
      if (stored.error !== undefined) {
        return paginate(providerId, [], 'curated', input, stored.error)
      }
      const envKey = definition.envVar === undefined ? undefined : env[definition.envVar]
      apiKey = stored.key ?? (envKey === undefined || envKey === '' ? undefined : envKey)
    }

    if (apiKey === undefined) {
      const fallback = definition?.fallbackModels ?? []
      return paginate(
        providerId,
        fallback,
        'curated',
        input,
        `缺少 ${definition?.envVar ?? 'API Key'}，显示兜底模型`,
      )
    }

    const fetched = await fetchModels(baseUrl, apiKey, definition?.fallbackModels ?? [], fetchImpl)
    if (fetched.ok) {
      return paginate(providerId, fetched.models, 'provider-api', input)
    }
    return paginate(providerId, definition?.fallbackModels ?? [], 'curated', input, fetched.error)
  }

  const available = async (): Promise<AvailableProvider[]> => {
    const runtime = await getRuntime()
    const seen = new Set<string>()
    const result: AvailableProvider[] = []
    for (const provider of runtime.getProviders()) {
      if (seen.has(provider.id)) continue
      seen.add(provider.id)
      if (!runtime.getProviderAuthStatus(provider.id).configured) continue
      result.push({
        id: provider.id,
        name: provider.name,
        models: provider.getModels().map(toCatalogModel),
      })
    }
    return result.sort((a, b) => a.name.localeCompare(b.name))
  }

  const snapshot = async (providerId: string): Promise<ModelCatalogQuery | undefined> => {
    const definition = RECOMMENDED.find((item) => item.id === providerId)
    if (definition?.source === 'curated-custom') {
      return {
        kind: () => 'curated-custom',
        hasModel: () => true,
        defaults: () => {
          const defaults: { baseUrl?: string; api?: string; apiKey?: string } = {}
          if (definition.baseUrl !== undefined) defaults.baseUrl = definition.baseUrl
          if (definition.api !== undefined) defaults.api = definition.api
          if (definition.envVar !== undefined && isEnvPresent(env, definition.envVar)) {
            defaults.apiKey = `$${definition.envVar}`
          }
          return defaults
        },
      }
    }
    if (definition?.source !== 'pi-builtin' && !PI_BUILTIN_IDS.has(providerId)) {
      return { kind: () => 'custom', hasModel: () => true, defaults: () => undefined }
    }
    try {
      const runtime = await getRuntime()
      return {
        kind: () => 'builtin',
        hasModel: (_providerId, modelId) =>
          runtime
            .getProvider(providerId)
            ?.getModels()
            .some((model) => model.id === modelId) ?? false,
        defaults: () => undefined,
      }
    } catch {
      return undefined
    }
  }

  return { list, listModels, preview, available, snapshot, invalidate }
}

/* ---------- 目录摘要 ---------- */

function summarize(
  definition: CuratedProvider,
  runtime: PiRuntime,
  agentDir: string,
  env: NodeJS.ProcessEnv,
  cache: Map<string, CachedModels>,
): CatalogProvider {
  const piProvider =
    definition.source === 'pi-builtin' ? runtime.getProvider(definition.id) : undefined
  const cached = cache.get(definition.id)
  const fallback = definition.fallbackModels ?? []
  const modelCount =
    piProvider === undefined
      ? (cached?.models.length ?? fallback.length)
      : piProvider.getModels().length
  const modelSource: ModelSource =
    piProvider === undefined ? (cached?.source ?? 'curated') : 'pi-catalog'

  let configured = false
  let configuredSource: ConfiguredSource | undefined
  if (piProvider !== undefined) {
    const status = runtime.getProviderAuthStatus(definition.id)
    configured = status.configured
    configuredSource = asConfiguredSource(status.source)
  } else {
    const entry = listProviders(agentDir).find((item) => item.providerId === definition.id)
    const raw = readProviderApiKey(agentDir, definition.id)
    if (entry !== undefined) {
      if (raw?.startsWith('!') === true) {
        configured = true
        configuredSource = 'command'
      } else {
        const resolved = resolveKey(raw, env)
        if (resolved.key !== undefined) {
          configured = true
          configuredSource = resolved.source
        }
      }
    }
  }

  const result: CatalogProvider = {
    id: definition.id,
    name: definition.name,
    source: definition.source,
    configured,
    modelCount,
    modelSource,
    requiresExtraConfig: definition.requiresExtraConfig,
  }
  const baseUrl = definition.baseUrl ?? piProvider?.baseUrl
  if (baseUrl !== undefined) result.baseUrl = baseUrl
  if (definition.envVar !== undefined) {
    result.envVar = definition.envVar
    result.envPresent = isEnvPresent(env, definition.envVar)
  }
  if (configuredSource !== undefined) result.configuredSource = configuredSource
  return result
}

function summarizeMore(provider: PiProvider, runtime: PiRuntime): CatalogProviderSummary {
  return {
    id: provider.id,
    name: provider.name,
    configured: runtime.getProviderAuthStatus(provider.id).configured,
    modelCount: provider.getModels().length,
    requiresExtraConfig: EXTRA_CONFIG_PROVIDERS.has(provider.id),
  }
}

/* ---------- 模型拉取 ---------- */

async function fetchModels(
  baseUrl: string,
  apiKey: string,
  fallbackModels: readonly CatalogModel[],
  fetchImpl: FetchLike,
): Promise<{ ok: true; models: CatalogModel[] } | { ok: false; error: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/u, '')}/models`, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      signal: controller.signal,
    })
    if (!response.ok) {
      return { ok: false, error: `获取模型列表失败（HTTP ${response.status}）` }
    }
    const payload: unknown = await response.json()
    const entries = extractModelEntries(payload)
    if (entries.length === 0) return { ok: false, error: 'provider 没有返回模型' }

    const fallbackById = new Map(fallbackModels.map((model) => [model.id, model]))
    const seen = new Set<string>()
    const models: CatalogModel[] = []
    for (const entry of entries) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      const fallback = fallbackById.get(entry.id)
      const model: CatalogModel = {
        id: entry.id,
        name: entry.name ?? fallback?.name ?? entry.id,
        supportsVision: entry.supportsVision ?? fallback?.supportsVision ?? false,
      }
      const contextWindow = entry.contextWindow ?? fallback?.contextWindow
      if (contextWindow !== undefined) model.contextWindow = contextWindow
      const maxTokens = entry.maxTokens ?? fallback?.maxTokens
      if (maxTokens !== undefined) model.maxTokens = maxTokens
      if (fallback?.reasoning !== undefined) model.reasoning = fallback.reasoning
      models.push(model)
    }
    return { ok: true, models }
  } catch (error) {
    const message =
      error instanceof Error && error.name === 'AbortError' ? '获取模型列表超时' : messageOf(error)
    return { ok: false, error: message }
  } finally {
    clearTimeout(timer)
  }
}

function extractModelEntries(payload: unknown): RawModelEntry[] {
  const list = Array.isArray(payload)
    ? payload
    : isObject(payload) && Array.isArray(payload.data)
      ? payload.data
      : isObject(payload) && Array.isArray(payload.models)
        ? payload.models
        : []
  const entries: RawModelEntry[] = []
  for (const item of list) {
    if (typeof item === 'string' && item !== '') {
      entries.push({ id: item })
      continue
    }
    if (!isObject(item) || typeof item.id !== 'string' || item.id === '') continue
    entries.push(parseRawModel(item))
  }
  return entries
}

function parseRawModel(item: Record<string, unknown>): RawModelEntry {
  const entry: RawModelEntry = { id: item.id as string }
  const name = stringValue(item.name) ?? stringValue(item.display_name)
  if (name !== undefined) entry.name = name
  const contextWindow =
    positiveInt(item.context_length) ??
    positiveInt(item.context_window) ??
    positiveInt(item.max_input_tokens)
  if (contextWindow !== undefined) entry.contextWindow = contextWindow
  const maxTokens =
    positiveInt(item.max_output_tokens) ??
    positiveInt(item.max_tokens) ??
    positiveInt(item.max_completion_tokens)
  if (maxTokens !== undefined) entry.maxTokens = maxTokens
  const vision = visionFlag(item)
  if (vision !== undefined) entry.supportsVision = vision
  return entry
}

function visionFlag(item: Record<string, unknown>): boolean | undefined {
  if (Array.isArray(item.input)) {
    return item.input.some((value) => value === 'image')
  }
  if (typeof item.supports_vision === 'boolean') return item.supports_vision
  const capabilities = item.capabilities
  if (isObject(capabilities) && typeof capabilities.vision === 'boolean') {
    return capabilities.vision
  }
  const architecture = item.architecture
  if (isObject(architecture) && Array.isArray(architecture.input_modalities)) {
    return architecture.input_modalities.some((value) => value === 'image')
  }
  return undefined
}

/* ---------- 分页与映射 ---------- */

function paginate(
  providerId: string,
  models: readonly CatalogModel[],
  source: ModelSource,
  options: ProviderModelsOptions,
  error?: string,
  fetchedAt?: string,
): ProviderModelsResult {
  const query = options.q?.trim().toLowerCase() ?? ''
  const filtered =
    query === ''
      ? [...models]
      : models.filter(
          (model) =>
            model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query),
        )
  const offset = Math.max(0, toInt(options.offset, 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, toInt(options.limit, DEFAULT_LIMIT)))
  const result: ProviderModelsResult = {
    providerId,
    total: filtered.length,
    source,
    models: filtered.slice(offset, offset + limit),
  }
  if (fetchedAt !== undefined) result.fetchedAt = fetchedAt
  if (error !== undefined) result.error = error
  return result
}

function toCatalogModel(model: PiModel): CatalogModel {
  const input = model.input ?? []
  const result: CatalogModel = {
    id: model.id,
    name: model.name ?? model.id,
    supportsVision: input.includes('image'),
  }
  if (model.contextWindow !== undefined) result.contextWindow = model.contextWindow
  if (model.maxTokens !== undefined) result.maxTokens = model.maxTokens
  if (model.reasoning !== undefined) result.reasoning = model.reasoning
  const levels = supportedThinkingLevels(model)
  if (levels.length > 0) result.thinkingLevels = levels
  return result
}

const THINKING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * 推导模型支持的思考档（不需要额外依赖）：
 * - 不支持思考 → 仅 `off`；
 * - `off..high` 默认可用（未映射时用 provider 默认值），显式 `null` 则不支持；
 * - `xhigh` / `max` 只有显式映射（非 null）才支持。
 */
function supportedThinkingLevels(model: PiModel): string[] {
  if (model.reasoning !== true) return ['off']
  const map = model.thinkingLevelMap
  const supported: string[] = []
  for (const level of THINKING_ORDER) {
    if (level === 'xhigh' || level === 'max') {
      if (map !== undefined && map[level] !== undefined && map[level] !== null) {
        supported.push(level)
      }
      continue
    }
    if (map !== undefined && map[level] === null) continue
    supported.push(level)
  }
  return supported
}

/* ---------- 凭据解析（只读；不执行 !command） ---------- */

function resolveKey(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
): { key?: string; source?: ConfiguredSource; error?: string } {
  if (raw === undefined || raw === '') return {}
  if (raw.startsWith('!')) {
    return { error: '!command 形式的 key 不在目录服务中执行' }
  }
  if (raw.startsWith('$')) {
    const name = envName(raw)
    if (name === undefined) return { error: '无法解析环境变量形式的 key' }
    const value = env[name]
    if (value === undefined || value === '') return { error: `缺少环境变量 ${name}` }
    return { key: value, source: 'environment' }
  }
  return { key: raw, source: 'models_json_key' }
}

function envName(raw: string): string | undefined {
  const name =
    raw.startsWith('${') && raw.endsWith('}')
      ? raw.slice(2, -1)
      : raw.startsWith('$')
        ? raw.slice(1)
        : ''
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ? name : undefined
}

function isEnvPresent(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]
  return value !== undefined && value !== ''
}

function asConfiguredSource(source: string | undefined): ConfiguredSource | undefined {
  if (
    source === 'models_json_key' ||
    source === 'environment' ||
    source === 'stored' ||
    source === 'runtime' ||
    source === 'command'
  ) {
    return source
  }
  return undefined
}

function defaultFetch(): FetchLike {
  const impl = (globalThis as unknown as { fetch?: FetchLike }).fetch
  if (impl === undefined) {
    throw new HubError('BRAIN_UNAVAILABLE', '当前 Node 运行时没有 fetch')
  }
  return impl
}

function inMemoryCredentials(): CredentialStoreLike {
  const entries = new Map<string, CredentialLike>()
  return {
    async read(providerId) {
      return entries.get(providerId)
    },
    async list() {
      return [...entries].map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      }))
    },
    async modify(providerId, fn) {
      const next = await fn(entries.get(providerId))
      if (next !== undefined) entries.set(providerId, next)
      return next
    },
    async delete(providerId) {
      entries.delete(providerId)
    },
  }
}

function inMemoryModelsStore(): ModelsStoreLike {
  const entries = new Map<string, unknown>()
  return {
    async read(providerId) {
      return entries.get(providerId)
    },
    async write(providerId, entry) {
      entries.set(providerId, entry)
    },
    async delete(providerId) {
      entries.delete(providerId)
    },
  }
}

function notFound(providerId: string): HubError {
  return new HubError('NOT_FOUND', `没有这个提供商：${providerId}`)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function toInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
}
