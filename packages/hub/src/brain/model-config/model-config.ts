import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HubError, isErrnoWithCode } from '../../shared/errors'

/**
 * Hub 自己的 Pi profile（`<hubDir>/pi-agent`）读写。
 *
 * 为什么不用 hub 的 config.toml：Pi 的模型/认证契约已经存在（models.json +
 * settings.json），照抄它的格式，用户填的字段 Pi 真的会读；改写 config.toml
 * 还会丢用户注释。见 docs/ARCHITECTURE.md §5.4。
 */

export const MODEL_APIS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const
export type ModelApi = (typeof MODEL_APIS)[number]

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

const MODELS_SCHEMA = 'https://pi.dev/schemas/models.schema.json'
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const MODEL_ID_PATTERN = /^[^\s]{1,200}$/
const API_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

type JsonObject = Record<string, unknown>

/** 写入的 key 从哪来：字面量 / `$ENV` / `!command`。 */
export type ApiKeyKind = 'literal' | 'env' | 'command' | 'none'

export interface ModelConfigView {
  agentDir: string
  providerId?: string
  providerName?: string
  modelId?: string
  modelName?: string
  baseUrl?: string
  api?: string
  apiKeySet: boolean
  apiKeyKind: ApiKeyKind
  /** 只给字面量 key 的后 4 位；`$ENV` / `!command` 给的是变量名，不是密钥。 */
  apiKeyHint?: string
  contextWindow?: number
  maxTokens?: number
  supportsVision?: boolean
  thinkingLevel?: ThinkingLevel
}

export interface ModelConfigPatch {
  providerId: string
  modelId: string
  /** 传 `''` 表示删除该字段。 */
  providerName?: string
  baseUrl?: string
  api?: string
  /** `undefined` 保留旧 key，`''` 删除，其他按字面量写入。 */
  apiKey?: string
  /** `null` 删除（回到模型默认值）。 */
  contextWindow?: number | null
  maxTokens?: number | null
  /** 省略=不改；true/false=写 `input`。 */
  supportsVision?: boolean
  thinkingLevel?: ThinkingLevel | null
  /** true=保存后使用此模型；省略时仅在当前没有模型时自动使用。 */
  makeDefault?: boolean
}

/** 列表页一行：一个 provider 及其当前选中的模型。 */
export interface ProviderSummary {
  providerId: string
  name?: string
  /** 该 provider 的当前模型（默认 provider 用 deprecated `defaultModel`）。 */
  modelId?: string
  modelIds: string[]
  api?: string
  baseUrl?: string
  apiKeySet: boolean
  apiKeyKind: ApiKeyKind
  apiKeyHint?: string
  /** 当前模型的参数（编辑时回填用）。 */
  contextWindow?: number
  maxTokens?: number
  supportsVision?: boolean
  /** 只有默认 provider 才有全局 thinking 级别。 */
  thinkingLevel?: ThinkingLevel
  isDefault: boolean
}

export type ModelCatalogKind = 'builtin' | 'curated-custom' | 'custom'

export interface ModelCatalogDefaults {
  baseUrl?: string
  api?: string
  apiKey?: string
}

/** 写入时由目录适配器提供的同步查询；没有它时按自定义端点处理。 */
export interface ModelCatalogQuery {
  kind(providerId: string): ModelCatalogKind
  hasModel(providerId: string, modelId: string): boolean
  defaults(providerId: string): ModelCatalogDefaults | undefined
}

export function readModelConfig(agentDir: string): ModelConfigView {
  const models = readJsonFile(join(agentDir, 'models.json')) ?? {}
  const settings = readJsonFile(join(agentDir, 'settings.json')) ?? {}

  const providers = isObject(models['providers']) ? models['providers'] : {}
  const preferredProvider = asString(settings['defaultProvider'])
  const providerId =
    preferredProvider !== undefined && isObject(providers[preferredProvider])
      ? preferredProvider
      : undefined
  const provider = providerId === undefined ? undefined : asObject(providers[providerId])

  const preferredModel = asString(settings['defaultModel'])
  const entries = provider === undefined ? [] : asModelList(provider['models'])
  const entry =
    preferredModel === undefined ? undefined : entries.find((item) => item['id'] === preferredModel)
  const modelId = providerId === undefined ? undefined : preferredModel

  const overrides = provider === undefined ? undefined : asObject(provider['modelOverrides'])
  const override =
    modelId === undefined || overrides === undefined ? undefined : asObject(overrides[modelId])

  const rawKey = provider === undefined ? undefined : asString(provider['apiKey'])
  const apiKeyKind = classifyKey(rawKey)

  const view: ModelConfigView = {
    agentDir,
    apiKeySet: apiKeyKind !== 'none',
    apiKeyKind,
  }
  if (providerId !== undefined) view.providerId = providerId
  const providerName = provider === undefined ? undefined : asString(provider['name'])
  if (providerName !== undefined) view.providerName = providerName
  if (modelId !== undefined) view.modelId = modelId
  const modelName = asString(entry?.['name'])
  if (modelName !== undefined) view.modelName = modelName
  const baseUrl = provider === undefined ? undefined : asString(provider['baseUrl'])
  if (baseUrl !== undefined) view.baseUrl = baseUrl
  const api = provider === undefined ? undefined : asString(provider['api'])
  if (api !== undefined) view.api = api
  if (apiKeyKind === 'literal' && rawKey !== undefined && rawKey.length >= 8) {
    view.apiKeyHint = `…${rawKey.slice(-4)}`
  }
  const contextWindow =
    asPositiveInt(entry?.['contextWindow']) ?? asPositiveInt(override?.['contextWindow'])
  if (contextWindow !== undefined) view.contextWindow = contextWindow
  const maxTokens = asPositiveInt(entry?.['maxTokens']) ?? asPositiveInt(override?.['maxTokens'])
  if (maxTokens !== undefined) view.maxTokens = maxTokens
  const input = asInputList(entry?.['input']) ?? asInputList(override?.['input'])
  if (input !== undefined) view.supportsVision = input.includes('image')
  const thinkingLevel = asString(settings['defaultThinkingLevel'])
  if (thinkingLevel !== undefined && isThinkingLevel(thinkingLevel)) {
    view.thinkingLevel = thinkingLevel
  }
  return view
}

/**
 * 进程内读取 provider 的原始 apiKey（可能是字面量 / `$ENV` / `!command`）。
 * 只给目录投影与预览拉取使用，**不得经 HTTP 回传**。
 */
export function readProviderApiKey(agentDir: string, providerId: string): string | undefined {
  const models = readJsonFile(join(agentDir, 'models.json')) ?? {}
  const providers = isObject(models.providers) ? models.providers : {}
  const provider = asObject(providers[providerId])
  return provider === undefined ? undefined : asString(provider.apiKey)
}

/**
 * 合并写入：只动目标 provider 与目标 model，其余 provider / settings 字段原样保留。
 * 两个文件都以 0600 落盘（key 是凭据，不放宽）。
 */
export function writeModelConfig(
  agentDir: string,
  patch: ModelConfigPatch,
  catalog?: ModelCatalogQuery,
): ModelConfigView {
  const providerId = assertProviderId(patch.providerId)
  const modelId = assertModelId(patch.modelId)
  const kind = catalog?.kind(providerId) ?? 'custom'
  if (kind === 'builtin' && catalog?.hasModel(providerId, modelId) !== true) {
    throw invalid(`模型不在 Pi 目录：${providerId}/${modelId}`)
  }

  const modelsPath = join(agentDir, 'models.json')
  const settingsPath = join(agentDir, 'settings.json')
  const models = readJsonFile(modelsPath) ?? {}
  const settings = readJsonFile(settingsPath) ?? {}

  const providers = isObject(models['providers']) ? { ...models['providers'] } : {}
  const existingProvider = asObject(providers[providerId])
  const nextProvider: JsonObject = { ...existingProvider }
  const defaults = kind === 'curated-custom' ? catalog?.defaults(providerId) : undefined

  if (kind === 'builtin') {
    /* 内置 provider：目录拥有 name/baseUrl/api/models；只写凭据与显式代理 URL。 */
    if (patch.apiKey !== undefined) applyApiKey(nextProvider, patch.apiKey)
    if (patch.baseUrl !== undefined) applyBaseUrl(nextProvider, patch.baseUrl)
  } else {
    if (patch.providerName !== undefined) applyProviderName(nextProvider, patch.providerName)
    const mustHaveEndpoint = kind === 'curated-custom' || catalog !== undefined
    const baseUrl = patch.baseUrl ?? asString(existingProvider?.['baseUrl']) ?? defaults?.baseUrl
    if (baseUrl === undefined || baseUrl.trim() === '') {
      if (mustHaveEndpoint) throw invalid(`provider ${providerId} 需要 baseUrl`)
    } else {
      applyBaseUrl(nextProvider, baseUrl)
    }
    const api = patch.api ?? asString(existingProvider?.['api']) ?? defaults?.api
    if (api === undefined || api.trim() === '') {
      if (mustHaveEndpoint) throw invalid(`provider ${providerId} 需要 api`)
    } else {
      applyApi(nextProvider, api)
    }
    if (patch.apiKey !== undefined) applyApiKey(nextProvider, patch.apiKey)
    else if (
      asString(existingProvider?.['apiKey']) === undefined &&
      defaults?.apiKey !== undefined
    ) {
      applyApiKey(nextProvider, defaults.apiKey)
    }
  }

  const modelsList = asModelList(existingProvider?.['models']).map((entry) => ({ ...entry }))
  const index = modelsList.findIndex((entry) => entry['id'] === modelId)

  if (kind === 'builtin') {
    const existingModel = index === -1 ? undefined : modelsList[index]
    const shadow = existingModel !== undefined && isShadowModelEntry(existingModel, modelId)
    if (existingModel !== undefined && !shadow) {
      /* 用户显式定义的 models 条目：原地更新，不写 overrides。 */
      applyModelFields(existingModel, patch)
    } else {
      if (index !== -1) modelsList.splice(index, 1)
      const existingOverrides = asObject(nextProvider['modelOverrides'])
      const overrides: JsonObject = existingOverrides === undefined ? {} : { ...existingOverrides }
      const existingOverride = asObject(overrides[modelId])
      const current: JsonObject = existingOverride === undefined ? {} : { ...existingOverride }
      if (shadow && existingModel !== undefined) {
        if (
          patch.contextWindow === undefined &&
          current['contextWindow'] === undefined &&
          asPositiveInt(existingModel['contextWindow']) !== undefined
        ) {
          current['contextWindow'] = existingModel['contextWindow']
        }
        if (
          patch.maxTokens === undefined &&
          current['maxTokens'] === undefined &&
          asPositiveInt(existingModel['maxTokens']) !== undefined
        ) {
          current['maxTokens'] = existingModel['maxTokens']
        }
      }
      applyModelFields(current, patch)
      if (Object.keys(current).length === 0) delete overrides[modelId]
      else overrides[modelId] = current
      if (Object.keys(overrides).length === 0) delete nextProvider['modelOverrides']
      else nextProvider['modelOverrides'] = overrides
    }
  } else {
    const nextModel: JsonObject = { ...(index === -1 ? {} : modelsList[index]) }
    if (index === -1) nextModel['id'] = modelId
    applyModelFields(nextModel, patch)
    if (index === -1) modelsList.push(nextModel)
    else modelsList[index] = nextModel
  }

  if (modelsList.length === 0) delete nextProvider['models']
  else nextProvider['models'] = modelsList
  providers[providerId] = nextProvider

  const currentProvider = asString(settings['defaultProvider'])
  const hasCurrent = currentProvider !== undefined && isObject(providers[currentProvider])
  const nextSettings: JsonObject = { ...settings }
  if (!hasCurrent || patch.makeDefault === true) {
    nextSettings['defaultProvider'] = providerId
    nextSettings['defaultModel'] = modelId
  }
  if (patch.thinkingLevel === null) delete nextSettings['defaultThinkingLevel']
  else if (patch.thinkingLevel !== undefined) {
    nextSettings['defaultThinkingLevel'] = assertThinkingLevel(patch.thinkingLevel)
  }

  persist(agentDir, models, nextSettings, providers)
  return readModelConfig(agentDir)
}

/**
 * 删除一个 provider。如果它正好是当前 provider，清空 defaultProvider /
 * defaultModel，让用户重新选择；不自动补选。
 */
export function deleteProvider(agentDir: string, providerId: string): ProviderSummary[] {
  const id = assertProviderId(providerId)
  const models = readJsonFile(join(agentDir, 'models.json')) ?? {}
  const settings = readJsonFile(join(agentDir, 'settings.json')) ?? {}
  const providers = isObject(models['providers']) ? { ...models['providers'] } : {}
  if (!(id in providers)) throw new HubError('NOT_FOUND', `没有这个提供商：${id}`)

  delete providers[id]
  const nextSettings: JsonObject = { ...settings }
  if (nextSettings['defaultProvider'] === id) {
    delete nextSettings['defaultProvider']
    delete nextSettings['defaultModel']
  }

  persist(agentDir, models, nextSettings, providers)
  return listProviders(agentDir)
}

/** 列表页数据：默认 provider 排最前，其余按 id 稳定排序。 */
export function listProviders(agentDir: string): ProviderSummary[] {
  const models = readJsonFile(join(agentDir, 'models.json')) ?? {}
  const settings = readJsonFile(join(agentDir, 'settings.json')) ?? {}
  const providers = isObject(models['providers']) ? models['providers'] : {}
  const defaultProvider = asString(settings['defaultProvider'])
  const defaultModel = asString(settings['defaultModel'])

  const list: ProviderSummary[] = []
  for (const [providerId, value] of Object.entries(providers)) {
    const provider = asObject(value)
    if (provider === undefined) continue
    const modelIds = asModelList(provider['models'])
      .map((entry) => asString(entry['id']))
      .filter((modelId): modelId is string => modelId !== undefined)
    const isDefault = providerId === defaultProvider
    const rawKey = asString(provider['apiKey'])
    const apiKeyKind = classifyKey(rawKey)

    const summary: ProviderSummary = {
      providerId,
      modelIds,
      apiKeySet: apiKeyKind !== 'none',
      apiKeyKind,
      isDefault,
    }
    const name = asString(provider['name'])
    if (name !== undefined) summary.name = name
    const modelId = isDefault && defaultModel !== undefined ? defaultModel : modelIds[0]
    if (modelId !== undefined) summary.modelId = modelId
    const api = asString(provider['api'])
    if (api !== undefined) summary.api = api
    const baseUrl = asString(provider['baseUrl'])
    if (baseUrl !== undefined) summary.baseUrl = baseUrl
    if (apiKeyKind === 'literal' && rawKey !== undefined && rawKey.length >= 8) {
      summary.apiKeyHint = `…${rawKey.slice(-4)}`
    }
    const entry =
      modelId === undefined
        ? undefined
        : asModelList(provider['models']).find((item) => item['id'] === modelId)
    const overrides = asObject(provider['modelOverrides'])
    const override =
      modelId === undefined || overrides === undefined ? undefined : asObject(overrides[modelId])
    const contextWindow =
      asPositiveInt(entry?.['contextWindow']) ?? asPositiveInt(override?.['contextWindow'])
    if (contextWindow !== undefined) summary.contextWindow = contextWindow
    const maxTokens = asPositiveInt(entry?.['maxTokens']) ?? asPositiveInt(override?.['maxTokens'])
    if (maxTokens !== undefined) summary.maxTokens = maxTokens
    const input = asInputList(entry?.['input']) ?? asInputList(override?.['input'])
    if (input !== undefined) summary.supportsVision = input.includes('image')
    if (isDefault) {
      const level = asString(settings['defaultThinkingLevel'])
      if (level !== undefined && isThinkingLevel(level)) summary.thinkingLevel = level
    }
    list.push(summary)
  }

  return list.sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.providerId.localeCompare(b.providerId),
  )
}

/** HTTP 边界用：把不可信 JSON 收窄成 patch，非法即 CONFIG_INVALID。 */
export function parseModelPatch(value: unknown): ModelConfigPatch {
  if (!isObject(value)) throw invalid('请求体必须是 JSON 对象')
  const patch: ModelConfigPatch = {
    providerId: assertProviderId(requireString(value, 'providerId')),
    modelId: assertModelId(requireString(value, 'modelId')),
  }
  if (value['providerName'] !== undefined) {
    patch.providerName = requireString(value, 'providerName')
  }
  if (value['baseUrl'] !== undefined) {
    const baseUrl = requireString(value, 'baseUrl')
    patch.baseUrl = baseUrl.trim() === '' ? '' : assertBaseUrl(baseUrl)
  }
  if (value['api'] !== undefined) {
    const api = requireString(value, 'api')
    patch.api = api.trim() === '' ? '' : assertApi(api)
  }
  if (value['apiKey'] !== undefined) {
    const apiKey = requireString(value, 'apiKey')
    patch.apiKey = apiKey === '' ? '' : assertApiKey(apiKey)
  }
  if (value['contextWindow'] !== undefined) {
    patch.contextWindow = nullablePositiveInt(value['contextWindow'], 'contextWindow')
  }
  if (value['maxTokens'] !== undefined) {
    patch.maxTokens = nullablePositiveInt(value['maxTokens'], 'maxTokens')
  }
  if (value.supportsVision !== undefined) {
    if (typeof value.supportsVision !== 'boolean') throw invalid('supportsVision 必须是布尔值')
    patch.supportsVision = value.supportsVision
  }
  if (value['thinkingLevel'] !== undefined) {
    patch.thinkingLevel =
      value['thinkingLevel'] === null ? null : assertThinkingLevel(value['thinkingLevel'])
  }
  if (value['makeDefault'] !== undefined) {
    if (typeof value['makeDefault'] !== 'boolean') throw invalid('makeDefault 必须是布尔值')
    patch.makeDefault = value['makeDefault']
  }
  return patch
}

/* ---------- 校验 ---------- */

function invalid(message: string): HubError {
  return new HubError('CONFIG_INVALID', message)
}

function assertProviderId(value: string): string {
  const id = value.trim()
  if (!PROVIDER_ID_PATTERN.test(id)) {
    throw invalid('providerId 只能用 1–32 位小写字母、数字或连字符，且以字母或数字开头')
  }
  return id
}

function assertModelId(value: string): string {
  const id = value.trim()
  if (!MODEL_ID_PATTERN.test(id)) throw invalid('modelId 不能为空，且不能包含空白字符')
  return id
}

function assertBaseUrl(value: string): string {
  const raw = value.trim()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw invalid('baseUrl 必须是合法的 http(s) 地址')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw invalid('baseUrl 只支持 http 或 https')
  }
  return raw
}

function assertApi(value: string): string {
  const api = value.trim()
  if (!API_PATTERN.test(api)) throw invalid(`不支持的 api 类型：${api}`)
  return api
}

function assertApiKey(value: string): string {
  if (value.length > 4096) throw invalid('apiKey 过长')
  if (/[\r\n]/.test(value)) throw invalid('apiKey 不能包含换行')
  if (value.trim() === '') throw invalid('apiKey 不能为空白')
  return value
}

function assertPositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) throw invalid(`${name} 必须是正整数`)
  return value
}

function nullablePositiveInt(value: unknown, name: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw invalid(`${name} 必须是正整数，或 null 表示清除`)
  }
  return value
}

function assertThinkingLevel(value: unknown): ThinkingLevel {
  if (typeof value !== 'string' || !isThinkingLevel(value)) {
    throw invalid(`thinkingLevel 只能是 ${THINKING_LEVELS.join(' | ')}`)
  }
  return value
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value)
}

/* ---------- 读写工具 ---------- */

function readJsonFile(path: string): JsonObject | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (isErrnoWithCode(error, 'ENOENT')) return undefined
    throw new HubError('CONFIG_INVALID', `无法读取 ${path}`, {
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  if (raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    /* 宁可报错也不覆盖：文件坏了得由用户决定，不能悄悄抹掉他们的配置。 */
    throw new HubError('CONFIG_INVALID', `${path} 不是合法 JSON`, {
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  if (!isObject(parsed)) throw new HubError('CONFIG_INVALID', `${path} 必须是 JSON 对象`)
  return parsed
}

function persist(
  agentDir: string,
  models: JsonObject,
  settings: JsonObject,
  providers: JsonObject,
): void {
  const nextModels: JsonObject = {
    $schema: asString(models['$schema']) ?? MODELS_SCHEMA,
    ...models,
    providers,
  }
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  writeJsonAtomic(join(agentDir, 'models.json'), nextModels)
  writeJsonAtomic(join(agentDir, 'settings.json'), settings)
}

function applyProviderName(provider: JsonObject, value: string): void {
  const name = value.trim()
  if (name === '') delete provider.name
  else provider.name = name
}

function applyBaseUrl(provider: JsonObject, value: string): void {
  if (value.trim() === '') delete provider.baseUrl
  else provider.baseUrl = assertBaseUrl(value)
}

function applyApi(provider: JsonObject, value: string): void {
  if (value.trim() === '') delete provider.api
  else provider.api = assertApi(value)
}

function applyApiKey(provider: JsonObject, value: string): void {
  if (value === '') delete provider.apiKey
  else provider.apiKey = assertApiKey(value)
}

function applyModelFields(target: JsonObject, patch: ModelConfigPatch): void {
  if (patch.contextWindow !== undefined) {
    if (patch.contextWindow === null) delete target.contextWindow
    else target.contextWindow = assertPositiveInt('contextWindow', patch.contextWindow)
  }
  if (patch.maxTokens !== undefined) {
    if (patch.maxTokens === null) delete target.maxTokens
    else target.maxTokens = assertPositiveInt('maxTokens', patch.maxTokens)
  }
  if (patch.supportsVision !== undefined) {
    target.input = patch.supportsVision ? ['text', 'image'] : ['text']
  }
}

/** 旧 UI 写的 `{ id, contextWindow?, maxTokens?, name? }` 条目，可在写入时迁到 overrides。 */
function isShadowModelEntry(entry: JsonObject, modelId: string): boolean {
  const allowed = new Set(['id', 'contextWindow', 'maxTokens', 'name'])
  for (const key of Object.keys(entry)) {
    if (!allowed.has(key)) return false
  }
  if (entry.id !== modelId) return false
  const name = asString(entry.name)
  return name === undefined || name === modelId
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  try {
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

function classifyKey(value: string | undefined): ApiKeyKind {
  if (value === undefined) return 'none'
  if (value.startsWith('$')) return 'env'
  if (value.startsWith('!')) return 'command'
  return 'literal'
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): JsonObject | undefined {
  return isObject(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function asModelList(value: unknown): JsonObject[] {
  return Array.isArray(value) ? value.filter(isObject) : []
}

function asInputList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string')
  return items.length === value.length ? items : undefined
}

function requireString(value: JsonObject, name: string): string {
  const raw = value[name]
  if (typeof raw !== 'string') throw invalid(`${name} 必须是字符串`)
  return raw
}
