import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { AgentAvatar } from '../../components/ui/AgentAvatar'
import { BrandMark } from '../../components/ui/BrandMark'
import { Button } from '../../components/ui/Button'
import { fieldControl } from '../../components/ui/Field'
import { Icon } from '../../components/ui/Icon'
import { LoadingState } from '../../components/ui/LoadingState'
import { RichText } from '../../components/ui/Markdown'
import { ProcessRow } from '../../components/ui/ProcessRow'
import { ProcessTrace } from '../../components/ui/ProcessTrace'
import {
  type AgentRow,
  type AvailableProvider,
  type CatalogModel,
  type ChatMessage,
  type ChatModelSelection,
  type ChatRunSettings,
  type ChatRunSettingsPatch,
  type ChatThread,
  chatApi,
  getToken,
  type JobRow,
  jobsApi,
  modelsApi,
  type PermissionMode,
  type RunRow,
  type ThinkingLevel,
} from '../../shared/api'
import type { Locale, Translator } from '../../shared/i18n'
import { isImeComposing } from '../../shared/keyboard'
import { sessionBadgeKey } from '../../shared/session-badge'
import { AgentPicker } from './AgentPicker'
import { draft } from './draft'
import { JobStrip } from './JobStrip'
import { createFollowScroll } from './scroll-follow'
import {
  forgetThread,
  readCachedThread,
  readPermissionMode,
  readUnsavedDraft,
  rememberThread,
  rememberWorkspace,
  writeCachedThread,
  writePermissionMode,
  writeUnsavedDraft,
} from './store'

export interface ChatViewProps {
  threadId?: string
  locale: Locale
  t: Translator
  agents: AgentRow[]
  /** 全局后台任务快照（store 由 SSE 推送）：按 threadId 落到输入框上方的任务条。 */
  jobs: JobRow[]
  onOpenThread: (id: string) => void
  onClearThread: () => void
}

/**
 * 一个回合：同一次发言之后的全部落子。
 *
 * 旧模型按 stage 分轨，新模型只有 `turnSeq`：用户说一句算一回合，
 * 期间的思考 / 工具 / 状态行都归到这里，最后一条 `text` 是回答。
 */
interface Turn {
  key: string
  user: ChatMessage[]
  /** 过程区：thought / tool / notice，以及回答之前的 assistant 正文。 */
  steps: ChatMessage[]
  answer?: ChatMessage
  /** 需要人答复的问题；不折叠，要你拍板的事不能藏起来。 */
  asks: ChatMessage[]
  errors: ChatMessage[]
  startedAt: number
  endedAt: number
}

/** 长回答默认折成预览：与旧版同一档阈值。 */
const ANSWER_COLLAPSE_CHARS = 1_000
const ANSWER_COLLAPSE_LINES = 18

/**
 * 过程区的一个条目。
 *
 * 一次 `agent_start` / `agent_send` 会落一张「派活 / 继续」卡（带 `runId`），
 * 随后该 run 的思考 / 工具 / 输出也带同一个 `runId`。这里按 `runId` 把它们收进
 * 一个可折叠的 lane——否则一堆步骤平铺时看不出属于哪个 agent。
 */
interface LaneEntry {
  kind: 'lane'
  key: string
  runId: string
  agentName?: string
  head: ChatMessage
  steps: ChatMessage[]
  status: 'running' | 'done' | 'failed'
}
interface RowEntry {
  kind: 'row'
  key: string
  message: ChatMessage
}
type TurnEntry = LaneEntry | RowEntry

function laneStatus(lane: LaneEntry): LaneEntry['status'] {
  const all = lane.steps.length === 0 ? [lane.head] : [lane.head, ...lane.steps]
  if (all.some((message) => message.status === 'error')) return 'failed'
  /* 只信这条 lane 自己的消息：`agent_start` 立即返回、run 可能在回合结束后才跑完，
     用「回合还在跑」当条件会把真的在跑的 run 误报成已完成。 */
  if (all.some((message) => message.status === 'running' || message.status === 'pending'))
    return 'running'
  return 'done'
}

/** 把一轮里的过程消息按 `runId` 聚成 lane；没挂 run 的消息留作顶层单行。 */
function groupSteps(steps: readonly ChatMessage[]): TurnEntry[] {
  const out: TurnEntry[] = []
  const lanes = new Map<string, LaneEntry>()
  for (const message of steps) {
    const runId = message.runId
    if (runId === undefined) {
      out.push({ kind: 'row', key: `row-${message.id}`, message })
      continue
    }
    const existing = lanes.get(runId)
    if (existing === undefined) {
      const lane: LaneEntry = {
        kind: 'lane',
        key: `lane-${runId}`,
        runId,
        ...(message.agentName === undefined ? {} : { agentName: message.agentName }),
        head: message,
        steps: [],
        status: 'running',
      }
      lanes.set(runId, lane)
      out.push(lane)
    } else {
      existing.steps.push(message)
    }
  }
  for (const lane of lanes.values()) lane.status = laneStatus(lane)
  return out
}

/** 两个消息列表是不是同一批对象、同一顺序（用于复用回合对象）。 */
function sameMessages(left: readonly ChatMessage[], right: readonly ChatMessage[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/**
 * 一个 turnSeq 的消息 → 回合视图。
 *
 * 拆成纯函数是为了让 `turns()` 能在消息列表没变时**复用同一个对象**：
 * 否则每帧 SSE 都会重建全部回合，所有回合的子 memo（含 Markdown 解析）跟着重跑。
 */
function buildTurn(bucket: number, list: readonly ChatMessage[]): Turn {
  /* 主内容只认编排者自己的最终文本（`runId` 为空）。
     agent 的输出也是 `kind:'text'`（带 `runId`），但它们属于过程（lane），
     不能当成回合主内容——否则主内容会变成某个 agent 的最新片段。 */
  const lastText = list
    .filter(
      (message) =>
        message.role === 'assistant' && message.kind === 'text' && message.runId === undefined,
    )
    .at(-1)
  const turn: Turn = {
    key: `turn-${bucket}`,
    user: [],
    steps: [],
    asks: [],
    errors: [],
    startedAt: parseTime(list[0]?.createdAt) ?? Date.now(),
    endedAt: Date.now(),
  }
  for (const message of list) {
    if (message.role === 'user' && message.kind === 'text') {
      turn.user.push(message)
      continue
    }
    if (message.kind === 'ask_user') {
      turn.asks.push(message)
      continue
    }
    if (message.kind === 'error') {
      turn.errors.push(message)
      continue
    }
    if (message.id === lastText?.id) {
      turn.answer = message
      continue
    }
    turn.steps.push(message)
  }
  let ended = turn.startedAt
  for (const message of list) {
    const at =
      parseTime(message.finalizedAt) ?? parseTime(message.updatedAt) ?? parseTime(message.createdAt)
    if (at !== undefined && at > ended) ended = at
  }
  turn.endedAt = ended
  return turn
}

/**
 * 对话页（runs-first）。
 *
 * 每行是一条消息：`text` / `thought` / `tool` / `notice` / `ask_user` / `error`。
 * 界面按回合把它们排成「过程 + 回答」，派活与等待由 Pi 通过工具完成，
 * 这里只如实渲染它落下的行。
 */
export function ChatView(props: ChatViewProps) {
  const [thread, setThread] = createSignal<ChatThread>()
  const [messages, setMessages] = createSignal<ChatMessage[]>([])
  /** 还有更早的回合可加载；服务端按回合边界分页，游标是最早一条 msg 的 seq。 */
  const [hasMore, setHasMore] = createSignal(false)
  const [oldestSeq, setOldestSeq] = createSignal<number>()
  const [loadingEarlier, setLoadingEarlier] = createSignal(false)
  const [text, setText] = createSignal(readUnsavedDraft())
  const [busy, setBusy] = createSignal(false)
  /** 刚落下的选择，等 PATCH 回来再交还给 thread；连点多个 Agent 不会互相覆盖。 */
  const [scopeOverride, setScopeOverride] = createSignal<string[]>()
  let scopeRequest = 0
  const [permissionMode, setPermissionMode] = createSignal<PermissionMode>(readPermissionMode())
  const [error, setError] = createSignal('')
  const [now, setNow] = createSignal(Date.now())
  /** 过程区展开状态：没动过的回合走默认（最后一回合且在跑时展开）。 */
  const [processOpen, setProcessOpen] = createSignal<Record<string, boolean>>({})
  const [answerOpen, setAnswerOpen] = createSignal<Record<string, boolean>>({})
  const [agentPicker, setAgentPicker] = createSignal(false)
  const [available, setAvailable] = createSignal<AvailableProvider[]>([])
  const [modelOpen, setModelOpen] = createSignal(false)
  const [modelQuery, setModelQuery] = createSignal('')
  let source: EventSource | undefined
  let listEl: HTMLDivElement | undefined
  let composerEl: HTMLTextAreaElement | undefined

  const workspace = (): string => thread()?.worktree ?? draft.workspace() ?? ''

  const loadAvailable = async (): Promise<void> => {
    try {
      setAvailable((await modelsApi.available()).providers)
    } catch {
      /* 拉不到就保持空列表，面板里给空态 */
    }
  }
  onSettled(() => {
    void loadAvailable()
  })

  const currentModel = createMemo<ChatModelSelection | undefined>(
    () => thread()?.runSettings?.model ?? draft.model(),
  )
  const currentThinking = createMemo<ThinkingLevel | undefined>(
    () => thread()?.runSettings?.thinkingLevel ?? draft.thinkingLevel(),
  )
  const currentModelInfo = createMemo<CatalogModel | undefined>(() => {
    const selected = currentModel()
    if (selected === undefined) return undefined
    const provider = available().find((item) => item.id === selected.providerId)
    return provider?.models.find((entry) => entry.id === selected.modelId)
  })
  const currentLevels = createMemo<string[]>(() => {
    const levels = currentModelInfo()?.thinkingLevels
    return levels !== undefined && levels.length > 0 ? levels : ['off']
  })
  const filteredProviders = createMemo(() => {
    const query = modelQuery().trim().toLowerCase()
    return available()
      .map((provider) => ({
        id: provider.id,
        name: provider.name,
        models:
          query === ''
            ? provider.models
            : provider.models.filter(
                (entry) =>
                  entry.id.toLowerCase().includes(query) ||
                  entry.name.toLowerCase().includes(query),
              ),
      }))
      .filter((provider) => provider.models.length > 0)
  })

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

  /* 会话里选模型/思考档：先本地乐观更新，再 PATCH；对下一回合生效。 */
  const patchRunSettings = (patch: ChatRunSettingsPatch): void => {
    const active = thread()
    if (active === undefined) return
    const base = active.runSettings ?? { agents: [] }
    const next: ChatRunSettings = { agents: patch.agents ?? base.agents }
    const model =
      patch.model === undefined ? base.model : patch.model === null ? undefined : patch.model
    if (model !== undefined) next.model = model
    const level =
      patch.thinkingLevel === undefined
        ? base.thinkingLevel
        : patch.thinkingLevel === null
          ? undefined
          : patch.thinkingLevel
    if (level !== undefined) next.thinkingLevel = level
    setThread({ ...active, runSettings: next })
    void chatApi
      .setRunSettings(active.id, patch)
      .then((result) => setThread(result.thread))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
  }

  const chooseModel = (providerId: string, entry: CatalogModel): void => {
    const levels =
      entry.thinkingLevels !== undefined && entry.thinkingLevels.length > 0
        ? entry.thinkingLevels
        : ['off']
    const previous = currentThinking()
    const next = (
      previous !== undefined && levels.includes(previous)
        ? previous
        : levels.includes('medium')
          ? 'medium'
          : levels.includes('off')
            ? 'off'
            : levels[0]
    ) as ThinkingLevel
    const selection: ChatModelSelection = { providerId, modelId: entry.id }
    draft.setModel(selection)
    draft.setThinkingLevel(next)
    patchRunSettings({ model: selection, thinkingLevel: next })
  }

  const chooseThinking = (level: ThinkingLevel): void => {
    draft.setThinkingLevel(level)
    patchRunSettings({ thinkingLevel: level })
  }

  const pillLabel = (): string => {
    const selected = currentModel()
    if (selected === undefined) return props.t('modelChooseModel')
    const thinking = currentThinking()
    return thinking === undefined
      ? selected.modelId
      : `${selected.modelId} · ${thinkingLabel(thinking)}`
  }

  const mergeMessage = (message: ChatMessage): void => {
    setMessages((previous) => {
      /* 常见路径：新消息接在末尾（seq 单调递增），不要每次排序 + map 整张表。 */
      const last = previous.at(-1)
      if (last === undefined || message.seq > last.seq) return [...previous, message]
      /* 就地更新（流式正文 / 工具状态）通常打的是最近的几条：从尾部找，命中即换。 */
      for (let index = previous.length - 1; index >= 0; index -= 1) {
        if (previous[index]?.id !== message.id) continue
        if (previous[index] === message) return previous
        const next = previous.slice()
        next[index] = message
        return next
      }
      /* 中间插入：续传补历史时才走这里。二分找位置，保住 seq 顺序。 */
      let low = 0
      let high = previous.length
      while (low < high) {
        const mid = (low + high) >>> 1
        if ((previous[mid]?.seq ?? 0) < message.seq) low = mid + 1
        else high = mid
      }
      return [...previous.slice(0, low), message, ...previous.slice(low)]
    })
  }

  /**
   * 跟底意图：只有用户本来就贴着底的时候，新内容才把视口带走。
   * 往上翻历史时来一帧更新就跳回底部，是旧实现里最刺眼的一个 bug。
   */
  const follow = createFollowScroll()
  const scrollToBottom = (): void => follow.sync()

  const closeStream = (): void => {
    source?.close()
    source = undefined
  }

  const connectStream = (id: string, cursor?: number): void => {
    closeStream()
    const token = getToken()
    if (token === '') return
    /* 从已知的最后一条续传：`after=0` 会把整页历史重发一遍（每次回答都抖一下）。 */
    const after = cursor ?? messages().at(-1)?.seq ?? 0
    source = new EventSource(
      `/api/v1/chat/threads/${id}/stream?after=${after}&token=${encodeURIComponent(token)}`,
    )
    source.addEventListener('message', (event) => {
      try {
        /*
         * `message` 帧的 data 是**消息本体**（与 `message.update` 一致）。
         * 历史上前端按 `{ message }` 解，于是新消息被静默当坏帧丢掉：
         * 用户刚发的那条永远不会出现（它不会有就地更新），看起来像「消息没发出去」。
         * 这里两种形状都接，旧 daemon 也能用。
         */
        const payload = JSON.parse(event.data) as ChatMessage | { message?: ChatMessage }
        const message =
          payload !== null && typeof payload === 'object' && 'message' in payload
            ? payload.message
            : (payload as ChatMessage)
        if (message !== undefined) mergeMessage(message)
      } catch {
        // 坏帧忽略
      }
    })
    source.addEventListener('message.update', (event) => {
      try {
        mergeMessage(JSON.parse(event.data) as ChatMessage)
      } catch {
        // 坏帧忽略
      }
    })
    source.addEventListener('status', (event) => {
      try {
        const payload = JSON.parse(event.data) as { status?: string }
        if (payload.status !== undefined) {
          setBusy(payload.status === 'active')
          /* 回合收尾了，但 job 还在推这个会话：流要留着（后续输出在两次 tick 之间落库）。 */
          if (payload.status !== 'active' && !jobActive()) closeStream()
        }
      } catch {
        // 坏帧忽略
      }
    })
    source.addEventListener('error', () => {
      setBusy(false)
    })
  }

  const loadThread = async (id: string): Promise<void> => {
    const cached = readCachedThread(id)
    if (cached?.messages !== undefined) {
      setMessages(cached.messages)
      setThread(cached.thread)
      setHasMore(cached.hasMore)
      setOldestSeq(cached.oldestSeq)
      /* 先拿缓存铺一屏：先落到最新一条，不要停在顶上。 */
      follow.jump()
    }
    try {
      setError('')
      const detail = await chatApi.thread(id, { limit: 200 })
      setThread(detail.thread)
      setMessages(detail.messages)
      setHasMore(detail.hasMore === true)
      setOldestSeq(detail.oldestSeq)
      writeCachedThread(id, {
        thread: detail.thread,
        messages: detail.messages,
        hasMore: detail.hasMore === true,
        ...(detail.oldestSeq === undefined ? {} : { oldestSeq: detail.oldestSeq }),
      })
      setBusy(detail.thread.status === 'active')
      rememberThread(id)
      if (detail.thread.status === 'active' || jobActive()) connectStream(id)
      /* 打开会话（或从缓存刷新）是明确的「看最新」动作。 */
      follow.jump()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      /* 旧会话已不存在（库被重置 / 已删除）：清掉陈旧游标，回到草稿态，别报错。 */
      if (/thread not found|not\s*found/i.test(message)) {
        forgetThread(id)
        setThread(undefined)
        setMessages([])
        setBusy(false)
        setError('')
        props.onClearThread()
        return
      }
      setError(message)
    }
  }

  /* 「加载更早」：游标用本页最早一条的 seq。服务端按回合边界返回，
     这里只负责拼到前面并保住视口——不保住的话内容会往上抽。 */
  const loadEarlier = async (): Promise<void> => {
    const current = thread()
    const first = messages()[0]
    if (current === undefined || first === undefined || loadingEarlier()) return
    /* 新 daemon 给 `oldestSeq`；旧 daemon 没有这个字段（只有 `hasMore`），
       退回按创建时间翻页——否则按钮看起来能点却毫无反应。 */
    const cursor = oldestSeq()
    const page =
      cursor === undefined
        ? { limit: 200, before: first.createdAt }
        : { limit: 200, beforeSeq: cursor }
    const el = listEl
    const heightBefore = el?.scrollHeight ?? 0
    const topBefore = el?.scrollTop ?? 0
    /* 往上看历史就是「不跟底」：否则插进来的内容会把视口推走。 */
    follow.suspend()
    setLoadingEarlier(true)
    try {
      const detail = await chatApi.thread(current.id, page)
      const added = detail.messages.filter(
        (message) => !messages().some((item) => item.id === message.id),
      )
      setMessages((previous) => {
        const seen = new Set(previous.map((message) => message.id))
        return [...detail.messages.filter((message) => !seen.has(message.id)), ...previous]
      })
      /* 一条新内容都没有就是没有更早的了：不能再让按钮一直亮着。 */
      const more = detail.hasMore === true && added.length > 0
      setHasMore(more)
      setOldestSeq(detail.oldestSeq)
      writeCachedThread(current.id, {
        hasMore: more,
        ...(detail.oldestSeq === undefined ? {} : { oldestSeq: detail.oldestSeq }),
      })
      queueMicrotask(() => {
        if (el !== undefined) el.scrollTop = topBefore + (el.scrollHeight - heightBefore)
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoadingEarlier(false)
    }
  }

  createEffect(
    () => props.threadId,
    (id) => {
      closeStream()
      /* 换会话就不能带着上一条的乐观选择。 */
      scopeRequest += 1
      setScopeOverride(undefined)
      if (id === undefined) {
        setThread(undefined)
        setMessages([])
        setHasMore(false)
        setOldestSeq(undefined)
        setBusy(false)
        return
      }
      draft.end()
      void loadThread(id)
    },
  )

  onCleanup(closeStream)

  /* 本会话的后台任务：取最新一条（canceled 不展示）——一条会话同时只该有一个未结束的 job。 */
  const job = createMemo<JobRow | undefined>(() => {
    const mine = props.jobs
      .filter((item) => item.threadId === props.threadId && item.status !== 'canceled')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return mine[0]
  })

  const jobActive = (): boolean => {
    const current = job()
    return current !== undefined && (current.status === 'queued' || current.status === 'running')
  }

  /**
   * 这个会话在忙吗：要么有交互回合在跑，要么它挂着后台 job。
   *
   * 后台 job 的回合每 tick 结束都会把 thread 写成 `completed`（两次 tick 之间是空窗），
   * 所以只看线程状态会让输框与停止按钮在 job 期间反复闪烁。界面上只问这一个信号。
   */
  const working = (): boolean => busy() || jobActive()

  /* 打开会话时 job 列表可能还没拉回来：一旦看到本会话的 job 在跑，就把流接上。 */
  createEffect(
    () => (jobActive() ? props.threadId : undefined),
    (id) => {
      if (id === undefined || source !== undefined) return
      connectStream(id)
    },
  )

  /* 内容变了（新消息 / 流式追加 / 忙闲切换）才决定要不要跟底；用 rAF 合并同一帧的多次变化。 */
  createEffect(
    () => [messages(), working()] as const,
    () => scrollToBottom(),
  )
  onCleanup(() => follow.attach(undefined))

  /* 跑的时候每秒走一格：回合用时、任务条用时与「处理中」都靠它，不假装后端有心跳。 */
  createEffect(
    () => working(),
    (active) => {
      if (!active) return
      const timer = window.setInterval(() => setNow(Date.now()), 1_000)
      /* Solid 2 的 effect 用**返回的**函数做清理；onCleanup 在这里是空操作（会漏定时器）。 */
      return () => window.clearInterval(timer)
    },
  )

  /* 草稿期：没有线程时用 draft 里选的工作区；发送第一条时建线程。 */
  const pickWorkspace = async (): Promise<void> => {
    try {
      const result = await chatApi.pickDirectory()
      if (result.cancelled === true || result.path === undefined) return
      draft.begin(result.path)
      rememberWorkspace(result.path)
      setThread(undefined)
      composerEl?.focus()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const toggleAgent = (name: string): void => {
    /* 用「界面看到的」选择当基线：草稿期这个值是 draft.agents()，不是 thread 的。 */
    const current = selectedAgentScope()
    const next = current.includes(name)
      ? current.filter((item) => item !== name)
      : [...current, name]
    const active = thread()
    if (active === undefined) {
      draft.setAgents(next)
      return
    }
    setScopeOverride(next)
    scopeRequest += 1
    const generation = scopeRequest
    void chatApi
      .setRunSettings(active.id, { agents: next })
      .then((result) => {
        setThread(result.thread)
        /* 只回收自己这一次；后面还有请求在飞时别把它的乐观值抹掉。 */
        if (generation === scopeRequest) setScopeOverride(undefined)
      })
      .catch((cause) => {
        if (generation === scopeRequest) setScopeOverride(undefined)
        setError(cause instanceof Error ? cause.message : String(cause))
      })
  }

  const send = async (): Promise<void> => {
    const value = text().trim()
    if (value === '') return
    /* 后台 job 在跑也算忙：同一条会话不能两个回合。 */
    if (working()) return
    setError('')
    setText('')
    writeUnsavedDraft('')
    try {
      let id = props.threadId
      if (id === undefined) {
        const path = workspace()
        if (path === '') {
          setError(props.t('chatPickWorkspaceFirst'))
          return
        }
        const created = await chatApi.create({
          worktree: path,
          title: value.slice(0, 72),
          permissionMode: readPermissionMode(),
          runSettings: {
            agents: draft.agents(),
            ...(draft.model() === undefined ? {} : { model: draft.model() as ChatModelSelection }),
            ...(draft.thinkingLevel() === undefined
              ? {}
              : { thinkingLevel: draft.thinkingLevel() as ThinkingLevel }),
          },
        })
        id = created.thread.id
        setThread(created.thread)
        rememberThread(id)
        props.onOpenThread(id)
      } else {
        await chatApi.setWorkspace(id, workspace())
      }
      setBusy(true)
      await chatApi.post(id, value)
      connectStream(id)
      /* 自己刚发的一句：无条件回到底部（跟底意图也由此恢复）。 */
      follow.jump()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setText(value)
      setBusy(false)
    }
  }

  const stop = async (): Promise<void> => {
    const id = props.threadId
    if (id === undefined) return
    try {
      await chatApi.cancel(id)
      /* 取消是本地就生效的动作：立即复位输入框，不等服务端下一帧。 */
      setBusy(false)
      closeStream()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const retry = async (): Promise<void> => {
    const id = props.threadId
    if (id === undefined || working()) return
    try {
      setBusy(true)
      await chatApi.resume(id)
      connectStream(id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
    }
  }

  const answer = async (messageId: string, value: string): Promise<void> => {
    const id = props.threadId
    if (id === undefined) return
    try {
      const result = await chatApi.answer(id, messageId, value)
      /* 只回填被回答的那张卡：整页重拉会把正在读的位置冲掉。 */
      const updated = result.messages.find((message) => message.id === messageId)
      if (updated !== undefined) mergeMessage(updated)
      setBusy(true)
      /* 回答不会追加新的用户消息，流从当前尾部续传即可。 */
      connectStream(id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const toggleProcess = (key: string): void => {
    setProcessOpen((previous) => ({ ...previous, [key]: previous[key] !== true }))
  }

  const toggleAnswer = (id: string): void => {
    setAnswerOpen((previous) => ({ ...previous, [id]: !previous[id] }))
  }

  const [runs, setRuns] = createSignal<RunRow[]>([])
  const [stripOpen, setStripOpen] = createSignal(true)
  /** 轮询拉到的 job 自身（`update_plan` 写库不发 SSE，只能靠拉）。 */
  const [jobLive, setJobLive] = createSignal<JobRow>()

  const jobView = createMemo<JobRow | undefined>(() => {
    const base = job()
    if (base === undefined) return undefined
    const live = jobLive()
    if (live === undefined || live.id !== base.id) return base
    /* 服务端已经给出终态/暂停时以它为准，避免轮询值把状态拖回 running。 */
    if (base.status !== 'queued' && base.status !== 'running') return base
    return live
  })

  const refreshJob = (id: string): void => {
    void Promise.all([
      jobsApi.get(id).catch(() => undefined),
      jobsApi.runs(id).catch(() => undefined),
    ]).then(([jobResult, runsResult]) => {
      if (jobResult !== undefined) setJobLive(jobResult.job)
      if (runsResult !== undefined) setRuns(runsResult.runs)
    })
  }

  createEffect(
    () => job()?.id,
    (id) => {
      setJobLive(undefined)
      if (id === undefined) {
        setRuns([])
        return
      }
      refreshJob(id)
    },
  )

  /* 任务在排队/跑的时候每 2.5s 刷一次：SSE 只在终态推送，清单/进度得靠轮询。 */
  createEffect(
    () => (jobActive() ? job()?.id : undefined),
    (id) => {
      if (id === undefined) return
      const timer = window.setInterval(() => refreshJob(id), 2_500)
      /* 同上：不返回清理函数的话，每次 job 切换都会多一条轮询定时器。 */
      return () => window.clearInterval(timer)
    },
  )

  const selectedAgentScope = createMemo<string[]>(() => {
    const override = scopeOverride()
    if (override !== undefined) return override
    const current = thread()
    return current === undefined ? draft.agents() : (current.runSettings?.agents ?? [])
  })

  /** 回合对象缓存：消息列表没变的回合直接复用上一个对象，不让 `For` 重跑子组件。 */
  let turnCache = new Map<number, { messages: readonly ChatMessage[]; turn: Turn }>()

  const turns = createMemo<Turn[]>(() => {
    const groups = new Map<number, ChatMessage[]>()
    const order: number[] = []
    for (const message of messages()) {
      const bucket = message.turnSeq ?? 0
      const list = groups.get(bucket)
      if (list === undefined) {
        groups.set(bucket, [message])
        order.push(bucket)
      } else {
        list.push(message)
      }
    }
    const nextCache = new Map<number, { messages: readonly ChatMessage[]; turn: Turn }>()
    const result: Turn[] = []
    for (const bucket of order) {
      const list = groups.get(bucket) ?? []
      const cached = turnCache.get(bucket)
      if (cached !== undefined && sameMessages(cached.messages, list)) {
        nextCache.set(bucket, cached)
        result.push(cached.turn)
        continue
      }
      const turn = buildTurn(bucket, list)
      nextCache.set(bucket, { messages: list, turn })
      result.push(turn)
    }
    turnCache = nextCache
    return result
  })

  const permissionText = (): string => {
    const mode = thread()?.permissionMode ?? permissionMode()
    if (mode === 'read-only') return props.t('permissionReadOnly')
    if (mode === 'full') return props.t('permissionFull')
    return props.t('permissionWorkspaceWrite')
  }

  /* 权限是会话级偏好：选了就落库，没有「保存」。草稿期只记在本地。 */
  const changePermission = (next: PermissionMode): void => {
    setPermissionMode(next)
    writePermissionMode(next)
    const current = thread()
    if (current === undefined) return
    void chatApi
      .setPermission(current.id, next)
      .then((result) => setThread(result.thread))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
  }

  /*
   * 过程区一律默认收起。
   *
   * 之前「有派活就默认摊开」是想让主视图读作「派活 → 结果」，实际代价是：
   * 一个回合动辄几十行思考/工具，历史里全是噪声，且运行中每来一行都在改高度。
   * 现在折叠头已经带「几步 · 用时 · 谁参与」，要看细节就自己点。
   */
  const processIsOpen = (turn: Turn): boolean => processOpen()[turn.key] === true

  return (
    <section class="flex min-h-0 flex-1 flex-col bg-surface">
      <header class="flex h-[48px] flex-none items-center gap-2 px-4">
        <h1 class="min-w-0 shrink truncate text-meta font-semibold text-ink">
          {thread()?.title ?? props.t('chatNewTitle')}
        </h1>
        <Show when={workspace() !== ''}>
          <span
            class="min-w-0 truncate font-mono text-badge text-ink-3 max-[720px]:hidden"
            title={workspace()}
          >
            {workspace()}
          </span>
        </Show>
        <span class="flex-1" />
      </header>

      <Show when={error() !== ''}>
        <div class="flex-none bg-danger-soft px-5 py-2 text-badge text-danger" role="alert">
          {error()}
        </div>
      </Show>

      <div
        ref={(el) => {
          listEl = el
          follow.attach(el)
        }}
        class="hx-mask-chat flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-1 pb-7"
        role="log"
        aria-live="polite"
      >
        <Show
          when={messages().length > 0}
          fallback={
            <div class="flex min-h-[320px] flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <span class="grid size-16 place-items-center rounded-full bg-subtle text-accent">
                <BrandMark size={34} />
              </span>
              {/* 没有工作区时只留一个可操作项：其余文案（标题 / 路径）页头与输入框已经说过。 */}
              <Show when={workspace() === ''}>
                <span class="text-meta text-ink-2">{props.t('chatPickWorkspaceHint')}</span>
                <Button variant="secondary" size="sm" onClick={() => void pickWorkspace()}>
                  <Icon name="folderOpen" size={14} />
                  {props.t('chatPickWorkspace')}
                </Button>
              </Show>
            </div>
          }
        >
          <div class="mx-auto flex w-full max-w-[720px] flex-1 flex-col gap-[22px] py-3">
            <Show when={hasMore()}>
              <div class="flex justify-center pb-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={loadingEarlier()}
                  onClick={() => void loadEarlier()}
                >
                  {loadingEarlier() ? props.t('chatLoadingEarlier') : props.t('chatLoadEarlier')}
                </Button>
              </div>
            </Show>
            <For each={turns()} keyed={(turn) => turn.key}>
              {(turn, index) => (
                <TurnView
                  turn={turn()}
                  t={props.t}
                  locale={props.locale}
                  running={working()}
                  streaming={
                    busy() &&
                    index() === turns().length - 1 &&
                    turn().answer?.finalizedAt === undefined
                  }
                  nowMs={now()}
                  processOpen={processIsOpen(turn())}
                  onToggleProcess={() => toggleProcess(turn().key)}
                  answerOpen={(id) => answerOpen()[id] === true}
                  onToggleAnswer={toggleAnswer}
                  onAnswer={(id, value) => void answer(id, value)}
                  onRetry={() => void retry()}
                />
              )}
            </For>
            <Show
              when={
                working() &&
                (turns().at(-1)?.steps.length ?? 0) === 0 &&
                turns().at(-1)?.answer === undefined
              }
            >
              <LoadingState
                label={props.t('chatWorking')}
                elapsedMs={now() - (turns().at(-1)?.startedAt ?? now())}
              />
            </Show>
          </div>
        </Show>
      </div>

      <Show when={jobView()}>
        {(current) => (
          <div class="flex-none px-5 pt-3 pb-2">
            <div class="mx-auto w-full max-w-[720px]">
              <JobStrip
                job={current()}
                runs={runs()}
                t={props.t}
                nowMs={now()}
                open={stripOpen()}
                onToggle={() => setStripOpen((open) => !open)}
              />
            </div>
          </div>
        )}
      </Show>

      <form
        class="flex-none px-5 pb-[18px] pt-1"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <div class="mx-auto flex w-full max-w-[720px] flex-col">
          <div class="rounded-panel bg-field px-3 pt-3 pb-[9px] shadow-field ring-1 ring-field-ring transition-shadow focus-within:ring-2 focus-within:ring-ring/35">
            <textarea
              rows="2"
              ref={(el) => {
                composerEl = el
              }}
              class="block max-h-[200px] min-h-12 w-full resize-none border-0 bg-transparent px-1 py-0.5 text-body leading-[1.5] text-ink placeholder:text-ink-3 focus-visible:outline-none"
              value={text()}
              disabled={working()}
              placeholder={
                workspace() === ''
                  ? props.t('chatPickWorkspaceHint')
                  : props.t('chatComposerPlaceholder')
              }
              onInput={(event) => {
                const value = event.currentTarget.value
                setText(value)
                writeUnsavedDraft(value)
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return
                event.preventDefault()
                void send()
              }}
            />
            <Show when={modelOpen()}>
              <div
                class="mt-2 flex max-h-[320px] flex-col overflow-hidden rounded-control border border-line bg-surface"
                role="listbox"
                aria-label={props.t('modelPickerTitle')}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setModelOpen(false)
                }}
              >
                <div class="flex items-center gap-1.5 border-b border-line px-2 py-1.5">
                  <Icon name="search" size={13} class="shrink-0 text-ink-3" />
                  <input
                    class="min-w-0 flex-1 border-0 bg-transparent text-meta text-ink placeholder:text-ink-3 focus-visible:outline-none"
                    value={modelQuery()}
                    placeholder={props.t('modelPickerSearch')}
                    aria-label={props.t('modelPickerSearch')}
                    onInput={(event) => setModelQuery(event.currentTarget.value)}
                  />
                </div>
                <div class="min-h-0 flex-1 overflow-y-auto p-1">
                  <Show
                    when={filteredProviders().length > 0}
                    fallback={
                      <div class="flex flex-col items-center gap-2 px-3 py-4 text-center">
                        <p class="text-badge text-ink-3">
                          {available().length === 0
                            ? props.t('modelPickerEmpty')
                            : props.t('modelNoModelMatch')}
                        </p>
                        <a
                          href="/settings/model"
                          class="rounded-control px-2 py-1 text-badge font-medium text-accent hover:bg-hover"
                        >
                          {props.t('modelPickerGoSettings')}
                        </a>
                      </div>
                    }
                  >
                    <For each={filteredProviders()}>
                      {(provider) => (
                        <div class="mb-1">
                          <p class="px-2 py-1 text-badge font-semibold tracking-wide text-ink-3">
                            {provider.name}
                          </p>
                          <For each={provider.models}>
                            {(entry) => (
                              <button
                                type="button"
                                class="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-meta text-ink-2 hover:bg-hover hover:text-ink"
                                onClick={() => chooseModel(provider.id, entry)}
                              >
                                <span class="min-w-0 flex-1 truncate">
                                  <span class="text-ink">{entry.name}</span>
                                  <span class="ml-1.5 font-mono text-badge text-ink-3">
                                    {entry.id}
                                  </span>
                                </span>
                                <Show when={entry.supportsVision}>
                                  <span class="shrink-0 text-badge text-ink-3">
                                    {props.t('modelVision')}
                                  </span>
                                </Show>
                                <Show
                                  when={
                                    currentModel()?.providerId === provider.id &&
                                    currentModel()?.modelId === entry.id
                                  }
                                >
                                  <Icon name="check" size={13} class="shrink-0 text-accent" />
                                </Show>
                              </button>
                            )}
                          </For>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
                <Show when={currentModel() !== undefined && currentLevels().length > 1}>
                  <div class="flex flex-wrap items-center gap-1 border-t border-line px-2 py-1.5">
                    <span class="mr-1 text-badge text-ink-3">{props.t('modelThinking')}</span>
                    <For each={currentLevels()}>
                      {(level) => (
                        <button
                          type="button"
                          class={`rounded-control px-1.5 py-0.5 text-badge ${
                            currentThinking() === level
                              ? 'bg-active font-medium text-ink'
                              : 'text-ink-3 hover:bg-hover hover:text-ink'
                          }`}
                          aria-pressed={currentThinking() === level ? 'true' : 'false'}
                          onClick={() => chooseThinking(level as ThinkingLevel)}
                        >
                          {thinkingLabel(level)}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </Show>
            <div class="mt-2 flex h-[22px] items-center gap-1">
              {/* 权限：可点触发器（盾 11 + 文案 + chevron），原生 select 透明盖在上面。 */}
              <label
                class="relative inline-flex h-[22px] items-center gap-1 rounded-control px-1 text-badge font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-within:bg-hover focus-within:text-ink"
                title={props.t('permission')}
              >
                <Icon name="shield" size={11} class="shrink-0" />
                <span class="pointer-events-none inline-flex items-center gap-1">
                  <span class="whitespace-nowrap">{permissionText()}</span>
                  <Icon name="chevronDown" size={10} class="shrink-0" />
                </span>
                <select
                  class="absolute inset-0 size-full cursor-pointer appearance-none opacity-0"
                  value={thread()?.permissionMode ?? permissionMode()}
                  /* 中途可改：回合在跑也要能提档（对新派的活生效，已跑的进程不变）。 */
                  aria-label={props.t('permission')}
                  onChange={(event) =>
                    changePermission(event.currentTarget.value as PermissionMode)
                  }
                >
                  <option value="read-only">{props.t('permissionReadOnly')}</option>
                  <option value="workspace-write">{props.t('permissionWorkspaceWrite')}</option>
                  <option value="full">{props.t('permissionFull')}</option>
                </select>
              </label>
              {/* 本次会话能派给谁：菜单必须贴着按钮（absolute 以最近的 relative 祖先定位）。
                  已选时不写名字，直接把选中的 Agent 徽标叠起来回显；空了就是漏斗。 */}
              <div class="relative">
                <button
                  type="button"
                  class={`relative inline-flex h-[22px] items-center gap-1 rounded-control px-1 transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring ${
                    selectedAgentScope().length > 0 ? 'text-ink-2' : 'text-ink-3 hover:text-ink'
                  }`}
                  title={props.t('agentScope')}
                  aria-label={props.t('agentScope')}
                  aria-haspopup="dialog"
                  aria-expanded={agentPicker() ? 'true' : 'false'}
                  onClick={() => setAgentPicker((open) => !open)}
                >
                  <Show
                    when={selectedAgentScope().length > 0}
                    fallback={<Icon name="funnel" size={12} />}
                  >
                    {/* 最多叠 3 个，再多的给一个 +N。叠得不能太狠：每个字母都要看得清。 */}
                    <span class="flex -space-x-1">
                      <For each={selectedAgentScope().slice(0, 3)}>
                        {(name) => <AgentAvatar name={name} size={18} stacked />}
                      </For>
                    </span>
                    <Show when={selectedAgentScope().length > 3}>
                      <span class="pr-0.5 text-badge tabular-nums text-ink-3">
                        +{selectedAgentScope().length - 3}
                      </span>
                    </Show>
                  </Show>
                </button>
                <Show when={agentPicker()}>
                  <AgentPicker
                    agents={props.agents}
                    selected={selectedAgentScope()}
                    t={props.t}
                    onToggle={toggleAgent}
                    onClear={() => {
                      const current = thread()
                      if (current === undefined) {
                        draft.setAgents([])
                        return
                      }
                      setScopeOverride([])
                      scopeRequest += 1
                      const generation = scopeRequest
                      void chatApi
                        .setRunSettings(current.id, { agents: [] })
                        .then((result) => {
                          setThread(result.thread)
                          if (generation === scopeRequest) setScopeOverride(undefined)
                        })
                        .catch((cause) => {
                          if (generation === scopeRequest) setScopeOverride(undefined)
                          setError(cause instanceof Error ? cause.message : String(cause))
                        })
                    }}
                    onClose={() => setAgentPicker(false)}
                  />
                </Show>
              </div>
              <span class="flex-1" />
              <button
                type="button"
                class="inline-flex h-[22px] max-w-[240px] items-center gap-1 rounded-control px-1 text-badge font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                title={props.t('modelPickerTitle')}
                aria-label={props.t('modelPickerTitle')}
                aria-haspopup="listbox"
                aria-expanded={modelOpen() ? 'true' : 'false'}
                onClick={() => setModelOpen((open) => !open)}
              >
                <Icon name="brain" size={12} class="shrink-0" />
                <span class="truncate">{pillLabel()}</span>
                <Icon name="chevronDown" size={10} class="shrink-0" />
              </button>
              <Show
                when={working()}
                fallback={
                  <button
                    type="submit"
                    class="grid size-[30px] flex-none place-items-center rounded-full bg-ink text-canvas transition-transform duration-160 ease-[var(--ease-out)] hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.94] disabled:bg-line-strong disabled:text-ink-3 disabled:hover:opacity-100"
                    aria-label={props.t('chatSend')}
                    title={props.t('chatSend')}
                    disabled={text().trim() === ''}
                  >
                    <Icon name="arrowUp" size={15} />
                  </button>
                }
              >
                <button
                  type="button"
                  class="grid size-[30px] flex-none place-items-center rounded-full bg-ink text-canvas transition-transform duration-160 ease-[var(--ease-out)] hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.94]"
                  aria-label={props.t('chatStop')}
                  title={props.t('chatStop')}
                  onClick={() => void stop()}
                >
                  <span class="size-[9px] rounded-[2px] bg-canvas" aria-hidden="true" />
                </button>
              </Show>
            </div>
          </div>
        </div>
      </form>
    </section>
  )
}

/** 一个回合：用户气泡 → 过程流（可折叠）→ 回答 → 待答 / 错误。 */
function TurnView(props: {
  turn: Turn
  t: Translator
  locale: Locale
  /** 线程还在跑。 */
  running: boolean
  /** 这一回合的回答还在流式追加。 */
  streaming: boolean
  nowMs: number
  processOpen: boolean
  onToggleProcess: () => void
  answerOpen: (id: string) => boolean
  onToggleAnswer: (id: string) => void
  onAnswer: (messageId: string, value: string) => void
  onRetry: () => void
}) {
  const pendingAsk = (): boolean =>
    props.turn.asks.some((message) => message.status === 'pending' || message.status === 'running')
  /* 还有步骤在跑：正文可能已经定稿（先说了结论再继续派活），这时不能把回合写成「已完成」。 */
  const stepsLive = (): boolean =>
    props.turn.steps.some((message) => message.status === 'running' || message.status === 'pending')

  const state = (): 'running' | 'waiting' | 'failed' | 'done' => {
    /* 步骤还在跑就是「运行中」——哪怕线程已经收尾（`agent_start` 立即返回，run 可能晚于回合结束）。
       这就是「内层还在转、外层写已完成」的根因：外层不能只看最终正文有没有定稿。 */
    if (stepsLive()) return 'running'
    if (pendingAsk()) return 'waiting'
    if (props.running && props.turn.answer?.finalizedAt === undefined) return 'running'
    if (props.turn.errors.length > 0) return 'failed'
    return 'done'
  }

  const title = (): string => {
    const current = state()
    if (current === 'running') return props.t('chatTurnRunning')
    if (current === 'waiting') return props.t('chatTurnWaiting')
    if (current === 'failed') return props.t('chatTurnFailed')
    return props.t('chatTurnDone')
  }

  const elapsedMs = (): number =>
    Math.max(
      0,
      (state() === 'running' && props.running ? props.nowMs : props.turn.endedAt) -
        props.turn.startedAt,
    )

  const meta = (): string =>
    `${props.turn.steps.length} ${props.t('chatSteps')} · ${props.t('chatTurnElapsed', {
      duration: formatDuration(elapsedMs(), props.t),
    })}`

  /* 身份位：按出现顺序去重，状态跟着走——扫一眼就知道谁参与了这个回合。 */
  const identities = createMemo(() => {
    const seen = new Set<string>()
    const list: { name: string; state: 'running' | 'done' | 'failed' | 'idle' }[] = []
    const push = (message: ChatMessage): void => {
      const name = message.agentName
      if (name === undefined || name === '' || seen.has(name)) return
      seen.add(name)
      const failed = message.kind === 'error' || message.status === 'error'
      const running = message.status === 'running' || message.status === 'pending'
      list.push({
        name,
        state: failed ? 'failed' : running ? 'running' : 'done',
      })
    }
    for (const step of props.turn.steps) push(step)
    if (props.turn.answer !== undefined) push(props.turn.answer)
    return list
  })

  /* 过程区按 runId 聚成 lane：派活卡做头部，该 run 的步骤归到下面。 */
  const entries = createMemo<TurnEntry[]>(() => groupSteps(props.turn.steps))
  const lastStepId = createMemo(() => props.turn.steps.at(-1)?.id)
  /* lane 也一律默认收起：它只是过程的第二层，运行中也不自动展开。 */
  const [laneOpen, setLaneOpen] = createSignal<Record<string, boolean>>({})
  const isLaneOpen = (lane: LaneEntry): boolean => laneOpen()[lane.key] === true
  const toggleLane = (lane: LaneEntry): void => {
    setLaneOpen((previous) => ({ ...previous, [lane.key]: previous[lane.key] !== true }))
  }

  return (
    <article class="flex flex-col">
      <For each={props.turn.user}>
        {(message) => (
          <div class="mb-4 flex justify-end">
            <div class="max-w-[85%] whitespace-pre-wrap rounded-panel bg-ink px-3.5 py-2 text-meta text-canvas">
              {message.content}
            </div>
          </div>
        )}
      </For>

      <Show when={props.turn.steps.length > 0}>
        <ProcessTrace
          title={title()}
          meta={meta()}
          trailing={
            <Show when={identities().length > 0}>
              <span class="flex -space-x-1 pl-1">
                <For each={identities()} keyed={(identity) => identity.name}>
                  {(identity) => (
                    <AgentAvatar
                      name={identity().name}
                      size={16}
                      state={identity().state}
                      stacked
                    />
                  )}
                </For>
              </span>
            </Show>
          }
          open={props.processOpen}
          onToggle={() => props.onToggleProcess()}
        >
          <ol class="flex list-none flex-col gap-1.5 p-0">
            <For each={entries()} keyed={(entry) => entry.key}>
              {(entry) => (
                <li>
                  <StepEntry
                    entry={entry()}
                    t={props.t}
                    streaming={props.streaming}
                    liveId={lastStepId()}
                    openOf={isLaneOpen}
                    onToggleLane={toggleLane}
                  />
                </li>
              )}
            </For>
          </ol>
        </ProcessTrace>
      </Show>

      <Show when={props.turn.answer}>
        {(message) => (
          <TurnAnswer
            class={props.turn.steps.length > 0 ? 'mt-2' : ''}
            content={message().content}
            streaming={props.streaming}
            open={props.answerOpen(message().id)}
            onToggle={() => props.onToggleAnswer(message().id)}
            t={props.t}
          />
        )}
      </Show>

      <For each={props.turn.asks}>
        {(message) => (
          <AskCard
            message={message}
            t={props.t}
            onAnswer={(value) => props.onAnswer(message.id, value)}
          />
        )}
      </For>

      <For each={props.turn.errors}>
        {(message) => (
          <div class="rounded-panel bg-danger-soft px-3.5 py-2.5">
            <div class="flex items-center gap-2 text-meta font-medium text-danger">
              <Icon name="alert" size={14} />
              <span>{props.t('chatTurnFailed')}</span>
            </div>
            <p class="mt-1 break-words whitespace-pre-wrap text-meta text-danger">
              {message.content}
            </p>
            <Button variant="secondary" size="sm" class="mt-2" onClick={() => props.onRetry()}>
              <Icon name="refresh" size={13} />
              {props.t('chatRetry')}
            </Button>
          </div>
        )}
      </For>
    </article>
  )
}

/**
 * 一次 agent run 的折叠 lane：头部是「交给 X」卡（Agent 身份位 + 标题 + 步数），
 * 展开后是该 run 的思考 / 工具 / 输出，用一条竖线表示归属。
 */
function AgentLane(props: {
  lane: LaneEntry
  t: Translator
  streaming: boolean
  liveId?: string
  open: boolean
  onToggle: () => void
}) {
  const state = (): 'running' | 'done' | 'failed' => props.lane.status
  /* 头部话术：「<agent> 运行中 / 已完成 / 失败」，状态由该 run 的消息推导。 */
  const statusWord = (): string => {
    if (props.lane.status === 'running') return props.t('statusRunning')
    if (props.lane.status === 'failed') return props.t('statusFailed')
    return props.t('statusCompleted')
  }
  const label = (): string =>
    props.lane.agentName === undefined
      ? props.lane.head.content.replace(/^派活给\s+/, '交给 ')
      : `${props.lane.agentName} ${statusWord()}`
  /* 状态词单独上色：完成=成功色、失败=危险色、运行中=次要色。 */
  const statusTone = (): string => {
    if (props.lane.status === 'failed') return 'text-danger'
    if (props.lane.status === 'done') return 'text-success'
    return 'text-ink-2'
  }
  /* 该 run 的最后一段输出：折叠时它就是这一路的「结果」，展开后完整内容在步骤里。 */
  const result = createMemo(() => props.lane.steps.filter((step) => step.kind === 'text').at(-1))
  /*
   * 续用状态只在折叠头露一次；具体文案规则见 `shared/session-badge`。
   */
  const sessionBadge = (): string | undefined => {
    const key = sessionBadgeKey(parseDetail(props.lane.head.detail))
    return key === undefined ? undefined : props.t(key)
  }
  return (
    <div class="flex flex-col">
      <button
        type="button"
        class="group/lane flex w-full items-start gap-2 rounded-control text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        aria-expanded={props.open ? 'true' : 'false'}
        onClick={() => props.onToggle()}
      >
        {/* 左侧图标位：平时是 Agent 身份位，悬浮时交叉淡入箭头；展开后箭头常显并朝下。 */}
        <span class="relative mt-[2px] grid size-[18px] shrink-0 place-items-center">
          <span
            class={`grid place-items-center transition-opacity ${
              props.open
                ? 'opacity-0'
                : 'group-hover/lane:opacity-0 group-focus-visible/lane:opacity-0'
            }`}
          >
            <Show
              when={props.lane.agentName}
              fallback={
                <span
                  class="size-[8px] rounded-full border-[1.5px] border-line-strong"
                  aria-hidden="true"
                />
              }
            >
              {(name) => (
                <AgentAvatar
                  name={name()}
                  size={18}
                  state={state()}
                  pulse={state() === 'running'}
                />
              )}
            </Show>
          </span>
          <Icon
            name="chevronRight"
            size={11}
            class={`absolute text-ink-3 transition-all duration-150 ${
              props.open
                ? 'rotate-90 opacity-100'
                : 'opacity-0 group-hover/lane:opacity-100 group-focus-visible/lane:opacity-100'
            }`}
          />
        </span>
        <span class="flex min-w-0 flex-1 flex-col gap-1">
          <span class="flex min-w-0 items-center gap-2">
            <span class="flex min-w-0 items-baseline gap-1.5 text-meta">
              <Show
                when={props.lane.agentName}
                fallback={<span class="min-w-0 truncate text-ink">{label()}</span>}
              >
                {(name) => (
                  <>
                    <span class="min-w-0 truncate text-ink">{name()}</span>
                    <span class={`shrink-0 ${statusTone()}`}>{statusWord()}</span>
                  </>
                )}
              </Show>
            </span>
            <Show when={props.lane.steps.length > 0}>
              <span class="shrink-0 text-badge tabular-nums text-ink-3">
                {props.lane.steps.length} {props.t('chatSteps')}
              </span>
            </Show>
            <Show when={sessionBadge()}>
              {(badge) => (
                <span class="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-badge text-ink-2">
                  {badge()}
                </span>
              )}
            </Show>
          </span>
          {/* 折叠时露出这一路的结果：主视图读起来是「派活 → 结果」，不是一堆步骤。 */}
          <Show when={!props.open && result()}>
            {(message) => (
              <span class="line-clamp-2 text-left whitespace-pre-wrap text-badge text-ink-2">
                {message().content}
              </span>
            )}
          </Show>
        </span>
      </button>

      <Show when={props.open && props.lane.steps.length > 0}>
        <ol class="mt-1 ml-[9px] flex list-none flex-col gap-1 border-l border-line pl-[18px]">
          <For each={props.lane.steps} keyed={(step) => step.id}>
            {(step) => (
              <li>
                <StepRow
                  step={step()}
                  t={props.t}
                  live={props.streaming && step().id === props.liveId}
                />
              </li>
            )}
          </For>
        </ol>
      </Show>
    </div>
  )
}

/** 过程区的一个条目：lane 还是单行由 `entry.kind` 决定，用 `Show` 反应式切换。
 * 外层 `For` 按 `entry.key` 复用 DOM，所以条目内容变化不会重建实例。 */
function StepEntry(props: {
  entry: TurnEntry
  t: Translator
  streaming: boolean
  liveId?: string
  openOf: (lane: LaneEntry) => boolean
  onToggleLane: (lane: LaneEntry) => void
}) {
  return (
    <Show
      when={props.entry.kind === 'lane' ? (props.entry as LaneEntry) : undefined}
      fallback={
        <StepRow
          step={(props.entry as RowEntry).message}
          t={props.t}
          live={props.streaming && (props.entry as RowEntry).message.id === props.liveId}
        />
      }
    >
      {(lane) => (
        <AgentLane
          lane={lane()}
          t={props.t}
          streaming={props.streaming}
          liveId={props.liveId}
          open={props.openOf(lane())}
          onToggle={() => props.onToggleLane(lane())}
        />
      )}
    </Show>
  )
}

/** 过程区的一行：工具行给命令与输出，思考 / 输出行给正文。 */
function StepRow(props: { step: ChatMessage; t: Translator; live: boolean }) {
  /* detail 是 JSON 字符串：一次解析钉住，下面几个取字段的函数不再反复 JSON.parse。 */
  const detail = createMemo(() => parseDetail(props.step.detail))

  if (props.step.kind === 'tool') {
    const command = (): string | undefined => {
      const value = detail()?.command
      return typeof value === 'string' ? value : undefined
    }
    const path = (): string | undefined => {
      const value = detail()?.path
      return typeof value === 'string' ? value : undefined
    }
    const output = (): string | undefined => {
      const value = detail()?.output
      return typeof value === 'string' && value !== '' ? value : undefined
    }
    const head = (): string | undefined => {
      if (command() !== undefined) return `$ ${command()}`
      return path()
    }
    /*
     * 接续状态由 agent_start 写进 detail；没有这个字段的卡（agent 内部的工具行）不显示。
     */
    const sessionBadge = (): string | undefined => {
      const key = sessionBadgeKey(detail())
      return key === undefined ? undefined : props.t(key)
    }
    const summary = (): string => {
      const badge = sessionBadge()
      return badge === undefined ? props.step.content : `${props.step.content} · ${badge}`
    }
    const card = (): JSX.Element | undefined => {
      if (head() === undefined && output() === undefined) return undefined
      return (
        <div class="flex flex-col gap-1 rounded-control bg-subtle p-1.5">
          <Show when={head()}>
            {(line) => (
              <p class="truncate font-mono text-badge text-ink-2" title={line()}>
                {line()}
              </p>
            )}
          </Show>
          <Show when={output()}>
            {(value) => (
              <pre class="max-h-40 overflow-auto overscroll-contain rounded-control bg-canvas px-1.5 py-1 font-mono text-badge text-ink-2">
                {value()}
              </pre>
            )}
          </Show>
        </div>
      )
    }
    return (
      <ProcessRow
        icon="tool"
        summary={summary()}
        mono
        busy={props.step.status === 'running'}
        live={props.live}
        children={card()}
      />
    )
  }

  if (props.step.kind === 'thought') {
    return (
      <ProcessRow
        icon="brain"
        label={props.t('modelThinking')}
        summary={props.step.content}
        dedupe
        live={props.live}
        children={
          <div class="whitespace-pre-wrap break-words text-meta text-ink-2">
            {props.step.content}
          </div>
        }
      />
    )
  }

  if (props.step.kind === 'notice') {
    return <ProcessRow icon="activity" summary={props.step.content} live={props.live} />
  }

  /* 回答之前的 assistant 正文：当作过程里的一段输出。 */
  return (
    <ProcessRow
      icon="terminal"
      label={props.t('taskOutput')}
      summary={props.step.content}
      dedupe
      live={props.live}
      children={
        <div class="whitespace-pre-wrap break-words text-meta text-ink-2">{props.step.content}</div>
      }
    />
  )
}

/** 回答：长文默认折叠到预览，流式追加时不折。 */
function TurnAnswer(props: {
  content: string
  streaming: boolean
  open: boolean
  onToggle: () => void
  t: Translator
  class?: string
}) {
  const long = (): boolean =>
    props.content.length >= ANSWER_COLLAPSE_CHARS ||
    props.content.split('\n').length > ANSWER_COLLAPSE_LINES
  const collapsed = (): boolean => long() && !props.open && !props.streaming

  return (
    <div class={props.class ?? ''}>
      <div class="relative">
        <div class={collapsed() ? 'max-h-[min(70vh,560px)] overflow-hidden' : ''}>
          <RichText text={props.content} copyLabel={props.t('copy')} streaming={props.streaming} />
        </div>
        <Show when={collapsed()}>
          {/* 与正文同色的渐变收尾：提示“下面还有”，不另加一条横线。 */}
          <div
            class="pointer-events-none absolute inset-x-0 bottom-0 h-16"
            style={{ background: 'linear-gradient(to top, var(--color-surface), transparent)' }}
          />
        </Show>
      </div>
      <Show when={long() && !props.streaming}>
        <button
          type="button"
          class="mx-auto mt-1 grid size-[36px] place-items-center rounded-full text-ink-2 ring-1 ring-line transition-colors hover:bg-hover hover:text-ink hover:ring-line-strong focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          aria-expanded={props.open ? 'true' : 'false'}
          aria-label={props.t(props.open ? 'collapseAnswer' : 'expandAnswer')}
          onClick={() => props.onToggle()}
        >
          <Icon
            name="chevronsDown"
            size={20}
            class={`transition-transform duration-150 ${props.open ? 'rotate-180' : ''}`}
          />
        </button>
      </Show>
    </div>
  )
}

/** 需要人回答的问题：有选项就点，没有就输入。计划确认走专用富卡片。 */
function AskCard(props: {
  message: ChatMessage
  t: Translator
  onAnswer: (value: string) => void
}) {
  if (parseDetail(props.message.detail)?.form === 'plan') {
    return <PlanAskCard message={props.message} t={props.t} onAnswer={props.onAnswer} />
  }
  const options = (): string[] => {
    const raw = parseDetail(props.message.detail)?.options
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
  }
  const answered = (): boolean => props.message.status === 'ok'
  const cancelled = (): boolean => props.message.status === 'error'
  /* 回答原文：已回答后就直接把这句摆出来（选项经常很长，截断就看不全了）。 */
  const answer = (): string => {
    const value = parseDetail(props.message.detail)?.answer
    return typeof value === 'string' ? value : ''
  }

  return (
    <div class="mt-2 rounded-panel border border-line bg-warning-soft px-3 py-2">
      <p class="text-meta font-medium text-ink">{props.message.content}</p>
      <Show
        when={!answered() && !cancelled()}
        fallback={
          <div class="mt-1">
            <p class="text-badge text-ink-3">
              {cancelled() ? props.t('statusCancelled') : props.t('chatYourAnswer')}
            </p>
            <Show when={!cancelled() && answer() !== ''}>
              <p class="mt-0.5 break-words whitespace-pre-wrap text-meta text-ink">{answer()}</p>
            </Show>
          </div>
        }
      >
        <Show when={options().length > 0}>
          {/* 选项经常是一整句（“你把配置路径发我…”）：必须能换行、左对齐，
              不能用定高居中胶囊——那会把文字顶出边框。 */}
          <div class="mt-2 flex flex-col gap-1.5">
            <For each={options()}>
              {(option) => (
                <button
                  type="button"
                  class="w-full rounded-control border border-control bg-surface px-2.5 py-1.5 text-left text-meta leading-snug text-ink transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                  onClick={() => props.onAnswer(option)}
                >
                  <span class="block break-words whitespace-pre-wrap">{option}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={options().length === 0}>
          <input
            class={`${fieldControl} mt-2`}
            placeholder={props.t('chatTypeAnswer')}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || isImeComposing(event)) return
              const value = event.currentTarget.value.trim()
              if (value !== '') props.onAnswer(value)
            }}
          />
        </Show>
      </Show>
    </div>
  )
}

/**
 * 计划确认卡片（参考设计稿 orchestration「等待你处理」）：把 Pi 拆解的任务清单
 * 摆出来，用户点「同意」才转后台；点「拒绝」则不执行。
 *
 * detail 形状（由 `run_in_background` 写入）：
 * `{ form:'plan', options:['同意','拒绝'], plan:[{id,title}], why, answer? }`
 */
function PlanAskCard(props: {
  message: ChatMessage
  t: Translator
  onAnswer: (value: string) => void
}) {
  const detail = (): Record<string, unknown> | undefined => parseDetail(props.message.detail)
  const plan = (): Array<{ id: string; title: string }> => {
    const raw = detail()?.plan
    if (!Array.isArray(raw)) return []
    return raw
      .filter(
        (item): item is { id?: unknown; title?: unknown } =>
          item !== null && typeof item === 'object',
      )
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : '',
        title: typeof item.title === 'string' ? item.title : '',
      }))
      .filter((item) => item.title !== '')
  }
  const options = (): string[] => {
    const raw = detail()?.options
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
  }
  const why = (): string => {
    const value = detail()?.why
    return typeof value === 'string' ? value : ''
  }
  const answered = (): boolean => props.message.status === 'ok'
  const cancelled = (): boolean => props.message.status === 'error'
  const agreed = (): boolean => {
    const value = detail()?.answer
    return answered() && typeof value === 'string' && /同意|批准|approve|ok|yes/i.test(value)
  }
  const agreeValue = (): string => options()[0] ?? props.t('planAgree')
  const rejectValue = (): string => options()[1] ?? props.t('planReject')

  return (
    <div class="mt-2 rounded-panel bg-accent-soft px-3 py-2.5">
      <div class="flex items-center gap-1.5 text-badge font-semibold text-warning">
        <Icon name="chevronDown" size={11} class="shrink-0" />
        {props.t('planWaiting')}
        <span class="flex-1" />
        <span class="font-medium text-ink-3">{props.t('planPendingOne')}</span>
      </div>

      <p class="mt-1.5 text-meta font-semibold text-ink">{props.message.content}</p>

      <ol class="mt-2 flex list-none flex-col gap-1 p-0">
        <For each={plan()}>
          {(item, index) => (
            <li class="flex items-start gap-2 text-meta text-ink-2">
              <span class="mt-px w-4 shrink-0 text-right font-mono text-badge text-ink-3">
                {index() + 1}
              </span>
              <span class="min-w-0 flex-1">{item.title}</span>
            </li>
          )}
        </For>
      </ol>

      <dl class="mt-2.5 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-badge">
        <dt class="text-ink-3">{props.t('planWhy')}</dt>
        <dd class="m-0 min-w-0 text-ink-2">{why()}</dd>
        <dt class="text-ink-3">{props.t('planApproveHint')}</dt>
        <dd class="m-0 text-ink-2">{props.t('planApproveAfter')}</dd>
        <dt class="text-ink-3">{props.t('planRejectHint')}</dt>
        <dd class="m-0 text-ink-2">{props.t('planRejectAfter')}</dd>
      </dl>

      <Show
        when={!answered() && !cancelled()}
        fallback={
          <p class="mt-2.5 text-badge text-ink-3">
            {cancelled()
              ? props.t('statusCancelled')
              : agreed()
                ? props.t('planAgreed')
                : props.t('planRejected')}
          </p>
        }
      >
        <div class="mt-2.5 flex items-center justify-end gap-1.5">
          <button
            type="button"
            class="grid size-[30px] place-items-center rounded-full bg-ink text-canvas transition-transform active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            aria-label={props.t('planAgree')}
            title={props.t('planAgree')}
            onClick={() => props.onAnswer(agreeValue())}
          >
            <Icon name="check" size={16} />
          </button>
          <button
            type="button"
            class="grid size-[30px] place-items-center rounded-full text-ink-2 ring-1 ring-line-strong transition-colors hover:bg-hover active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            aria-label={props.t('planReject')}
            title={props.t('planReject')}
            onClick={() => props.onAnswer(rejectValue())}
          >
            <Icon name="x" size={15} />
          </button>
        </div>
      </Show>
    </div>
  )
}

function parseDetail(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/** 时长文案必须跟着语言走：英文界面里出现“1 秒”是漏翻。 */
function formatDuration(ms: number, t: Translator): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (total < 60) return t('durationSeconds', { seconds: total })
  if (minutes < 60) return t('durationMinutes', { minutes, seconds })
  return t('durationHours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
}
