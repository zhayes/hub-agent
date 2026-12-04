import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { Button } from '../../components/ui/Button'
import { Field } from '../../components/ui/Field'
import { Icon } from '../../components/ui/Icon'
import { IconButton } from '../../components/ui/IconButton'
import { SelectInput } from '../../components/ui/SelectInput'
import { TextInput } from '../../components/ui/TextInput'
import { toast } from '../../components/ui/Toaster'
import {
  type CatalogModel,
  type CatalogProvider,
  type ModelCatalogView,
  type ModelConfigPatch,
  type ModelConfigView,
  type ProviderModelsOptions,
  type ProviderSummary,
  settingsApi,
} from '../../shared/api'
import type { Translator } from '../../shared/i18n'

const API_OPTIONS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const

const SECTION = 'pb-5 pt-[18px]'
const SECTION_HEAD = 'mb-2.5 flex items-center gap-2'
const mono = 'text-badge font-mono text-ink-3'

interface ProviderRow {
  id: string
  name: string
  configured: boolean
  source: 'pi-builtin' | 'curated-custom' | 'custom'
  modelCount: number
  envVar?: string
  envPresent?: boolean
  baseUrl?: string
  api?: string
  keySet: boolean
  configuredSource?: string
  requiresExtraConfig: boolean
  summary?: ProviderSummary
  catalog?: CatalogProvider
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ModelSettings(props: { t: Translator }) {
  const [model, setModel] = createSignal<ModelConfigView>()
  const [providers, setProviders] = createSignal<ProviderSummary[]>([])
  const [catalog, setCatalog] = createSignal<ModelCatalogView>({ recommended: [], more: [] })
  const [loading, setLoading] = createSignal(true)
  const [loadError, setLoadError] = createSignal('')

  const [query, setQuery] = createSignal('')
  const [openId, setOpenId] = createSignal('')

  /* 展开卡片的编辑状态 */
  const [name, setName] = createSignal('')
  const [baseUrl, setBaseUrl] = createSignal('')
  const [api, setApi] = createSignal<string>(API_OPTIONS[0])
  const [apiKey, setApiKey] = createSignal('')
  const [keyCleared, setKeyCleared] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [saveError, setSaveError] = createSignal('')

  const [models, setModels] = createSignal<CatalogModel[]>([])
  const [modelsLoading, setModelsLoading] = createSignal(false)
  const [modelsError, setModelsError] = createSignal('')
  const [fetching, setFetching] = createSignal(false)
  const [fetched, setFetched] = createSignal<CatalogModel[]>([])
  const [selected, setSelected] = createSignal<Record<string, boolean>>({})

  const apply = (next: {
    model: ModelConfigView
    providers: ProviderSummary[]
    catalog?: ModelCatalogView
  }): void => {
    setModel(next.model)
    setProviders(next.providers ?? [])
    if (next.catalog !== undefined) setCatalog(next.catalog)
  }

  const refresh = async (): Promise<void> => {
    setLoading(true)
    setLoadError('')
    try {
      apply(await settingsApi.model())
    } catch (cause) {
      setLoadError(messageOf(cause))
    } finally {
      setLoading(false)
    }
  }

  onSettled(() => {
    void refresh()
  })

  const rows = createMemo<ProviderRow[]>(() => {
    const list: ProviderRow[] = []
    const seen = new Set<string>()
    const push = (row: ProviderRow): void => {
      if (seen.has(row.id)) return
      seen.add(row.id)
      list.push(row)
    }
    for (const summary of providers()) {
      const def = catalog().recommended.find((item) => item.id === summary.providerId)
      const more = catalog().more.find((item) => item.id === summary.providerId)
      push({
        id: summary.providerId,
        name: def?.name ?? summary.name ?? summary.providerId,
        configured: summary.apiKeyKind !== 'none' || (def?.configured ?? false),
        source: def?.source ?? (more === undefined ? 'custom' : 'pi-builtin'),
        modelCount: Math.max(summary.modelIds.length, def?.modelCount ?? 0),
        keySet: summary.apiKeySet,
        requiresExtraConfig: def?.requiresExtraConfig ?? false,
        ...(summary.baseUrl === undefined ? {} : { baseUrl: summary.baseUrl }),
        ...(summary.api === undefined ? {} : { api: summary.api }),
        ...(def?.envVar === undefined ? {} : { envVar: def.envVar }),
        ...(def?.envPresent === undefined ? {} : { envPresent: def.envPresent }),
        ...(def?.configuredSource === undefined ? {} : { configuredSource: def.configuredSource }),
        summary,
        ...(def === undefined ? {} : { catalog: def }),
      })
    }
    for (const def of catalog().recommended) {
      push({
        id: def.id,
        name: def.name,
        configured: def.configured,
        source: def.source,
        modelCount: def.modelCount,
        keySet: def.configured && def.configuredSource !== 'environment',
        requiresExtraConfig: def.requiresExtraConfig,
        ...(def.baseUrl === undefined ? {} : { baseUrl: def.baseUrl }),
        ...(def.envVar === undefined ? {} : { envVar: def.envVar }),
        ...(def.envPresent === undefined ? {} : { envPresent: def.envPresent }),
        ...(def.configuredSource === undefined ? {} : { configuredSource: def.configuredSource }),
        catalog: def,
      })
    }
    for (const def of catalog().more) {
      push({
        id: def.id,
        name: def.name,
        configured: def.configured,
        source: 'pi-builtin',
        modelCount: def.modelCount,
        keySet: def.configured,
        requiresExtraConfig: def.requiresExtraConfig,
      })
    }
    return list.sort(
      (a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name),
    )
  })

  const visibleRows = createMemo<ProviderRow[]>(() => {
    const q = query().trim().toLowerCase()
    const base = rows()
    if (q === '') return base
    return base.filter((row) => row.name.toLowerCase().includes(q) || row.id.includes(q))
  })

  const openRow = createMemo<ProviderRow | undefined>(() =>
    rows().find((row) => row.id === openId()),
  )

  const loadModels = async (row: ProviderRow): Promise<void> => {
    setModels([])
    setModelsError('')
    setModelsLoading(true)
    try {
      const options: ProviderModelsOptions = { limit: 200 }
      const response = await settingsApi.providerModels(row.id, options)
      setModels(response.models)
      setModelsError(response.error ?? '')
    } catch (cause) {
      setModelsError(messageOf(cause))
    } finally {
      setModelsLoading(false)
    }
  }

  const expand = (row: ProviderRow): void => {
    if (openId() === row.id) {
      setOpenId('')
      return
    }
    setOpenId(row.id)
    setName(row.name)
    setBaseUrl(row.baseUrl ?? '')
    setApi(row.api ?? API_OPTIONS[0])
    setApiKey('')
    setKeyCleared(false)
    setSaveError('')
    setFetched([])
    setSelected({})
    void loadModels(row)
  }

  const save = async (): Promise<void> => {
    const row = openRow()
    if (row === undefined || saving()) return
    setSaveError('')
    setSaving(true)
    try {
      const keyOnly = apiKey().trim()
      if (row.source === 'pi-builtin') {
        const modelId = models()[0]?.id ?? row.summary?.modelId ?? ''
        if (modelId === '') throw new Error(props.t('modelModelRequired'))
        const patch: ModelConfigPatch = {
          providerId: row.id,
          modelId,
          ...(keyCleared() ? { apiKey: '' } : keyOnly === '' ? {} : { apiKey: keyOnly }),
          ...(baseUrl().trim() === '' ? {} : { baseUrl: baseUrl().trim() }),
        }
        apply(await settingsApi.saveModel(patch))
      } else {
        const chosen = fetched().filter((entry) => selected()[entry.id] === true)
        if (chosen.length === 0) throw new Error(props.t('modelModelRequired'))
        let last: { model: ModelConfigView; providers: ProviderSummary[] } | undefined
        for (const entry of chosen) {
          const patch: ModelConfigPatch = {
            providerId: row.id,
            modelId: entry.id,
            providerName: name().trim() === '' ? row.name : name().trim(),
            baseUrl: baseUrl().trim(),
            api: api(),
            ...(keyCleared() ? { apiKey: '' } : keyOnly === '' ? {} : { apiKey: keyOnly }),
            supportsVision: entry.supportsVision,
            ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
            ...(entry.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
          }
          last = await settingsApi.saveModel(patch)
        }
        if (last !== undefined) apply(last)
      }
      toast(props.t('settingsSaved'))
      setOpenId('')
      void refresh()
    } catch (cause) {
      setSaveError(messageOf(cause))
    } finally {
      setSaving(false)
    }
  }

  const fetchAvailable = async (): Promise<void> => {
    const row = openRow()
    if (row === undefined || fetching()) return
    setFetching(true)
    setModelsError('')
    try {
      const response = await settingsApi.previewProviderModels(row.id, {
        ...(apiKey().trim() === '' ? {} : { apiKey: apiKey().trim() }),
        ...(baseUrl().trim() === '' ? {} : { baseUrl: baseUrl().trim() }),
        ...(api().trim() === '' ? {} : { api: api().trim() }),
      })
      setFetched(response.models)
      const all: Record<string, boolean> = {}
      for (const entry of response.models) all[entry.id] = true
      setSelected(all)
      if (response.models.length === 0) setModelsError(response.error ?? props.t('modelFetchEmpty'))
    } catch (cause) {
      setModelsError(messageOf(cause))
    } finally {
      setFetching(false)
    }
  }

  const remove = async (row: ProviderRow): Promise<void> => {
    try {
      apply(await settingsApi.deleteProvider(row.id))
      if (openId() === row.id) setOpenId('')
      toast(`${row.name} · ${props.t('modelDelete')}`)
    } catch (cause) {
      toast(messageOf(cause))
    }
  }

  const keyLabel = (row: ProviderRow): string => {
    if (row.configuredSource === 'environment' || (row.envPresent === true && !row.keySet)) {
      return props.t('modelConfiguredViaEnv', { name: row.envVar ?? '' })
    }
    return row.keySet ? props.t('modelApiKeySet') : props.t('modelApiKeyUnset')
  }

  const thinkingLabel = (level: string): string => {
    switch (level) {
      case 'off':
        return props.t('thinkingOff')
      case 'minimal':
        return props.t('thinkingMinimal')
      case 'low':
        return props.t('thinkingLow')
      case 'medium':
        return props.t('thinkingMedium')
      case 'high':
        return props.t('thinkingHigh')
      case 'xhigh':
        return props.t('thinkingXhigh')
      case 'max':
        return props.t('thinkingMax')
      default:
        return level
    }
  }

  const levelsText = (entry: CatalogModel): string => {
    const levels = entry.thinkingLevels ?? []
    return levels.length === 0
      ? props.t('modelVisionUnsupported')
      : levels.map(thinkingLabel).join('·')
  }

  const matches = (entry: CatalogModel): boolean => {
    const q = query().trim().toLowerCase()
    if (q === '') return true
    return entry.id.toLowerCase().includes(q) || entry.name.toLowerCase().includes(q)
  }

  return (
    <div class="w-full">
      <section class={SECTION}>
        <div class={SECTION_HEAD}>
          <Icon name="key" size={18} class="text-ink-3" />
          <h2 class="text-meta font-semibold text-ink">{props.t('settingsModel')}</h2>
        </div>

        <Show
          when={loadError() === ''}
          fallback={
            <div class="flex items-center justify-between gap-2 rounded-control bg-subtle px-3 py-2">
              <p class="text-badge text-danger" role="alert">
                {loadError()}
              </p>
              <Button variant="secondary" size="sm" onClick={() => void refresh()}>
                {props.t('modelRefresh')}
              </Button>
            </div>
          }
        >
          <Show
            when={!loading()}
            fallback={<p class="text-meta text-ink-3">{props.t('loading')}</p>}
          >
            <div class="flex flex-col gap-3">
              <div class="flex items-center gap-2 rounded-control border border-line bg-surface px-2.5 py-1.5">
                <Icon name="search" size={14} class="shrink-0 text-ink-3" />
                <input
                  class="min-w-0 flex-1 border-0 bg-transparent text-meta text-ink placeholder:text-ink-3 focus-visible:outline-none"
                  value={query()}
                  placeholder={props.t('modelSearchModel')}
                  aria-label={props.t('modelSearchModel')}
                  onInput={(event) => setQuery(event.currentTarget.value)}
                />
              </div>

              <Show
                when={visibleRows().length > 0}
                fallback={<p class="text-meta text-ink-3">{props.t('modelNoProviders')}</p>}
              >
                <div class="flex flex-col gap-2">
                  <For each={visibleRows()}>
                    {(row) => (
                      <div class="rounded-panel border border-line bg-surface">
                        <div class="flex min-h-[44px] items-center justify-between gap-2 px-3 py-2">
                          <div class="min-w-0">
                            <div class="flex items-center gap-2">
                              <span class="truncate text-body font-medium text-ink">
                                {row.name}
                              </span>
                              <Show when={row.configured}>
                                <span class="text-[10px] font-semibold text-accent">
                                  {props.t('modelApiKeySet')}
                                </span>
                              </Show>
                              <Show when={row.source === 'custom'}>
                                <span class="text-[10px] font-semibold text-ink-3">
                                  {props.t('modelCustom')}
                                </span>
                              </Show>
                              <Show when={row.requiresExtraConfig}>
                                <span class="text-[10px] font-semibold text-ink-3">
                                  {props.t('modelRequiresExtraConfig')}
                                </span>
                              </Show>
                            </div>
                            <p class={mono}>
                              {row.id} · {props.t('modelModelsCount', { count: row.modelCount })} ·{' '}
                              {keyLabel(row)}
                            </p>
                          </div>
                          <div class="flex shrink-0 items-center gap-0.5">
                            <Button variant="secondary" size="sm" onClick={() => expand(row)}>
                              {openId() === row.id ? props.t('modelBack') : props.t('modelEdit')}
                            </Button>
                            <Show when={row.configured}>
                              <IconButton
                                icon="trash"
                                label={props.t('modelDelete')}
                                class="hover:text-danger"
                                onClick={() => void remove(row)}
                              />
                            </Show>
                          </div>
                        </div>

                        <Show when={openId() === row.id}>
                          <div class="flex flex-col gap-3 border-t border-line px-3 py-3">
                            <Show when={row.source === 'custom'}>
                              <Field label={props.t('modelName')}>
                                {(control) => (
                                  <TextInput {...control} value={name()} onInput={setName} />
                                )}
                              </Field>
                            </Show>
                            <Show when={row.source !== 'pi-builtin'}>
                              <div class="grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                                <Field label={props.t('modelBaseUrl')}>
                                  {(control) => (
                                    <TextInput
                                      {...control}
                                      mono
                                      value={baseUrl()}
                                      inputmode="url"
                                      placeholder="https://example.com/v1"
                                      onInput={setBaseUrl}
                                    />
                                  )}
                                </Field>
                                <Field label={props.t('modelApi')}>
                                  {(control) => (
                                    <SelectInput
                                      {...control}
                                      value={api()}
                                      onChange={setApi}
                                      options={API_OPTIONS.map((value) => ({
                                        value,
                                        label: value,
                                      }))}
                                    />
                                  )}
                                </Field>
                              </div>
                            </Show>
                            <Field label={props.t('modelApiKey')}>
                              {(control) => (
                                <div class="flex items-center gap-1.5">
                                  <TextInput
                                    {...control}
                                    class="min-w-0 flex-1"
                                    type="password"
                                    value={apiKey()}
                                    placeholder={row.keySet ? '••••••••' : props.t('modelApiKey')}
                                    onInput={(value) => {
                                      setApiKey(value)
                                      setKeyCleared(false)
                                    }}
                                  />
                                  <Show when={row.keySet && !keyCleared()}>
                                    <IconButton
                                      icon="x"
                                      label={props.t('modelClearKey')}
                                      onClick={() => {
                                        setApiKey('')
                                        setKeyCleared(true)
                                      }}
                                    />
                                  </Show>
                                </div>
                              )}
                            </Field>

                            <Show when={row.source !== 'pi-builtin'}>
                              <div class="flex items-center justify-between gap-2">
                                <span class="text-badge text-ink-3">
                                  {props.t('modelPickerTitle')}
                                </span>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={fetching()}
                                  onClick={() => void fetchAvailable()}
                                >
                                  {fetching()
                                    ? props.t('modelFetching')
                                    : props.t('modelFetchAvailable')}
                                </Button>
                              </div>
                              <Show when={fetched().length > 0}>
                                <div class="max-h-[260px] overflow-y-auto rounded-control border border-line">
                                  <For each={fetched().filter(matches)}>
                                    {(entry) => (
                                      <label class="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-meta text-ink-2 hover:bg-hover">
                                        <input
                                          type="checkbox"
                                          class="size-3.5 accent-[var(--hx-accent)]"
                                          checked={selected()[entry.id] === true}
                                          onChange={(event) =>
                                            setSelected({
                                              ...selected(),
                                              [entry.id]: event.currentTarget.checked,
                                            })
                                          }
                                        />
                                        <span class="min-w-0 flex-1 truncate">
                                          <span class="text-ink">{entry.name}</span>
                                          <span class={mono}> {entry.id}</span>
                                        </span>
                                        <Show when={entry.supportsVision}>
                                          <span class="text-badge text-ink-3">
                                            {props.t('modelVision')}
                                          </span>
                                        </Show>
                                      </label>
                                    )}
                                  </For>
                                </div>
                              </Show>
                            </Show>

                            <Show when={row.source === 'pi-builtin'}>
                              <div class="flex items-center gap-2 rounded-control border border-line px-2.5 py-1.5">
                                <Icon name="search" size={13} class="shrink-0 text-ink-3" />
                                <span class="text-badge text-ink-3">
                                  {props.t('modelSearchModel')}
                                </span>
                              </div>
                              <div class="max-h-[260px] overflow-y-auto rounded-control border border-line">
                                <Show
                                  when={!modelsLoading()}
                                  fallback={
                                    <p class="px-2.5 py-2 text-badge text-ink-3">
                                      {props.t('loading')}
                                    </p>
                                  }
                                >
                                  <For each={models().filter(matches)}>
                                    {(entry) => (
                                      <div class="flex items-center gap-2 px-2.5 py-1.5 text-meta text-ink-2">
                                        <span class="min-w-0 flex-1 truncate">
                                          <span class="text-ink">{entry.name}</span>
                                          <span class={mono}> {entry.id}</span>
                                        </span>
                                        <Show when={entry.supportsVision}>
                                          <span class="text-badge text-ink-3">
                                            {props.t('modelVision')}
                                          </span>
                                        </Show>
                                        <span class="shrink-0 text-badge text-ink-3">
                                          {levelsText(entry)}
                                        </span>
                                      </div>
                                    )}
                                  </For>
                                </Show>
                              </div>
                            </Show>

                            <Show when={modelsError() !== ''}>
                              <p class="text-badge text-ink-3" role="status">
                                {modelsError()}
                              </p>
                            </Show>
                            <Show when={saveError() !== ''}>
                              <p class="text-badge text-danger" role="alert">
                                {saveError()}
                              </p>
                            </Show>

                            <div class="flex items-center justify-end gap-2">
                              <Button variant="ghost" size="sm" onClick={() => setOpenId('')}>
                                {props.t('cancel')}
                              </Button>
                              <Button size="sm" disabled={saving()} onClick={() => void save()}>
                                {props.t('save')}
                              </Button>
                            </div>
                          </div>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </Show>
      </section>
    </div>
  )
}
