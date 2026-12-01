import { useLocation, useNavigate } from '@solidjs/router'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { Icon, type IconName } from '../components/ui/Icon'
import { toast } from '../components/ui/Toaster'
import { draft } from '../features/chat/draft'
import {
  forgetThread,
  readFoldedWorkspaces,
  rememberWorkspace,
  writeFoldedWorkspaces,
} from '../features/chat/store'
import { type ChatThreadSummary, chatApi } from '../shared/api'
import { relativeTime } from '../shared/format'
import type { Locale, Translator } from '../shared/i18n'
import { RAIL_WIDTH, SIDEBAR_WIDTH, shell } from './shell'
import { useApp } from './store'

/**
 * 左栏：工作区与会话（P5 工作纸，docs/design/comps/proposal.css）。
 *
 * 264px、8px 内衬：品牌 40、创建 32、导航行 32、分区标题 26、分组名 22、会话行 28。
 * 分组名的文字与下方会话标题共用 26px 左基线（分组图标 12 + gap 6，行首 8），
 * 待审点绝对定位在 left 11 的槽里，所以加不加点都不动标题。
 *
 * 桌面宽度下可折成 56px 图标条：只留品牌开关、创建、Agent、设置；键盘 ⌘B 直接切换。
 */
export interface SidebarProps {
  locale: Locale
  t: Translator
  /** 桌面折叠：264 ↔ 56 图标条。窄屏抽屉里永远是展开态。 */
  collapsed: boolean
  /** 手机上是抽屉：点完一项就收起来。 */
  onNavigate?: () => void
}

/** 组名只用末段目录名（`hub-agent`），完整路径放 title。 */
function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part !== '')
  return parts.at(-1) ?? path
}

/** 这条会话是不是停在等人（澄清/审批）。 */
function waitingStatus(item: ChatThreadSummary): boolean {
  return (
    item.status === 'waiting' ||
    item.status === 'waiting_input' ||
    item.status === 'waiting_approval'
  )
}

export function Sidebar(props: SidebarProps) {
  const app = useApp()
  const location = useLocation()
  const navigate = useNavigate()
  const [query, setQuery] = createSignal('')
  const [searchOpen, setSearchOpen] = createSignal(false)
  const [menuFor, setMenuFor] = createSignal<string>()
  const [menuPos, setMenuPos] = createSignal({ left: 0, top: 0 })
  const [renamingId, setRenamingId] = createSignal<string>()
  const [renameDraft, setRenameDraft] = createSignal('')
  const [deleting, setDeleting] = createSignal<ChatThreadSummary>()
  const [picking, setPicking] = createSignal(false)
  /* 折叠的工作区（按完整路径）。持久化：切页面/刷新后仍然是用户上次的样子。 */
  const [folded, setFolded] = createSignal<readonly string[]>(readFoldedWorkspaces())
  let searchEl: HTMLInputElement | undefined

  const currentId = (): string | undefined => {
    const match = /^\/chat\/([^/]+)$/.exec(location.pathname)
    return match?.[1]
  }

  const isAgents = (): boolean =>
    location.pathname.startsWith('/agents') || location.pathname.startsWith('/registry')

  const isJobs = (): boolean => location.pathname.startsWith('/jobs')

  /* 设置是独立页面：脚注齿轮变成普通导航，active 态跟着路由走。 */
  const isSettings = (): boolean => location.pathname.startsWith('/settings')

  const go = (href: string): void => {
    navigate(href)
    props.onNavigate?.()
  }

  /* 历史只算“有内容”的会话：空线程（迁移前点“新会话”留下的）不算历史。 */
  const visible = createMemo<ChatThreadSummary[]>(() => {
    const needle = query().trim().toLowerCase()
    return app
      .threads()
      .filter(
        (item) =>
          item.messageCount > 0 &&
          (needle === '' ||
            `${item.title} ${item.lastMessage ?? ''}`.toLowerCase().includes(needle)),
      )
  })

  /**
   * 按工作区分组：同一个目录的会话归在一起。组顺序就是组内最近一条的顺序
   * （服务端已按更新时间倒序），不另算一次排序，避免两个来源对不上。
   */
  const groups = createMemo<Array<{ path: string; items: ChatThreadSummary[] }>>(() => {
    const map = new Map<string, ChatThreadSummary[]>()
    for (const item of visible()) {
      const key = item.worktree ?? ''
      const existing = map.get(key)
      if (existing === undefined) map.set(key, [item])
      else existing.push(item)
    }
    return [...map.entries()].map(([path, items]) => ({ path, items }))
  })

  /* 注意力：会话自己停在等人（runs-first 下没有审批实体）。 */
  const needsYou = (item: ChatThreadSummary): boolean => waitingStatus(item)

  /* 当前会话所在的工作区：切到被折叠的组里时，它要自己展开（否则“跳到会话”后看不到那一行）。 */
  const currentGroupPath = (): string | undefined => {
    const id = currentId()
    if (id === undefined) return undefined
    const item = visible().find((entry) => entry.id === id)
    return item === undefined ? undefined : (item.worktree ?? '')
  }

  /**
   * 折叠状态。搜索时不认它：过滤结果要一次看全，否则“搜到了却看不到”。
   * 当前会话所在的组**不**特殊对待：点它就得能折，折叠期间它的状态照样写在组头图标上。
   */
  const isFolded = (path: string): boolean => query().trim() === '' && folded().includes(path)

  /* 进入一个折叠组里的会话（深链、侧栏搜索、任务页跳回）时，把那个组展开。 */
  createEffect(
    () => currentGroupPath(),
    (path) => {
      if (path === undefined || !folded().includes(path)) return
      const next = folded().filter((item) => item !== path)
      setFolded(next)
      writeFoldedWorkspaces(next)
    },
  )

  const toggleGroup = (path: string): void => {
    const next = isFolded(path) ? folded().filter((item) => item !== path) : [...folded(), path]
    setFolded(next)
    writeFoldedWorkspaces(next)
  }

  /*
   * 组图标反映**状态**，不只是开合：有事等你 > 在跑 > 收起/展开的静态图标。
   * 收起时行都藏起来了，图标是唯一还能说明“这个目录里有活”的地方。
   */
  const groupState = (group: { items: ChatThreadSummary[] }): 'attention' | 'running' | 'idle' => {
    if (group.items.some(needsYou)) return 'attention'
    if (group.items.some((item) => item.status === 'active')) return 'running'
    return 'idle'
  }

  const groupIcon = (group: { path: string; items: ChatThreadSummary[] }): IconName => {
    const state = groupState(group)
    if (state === 'attention') return 'folderDot'
    if (state === 'running') return 'folderSync'
    return isFolded(group.path) ? 'folder' : 'folderOpen'
  }

  const groupTone = (group: { items: ChatThreadSummary[] }): string => {
    const state = groupState(group)
    if (state === 'attention') return 'text-accent'
    if (state === 'running') return 'text-ink-2'
    return 'text-ink-3'
  }

  /**
   * 新建工作区：系统目录框先选目录，再把请求交给对话页（见 features/chat/draft.ts）。
   * 这里不建线程——空会话不是会话，第一条消息才算。
   */
  const newWorkspace = async (): Promise<void> => {
    if (picking()) return
    setPicking(true)
    try {
      const result = await chatApi.pickDirectory()
      const path = result.path
      if (path === undefined || path === '') return
      rememberWorkspace(path)
      draft.begin(path)
      go('/chat')
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPicking(false)
    }
  }

  /**
   * 在指定工作区新开一个对话：不弹目录框，直接拿这个工作区当草稿。
   * 同样不建线程——第一条消息才算会话（与 `newWorkspace` 同一口径）。
   */
  const newThreadIn = (path: string): void => {
    if (path === '') return
    rememberWorkspace(path)
    draft.begin(path)
    go('/chat')
  }

  const openSearch = (): void => {
    setSearchOpen(true)
    queueMicrotask(() => searchEl?.focus())
  }

  /** 搜索态：分区标题隐去，输入框铺满这一行；Esc 还原并清空过滤。 */
  const closeSearch = (): void => {
    setQuery('')
    setSearchOpen(false)
  }

  const beginRename = (item: ChatThreadSummary): void => {
    setMenuFor(undefined)
    setRenamingId(item.id)
    setRenameDraft(item.title)
  }

  const commitRename = async (id: string): Promise<void> => {
    if (renamingId() !== id) return
    const title = renameDraft().trim()
    setRenamingId(undefined)
    if (title === '') return
    try {
      await chatApi.rename(id, title)
      await app.refreshThreads()
      toast(props.t('threadRenamed'))
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const afterRemoval = async (id: string): Promise<void> => {
    forgetThread(id)
    await app.refreshThreads()
    if (currentId() === id) go('/chat')
  }

  const archive = async (item: ChatThreadSummary): Promise<void> => {
    setMenuFor(undefined)
    try {
      await chatApi.archive(item.id)
      await afterRemoval(item.id)
      toast(props.t('threadArchived'))
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const remove = async (item: ChatThreadSummary): Promise<void> => {
    setDeleting(undefined)
    try {
      await chatApi.remove(item.id)
      await afterRemoval(item.id)
      toast(props.t('threadDeleted'))
    } catch (cause) {
      toast(cause instanceof Error ? cause.message : String(cause))
    }
  }

  /* 行宽固定 rail - 16：折叠时文字不重排，只被纸边裁掉（§12.3）。 */
  const itemWidth = (): string => (props.collapsed ? 'w-[40px]' : 'w-[248px]')

  const navClass = (active: boolean): string =>
    `flex h-[32px] items-center rounded-control text-meta transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
      props.collapsed ? 'w-[40px] justify-center px-0' : 'w-[248px] gap-2 px-2'
    } ${
      active
        ? 'bg-active font-semibold text-ink'
        : 'font-medium text-ink-2 hover:bg-hover hover:text-ink'
    }`

  return (
    <aside
      class="hx-collapse relative flex h-full flex-none flex-col gap-0.5 overflow-hidden bg-zone"
      style={{
        width: props.collapsed ? `${RAIL_WIDTH}px` : `${SIDEBAR_WIDTH}px`,
        padding: '8px 8px 10px',
      }}
      aria-label={props.t('appName')}
    >
      <div class="mb-1 flex h-[40px] flex-none items-center gap-2 px-1.5">
        <a
          class={`grid size-[24px] shrink-0 place-items-center rounded-control text-accent transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
            props.collapsed ? 'opacity-0' : ''
          }`}
          href="/chat"
          title={props.t('appName')}
          onClick={() => props.onNavigate?.()}
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="2.7" />
            <circle cx="12" cy="4.2" r="1.7" />
            <circle cx="19" cy="17" r="1.7" />
            <circle cx="5" cy="17" r="1.7" />
            <path d="M12 6.6v2.7M14.3 13.7l3 2.2M9.7 13.7l-3 2.2" />
          </svg>
          <span class="visually-hidden">{props.t('appName')}</span>
        </a>
        <span
          class={`min-w-0 flex-1 truncate text-meta font-semibold text-ink transition-opacity ${
            props.collapsed ? 'opacity-0' : ''
          }`}
        >
          {props.t('appName')}
        </span>

        {/* 桌面：折叠开关；抽屉：关闭。都贴右上角，收起后 right 16（P5）。 */}
        <Show
          when={props.onNavigate === undefined}
          fallback={
            <button
              type="button"
              class="absolute top-3 right-2.5 z-[2] grid size-[24px] place-items-center rounded-control text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              aria-label={props.t('close')}
              title={props.t('close')}
              onClick={() => props.onNavigate?.()}
            >
              <Icon name="x" size={14} />
            </button>
          }
        >
          <button
            type="button"
            class={`absolute top-3 z-[2] grid size-[24px] place-items-center rounded-control text-ink-3 transition-[background-color,color,right] duration-150 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.96] ${
              props.collapsed ? 'right-4' : 'right-2.5'
            }`}
            aria-label={props.t('toggleSidebar')}
            aria-expanded={props.collapsed ? 'false' : 'true'}
            title={props.t('toggleSidebar')}
            onClick={() => shell.toggleLeft()}
          >
            <Icon
              name="chevronsLeft"
              size={14}
              class={`transition-transform duration-200 ease-[var(--ease-out)] ${
                props.collapsed ? 'rotate-180' : ''
              }`}
            />
          </button>
        </Show>
      </div>

      <button
        type="button"
        class={`flex h-[32px] flex-none items-center justify-center rounded-control bg-raised text-meta font-medium text-ink shadow-card transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-60 ${itemWidth()} ${
          props.collapsed ? 'px-0' : 'gap-2 px-2.5'
        }`}
        disabled={picking()}
        onClick={() => void newWorkspace()}
      >
        <Icon name="folderOpen" size={15} class="shrink-0 text-ink-3" />
        <Show when={!props.collapsed}>
          <span class="truncate">{props.t('newWorkspace')}</span>
        </Show>
      </button>

      <nav
        class={`mt-1.5 flex flex-none flex-col gap-0.5 ${props.collapsed ? 'items-center' : ''}`}
        aria-label={props.t('primaryNavigation')}
      >
        <a
          href="/jobs"
          class={navClass(isJobs())}
          aria-current={isJobs() ? 'page' : undefined}
          title={props.collapsed ? props.t('navJobs') : undefined}
          onClick={() => props.onNavigate?.()}
        >
          <Icon name="clock" size={15} class="shrink-0" />
          <Show when={!props.collapsed}>
            <span class="min-w-0 flex-1 truncate">{props.t('navJobs')}</span>
            <Show when={app.jobBadge() > 0}>
              <span class="shrink-0 rounded-full bg-warning-soft px-1.5 text-badge text-warning">
                {app.jobBadge()}
              </span>
            </Show>
          </Show>
        </a>
        <a
          href="/agents"
          class={navClass(isAgents())}
          aria-current={isAgents() ? 'page' : undefined}
          title={props.collapsed ? props.t('agentStage') : undefined}
          onClick={() => props.onNavigate?.()}
        >
          <Icon name="activity" size={15} class="shrink-0" />
          <Show when={!props.collapsed}>
            <span class="truncate">{props.t('agentStage')}</span>
          </Show>
        </a>
      </nav>

      <Show when={!props.collapsed}>
        <div class="mt-3 flex h-[26px] flex-none items-center gap-1.5 px-2">
          <Show
            when={searchOpen()}
            fallback={
              <>
                <span class="min-w-0 flex-1 truncate text-badge font-semibold text-ink-3">
                  {props.t('workspaces')}
                </span>
                <button
                  type="button"
                  class="grid size-[24px] shrink-0 place-items-center rounded-control text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  aria-label={props.t('searchWorkspaces')}
                  title={props.t('searchWorkspaces')}
                  onClick={() => openSearch()}
                >
                  <Icon name="search" size={13} />
                </button>
              </>
            }
          >
            {/* 搜索态就是一行输入框：放大镜在框内左、清除在框内右，不再另挂按钮。 */}
            <div class="relative flex min-w-0 flex-1 items-center">
              <Icon
                name="search"
                size={12}
                class="pointer-events-none absolute left-2 text-ink-3"
              />
              <input
                ref={(element) => {
                  searchEl = element
                }}
                class="h-[24px] w-full rounded-control bg-field pr-7 pl-6 text-[12px] font-normal text-ink ring-1 ring-field-ring placeholder:text-ink-3 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                type="text"
                aria-label={props.t('searchWorkspaces')}
                placeholder={props.t('searchWorkspaces')}
                value={query()}
                onInput={(event) => setQuery(event.currentTarget.value)}
                onBlur={() => {
                  if (query().trim() === '') setSearchOpen(false)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    closeSearch()
                  }
                }}
              />
              <Show when={query() !== ''}>
                <button
                  type="button"
                  class="absolute right-1 grid size-5 place-items-center rounded-control text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                  aria-label={props.t('clearSearch')}
                  title={props.t('clearSearch')}
                  onClick={() => setQuery('')}
                >
                  <Icon name="x" size={12} />
                </button>
              </Show>
            </div>
          </Show>
        </div>

        <div
          class="mt-1 min-h-0 flex-1 overflow-y-auto"
          onScroll={() => {
            if (menuFor() !== undefined) setMenuFor(undefined)
          }}
        >
          <For each={groups()}>
            {(group, index) => (
              <>
                <div
                  class={`group/ws flex h-[22px] items-center gap-1.5 px-2 ${
                    index() === 0 ? 'mt-1' : 'mt-3'
                  }`}
                >
                  {/* 组头就是折叠开关：图标按状态变（等你 / 在跑 / 收起 / 展开）。 */}
                  <button
                    type="button"
                    class="flex h-[22px] min-w-0 flex-1 items-center gap-1.5 rounded-control text-left transition-colors hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                    aria-expanded={isFolded(group.path) ? 'false' : 'true'}
                    onClick={() => toggleGroup(group.path)}
                  >
                    <Icon
                      name={groupIcon(group)}
                      size={12}
                      class={`shrink-0 ${groupTone(group)}`}
                    />
                    <span
                      class="min-w-0 truncate text-badge font-semibold text-ink-3"
                      title={group.path === '' ? undefined : group.path}
                    >
                      {group.path === '' ? props.t('noWorkspaceLabel') : folderName(group.path)}
                    </span>
                    {/* 收起时给个数量：知道里面有几条，才决定要不要展开。 */}
                    <Show when={isFolded(group.path)}>
                      <span class="shrink-0 text-badge font-medium text-ink-3 tabular-nums">
                        {group.items.length}
                      </span>
                    </Show>
                  </button>
                  {/* 组内新对话：直接用这个工作区，不再弹目录框。没有工作区的组不给入口。 */}
                  <Show when={group.path !== ''}>
                    <button
                      type="button"
                      class="ml-auto grid size-5 shrink-0 place-items-center rounded-control text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                      title={props.t('newThreadInWorkspace')}
                      aria-label={`${props.t('newThreadInWorkspace')}: ${folderName(group.path)}`}
                      onClick={() => newThreadIn(group.path)}
                    >
                      <Icon name="plus" size={12} />
                    </button>
                  </Show>
                </div>
                <Show when={!isFolded(group.path)}>
                  <For each={group.items}>
                    {(item) => (
                      <div
                        class={`group relative rounded-control ${
                          currentId() === item.id ? 'bg-active' : 'hover:bg-hover'
                        }`}
                      >
                        <Show
                          when={renamingId() === item.id}
                          fallback={
                            <button
                              type="button"
                              class="relative flex h-[28px] w-full min-w-0 items-center gap-2 rounded-control pr-2 pl-[26px] text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                              onClick={() => go(`/chat/${item.id}`)}
                              aria-current={currentId() === item.id ? 'page' : undefined}
                              title={item.title}
                            >
                              <Show when={needsYou(item)}>
                                <span
                                  class="absolute top-1/2 left-[11px] size-[6px] -translate-y-1/2 rounded-full bg-accent"
                                  aria-hidden="true"
                                />
                                <span class="visually-hidden">
                                  {props.t('threadNeedYou', { count: 1 })}
                                </span>
                              </Show>
                              <span
                                class={`min-w-0 flex-1 truncate text-meta ${
                                  currentId() === item.id
                                    ? 'font-semibold text-ink'
                                    : 'font-medium text-ink-2'
                                }`}
                              >
                                {item.title}
                              </span>
                              <Show
                                when={item.status === 'active'}
                                fallback={
                                  <span
                                    class={`shrink-0 text-badge tabular-nums group-hover:opacity-0 ${
                                      currentId() === item.id ? 'text-ink-2' : 'text-ink-3'
                                    }`}
                                  >
                                    {relativeTime(props.locale, item.updatedAt)}
                                  </span>
                                }
                              >
                                {/* 跑着的会话给一个转圈，和已完成的“多久之前”区分开。 */}
                                <span
                                  class="grid size-4 shrink-0 place-items-center group-hover:opacity-0"
                                  title={props.t('chatTurnRunning')}
                                >
                                  <span
                                    class="size-[10px] animate-spin rounded-full border-[1.5px] border-line-strong border-t-ink-3"
                                    aria-hidden="true"
                                  />
                                  <span class="visually-hidden">{props.t('chatTurnRunning')}</span>
                                </span>
                              </Show>
                            </button>
                          }
                        >
                          <div class="flex items-center gap-1 px-2 py-1.5">
                            <input
                              class="h-7 min-w-0 flex-1 rounded-control bg-field px-2 text-meta text-ink ring-1 ring-field-ring focus-visible:outline-2 focus-visible:outline-ring"
                              value={renameDraft()}
                              aria-label={props.t('rename')}
                              ref={(element) =>
                                queueMicrotask(() => {
                                  element.focus()
                                  element.select()
                                })
                              }
                              onInput={(event) => setRenameDraft(event.currentTarget.value)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  void commitRename(item.id)
                                } else if (event.key === 'Escape') {
                                  event.preventDefault()
                                  setRenamingId(undefined)
                                }
                              }}
                            />
                            {/* 确认 / 取消用图标，且**失焦不保存**：只有 确认 / Enter 才提交。 */}
                            <button
                              type="button"
                              class="grid size-6 shrink-0 place-items-center rounded-control text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                              aria-label={props.t('save')}
                              title={props.t('save')}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => void commitRename(item.id)}
                            >
                              <Icon name="check" size={13} />
                            </button>
                            <button
                              type="button"
                              class="grid size-6 shrink-0 place-items-center rounded-control text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring"
                              aria-label={props.t('cancel')}
                              title={props.t('cancel')}
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => setRenamingId(undefined)}
                            >
                              <Icon name="x" size={13} />
                            </button>
                          </div>
                        </Show>

                        <Show when={renamingId() !== item.id}>
                          <button
                            type="button"
                            class={`absolute top-1/2 right-1 grid size-6 -translate-y-1/2 place-items-center rounded-control text-ink-3 transition-opacity hover:bg-subtle hover:text-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring ${
                              menuFor() === item.id
                                ? 'opacity-100'
                                : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
                            }`}
                            aria-label={props.t('threadActions')}
                            title={props.t('threadActions')}
                            onClick={(event) => {
                              event.stopPropagation()
                              if (menuFor() === item.id) {
                                setMenuFor(undefined)
                                return
                              }
                              const rect = event.currentTarget.getBoundingClientRect()
                              const width = 128
                              const height = 108
                              const top =
                                rect.bottom + 4 + height > window.innerHeight
                                  ? Math.max(8, rect.top - height - 4)
                                  : rect.bottom + 4
                              setMenuPos({ left: Math.max(8, rect.right - width), top })
                              setMenuFor(item.id)
                            }}
                          >
                            <Icon name="more" size={14} />
                          </button>
                        </Show>
                      </div>
                    )}
                  </For>
                </Show>
              </>
            )}
          </For>

          <Show when={visible().length === 0}>
            <p class="px-2 py-3 text-badge leading-relaxed text-ink-3">{props.t('noThreads')}</p>
          </Show>
        </div>
      </Show>

      {/* 收起后标题 / 会话都隐藏，脚注仍贴底（P5：margin-top auto）。 */}
      <Show when={props.collapsed}>
        <div class="flex-1" />
      </Show>

      <div
        class={`mt-auto flex flex-none flex-col gap-0.5 pt-2 ${props.collapsed ? '' : 'w-[248px]'}`}
      >
        <button
          type="button"
          class={`grid size-[32px] place-items-center rounded-control transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
            isSettings() ? 'bg-active text-ink' : 'text-ink-3 hover:bg-hover hover:text-ink'
          }`}
          aria-label={props.t('navSettings')}
          aria-current={isSettings() ? 'page' : undefined}
          title={props.t('navSettings')}
          onClick={() => {
            props.onNavigate?.()
            navigate('/settings')
          }}
        >
          <Icon name="settings" size={15} />
        </button>
      </div>

      {/* 菜单用 fixed 定位渲染在滚动容器外：列表的 overflow 不会裁掉它。 */}
      <Show when={menuFor() !== undefined}>
        <div
          class="fixed inset-0 z-[60]"
          aria-hidden="true"
          onClick={() => setMenuFor(undefined)}
        />
        <div
          class="hx-pop-in fixed z-[70] w-32 rounded-panel border border-line bg-surface p-1 shadow-popover"
          style={{ left: `${menuPos().left}px`, top: `${menuPos().top}px` }}
          role="menu"
          aria-label={props.t('threadActions')}
        >
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-meta text-ink transition-colors hover:bg-hover"
            onClick={() => {
              const item = app.threads().find((entry) => entry.id === menuFor())
              if (item !== undefined) beginRename(item)
            }}
          >
            <Icon name="edit" size={13} />
            {props.t('rename')}
          </button>
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-meta text-ink transition-colors hover:bg-hover"
            onClick={() => {
              const item = app.threads().find((entry) => entry.id === menuFor())
              if (item !== undefined) void archive(item)
            }}
          >
            <Icon name="archive" size={13} />
            {props.t('archive')}
          </button>
          <button
            type="button"
            role="menuitem"
            class="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-meta text-danger transition-colors hover:bg-danger-soft"
            onClick={() => {
              const item = app.threads().find((entry) => entry.id === menuFor())
              setMenuFor(undefined)
              if (item !== undefined) setDeleting(item)
            }}
          >
            <Icon name="trash" size={13} />
            {props.t('delete')}
          </button>
        </div>
      </Show>

      <Dialog
        open={deleting() !== undefined}
        onClose={() => setDeleting(undefined)}
        title={props.t('deleteThreadTitle')}
        closeLabel={props.t('close')}
      >
        <p class="text-meta leading-relaxed text-ink-2">{props.t('deleteThreadBody')}</p>
        <div class="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDeleting(undefined)}>
            {props.t('cancel')}
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              const item = deleting()
              if (item !== undefined) void remove(item)
            }}
          >
            {props.t('delete')}
          </Button>
        </div>
      </Dialog>
    </aside>
  )
}
