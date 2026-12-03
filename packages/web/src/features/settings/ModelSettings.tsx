import { createMemo, createSignal, createStore, For, onSettled, Show } from 'solid-js'
import { Button } from '../../components/ui/Button'
import { Dialog } from '../../components/ui/Dialog'
import { Field } from '../../components/ui/Field'
import { Icon } from '../../components/ui/Icon'
import { IconButton } from '../../components/ui/IconButton'
import { SelectInput } from '../../components/ui/SelectInput'
import { TextInput } from '../../components/ui/TextInput'
import { toast } from '../../components/ui/Toaster'
import {
  type CatalogModel,
  type CatalogProvider,
  type CatalogProviderSummary,
  type ModelCatalogView,
  type ModelConfigPatch,
  type ModelConfigView,
  type ModelSettings as ModelSettingsData,
  type ProviderModelsOptions,
  type ProviderSummary,
  settingsApi,
} from '../../shared/api'
import type { Translator } from '../../shared/i18n'

const API_OPTIONS = [
  { value: 'openai-completions', label: 'openai-completions' },
  { value: 'openai-responses', label: 'openai-responses' },
  { value: 'anthropic-messages', label: 'anthropic-messages' },
  { value: 'google-generative-ai', label: 'google-generative-ai' },
] as const

const THINKING_OPTIONS = ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const SECTION = 'pb-5 pt-0.5'
const SECTION_HEAD = 'mb-2.5 flex items-center gap-2'
const ROW =
  'flex min-h-[44px] items-center justify-between gap-2.5 rounded-control px-2.5 py-1.5 transition-colors hover:bg-hover'
const LIST_ROW =
  'flex w-full items-center justify-between gap-2 rounded-control px-2.5 py-2 text-left transition-colors hover:bg-hover'
const statusText = 'shrink-0 text-[10px] font-semibold leading-none tracking-wide'
const badgeNeutral = `${statusText} text-ink-3`
const badgeAccent = `${statusText} text-accent`
const addRow =
  'flex h-[38px] w-full items-center gap-2 rounded-control px-2.5 text-left text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const twoUp = 'grid grid-cols-2 gap-3 max-[560px]:grid-cols-1'
const mono = 'truncate font-mono text-badge text-ink-3'

type ProviderSource = 'pi-builtin' | 'curated-custom' | 'custom'

interface ConfiguredRow {
  id: string
  name: string
  modelId?: string
  modelCount: number
  configured: boolean
  keySet: boolean
  source: ProviderSource
  supportsVision?: boolean
  envVar?: string
  envPresent: boolean
  configuredSource?: string
  requiresExtraConfig: boolean
  isCurrent: boolean
  summary?: ProviderSummary
  catalog?: CatalogProvider
}

interface EditorState {
  editing: boolean
  providerId: string
  name: string
  baseUrl: string
  api: string
  apiKey: string
  keySet: boolean
  keyCleared: boolean
  reveal: boolean
  modelId: string
  supportsVision: boolean
  contextWindow: string
  maxTokens: string
  thinkingLevel: string
  makeCurrent: boolean
  source: ProviderSource
  requiresExtraConfig: boolean
  envVar: string
  envPresent: boolean
  advanced: boolean
  saving: boolean
  saveError: string
  saveDetail: string
}

function emptyEditor(): EditorState {
  return {
    editing: false,
    providerId: '',
    name: '',
    baseUrl: '',
    api: 'openai-completions',
    apiKey: '',
    keySet: false,
    keyCleared: false,
    reveal: false,
    modelId: '',
    supportsVision: false,
    contextWindow: '',
    maxTokens: '',
    thinkingLevel: '',
    makeCurrent: false,
    source: 'custom',
    requiresExtraConfig: false,
    envVar: '',
    envPresent: false,
    advanced: false,
    saving: false,
    saveError: '',
    saveDetail: '',
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseCount(raw: string): number | null | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const value = Number(trimmed)
  return Number.isInteger(value) && value > 0 ? value : null
}

function compactCount(value: number | undefined): string {
  if (value === undefined) return ''
  if (value >= 1_000_000) {
    const millions = value / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

export function ModelSettings(props: { t: Translator }) {
  const [model, setModel] = createSignal<ModelConfigView>()
  const [providers, setProviders] = createSignal<ProviderSummary[]>([])
  const [catalog, setCatalog] = createSignal<ModelCatalogView>({ recommended: [], more: [] })
  const [loading, setLoading] = createSignal(true)
  const [loadError, setLoadError] = createSignal('')

  const [providerPickerOpen, setProviderPickerOpen] = createSignal(false)
  const [moreOpen, setMoreOpen] = createSignal(false)

  const [editorOpen, setEditorOpen] = createSignal(false)
  const [editor, setEditor] = createStore<EditorState>(emptyEditor())

  /* Solid 2 的 store setter 只接受草稿函数：统一包一层，避免逐处写 `setEditor(s => …)`。 */
  const patchEditor = (patch: Partial<EditorState>): void => {
    setEditor((state) => {
      Object.assign(state, patch)
    })
  }

  const resetEditor = (patch: Partial<EditorState>): void => {
    setEditor((state) => {
      Object.assign(state, emptyEditor(), patch)
    })
  }

  const [modelPickerOpen, setModelPickerOpen] = createSignal(false)
  const [modelQuery, setModelQuery] = createSignal('')
  const [models, setModels] = createSignal<CatalogModel[]>([])
  const [modelTotal, setModelTotal] = createSignal(0)
  const [modelLoading, setModelLoading] = createSignal(false)
  const [modelError, setModelError] = createSignal('')
  const [manualModel, setManualModel] = createSignal('')
  let modelRequestSeq = 0

  const [deleteTarget, setDeleteTarget] = createSignal<ConfiguredRow>()
  const [deleting, setDeleting] = createSignal(false)
  const [deleteError, setDeleteError] = createSignal('')

  const apply = (next: ModelSettingsData & { catalog?: ModelCatalogView }): void => {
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

  const sync = async (): Promise<void> => {
    try {
      apply(await settingsApi.model())
    } catch {
      /* 保存后的后台刷新失败不覆盖当前视图。 */
    }
  }

  onSettled(() => {
    void refresh()
  })

  const rows = createMemo<ConfiguredRow[]>(() => {
    const current = model()
    const list: ConfiguredRow[] = []
    const seen = new Set<string>()
    const add = (row: ConfiguredRow): void => {
      if (seen.has(row.id)) return
      seen.add(row.id)
      list.push(row)
    }

    for (const summary of providers()) {
      const def = catalog().recommended.find((item) => item.id === summary.providerId)
      const more = catalog().more.find((item) => item.id === summary.providerId)
      const isCurrent = current?.providerId === summary.providerId
      add({
        id: summary.providerId,
        name: def?.name ?? summary.name ?? summary.providerId,
        ...(isCurrent
          ? { modelId: current?.modelId }
          : summary.modelId === undefined
            ? {}
            : { modelId: summary.modelId }),
        modelCount: def?.modelCount ?? summary.modelIds.length,
        configured: summary.apiKeyKind !== 'none' || (def?.configured ?? false),
        keySet: isCurrent ? (current?.apiKeySet ?? summary.apiKeySet) : summary.apiKeySet,
        source: def?.source ?? (more === undefined ? 'custom' : 'pi-builtin'),
        ...(summary.supportsVision === undefined &&
        isCurrent &&
        current?.supportsVision === undefined
          ? {}
          : {
              supportsVision:
                summary.supportsVision ?? (isCurrent ? current?.supportsVision : undefined),
            }),
        ...(def?.envVar === undefined ? {} : { envVar: def.envVar }),
        envPresent: def?.envPresent === true,
        ...(def?.configuredSource === undefined ? {} : { configuredSource: def.configuredSource }),
        requiresExtraConfig: def?.requiresExtraConfig ?? more?.requiresExtraConfig ?? false,
        isCurrent,
        summary,
        ...(def === undefined ? {} : { catalog: def }),
      })
    }

    for (const def of catalog().recommended) {
      if (!def.configured) continue
      const isCurrent = current?.providerId === def.id
      add({
        id: def.id,
        name: def.name,
        ...(isCurrent && current?.modelId !== undefined ? { modelId: current.modelId } : {}),
        modelCount: def.modelCount,
        configured: true,
        keySet: def.configuredSource !== 'environment',
        source: def.source,
        ...(isCurrent && current?.supportsVision !== undefined
          ? { supportsVision: current.supportsVision }
          : {}),
        ...(def.envVar === undefined ? {} : { envVar: def.envVar }),
        envPresent: def.envPresent === true,
        ...(def.configuredSource === undefined ? {} : { configuredSource: def.configuredSource }),
        requiresExtraConfig: def.requiresExtraConfig,
        isCurrent,
        catalog: def,
      })
    }

    for (const def of catalog().more) {
      if (!def.configured) continue
      const isCurrent = current?.providerId === def.id
      add({
        id: def.id,
        name: def.name,
        ...(isCurrent && current?.modelId !== undefined ? { modelId: current.modelId } : {}),
        modelCount: def.modelCount,
        configured: true,
        keySet: true,
        source: 'pi-builtin',
        envPresent: false,
        requiresExtraConfig: def.requiresExtraConfig,
        isCurrent,
      })
    }

    return list.sort(
      (a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.name.localeCompare(b.name),
    )
  })

  const providerName = (providerId: string | undefined): string => {
    if (providerId === undefined) return ''
    return rows().find((row) => row.id === providerId)?.name ?? providerId
  }

  const keyLabel = (row: ConfiguredRow): string => {
    if (row.configuredSource === 'environment' || (row.envPresent && !row.keySet)) {
      return props.t('modelConfiguredViaEnv', { name: row.envVar ?? '' })
    }
    return row.keySet ? props.t('modelApiKeySet') : props.t('modelApiKeyUnset')
  }

  const keyHint = (): string => {
    if (editor.envVar !== '' && editor.envPresent) {
      return props.t('modelEnvHint', { name: editor.envVar })
    }
    if (editor.keySet && !editor.keyCleared) return props.t('modelApiKeySet')
    return props.t('modelApiKeyUnset')
  }

  const canSave = createMemo<boolean>(() => {
    if (editor.providerId.trim() === '' || editor.modelId.trim() === '') return false
    if (
      editor.source !== 'pi-builtin' &&
      (editor.baseUrl.trim() === '' || editor.api.trim() === '')
    ) {
      return false
    }
    return true
  })

  const startModelPicker = (): void => {
    setModelPickerOpen(true)
    setModelQuery('')
    setManualModel('')
    setModels([])
    setModelTotal(0)
    setModelError('')
    void loadModels(true)
  }

  async function loadModels(reset: boolean, refresh = false): Promise<void> {
    const providerId = editor.providerId.trim()
    if (providerId === '') {
      setModels([])
      setModelTotal(0)
      setModelError(props.t('modelProviderRequired'))
      return
    }

    const options: ProviderModelsOptions = {
      q: modelQuery().trim(),
      offset: reset ? 0 : models().length,
      limit: 50,
      ...(refresh ? { refresh: true } : {}),
    }
    const request = ++modelRequestSeq
    setModelLoading(true)
    setModelError('')
    try {
      const response =
        editor.source === 'pi-builtin'
          ? await settingsApi.providerModels(providerId, options)
          : await settingsApi.previewProviderModels(providerId, {
              ...options,
              ...(editor.apiKey === '' ? {} : { apiKey: editor.apiKey }),
              ...(editor.baseUrl.trim() === '' ? {} : { baseUrl: editor.baseUrl.trim() }),
              ...(editor.api.trim() === '' ? {} : { api: editor.api.trim() }),
            })
      if (request !== modelRequestSeq) return
      setModels(reset ? response.models : [...models(), ...response.models])
      setModelTotal(response.total)
      setModelError(response.error ?? '')
    } catch (cause) {
      if (request !== modelRequestSeq) return
      if (reset) setModels([])
      setModelError(messageOf(cause))
    } finally {
      if (request === modelRequestSeq) setModelLoading(false)
    }
  }

  const chooseModel = (entry: CatalogModel): void => {
    patchEditor({ modelId: entry.id, supportsVision: entry.supportsVision })
    setModelPickerOpen(false)
  }

  const useManualModel = (): void => {
    const id = manualModel().trim()
    if (id === '') return
    patchEditor({ modelId: id, supportsVision: false })
    setModelPickerOpen(false)
  }

  const openEditorForRow = (
    row: ConfiguredRow,
    options: { openPicker?: boolean; forceCurrent?: boolean; editing?: boolean } = {},
  ): void => {
    setProviderPickerOpen(false)
    const current = model()
    const contextWindow = row.isCurrent ? current?.contextWindow : row.summary?.contextWindow
    const maxTokens = row.isCurrent ? current?.maxTokens : row.summary?.maxTokens
    const thinkingLevel = row.isCurrent ? current?.thinkingLevel : undefined
    resetEditor({
      editing: options.editing ?? true,
      providerId: row.id,
      name: row.name,
      baseUrl: row.summary?.baseUrl ?? row.catalog?.baseUrl ?? '',
      api:
        row.summary?.api ??
        (row.source === 'curated-custom' ? 'openai-completions' : 'openai-completions'),
      keySet: row.keySet,
      modelId: row.modelId ?? '',
      supportsVision: row.supportsVision ?? false,
      contextWindow: contextWindow === undefined ? '' : String(contextWindow),
      maxTokens: maxTokens === undefined ? '' : String(maxTokens),
      thinkingLevel: thinkingLevel ?? '',
      makeCurrent: options.forceCurrent === true || row.isCurrent,
      source: row.source,
      requiresExtraConfig: row.requiresExtraConfig,
      envVar: row.envVar ?? '',
      envPresent: row.envPresent,
      advanced: row.source === 'custom' || row.requiresExtraConfig,
    })
    setEditorOpen(true)
    if (options.openPicker === true) startModelPicker()
  }

  const openCatalogProvider = (def: CatalogProvider): void => {
    const summary = providers().find((item) => item.providerId === def.id)
    const row: ConfiguredRow = {
      id: def.id,
      name: def.name,
      ...(summary?.modelId === undefined ? {} : { modelId: summary.modelId }),
      modelCount: def.modelCount,
      configured: def.configured,
      keySet: summary?.apiKeySet ?? (def.configured && def.configuredSource !== 'environment'),
      source: def.source,
      ...(summary?.supportsVision === undefined ? {} : { supportsVision: summary.supportsVision }),
      ...(def.envVar === undefined ? {} : { envVar: def.envVar }),
      envPresent: def.envPresent === true,
      ...(def.configuredSource === undefined ? {} : { configuredSource: def.configuredSource }),
      requiresExtraConfig: def.requiresExtraConfig,
      isCurrent: model()?.providerId === def.id,
      ...(summary === undefined ? {} : { summary }),
      catalog: def,
    }
    openEditorForRow(row, {
      editing: summary !== undefined || def.configured,
      forceCurrent: model()?.providerId === undefined,
    })
  }

  const openMoreProvider = (def: CatalogProviderSummary): void => {
    const row: ConfiguredRow = {
      id: def.id,
      name: def.name,
      modelCount: def.modelCount,
      configured: def.configured,
      keySet: def.configured,
      source: 'pi-builtin',
      envPresent: false,
      requiresExtraConfig: def.requiresExtraConfig,
      isCurrent: model()?.providerId === def.id,
    }
    openEditorForRow(row, {
      editing: def.configured,
      forceCurrent: model()?.providerId === undefined,
    })
  }

  const openCustom = (): void => {
    setProviderPickerOpen(false)
    resetEditor({
      api: 'openai-completions',
      makeCurrent: model()?.providerId === undefined,
      advanced: true,
    })
    setEditorOpen(true)
  }

  const closeEditor = (): void => {
    setEditorOpen(false)
    setModelPickerOpen(false)
    patchEditor({ saving: false, saveError: '' })
  }

  const save = async (): Promise<void> => {
    if (!canSave() || editor.saving) return
    const contextWindow = parseCount(editor.contextWindow)
    const maxTokens = parseCount(editor.maxTokens)
    if (contextWindow === null || maxTokens === null) {
      patchEditor({ saveError: props.t('modelRequired') })
      return
    }
    patchEditor({ saving: true, saveError: '', saveDetail: '' })
    const patch: ModelConfigPatch = {
      providerId: editor.providerId.trim(),
      modelId: editor.modelId.trim(),
      makeDefault: editor.makeCurrent,
      ...(editor.source === 'custom' ? { providerName: editor.name.trim() } : {}),
      ...(editor.source !== 'pi-builtin'
        ? {
            baseUrl: editor.baseUrl.trim(),
            api: editor.api.trim(),
            supportsVision: editor.supportsVision,
          }
        : editor.baseUrl.trim() === ''
          ? {}
          : { baseUrl: editor.baseUrl.trim() }),
      ...(editor.keyCleared
        ? { apiKey: '' }
        : editor.apiKey === ''
          ? {}
          : { apiKey: editor.apiKey }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(editor.makeCurrent
        ? { thinkingLevel: editor.thinkingLevel === '' ? null : editor.thinkingLevel }
        : {}),
    }
    try {
      apply(await settingsApi.saveModel(patch))
      setEditorOpen(false)
      toast(props.t('settingsSaved'))
      void sync()
    } catch (cause) {
      patchEditor({ saveError: props.t('modelSaveFailed'), saveDetail: messageOf(cause) })
    } finally {
      patchEditor({ saving: false })
    }
  }

  const confirmDelete = async (): Promise<void> => {
    const target = deleteTarget()
    if (target === undefined || deleting()) return
    setDeleting(true)
    setDeleteError('')
    try {
      apply(await settingsApi.deleteProvider(target.id))
      setDeleteTarget(undefined)
      toast(`${target.name} · ${props.t('modelDelete')}`)
      void sync()
    } catch (cause) {
      setDeleteError(messageOf(cause))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div class="w-full">
      <section class={SECTION}>
        <div class={SECTION_HEAD}>
          <Icon name="key" size={18} class="text-ink-3" />
          <h2 class="text-meta font-semibold text-ink">{props.t('settingsModel')}</h2>
        </div>
        <div class="ml-4 flex w-full max-w-[720px] flex-col gap-4">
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
              <div class="flex flex-col gap-1.5">
                <p class="text-badge font-semibold tracking-wide text-ink-3">
                  {props.t('modelCurrentModel')}
                </p>
                <Show
                  when={model()?.providerId !== undefined}
                  fallback={<p class="text-meta text-ink-3">{props.t('modelNoCurrent')}</p>}
                >
                  <div class="flex min-h-[44px] items-center justify-between gap-2 rounded-control bg-subtle px-3 py-2">
                    <div class="min-w-0">
                      <p class="truncate text-body font-medium text-ink">
                        {providerName(model()?.providerId)} · {model()?.modelId ?? ''}
                      </p>
                      <p class={mono}>{model()?.providerId ?? ''}</p>
                    </div>
                    <div class="flex shrink-0 items-center gap-2">
                      <Show when={model()?.supportsVision === true}>
                        <span class={badgeAccent}>{props.t('modelVision')}</span>
                      </Show>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          const row = rows().find((item) => item.id === model()?.providerId)
                          if (row !== undefined) {
                            openEditorForRow(row, { openPicker: true, forceCurrent: true })
                          }
                        }}
                      >
                        {props.t('modelSwitch')}
                      </Button>
                    </div>
                  </div>
                </Show>
              </div>

              <div class="flex flex-col gap-1">
                <For each={rows()}>
                  {(row) => (
                    <div class={ROW}>
                      <div class="min-w-0">
                        <div class="flex items-center gap-2">
                          <span class="truncate text-body font-medium text-ink">{row.name}</span>
                          <Show when={row.isCurrent}>
                            <span class={badgeAccent}>{props.t('modelCurrent')}</span>
                          </Show>
                          <Show when={row.source === 'custom'}>
                            <span class={badgeNeutral}>{props.t('modelCustom')}</span>
                          </Show>
                          <Show when={row.supportsVision === true}>
                            <span class={badgeNeutral}>{props.t('modelVision')}</span>
                          </Show>
                          <Show when={row.requiresExtraConfig}>
                            <span class={badgeNeutral}>{props.t('modelRequiresExtraConfig')}</span>
                          </Show>
                          <span
                            class={
                              row.keySet ? `${statusText} text-accent` : `${statusText} text-ink-3`
                            }
                          >
                            {keyLabel(row)}
                          </span>
                        </div>
                        <p class={mono}>
                          {row.modelId ?? props.t('modelNoModel')} ·{' '}
                          {props.t('modelModelsCount', { count: row.modelCount })}
                        </p>
                      </div>
                      <div class="flex shrink-0 items-center gap-0.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            openEditorForRow(row, { openPicker: true, forceCurrent: true })
                          }
                        >
                          {row.modelId === undefined
                            ? props.t('modelSelectModel')
                            : props.t('modelSwitch')}
                        </Button>
                        <IconButton
                          icon="edit"
                          label={props.t('modelEdit')}
                          onClick={() => openEditorForRow(row)}
                        />
                        <IconButton
                          icon="trash"
                          label={props.t('modelDelete')}
                          class="hover:text-danger"
                          onClick={() => {
                            setDeleteError('')
                            setDeleteTarget(row)
                          }}
                        />
                      </div>
                    </div>
                  )}
                </For>
                <Show when={rows().length === 0}>
                  <p class="px-2.5 py-2 text-meta text-ink-3">{props.t('modelNoCurrent')}</p>
                </Show>
                <button type="button" class={addRow} onClick={() => setProviderPickerOpen(true)}>
                  <Icon name="plus" size={14} />
                  {props.t('modelAddProvider')}
                </button>
              </div>
            </Show>
          </Show>
        </div>
      </section>

      <Dialog
        open={providerPickerOpen()}
        onClose={() => setProviderPickerOpen(false)}
        title={props.t('modelAddProvider')}
        closeLabel={props.t('close')}
        bodyClass="px-3 pb-3"
      >
        <div class="flex flex-col gap-3">
          <Show when={catalog().error !== undefined}>
            <p class="text-badge text-ink-3">{props.t('modelCatalogUnavailable')}</p>
          </Show>
          <div class="max-h-[420px] overflow-y-auto">
            <p class="px-1 pb-1 text-badge font-semibold tracking-wide text-ink-3">
              {props.t('modelRecommended')}
            </p>
            <For each={catalog().recommended}>
              {(def) => (
                <button type="button" class={LIST_ROW} onClick={() => openCatalogProvider(def)}>
                  <div class="min-w-0">
                    <div class="flex items-center gap-2">
                      <span class="truncate text-body font-medium text-ink">{def.name}</span>
                      <Show when={def.configured}>
                        <span class={badgeAccent}>{props.t('modelApiKeySet')}</span>
                      </Show>
                      <Show when={def.requiresExtraConfig}>
                        <span class={badgeNeutral}>{props.t('modelRequiresExtraConfig')}</span>
                      </Show>
                    </div>
                    <p class={mono}>
                      {def.id} · {props.t('modelModelsCount', { count: def.modelCount })}
                    </p>
                  </div>
                  <Icon name="chevronRight" size={14} class="shrink-0 text-ink-3" />
                </button>
              )}
            </For>

            <Show when={catalog().more.length > 0}>
              <button
                type="button"
                class="flex w-full items-center gap-1 px-1 pt-2 text-badge text-ink-3 hover:text-ink"
                onClick={() => setMoreOpen((value) => !value)}
              >
                <Icon name={moreOpen() ? 'chevronsDown' : 'chevronRight'} size={13} />
                {moreOpen() ? props.t('modelHideMore') : props.t('modelMoreProviders')}
              </button>
              <Show when={moreOpen()}>
                <For each={catalog().more}>
                  {(def) => (
                    <button type="button" class={LIST_ROW} onClick={() => openMoreProvider(def)}>
                      <div class="min-w-0">
                        <div class="flex items-center gap-2">
                          <span class="truncate text-body font-medium text-ink">{def.name}</span>
                          <Show when={def.requiresExtraConfig}>
                            <span class={badgeNeutral}>{props.t('modelRequiresExtraConfig')}</span>
                          </Show>
                        </div>
                        <p class={mono}>
                          {def.id} · {props.t('modelModelsCount', { count: def.modelCount })}
                        </p>
                      </div>
                      <Icon name="chevronRight" size={14} class="shrink-0 text-ink-3" />
                    </button>
                  )}
                </For>
              </Show>
            </Show>

            <button
              type="button"
              class={`${LIST_ROW} mt-2 border-t border-line`}
              onClick={openCustom}
            >
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="truncate text-body font-medium text-ink">
                    {props.t('modelCustomEndpoint')}
                  </span>
                  <span class={badgeNeutral}>{props.t('modelCustom')}</span>
                </div>
                <p class={mono}>{props.t('modelBaseUrl')}</p>
              </div>
              <Icon name="chevronRight" size={14} class="shrink-0 text-ink-3" />
            </button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={editorOpen()}
        onClose={closeEditor}
        title={editor.editing ? props.t('modelEdit') : props.t('modelAddProvider')}
        closeLabel={props.t('close')}
      >
        <form
          class="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <p class="truncate text-body font-semibold text-ink">
                {editor.name === '' ? editor.providerId : editor.name}
              </p>
              <p class={mono}>{editor.providerId}</p>
            </div>
            <Show when={editor.requiresExtraConfig}>
              <span class={badgeNeutral}>{props.t('modelRequiresExtraConfig')}</span>
            </Show>
          </div>

          <Show when={editor.source === 'custom'}>
            <div class={twoUp}>
              <Field label={props.t('modelName')}>
                {(control) => (
                  <TextInput
                    {...control}
                    value={editor.name}
                    placeholder={props.t('modelName')}
                    onInput={(value) => patchEditor({ name: value })}
                  />
                )}
              </Field>
              <Field label={props.t('modelProvider')}>
                {(control) => (
                  <TextInput
                    {...control}
                    mono
                    value={editor.providerId}
                    placeholder="myproxy"
                    onInput={(value) => patchEditor({ providerId: value })}
                  />
                )}
              </Field>
            </div>
          </Show>

          <Show when={editor.source === 'custom'}>
            <div class={twoUp}>
              <Field label={props.t('modelBaseUrl')}>
                {(control) => (
                  <TextInput
                    {...control}
                    mono
                    value={editor.baseUrl}
                    inputmode="url"
                    placeholder="https://example.com/v1"
                    onInput={(value) => patchEditor({ baseUrl: value })}
                  />
                )}
              </Field>
              <Field label={props.t('modelApi')}>
                {(control) => (
                  <SelectInput
                    {...control}
                    value={editor.api}
                    onChange={(value) => patchEditor({ api: value })}
                    options={API_OPTIONS}
                  />
                )}
              </Field>
            </div>
          </Show>

          <Field label={props.t('modelApiKey')} hint={keyHint()}>
            {(control) => (
              <div class="flex items-center gap-1.5">
                <TextInput
                  {...control}
                  class="min-w-0 flex-1"
                  type={editor.reveal ? 'text' : 'password'}
                  value={editor.apiKey}
                  placeholder={editor.keySet ? '••••••••' : props.t('modelApiKey')}
                  onInput={(value) => {
                    patchEditor({ keyCleared: false, apiKey: value })
                  }}
                />
                <IconButton
                  icon={editor.reveal ? 'eyeOff' : 'eye'}
                  label={props.t(editor.reveal ? 'hideSecret' : 'showSecret')}
                  onClick={() => patchEditor({ reveal: !editor.reveal })}
                />
                <Show when={editor.keySet && !editor.keyCleared}>
                  <IconButton
                    icon="x"
                    label={props.t('modelClearKey')}
                    onClick={() => {
                      patchEditor({ keyCleared: true, apiKey: '' })
                    }}
                  />
                </Show>
              </div>
            )}
          </Field>

          <Field label={props.t('modelSelectModel')}>
            {(control) => (
              <div class="flex flex-col gap-2">
                <button
                  type="button"
                  id={control.id}
                  class="flex h-9 w-full items-center justify-between rounded-control border border-control bg-surface px-3 text-left text-body focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
                  onClick={() => {
                    if (modelPickerOpen()) setModelPickerOpen(false)
                    else startModelPicker()
                  }}
                >
                  <span
                    class={editor.modelId === '' ? 'text-ink-3' : 'truncate font-mono text-ink'}
                  >
                    {editor.modelId === '' ? props.t('modelChooseModel') : editor.modelId}
                  </span>
                  <Icon name="search" size={14} class="shrink-0 text-ink-3" />
                </button>

                <Show when={modelPickerOpen()}>
                  <div class="rounded-control border border-line">
                    <div class="flex items-center gap-2 p-2">
                      <TextInput
                        type="search"
                        value={modelQuery()}
                        placeholder={props.t('modelSearchModel')}
                        class="min-w-0 flex-1"
                        onInput={(value) => {
                          setModelQuery(value)
                          void loadModels(true)
                        }}
                      />
                      <Show when={editor.source !== 'pi-builtin'}>
                        <IconButton
                          icon="refresh"
                          label={props.t('modelRefresh')}
                          onClick={() => void loadModels(true, true)}
                        />
                      </Show>
                    </div>
                    <Show when={modelError() !== ''}>
                      <p class="px-3 pb-2 text-badge text-ink-3" role="status">
                        {modelError()}
                      </p>
                    </Show>
                    <div class="max-h-[260px] overflow-y-auto px-1 pb-1">
                      <Show
                        when={!modelLoading()}
                        fallback={
                          <p class="px-2 py-2 text-badge text-ink-3">{props.t('loading')}</p>
                        }
                      >
                        <For each={models()}>
                          {(entry) => (
                            <button
                              type="button"
                              class={LIST_ROW}
                              onClick={() => chooseModel(entry)}
                            >
                              <div class="min-w-0">
                                <p class="truncate text-meta text-ink">{entry.name}</p>
                                <p class={mono}>
                                  {entry.id}
                                  {entry.contextWindow === undefined
                                    ? ''
                                    : ` · ${compactCount(entry.contextWindow)}`}
                                </p>
                              </div>
                              <Show when={entry.supportsVision}>
                                <span class={badgeNeutral}>{props.t('modelVision')}</span>
                              </Show>
                            </button>
                          )}
                        </For>
                        <Show when={models().length === 0}>
                          <p class="px-2 py-2 text-badge text-ink-3">
                            {props.t('modelNoModelMatch')}
                          </p>
                        </Show>
                      </Show>
                    </div>
                    <Show when={models().length > 0 && models().length < modelTotal()}>
                      <button
                        type="button"
                        class="w-full border-t border-line px-3 py-2 text-left text-badge text-ink-3 hover:bg-hover hover:text-ink"
                        onClick={() => void loadModels(false)}
                      >
                        {props.t('modelLoadMore')}
                      </button>
                    </Show>
                    <Show when={editor.source === 'custom'}>
                      <div class="flex items-end gap-2 border-t border-line p-2">
                        <Field label={props.t('modelManualModelId')}>
                          {(manualControl) => (
                            <TextInput
                              {...manualControl}
                              mono
                              value={manualModel()}
                              placeholder={props.t('modelModelId')}
                              onInput={setManualModel}
                            />
                          )}
                        </Field>
                        <Button variant="secondary" size="sm" onClick={useManualModel}>
                          {props.t('modelUseManual')}
                        </Button>
                      </div>
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </Field>

          <Show when={editor.source !== 'pi-builtin'}>
            <label class="flex items-start gap-2 text-meta text-ink-2">
              <input
                type="checkbox"
                class="mt-0.5 size-3.5 accent-[var(--hx-accent)]"
                checked={editor.supportsVision}
                onChange={(event) => patchEditor({ supportsVision: event.currentTarget.checked })}
              />
              <span>
                {props.t('modelVisionToggle')}
                <span class="block text-badge text-ink-3">{props.t('modelVisionHint')}</span>
              </span>
            </label>
          </Show>

          <Show when={editor.source === 'pi-builtin' && editor.modelId !== ''}>
            <p class="text-badge text-ink-3">
              {props.t('modelVision')}:{' '}
              {editor.supportsVision
                ? props.t('modelVisionSupported')
                : props.t('modelVisionUnsupported')}
            </p>
          </Show>

          <button
            type="button"
            class="flex items-center gap-1 text-meta text-ink-3 hover:text-ink"
            aria-expanded={editor.advanced ? 'true' : 'false'}
            onClick={() => patchEditor({ advanced: !editor.advanced })}
          >
            <Icon name="chevronDown" size={14} class={editor.advanced ? 'rotate-180' : ''} />
            {props.t('modelAdvanced')}
          </button>

          <Show when={editor.advanced}>
            <Show when={editor.source !== 'custom'}>
              <div class={twoUp}>
                <Field label={props.t('modelBaseUrl')}>
                  {(control) => (
                    <TextInput
                      {...control}
                      mono
                      value={editor.baseUrl}
                      inputmode="url"
                      placeholder="https://proxy.example.com/v1"
                      onInput={(value) => patchEditor({ baseUrl: value })}
                    />
                  )}
                </Field>
                <Show when={editor.source === 'curated-custom'}>
                  <Field label={props.t('modelApi')}>
                    {(control) => (
                      <SelectInput
                        {...control}
                        value={editor.api}
                        onChange={(value) => patchEditor({ api: value })}
                        options={API_OPTIONS}
                      />
                    )}
                  </Field>
                </Show>
              </div>
            </Show>

            <div class={twoUp}>
              <Field label={props.t('modelContextWindow')}>
                {(control) => (
                  <TextInput
                    {...control}
                    value={editor.contextWindow}
                    inputmode="numeric"
                    placeholder="1000000"
                    onInput={(value) => patchEditor({ contextWindow: value })}
                  />
                )}
              </Field>
              <Field label={props.t('modelMaxTokens')}>
                {(control) => (
                  <TextInput
                    {...control}
                    value={editor.maxTokens}
                    inputmode="numeric"
                    placeholder="384000"
                    onInput={(value) => patchEditor({ maxTokens: value })}
                  />
                )}
              </Field>
            </div>

            <Field label={props.t('modelThinking')}>
              {(control) => (
                <SelectInput
                  {...control}
                  value={editor.thinkingLevel}
                  onChange={(value) => patchEditor({ thinkingLevel: value })}
                  options={THINKING_OPTIONS.map((level) => ({
                    value: level,
                    label: level === '' ? props.t('modelThinkingDefault') : level,
                  }))}
                />
              )}
            </Field>
          </Show>

          <label class="flex items-center gap-2 text-meta text-ink-2">
            <input
              type="checkbox"
              class="size-3.5 accent-[var(--hx-accent)]"
              checked={editor.makeCurrent}
              onChange={(event) => patchEditor({ makeCurrent: event.currentTarget.checked })}
            />
            {props.t('modelUseThisModel')}
          </label>

          <div class="flex items-center justify-end gap-2 border-t border-line pt-3">
            <Show when={editor.saveError !== ''}>
              <p class="mr-auto text-badge text-danger" role="alert" title={editor.saveDetail}>
                {editor.saveError}
              </p>
            </Show>
            <Button variant="ghost" onClick={closeEditor}>
              {props.t('cancel')}
            </Button>
            <Button type="submit" disabled={editor.saving || !canSave()}>
              {props.t('save')}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleteTarget() !== undefined}
        onClose={() => setDeleteTarget(undefined)}
        title={props.t('modelDeleteTitle')}
        closeLabel={props.t('close')}
      >
        <div class="flex flex-col gap-3">
          <p class="text-meta text-ink-2">
            {props.t('modelDeleteBody', {
              name: deleteTarget()?.name ?? deleteTarget()?.id ?? '',
            })}
          </p>
          <Show when={deleteError() !== ''}>
            <p class="text-badge text-danger" role="alert" title={deleteError()}>
              {props.t('modelDeleteFailed')}
            </p>
          </Show>
          <div class="flex items-center justify-end gap-2">
            <Button variant="ghost" onClick={() => setDeleteTarget(undefined)}>
              {props.t('cancel')}
            </Button>
            <Button variant="danger" disabled={deleting()} onClick={() => void confirmDelete()}>
              {props.t('modelDelete')}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  )
}
