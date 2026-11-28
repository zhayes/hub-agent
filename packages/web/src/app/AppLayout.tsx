import { useLocation, useNavigate } from '@solidjs/router'
import { dynamic, type JSX } from '@solidjs/web'
import { createEffect, createSignal, onCleanup, onFlush, onSettled, Show } from 'solid-js'
import type { CommandPaletteProps, PaletteGroup } from '../components/ui/CommandPalette'
import { Icon } from '../components/ui/Icon'
import { IconButton } from '../components/ui/IconButton'
import { Toaster } from '../components/ui/Toaster'
import { SettingsDialog } from '../features/settings/SettingsDialog'
import { InspectorPanel } from './InspectorPanel'
import { inspector } from './inspector'
import { Sidebar } from './Sidebar'
import { settings } from './settings'
import { shell } from './shell'
import { useApp } from './store'

/* The palette drags the SDK's command + dialog + popup foundation (~180 kB) into
   whatever chunk imports it, so it only loads once someone presses ⌘K. */
const LazyCommandPalette = dynamic(() =>
  import('../components/ui/CommandPalette').then((module) => module.CommandPalette),
) as unknown as (props: CommandPaletteProps) => JSX.Element

/**
 * 控制台外壳：左栏（工作区）· 中栏（正在做的事）· 右栏（运行详情）。
 *
 * 没有顶栏。顶栏的问题不是高，而是它把“我在哪个工作区、跑着什么”切成两处：
 * 导航在上、会话在抽屉里、注意力又是一颗胶囊。现在三件事各归一栏：
 * 换工作区在左，干活在中，看证据在右；注意力只在左栏出现，且没有待办时不出现。
 */
export function AppLayout(props: { children?: JSX.Element }) {
  const app = useApp()
  const location = useLocation()
  const navigate = useNavigate()
  const path = () => location.pathname
  const [paletteOpen, setPaletteOpen] = createSignal(false)
  const [paletteLoaded, setPaletteLoaded] = createSignal(false)
  const [sidebarOpen, setSidebarOpen] = createSignal(false)
  let drawerEl: HTMLDivElement | undefined

  /* 抽屉要有自己的 Escape 与初始焦点：按钮在抽屉外，键盘事件不会自己传进来。 */
  createEffect(
    () => sidebarOpen(),
    (open) => {
      if (!open) return
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') setSidebarOpen(false)
      }
      window.addEventListener('keydown', onKey)
      onCleanup(() => window.removeEventListener('keydown', onKey))
      queueMicrotask(() => drawerEl?.focus())
    },
  )

  const isChat = (): boolean => path() === '/' || path().startsWith('/chat')

  const title = (): string => {
    if (path().startsWith('/agents') || path().startsWith('/registry')) return app.t('agents')
    if (path().startsWith('/approvals')) return app.t('approvals')
    if (path().startsWith('/settings')) return app.t('settings')
    if (isChat()) return app.t('chat')
    return app.t('tasks')
  }

  /* 浮层挂在 layout 上，路由不会把它卸载：跳转时必须自己关掉。
     右栏同理：离开“这次运行”的深链就收起，不把上一份报告带到新页面里。 */
  createEffect(
    () => path(),
    (current) => {
      setPaletteOpen(false)
      setSidebarOpen(false)
      /* 记住“真实页面”，供 /settings 深链 replace 回来；settings 与 registry 本身不算。 */
      if (!current.startsWith('/settings') && current !== '/registry')
        settings.rememberPath(current)
      if (!current.startsWith('/tasks/')) inspector.close()
    },
  )

  /* 弹框关闭后把焦点还给打开它的控件（设置不再是一个页面，没有路由级焦点处理）。 */
  let settingsTrigger: HTMLElement | undefined
  createEffect(
    () => settings.open(),
    (isOpen) => {
      if (isOpen) {
        settingsTrigger =
          document.activeElement instanceof HTMLElement ? document.activeElement : undefined
      } else if (settingsTrigger !== undefined) {
        settingsTrigger.focus()
        settingsTrigger = undefined
      }
    },
  )

  /* Cmd/Ctrl+K anywhere in the console; the dialog owns Escape and focus return.
     Cmd/Ctrl+B 折叠左栏，加 Alt 折叠右栏（§12.3：键盘触发不加过渡）。 */
  onSettled(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        setPaletteLoaded(true)
        setPaletteOpen((open) => !open)
        return
      }
      if (event.code === 'KeyB' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        if (event.altKey) {
          shell.toggleRight(true)
          return
        }
        /* 窄屏的左栏是抽屉（≤960px）：快捷键召回它，而不是折叠一个看不见的栏。 */
        if (window.matchMedia('(max-width: 960px)').matches) setSidebarOpen(true)
        else shell.toggleLeft(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const paletteGroups = (): PaletteGroup[] => [
    {
      label: app.t('primaryNavigation'),
      items: [
        { value: 'nav:/chat', label: app.t('navChat') },
        { value: 'nav:/agents', label: app.t('navAgents') },
        { value: 'nav:/tasks', label: app.t('navTasks') },
        { value: 'nav:/approvals', label: app.t('navApprovals') },
        { value: 'nav:/settings', label: app.t('navSettings') },
      ],
    },
    {
      label: app.t('paletteMore'),
      items: [
        { value: 'action:theme', label: app.t('theme'), hint: app.theme.theme() },
        {
          value: 'action:language',
          label: app.t('language'),
          hint: app.locale() === 'zh-CN' ? '中' : 'EN',
        },
        { value: 'action:refresh', label: app.t('refresh'), hint: '⌘R' },
      ],
    },
  ]

  const runPalette = (value: string): void => {
    onFlush(() => setPaletteOpen(false))
    /* 设置是弹框，不是目的地：不导航，直接在当前的页面上打开。 */
    if (value === 'nav:/settings') {
      settings.show()
      return
    }
    if (value.startsWith('nav:')) {
      navigate(value.slice(4))
      return
    }
    if (value === 'action:theme') app.theme.cycleTheme()
    else if (value === 'action:language')
      app.setLocale(app.locale() === 'zh-CN' ? 'en-US' : 'zh-CN')
    else if (value === 'action:refresh') void app.refresh()
  }

  return (
    <div class="h-dvh bg-desk" style={{ padding: '8px' }}>
      <Toaster />
      {/* 整窗是一张圆角纸（§12）：纸外只露 8px 桌面，纸内三栏靠色阶分区，一条分栏线都不画。 */}
      <div
        class="hx-shell relative flex h-full min-h-0 overflow-hidden rounded-shell bg-surface"
        data-instant={shell.instant() ? '' : undefined}
      >
        <Show when={paletteLoaded()}>
          <LazyCommandPalette
            open={paletteOpen()}
            onOpenChange={setPaletteOpen}
            title={app.t('command')}
            placeholder={app.t('palettePlaceholder')}
            empty={app.t('paletteEmpty')}
            groups={paletteGroups()}
            onRun={runPalette}
          />
        </Show>

        {/* ≥961px 常驻左栏；再窄就变成可召回的抽屉（拇指区，不抢正文宽度）。 */}
        <div class="hidden min-h-0 min-[961px]:flex">
          <Sidebar locale={app.locale()} t={app.t} collapsed={shell.leftCollapsed()} />
        </div>

        <Show when={sidebarOpen()}>
          <div
            class="absolute inset-0 z-40 bg-ink/25"
            aria-hidden="true"
            onClick={() => setSidebarOpen(false)}
          />
          <div
            ref={(node) => {
              drawerEl = node
            }}
            tabindex="-1"
            class="hx-drawer absolute inset-y-0 left-0 z-50 flex max-w-[88vw] flex-col bg-zone focus:outline-none"
            role="dialog"
            aria-label={app.t('primaryNavigation')}
          >
            <Sidebar
              locale={app.locale()}
              t={app.t}
              collapsed={false}
              onNavigate={() => setSidebarOpen(false)}
            />
          </div>
        </Show>

        <div class="relative flex min-h-0 min-w-0 flex-1">
          <main class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
            {/* 窄屏才有的条：左栏收进抽屉后，需要一个召回入口与当前页面名。 */}
            <div class="flex h-12 flex-none items-center gap-1.5 px-2 min-[961px]:hidden">
              <IconButton
                icon="panelLeft"
                label={app.t('toggleSidebar')}
                onClick={() => setSidebarOpen(true)}
              />
              <span class="min-w-0 flex-1 truncate text-meta font-semibold text-ink">
                {title()}
              </span>
            </div>

            <Show when={app.error() !== ''}>
              <div
                class="mx-3 mb-2 flex flex-none items-center gap-2 rounded-panel bg-danger-soft px-3 py-2 text-meta text-danger"
                role="alert"
              >
                <span class="shrink-0">
                  <Icon name="alert" size={15} />
                </span>
                <span class="min-w-0">
                  {app.t('errorPrefix')}: {app.error()}
                </span>
              </div>
            </Show>

            {/* 页面没有拿到注入的 token，说明它不是 daemon 托管的：给出唯一可执行的动作。 */}
            <Show when={app.token() === '' && !isChat()}>
              <div
                class="mx-3 mb-2 flex flex-none items-center gap-2 rounded-panel bg-subtle px-3 py-2"
                role="status"
              >
                <Icon name="key" size={15} class="shrink-0 text-ink-3" />
                <span class="min-w-0 flex-1 truncate text-meta text-ink-2">
                  <strong class="font-semibold text-ink">{app.t('daemonOfflineTitle')}</strong>
                  {' — '}
                  {app.t('daemonOfflineHint')}
                </span>
              </div>
            </Show>

            <div class="flex min-h-0 flex-1 flex-col">{props.children}</div>
          </main>

          <InspectorPanel locale={app.locale()} t={app.t} />
        </div>
      </div>

      {/* 全局设置弹框：挂在壳层上，不卸载底层页面，也不跟着路由走。 */}
      <Show when={settings.open()}>
        <SettingsDialog
          section={settings.section()}
          onSection={(next) => settings.setSection(next)}
          onClose={() => settings.close()}
          theme={app.theme}
          locale={app.locale()}
          t={app.t}
          onLocale={app.setLocale}
        />
      </Show>
    </div>
  )
}
