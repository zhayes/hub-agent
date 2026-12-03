import { useNavigate } from '@solidjs/router'
import { createEffect, For, Show } from 'solid-js'
import { settingsReturnPath } from '../../app/settings'
import { useApp } from '../../app/store'
import { Icon, type IconName } from '../../components/ui/Icon'
import { IconButton } from '../../components/ui/IconButton'
import type { Locale, MessageKey, Translator } from '../../shared/i18n'
import type { ThemeController, ThemePreference } from '../../shared/theme'
import { RegistryView } from '../registry/RegistryView'
import { ConnectionsPanel } from './ConnectionsPanel'
import { ModelSettings } from './ModelSettings'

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
              <ConnectionsPanel t={app.t} />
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
