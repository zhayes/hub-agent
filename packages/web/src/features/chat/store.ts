import type { ChatMessage, ChatThread, ChatThreadSummary } from '../../shared/api'

/**
 * 对话页的会话内缓存。
 *
 * 路由切到 /tasks/:id 再回来时 ChatView 会重新挂载；没有这层缓存就只能先画空态
 * 再等一次网络往返。这里只缓存“已经看到过的东西”，服务端仍是唯一事实来源：
 * 挂载时先用缓存渲染，再后台刷新并按 id 合并。
 */
export interface CachedThread {
  thread?: ChatThread
  messages: ChatMessage[]
  hasMore: boolean
  /** 已加载的最早一条的 seq：「加载更早」的游标。 */
  oldestSeq?: number
  /** SSE 的 rowid 游标，重连时从这里续传。 */
  seq?: number
  scrollTop?: number
  /** 未发送的草稿：切走再回来不该丢。 */
  draft?: string
  /** 本次运行第一次被看到的时间；切走再回来时计时继续，而不是归零。 */
  runStartedAt?: number
  updatedAt: number
}

const threads = new Map<string, CachedThread>()
let cachedSummaries: ChatThreadSummary[] | undefined
/* 还没建 thread 时的草稿。 */
let unsavedDraft = ''

const LAST_THREAD_KEY = 'hubagent.chat.lastThread'

export function readCachedThread(id: string): CachedThread | undefined {
  return threads.get(id)
}

export function writeCachedThread(
  id: string,
  patch: Partial<Omit<CachedThread, 'updatedAt'>>,
): void {
  const current = threads.get(id) ?? { messages: [], hasMore: false, updatedAt: 0 }
  threads.set(id, { ...current, ...patch, updatedAt: Date.now() })
}

export function readCachedSummaries(): ChatThreadSummary[] | undefined {
  return cachedSummaries
}

export function writeCachedSummaries(list: ChatThreadSummary[]): void {
  cachedSummaries = list
}

export function readUnsavedDraft(): string {
  return unsavedDraft
}

export function writeUnsavedDraft(value: string): void {
  unsavedDraft = value
}

const PERMISSION_KEY = 'hubagent.chat.permissionMode'
const RECENT_WORKSPACES_KEY = 'hubagent.chat.recentWorkspaces'
const FOLDED_WORKSPACES_KEY = 'hubagent.sidebar.foldedWorkspaces'

/**
 * 侧栏里被折叠的工作区（存绝对路径）。默认全展开：第一次打开的人不该看到一堆空目录。
 * 只存路径、不存“展开”状态：工作区消失后残留的条目无所谓，反正列表里不会出现它。
 */
export function readFoldedWorkspaces(): string[] {
  try {
    const raw = localStorage.getItem(FOLDED_WORKSPACES_KEY)
    const parsed: unknown = raw === null ? [] : JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

export function writeFoldedWorkspaces(paths: readonly string[]): void {
  try {
    localStorage.setItem(FOLDED_WORKSPACES_KEY, JSON.stringify(paths))
  } catch {
    // 隐私模式：折叠状态记不住，不影响使用。
  }
}

/** 上次选的权限档（新建会话时的默认值）。 */
export function readPermissionMode(): 'read-only' | 'workspace-write' | 'full' {
  try {
    const value = localStorage.getItem(PERMISSION_KEY)
    return value === 'read-only' || value === 'full' || value === 'workspace-write'
      ? value
      : 'workspace-write'
  } catch {
    return 'workspace-write'
  }
}

export function writePermissionMode(mode: 'read-only' | 'workspace-write' | 'full'): void {
  try {
    localStorage.setItem(PERMISSION_KEY, mode)
  } catch {
    // 隐私模式：只是记不住偏好，不影响本次会话。
  }
}

/** 最近用过的 5 个工作区，供新建会话时一键选。 */
export function readRecentWorkspaces(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_WORKSPACES_KEY)
    const parsed: unknown = raw === null ? [] : JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

export function rememberWorkspace(path: string): void {
  const next = [path, ...readRecentWorkspaces().filter((item) => item !== path)].slice(0, 5)
  try {
    localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(next))
  } catch {
    // 同上。
  }
}

export function rememberThread(id: string): void {
  try {
    localStorage.setItem(LAST_THREAD_KEY, id)
  } catch {
    // 隐私模式禁用 localStorage 时只是失去“回到上次对话”，不影响使用。
  }
}

export function lastThread(): string | undefined {
  try {
    const value = localStorage.getItem(LAST_THREAD_KEY)
    return value === null || value === '' ? undefined : value
  } catch {
    return undefined
  }
}

export function forgetThread(id: string): void {
  threads.delete(id)
  if (lastThread() === id) {
    try {
      localStorage.removeItem(LAST_THREAD_KEY)
    } catch {
      // 同上
    }
  }
}
