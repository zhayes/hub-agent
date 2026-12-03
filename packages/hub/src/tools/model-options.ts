/**
 * 解析 `agents.model_options`（ACP `session/new` 广播的 configOptions）。
 *
 * `agent_models` 返回的 `value` 是**不透明串**：调用方必须原样回传给
 * `agent_start` / `agent_set_model`，自己拼会因格式差异被判 `unknown model option`。
 */
import type { SessionConfigOption } from '@agentclientprotocol/sdk'

export interface ModelRoute {
  provider: string
  model: string
  /** 不透明值，原样回传。 */
  value: string
  /** 展示名（缺省用 model）。 */
  name: string
}

export interface ModelProvider {
  id: string
  name: string
  models: ModelRoute[]
}

export interface EffortRoute {
  value: string
  name: string
}

export interface ModelCatalog {
  providers: ModelProvider[]
  efforts: EffortRoute[]
}

function parseRouteValue(value: string): { provider: string; model: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return { provider: parsed[0], model: parsed[1] }
    }
  } catch {
    // 非 JSON：可能是 ACP 的另一种惯例（如 OpenCode 的 `provider/model`）。
  }
  /* 按第一个 `/` 拆：provider 不会含 `/`，model 可以（如 openrouter 的路由）。 */
  const slash = value.indexOf('/')
  if (slash > 0 && slash < value.length - 1) {
    return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
  }
  return undefined
}

function labelOf(entry: Record<string, unknown>, fallback: string): string {
  const name = entry['name']
  return typeof name === 'string' && name.trim() !== '' ? name : fallback
}

function flatten(entries: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(entries)) return []
  const out: Array<Record<string, unknown>> = []
  for (const item of entries as Array<Record<string, unknown>>) {
    const nested = item['options']
    if (Array.isArray(nested)) out.push(...(nested as Array<Record<string, unknown>>))
    else out.push(item)
  }
  return out
}

export function parseModelOptions(raw: unknown): ModelCatalog {
  const options = Array.isArray(raw) ? (raw as SessionConfigOption[]) : []
  const byProvider = new Map<string, ModelProvider>()
  let efforts: EffortRoute[] = []

  for (const option of options) {
    const record = option as unknown as Record<string, unknown>
    const id = typeof record['id'] === 'string' ? record['id'] : ''
    if (id === 'model') {
      for (const entry of flatten(record['options'])) {
        const value = entry['value']
        if (typeof value !== 'string') continue
        const route = parseRouteValue(value)
        if (route === undefined) continue
        const provider = byProvider.get(route.provider) ?? {
          id: route.provider,
          name: route.provider,
          models: [],
        }
        provider.models.push({
          provider: route.provider,
          model: route.model,
          value,
          name: labelOf(entry, route.model),
        })
        byProvider.set(route.provider, provider)
      }
    } else if (id === 'reasoning_effort' || id === 'effort') {
      efforts = flatten(record['options'])
        .filter(
          (entry): entry is Record<string, unknown> & { value: string } =>
            typeof entry['value'] === 'string',
        )
        .map((entry) => ({ value: entry.value, name: labelOf(entry, entry.value) }))
    }
  }

  return { providers: [...byProvider.values()], efforts }
}
