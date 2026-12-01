import { useNavigate } from '@solidjs/router'
import { createEffect, createSignal, For, onSettled, Show } from 'solid-js'
import { settingsReturnPath } from '../../app/settings'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { Dialog } from '../../components/ui/Dialog'
import { Field } from '../../components/ui/Field'
import { Icon, type IconName } from '../../components/ui/Icon'
import { IconButton } from '../../components/ui/IconButton'
import { SelectInput, type SelectOption } from '../../components/ui/SelectInput'
import { TextInput } from '../../components/ui/TextInput'
import { toast } from '../../components/ui/Toaster'
import { type ModelConfigView, type ProviderSummary, settingsApi } from '../../shared/api'
import type { Locale, MessageKey, Translator } from '../../shared/i18n'
import type { ThemeController, ThemePreference } from '../../shared/theme'
import { RegistryView } from '../registry/RegistryView'
import {
  isCustomProvider,
  MODEL_PRESETS,
  type ModelPreset,
  presetById,
  SUGGESTED_PRESET,
} from './model-presets'

/**
 * 分区注册表：加一个分区 = 这里加一行 + 下面加一个 `<Show>` 分支。
 * 导航、深链校验、active 态都从这里派生，不再各写一份。
 */
const SECTIONS = [
  { key: 'general', icon: 'settings', label: 'settingsGeneral' },
  { key: 'model', icon: 'key', label: 'settingsModel' },
  { key: 'agents', icon: 'plug', label: 'settingsAgents' },
  { key: 'connections', icon: 'globe', label: 'settingsConnections' },
] as const satisfies ReadonlyArray<{ key: string; icon: IconName; label: MessageKey }>

export type SettingsSection = (typeof SECTIONS)[number]['key']

/** 深链参数校验：未知分区回落到 general，而不是 404。 */
export function isSettingsSection(value: string | undefined): value is SettingsSection {
  return SECTIONS.some((item) => item.key === value)
}

const navRow =
  'flex h-[32px] w-full items-center gap-2 rounded-control px-2 text-meta transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const navIdle = 'font-medium text-ink-2 hover:bg-hover hover:text-ink'
const navActive = 'bg-active font-semibold text-ink'

/**
 * 设置是**独立页面**（ADR 0039），不再是叠在当前页面上的全局弹框（原 ADR 0033 §2.5）。
 *
 * 左导航 + 右内容，内容**独立滚动**，高度由视口决定而不是写死档位——
 * 这正是把弹框换掉的主要理由：加分区不该再动高度常量。
 * 顶部一行只有「返回 + 设置」，因为设置占满整张纸，外层没有页头可借。
 */
export function SettingsView(props: { section: SettingsSection }) {
  const app = useApp()
  const navigate = useNavigate()

  /* 窄屏时导航变横向可滚动：深链进入某个分区必须把当前项滚进视野。 */
  let nav: HTMLElement | undefined
  createEffect(
    () => props.section,
    (key) => {
      requestAnimationFrame(() => {
        const container = nav
        const active = container?.querySelector<HTMLElement>(`[data-section="${key}"]`)
        if (container === undefined || active === null || active === undefined) return
        const left = active.offsetLeft
        const right = left + active.offsetWidth
        if (left < container.scrollLeft) container.scrollLeft = left - 8
        else if (right > container.scrollLeft + container.clientWidth) {
          container.scrollLeft = right - container.clientWidth + 8
        }
      })
    },
  )

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <header class="flex h-12 flex-none items-center gap-1.5 bg-zone px-2">
        <IconButton
          icon="arrowLeft"
          label={app.t('settingsBack')}
          onClick={() => navigate(settingsReturnPath())}
        />
        <h1 class="min-w-0 truncate text-meta font-semibold text-ink">{app.t('settingsTitle')}</h1>
      </header>

      <div class="flex min-h-0 flex-1 max-[720px]:flex-col">
        <nav
          ref={(node) => {
            nav = node
          }}
          class="flex w-[196px] flex-none flex-col gap-0.5 bg-zone px-2 pb-2 max-[720px]:w-full max-[720px]:flex-row max-[720px]:overflow-x-auto max-[720px]:pb-0.5"
          aria-label={app.t('settingsTitle')}
        >
          <For each={SECTIONS}>
            {(item) => (
              <a
                href={`/settings/${item.key}`}
                data-section={item.key}
                class={`${navRow} max-[720px]:w-auto max-[720px]:whitespace-nowrap ${
                  props.section === item.key ? navActive : navIdle
                }`}
                aria-current={props.section === item.key ? 'page' : undefined}
              >
                <Icon name={item.icon} size={15} class="shrink-0" />
                <span class="truncate">{app.t(item.label)}</span>
              </a>
            )}
          </For>
        </nav>

        <div class="min-h-0 flex-1 overflow-y-auto bg-surface">
          {/* 720 量度（UI-SPEC §12）：宽屏下不把设置行拉散。 */}
          <div class="mx-auto w-full max-w-[720px] px-6 pb-6 max-[720px]:px-4">
            <Show when={props.section === 'general'}>
              <GeneralSettings
                theme={app.theme}
                locale={app.locale()}
                t={app.t}
                onLocale={app.setLocale}
              />
            </Show>
            <Show when={props.section === 'model'}>
              <ModelSettings t={app.t} />
            </Show>
            <Show when={props.section === 'agents'}>
              <RegistryView />
            </Show>
            <Show when={props.section === 'connections'}>
              <p class="text-meta text-ink-3">
                跨机连接（A2A）将在 Step 6 按 runs-first 重写；当前仅保留本地编排。
              </p>
            </Show>
          </div>
        </div>
      </div>
    </div>
  )
}

/* P5 §3.5：内容上下布局——[图标 18] 标题 13/600 在上，控件在下并与标题文字同基线（缩进 26）。 */
const section = 'pb-5 pt-[18px]'
const sectionNext = 'pb-5 pt-0.5'
const sectionHead = 'mb-2.5 flex items-center gap-2'
const sectionBody = 'ml-[26px]'

/* No preflight, so the fieldset's UA border/margin/padding must be reset here. */
const segmented = 'm-0 inline-flex w-fit items-center gap-0.5 rounded-control bg-subtle p-0.5'

const segment =
  'inline-flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 text-[12px] text-ink-2 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'

const segmentActive = 'bg-surface font-medium text-ink shadow-card'

const themeOptions: ThemePreference[] = ['system', 'light', 'dark']
const localeOptions: Locale[] = ['en-US', 'zh-CN']

function GeneralSettings(props: {
  theme: ThemeController
  locale: Locale
  t: Translator
  onLocale: (locale: Locale) => void
}) {
  return (
    <div class="w-full">
      <section class={section}>
        <div class={sectionHead}>
          <Icon name="sun" size={18} class="text-ink-3" />
          <h2 class="text-meta font-semibold text-ink">{props.t('settingsAppearance')}</h2>
        </div>
        <div class={`${sectionBody} flex flex-col gap-2`}>
          <fieldset class={segmented} aria-label={props.t('theme')}>
            <For each={themeOptions}>
              {(theme) => (
                <button
                  type="button"
                  class={`${segment} ${props.theme.theme() === theme ? segmentActive : ''}`}
                  aria-pressed={props.theme.theme() === theme ? 'true' : 'false'}
                  onClick={() => props.theme.setTheme(theme)}
                >
                  <Icon
                    name={theme === 'light' ? 'sun' : theme === 'dark' ? 'moon' : 'monitor'}
                    size={14}
                  />
                  {theme === 'system'
                    ? props.t('themeSystem')
                    : theme === 'light'
                      ? props.t('themeLight')
                      : props.t('themeDark')}
                </button>
              )}
            </For>
          </fieldset>
        </div>
      </section>

      <section class={sectionNext}>
        <div class={sectionHead}>
          <Icon name="globe" size={18} class="text-ink-3" />
          <h2 class="text-meta font-semibold text-ink">{props.t('settingsLanguage')}</h2>
        </div>
        <div class={`${sectionBody} flex flex-col gap-2`}>
          <fieldset class={segmented} aria-label={props.t('language')}>
            <For each={localeOptions}>
              {(locale) => (
                <button
                  type="button"
                  class={`${segment} ${props.locale === locale ? segmentActive : ''}`}
                  aria-pressed={props.locale === locale ? 'true' : 'false'}
                  onClick={() => props.onLocale(locale)}
                >
                  <Icon name="globe" size={14} />
                  {locale === 'en-US' ? props.t('languageEnglish') : props.t('languageChinese')}
                </button>
              )}
            </For>
          </fieldset>
        </div>
      </section>
    </div>
  )
}

/** Pi 认识的四种 API 协议（models.json 的 `api` 字段）。 */
const apiOptions = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const

/** 空字符串 = 不写 defaultThinkingLevel，沿用模型默认。 */
const thinkingOptions = ['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const twoUp = 'grid grid-cols-2 gap-3 max-[560px]:grid-cols-1'
const cardRow =
  'flex min-h-[38px] items-center justify-between gap-2.5 rounded-control px-2.5 transition-colors hover:bg-hover'
/* 状态（默认 / 已授权）用 10px accent 文本，不再铺灰块徽章（§3.5）。 */
const statusText = 'shrink-0 text-[10px] font-semibold leading-none tracking-wide'
const badgeNeutral = `${statusText} text-ink-3`
const badgeAccent = `${statusText} text-accent`
const addRow =
  'flex h-[38px] w-full items-center gap-2 rounded-control px-2.5 text-left text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'

function ModelSettings(props: { t: Translator }) {
  const [model, setModel] = createSignal<ModelConfigView>()
  const [providers, setProviders] = createSignal<ProviderSummary[]>([])
  const [listError, setListError] = createSignal('')

  /* 编辑器：`editingId === ''` 表示新增。 */
  const [editorOpen, setEditorOpen] = createSignal(false)
  const [editingId, setEditingId] = createSignal('')
  const [providerId, setProviderId] = createSignal('')
  const [providerName, setProviderName] = createSignal('')
  const [baseUrl, setBaseUrl] = createSignal('')
  const [apiName, setApiName] = createSignal<string>(apiOptions[0])
  const [modelId, setModelId] = createSignal('')
  const [apiKey, setApiKey] = createSignal('')
  const [keySet, setKeySet] = createSignal(false)
  const [keyCleared, setKeyCleared] = createSignal(false)
  const [revealKey, setRevealKey] = createSignal(false)
  const [contextWindow, setContextWindow] = createSignal('')
  const [maxTokens, setMaxTokens] = createSignal('')
  const [thinkingLevel, setThinkingLevel] = createSignal('')
  const [makeDefault, setMakeDefault] = createSignal(true)
  const [saving, setSaving] = createSignal(false)
  const [saveError, setSaveError] = createSignal('')
  const [saveDetail, setSaveDetail] = createSignal('')

  const [deleteTarget, setDeleteTarget] = createSignal<ProviderSummary>()
  const [deleting, setDeleting] = createSignal(false)
  const [deleteError, setDeleteError] = createSignal('')

  const apply = (next: { model: ModelConfigView; providers: ProviderSummary[] }): void => {
    setModel(next.model)
    setProviders(next.providers)
    setListError('')
  }

  onSettled(() => {
    void settingsApi
      .model()
      .then(apply)
      .catch((cause) => setListError(cause instanceof Error ? cause.message : String(cause)))
  })

  const keyHint = (): string => {
    if (!keySet() || keyCleared()) return props.t('modelApiKeyUnset')
    return props.t('modelApiKeySet')
  }

  const fillPreset = (preset: ModelPreset): void => {
    /* 只在新增时整体覆盖，编辑已有 provider 时切预设没有意义。 */
    if (preset.custom) {
      setProviderId('')
      setProviderName('')
      setBaseUrl('')
      setModelId('')
      return
    }
    setProviderId(preset.id)
    setProviderName(preset.providerName)
    setBaseUrl(preset.baseUrl)
    setApiName(preset.api)
    setModelId(preset.modelId)
    if (preset.apiKey !== undefined) setApiKey(preset.apiKey)
  }

  const resetEditor = (): void => {
    setProviderId('')
    setProviderName('')
    setBaseUrl('')
    setApiName(apiOptions[0])
    setModelId('')
    setApiKey('')
    setKeySet(false)
    setKeyCleared(false)
    setRevealKey(false)
    setContextWindow('')
    setMaxTokens('')
    setThinkingLevel('')
    setSaveError('')
    setSaveDetail('')
  }

  const openAdd = (preset: ModelPreset = SUGGESTED_PRESET): void => {
    setEditingId('')
    resetEditor()
    setMakeDefault(providers().length === 0)
    fillPreset(preset)
    setEditorOpen(true)
  }

  const openEdit = (provider: ProviderSummary): void => {
    setEditingId(provider.providerId)
    resetEditor()
    setProviderId(provider.providerId)
    setProviderName(provider.name ?? '')
    setBaseUrl(provider.baseUrl ?? '')
    setApiName(provider.api ?? apiOptions[0])
    setModelId(provider.modelId ?? '')
    setKeySet(provider.apiKeySet)
    setContextWindow(provider.contextWindow === undefined ? '' : String(provider.contextWindow))
    setMaxTokens(provider.maxTokens === undefined ? '' : String(provider.maxTokens))
    setThinkingLevel(provider.thinkingLevel ?? '')
    setMakeDefault(provider.isDefault)
    setEditorOpen(true)
  }

  /* 数字字段留空 = 不写该字段（沿用 Pi 默认），非法值直接拦在本地。 */
  const parseCount = (raw: string): number | null | undefined => {
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    const value = Number(trimmed)
    return Number.isInteger(value) && value > 0 ? value : null
  }

  const submit = async (): Promise<void> => {
    if (saving()) return
    setSaveError('')
    setSaveDetail('')
    const id = providerId().trim()
    const value = modelId().trim()
    if (id === '' || value === '') {
      setSaveError(props.t('modelRequired'))
      return
    }

    const context = parseCount(contextWindow())
    const tokens = parseCount(maxTokens())
    if (context === null || tokens === null) {
      setSaveError(props.t('modelRequired'))
      return
    }

    setSaving(true)
    try {
      const result = await settingsApi.saveModel({
        providerId: id,
        modelId: value,
        providerName: providerName().trim(),
        baseUrl: baseUrl().trim(),
        api: apiName(),
        makeDefault: makeDefault(),
        ...(context === undefined ? {} : { contextWindow: context }),
        ...(tokens === undefined ? {} : { maxTokens: tokens }),
        thinkingLevel: makeDefault() && thinkingLevel() !== '' ? thinkingLevel() : null,
        ...(keyCleared() ? { apiKey: '' } : apiKey() === '' ? {} : { apiKey: apiKey() }),
      })
      apply(result)
      setEditorOpen(false)
      toast(props.t('settingsSaved'))
    } catch (cause) {
      setSaveError(props.t('modelSaveFailed'))
      setSaveDetail(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    const target = deleteTarget()
    if (target === undefined || deleting()) return
    setDeleteError('')
    setDeleting(true)
    try {
      apply(await settingsApi.deleteProvider(target.providerId))
      setDeleteTarget(undefined)
      toast(`${target.name ?? target.providerId} · ${props.t('modelDelete')}`)
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setDeleting(false)
    }
  }

  const presetOptions = (): SelectOption[] =>
    MODEL_PRESETS.map((preset) => ({
      value: preset.id,
      label: preset.custom ? props.t('modelCustom') : preset.label,
    }))

  const apiSelectOptions = (): SelectOption[] =>
    apiOptions.map((api) => ({ value: api, label: api }))

  const thinkingSelectOptions = (): SelectOption[] =>
    thinkingOptions.map((level) => ({
      value: level,
      label: level === '' ? props.t('modelThinkingDefault') : level,
    }))

  return (
    <div class="w-full">
      <Show when={model() !== undefined}>
        <p class="pb-1 text-badge text-ink-3">
          {props.t('modelProvider')}: {model()?.providerId ?? ''} · {model()?.modelId ?? ''}
        </p>
      </Show>
      <section class={section}>
        <div class={sectionHead}>
          <Icon name="key" size={18} class="text-ink-3" />
          <h2 class="text-meta font-semibold text-ink">{props.t('settingsModel')}</h2>
        </div>
        <div class="ml-4 flex max-w-[560px] flex-col gap-1">
          <Show
            when={listError() === ''}
            fallback={<p class="text-badge text-danger">{props.t('modelSaveFailed')}</p>}
          >
            <Show when={providers().length === 0}>
              {/* 空列表给一个建议项：点「配置」就把 DeepSeek 预填进表单。 */}
              <div class={cardRow}>
                <div class="flex min-w-0 items-center gap-2">
                  <span class="truncate text-body font-medium text-ink">
                    {SUGGESTED_PRESET.label}
                  </span>
                  <span class={badgeNeutral}>{props.t('modelApiKeyUnset')}</span>
                </div>
                <Button variant="secondary" size="sm" onClick={() => openAdd()}>
                  {props.t('modelConfigure')}
                </Button>
              </div>
            </Show>

            <For each={providers()}>
              {(provider) => (
                <div class={cardRow}>
                  <div class="min-w-0">
                    <div class="flex items-center gap-2">
                      <span class="truncate text-body font-medium text-ink">
                        {provider.name ?? provider.providerId}
                      </span>
                      <Show when={isCustomProvider(provider.providerId)}>
                        <span class={badgeNeutral}>{props.t('modelCustom')}</span>
                      </Show>
                      <Show when={provider.isDefault}>
                        <span class={badgeAccent}>{props.t('modelDefault')}</span>
                      </Show>
                      <span
                        class={`${statusText} ${provider.apiKeySet ? 'text-accent' : 'text-ink-3'}`}
                      >
                        {provider.apiKeySet
                          ? props.t('modelApiKeySet')
                          : props.t('modelApiKeyUnset')}
                      </span>
                    </div>
                    <p class="mt-0.5 truncate font-mono text-badge text-ink-3">
                      {provider.providerId}
                      {provider.modelId === undefined ? '' : ` · ${provider.modelId}`}
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center gap-0.5">
                    <IconButton
                      icon="edit"
                      label={props.t('modelEdit')}
                      onClick={() => openEdit(provider)}
                    />
                    <IconButton
                      icon="trash"
                      label={props.t('modelDelete')}
                      class="hover:text-danger"
                      onClick={() => {
                        setDeleteError('')
                        setDeleteTarget(provider)
                      }}
                    />
                  </div>
                </div>
              )}
            </For>

            <button type="button" class={addRow} onClick={() => openAdd()}>
              <Icon name="plus" size={14} />
              {props.t('modelAddProvider')}
            </button>
          </Show>
        </div>
      </section>

      <Dialog
        open={editorOpen()}
        onClose={() => setEditorOpen(false)}
        title={editingId() === '' ? props.t('modelAddProvider') : props.t('modelEdit')}
        closeLabel={props.t('close')}
      >
        <form
          class="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <Show when={editingId() === ''}>
            <Field label={props.t('modelPreset')}>
              {(control) => (
                <SelectInput
                  {...control}
                  value={MODEL_PRESETS.find((preset) => preset.id === providerId())?.id ?? 'custom'}
                  onChange={(value) => {
                    const preset = presetById(value)
                    if (preset !== undefined) fillPreset(preset)
                  }}
                  options={presetOptions()}
                />
              )}
            </Field>
          </Show>

          <div class={twoUp}>
            <Field label={props.t('modelProvider')}>
              {(control) => (
                <TextInput
                  {...control}
                  mono
                  autofocus
                  value={providerId()}
                  placeholder="deepseek"
                  onInput={setProviderId}
                />
              )}
            </Field>
            <Field label={props.t('modelName')}>
              {(control) => (
                <TextInput
                  {...control}
                  value={providerName()}
                  placeholder="DeepSeek"
                  onInput={setProviderName}
                />
              )}
            </Field>
          </div>

          <Field label={props.t('modelBaseUrl')}>
            {(control) => (
              <TextInput
                {...control}
                mono
                value={baseUrl()}
                inputmode="url"
                placeholder="https://api.deepseek.com/v1"
                onInput={setBaseUrl}
              />
            )}
          </Field>

          <div class={twoUp}>
            <Field label={props.t('modelApi')}>
              {(control) => (
                <SelectInput
                  {...control}
                  value={apiName()}
                  onChange={setApiName}
                  options={apiSelectOptions()}
                />
              )}
            </Field>
            <Field label={props.t('modelModelId')}>
              {(control) => (
                <TextInput
                  {...control}
                  mono
                  value={modelId()}
                  placeholder="deepseek-chat"
                  onInput={setModelId}
                />
              )}
            </Field>
          </div>

          <Field label={props.t('modelApiKey')} hint={keyHint()}>
            {(control) => (
              <div class="flex items-center gap-1.5">
                <TextInput
                  {...control}
                  class="min-w-0 flex-1"
                  type={revealKey() ? 'text' : 'password'}
                  value={apiKey()}
                  onInput={(value) => {
                    setKeyCleared(false)
                    setApiKey(value)
                  }}
                />
                <IconButton
                  icon={revealKey() ? 'eyeOff' : 'eye'}
                  label={props.t(revealKey() ? 'hideSecret' : 'showSecret')}
                  onClick={() => setRevealKey((value) => !value)}
                />
                <Show when={keySet() && !keyCleared()}>
                  <IconButton
                    icon="x"
                    label={props.t('modelClearKey')}
                    onClick={() => {
                      setKeyCleared(true)
                      setApiKey('')
                    }}
                  />
                </Show>
              </div>
            )}
          </Field>

          <div class={twoUp}>
            <Field label={props.t('modelContextWindow')}>
              {(control) => (
                <TextInput
                  {...control}
                  value={contextWindow()}
                  inputmode="numeric"
                  placeholder="128000"
                  onInput={setContextWindow}
                />
              )}
            </Field>
            <Field label={props.t('modelMaxTokens')}>
              {(control) => (
                <TextInput
                  {...control}
                  value={maxTokens()}
                  inputmode="numeric"
                  placeholder="16384"
                  onInput={setMaxTokens}
                />
              )}
            </Field>
          </div>

          <Field label={props.t('modelThinking')}>
            {(control) => (
              <SelectInput
                {...control}
                value={thinkingLevel()}
                onChange={setThinkingLevel}
                options={thinkingSelectOptions()}
              />
            )}
          </Field>

          <label class="flex items-center gap-2 text-meta text-ink-2">
            <input
              type="checkbox"
              class="size-3.5 accent-[var(--hx-accent)]"
              checked={makeDefault()}
              onChange={(event) => setMakeDefault(event.currentTarget.checked)}
            />
            {props.t('modelDefault')}
          </label>

          <div class="flex items-center justify-end gap-2 border-t border-line pt-3">
            <Show when={saveError() !== ''}>
              <p class="mr-auto text-badge text-danger" role="alert" title={saveDetail()}>
                {saveError()}
              </p>
            </Show>
            <Button variant="ghost" onClick={() => setEditorOpen(false)}>
              {props.t('cancel')}
            </Button>
            <Button type="submit" disabled={saving()}>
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
              name: deleteTarget()?.name ?? deleteTarget()?.providerId ?? '',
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
