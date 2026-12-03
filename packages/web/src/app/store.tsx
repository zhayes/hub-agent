import type { JSX } from '@solidjs/web'
import {
  type Accessor,
  createContext,
  createSignal,
  onCleanup,
  onSettled,
  useContext,
} from 'solid-js'
import { readCachedSummaries, writeCachedSummaries } from '../features/chat/store'
import {
  type AgentRow,
  api,
  type ChatThreadSummary,
  chatApi,
  getToken,
  type JobRow,
  jobsApi,
} from '../shared/api'
import { detectLocale, isLocale, type Locale, type Translator, translate } from '../shared/i18n'
import { createTheme, type ThemeController } from '../shared/theme'

export type Connection = 'live' | 'connecting' | 'offline'

export interface AppStore {
  agents: Accessor<AgentRow[]>
  /** Conversation summaries; the sidebar and the chat both read this one list. */
  threads: Accessor<ChatThreadSummary[]>
  /** 后台任务（jobs）。 */
  jobs: Accessor<JobRow[]>
  /** 需要人介入的 job 数（blocked）——徽标与标题计数用它。 */
  jobBadge: Accessor<number>
  error: Accessor<string>
  token: Accessor<string>
  locale: Accessor<Locale>
  connection: Accessor<Connection>
  /** 最后一次成功同步的时间；离线时要诚实地说数据有多旧。 */
  lastSyncedAt: Accessor<string | undefined>
  theme: ThemeController
  t: Translator
  refresh: () => Promise<void>
  refreshThreads: () => Promise<void>
  refreshJobs: () => Promise<void>
  setLocale: (locale: Locale) => void
}

const LOCALE_KEY = 'hubagent.locale'
const AppContext = createContext<AppStore>()

function readLocale(): Locale {
  try {
    const stored = localStorage.getItem(LOCALE_KEY)
    if (isLocale(stored)) return stored
  } catch {
    // ignore blocked storage
  }
  return detectLocale(Array.from(navigator.languages ?? [navigator.language]))
}

/** 通知只在用户授权后发；被拒绝时静默降级为 badge。 */
function notifyBlocked(job: JobRow): void {
  if (typeof Notification === 'undefined') return
  if (Notification.permission !== 'granted') return
  try {
    new Notification('HubAgent · 后台任务需要你', { body: job.prompt.slice(0, 120) })
  } catch {
    // 通知失败不影响使用
  }
}

function applyTitle(badge: number): void {
  document.title = badge > 0 ? `(${badge}) HubAgent` : 'HubAgent'
}

/** 两份会话摘要在界面上是否等价（只比会渲染的字段）。 */
function sameSummary(left: ChatThreadSummary, right: ChatThreadSummary): boolean {
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.status === right.status &&
    left.worktree === right.worktree &&
    left.messageCount === right.messageCount &&
    left.lastMessage === right.lastMessage &&
    left.updatedAt === right.updatedAt
  )
}

export function AppProvider(props: { children: JSX.Element }) {
  const [agents, setAgents] = createSignal<AgentRow[]>([])
  const [threads, setThreads] = createSignal<ChatThreadSummary[]>(readCachedSummaries() ?? [])
  const [jobs, setJobs] = createSignal<JobRow[]>([])
  const [error, setError] = createSignal('')
  const [token] = createSignal(getToken())
  const [locale, setLocaleSignal] = createSignal<Locale>(readLocale())
  const [connection, setConnection] = createSignal<Connection>('offline')
  const [lastSyncedAt, setLastSyncedAt] = createSignal<string>()
  const theme = createTheme()
  let source: EventSource | undefined
  let refreshing: Promise<void> | undefined
  let refreshAgain = false

  const t: Translator = (key, params) => translate(locale(), key, params)
  const jobBadge = (): number => jobs().filter((job) => job.status === 'blocked').length

  const setLocale = (next: Locale): void => {
    setLocaleSignal(next)
    document.documentElement.lang = next
    try {
      localStorage.setItem(LOCALE_KEY, next)
    } catch {
      // ignore blocked storage
    }
  }

  const loadSnapshot = async (): Promise<void> => {
    if (getToken() === '') return
    try {
      setError('')
      const [agentResult, threadResult, jobResult] = await Promise.all([
        api.agents(),
        chatApi.threads(),
        jobsApi.list(),
      ])
      setAgents(agentResult.agents)
      setThreads(threadResult.threads)
      writeCachedSummaries(threadResult.threads)
      setJobs(jobResult.jobs)
      applyTitle(jobResult.jobs.filter((job) => job.status === 'blocked').length)
      setLastSyncedAt(new Date().toISOString())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const refreshThreads = async (): Promise<void> => {
    if (getToken() === '') return
    try {
      const result = await chatApi.threads()
      setThreads(result.threads)
      writeCachedSummaries(result.threads)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const refreshJobs = async (): Promise<void> => {
    if (getToken() === '') return
    try {
      const result = await jobsApi.list()
      setJobs(result.jobs)
      applyTitle(result.jobs.filter((job) => job.status === 'blocked').length)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  /* 单飞：事件来一串只跑一次；跑的过程中又来事件，就在结束后补跑一次。 */
  const refresh = async (): Promise<void> => {
    if (refreshing !== undefined) {
      refreshAgain = true
      return refreshing
    }
    refreshing = loadSnapshot()
    try {
      await refreshing
    } finally {
      refreshing = undefined
      if (refreshAgain) {
        refreshAgain = false
        await refresh()
      }
    }
  }

  /* job 流：快照一次 + 增量 job.update；blocked 首次出现时发通知。 */
  const connectJobs = (): void => {
    source?.close()
    const current = getToken()
    if (current === '') {
      setConnection('offline')
      return
    }
    setConnection('connecting')
    source = new EventSource(`/api/v1/jobs/stream?token=${encodeURIComponent(current)}`)
    source.addEventListener('open', () => setConnection('live'))
    source.addEventListener('snapshot', (event) => {
      try {
        const payload = JSON.parse(event.data) as { jobs?: JobRow[]; threads?: ChatThreadSummary[] }
        if (Array.isArray(payload.jobs)) {
          setJobs(payload.jobs)
          applyTitle(payload.jobs.filter((job) => job.status === 'blocked').length)
        }
        /* 重连即重新对齐：离网期间的状态变更不会被增量追上。 */
        if (Array.isArray(payload.threads)) {
          setThreads(payload.threads)
          writeCachedSummaries(payload.threads)
        }
      } catch {
        // 坏帧忽略
      }
    })
    /* 会话摘要的增量：与 job 同一条流，不再轮询 GET /chat/threads。 */
    source.addEventListener('thread', (event) => {
      try {
        const summary = JSON.parse(event.data) as ChatThreadSummary
        setThreads((previous) => {
          const index = previous.findIndex((item) => item.id === summary.id)
          /* 同样的摘要不重复落地：否则每 400ms 一帧都会白推一次列表。 */
          const existing = index === -1 ? undefined : previous[index]
          if (existing !== undefined && sameSummary(existing, summary)) return previous
          const next =
            index === -1
              ? [...previous, summary]
              : previous.map((item, at) => (at === index ? summary : item))
          next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          return next
        })
      } catch {
        // 坏帧忽略
      }
    })
    source.addEventListener('job', (event) => {
      try {
        const job = JSON.parse(event.data) as JobRow
        setJobs((previous) => {
          const index = previous.findIndex((item) => item.id === job.id)
          const next =
            index === -1
              ? [...previous, job]
              : previous.map((item) => (item.id === job.id ? job : item))
          if (job.status === 'blocked') notifyBlocked(job)
          applyTitle(next.filter((item) => item.status === 'blocked').length)
          return next
        })
      } catch {
        // 坏帧忽略
      }
    })
    source.addEventListener('error', () => setConnection('connecting'))
  }

  onSettled(() => {
    document.documentElement.lang = locale()
    applyTitle(0)
    if (token() !== '') {
      void refresh()
      connectJobs()
      /* 用户授权后才有通知；拒绝就不打扰。 */
      if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        void Notification.requestPermission().catch(() => undefined)
      }
    }
  })
  onCleanup(() => {
    source?.close()
  })

  const value: AppStore = {
    agents,
    threads,
    jobs,
    jobBadge,
    error,
    token,
    locale,
    connection,
    lastSyncedAt,
    theme,
    t,
    refresh,
    refreshThreads,
    refreshJobs,
    setLocale,
  }

  return <AppContext value={value}>{props.children}</AppContext>
}

export function useApp(): AppStore {
  return useContext(AppContext)
}
