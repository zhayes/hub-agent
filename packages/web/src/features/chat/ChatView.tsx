import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { inspector } from '../../app/inspector'
import { AgentAvatar } from '../../components/ui/AgentAvatar'
import { Button } from '../../components/ui/Button'
import { DiffPatch } from '../../components/ui/DiffPatch'
import { fieldControl } from '../../components/ui/Field'
import { Icon, type IconName } from '../../components/ui/Icon'
import { LoadingState } from '../../components/ui/LoadingState'
import { RichText } from '../../components/ui/Markdown'
import { ProcessRow } from '../../components/ui/ProcessRow'
import { ProcessTrace } from '../../components/ui/ProcessTrace'
import { ThinkingTrace } from '../../components/ui/ThinkingTrace'
import { toast } from '../../components/ui/Toaster'
import { type ToolChip, ToolChips } from '../../components/ui/ToolChips'
import {
  type AgentRow,
  type ApprovalRow,
  type AuthMethodView,
  api,
  type ChatMessage,
  type ChatThread,
  type ClarificationView,
  chatApi,
  getToken,
  type PermissionMode,
  type ProbeResultView,
  type TaskRow,
  type TaskView,
} from '../../shared/api'
import { deriveAttention } from '../../shared/attention'
import { shortenId } from '../../shared/format'
import { type Locale, type MessageKey, statusKey, type Translator } from '../../shared/i18n'
import { AgentPicker } from './AgentPicker'
import { draft } from './draft'
import { RunDock } from './RunDock'
import {
  answerIsLong,
  buildRunView,
  LANE_STALL_MS,
  type LaneArtifact,
  laneArtifacts,
  laneElapsedMs,
  laneIdleMs,
  parseDetail,
  type RunLane,
  type RunState,
  stripToolWrapper,
  toolRow,
} from './run-model'
import {
  readCachedThread,
  readPermissionMode,
  readUnsavedDraft,
  rememberThread,
  rememberWorkspace,
  writeCachedThread,
  writePermissionMode,
  writeUnsavedDraft,
} from './store'

/** 视线锚点：某条回合 + 它相对滚动容器顶边的位置（可为负，表示行被顶部截掉一截）。 */
type Anchor = { key: string; offset: number }

export interface ChatViewProps {
  threadId?: string
  locale: Locale
  t: Translator
  events: string[]
  tasks: TaskRow[]
  /** 待批的审批（来自全局 store）；dock 要能就地拍板，不能只给个链接。 */
  approvals: ApprovalRow[]
  /** 已注册 Agent：运行设置里选「可用 Agent」（扇出范围）要用。 */
  agents: AgentRow[]
  onOpenThread: (id: string) => void
  /** 会话列表变了（发送、改名、归档）时让侧栏与全局快照重新取一次。 */
  onRefreshThreads: () => Promise<void>
  /** 就地拍板后立刻刷新全局快照：dock 的下一条不该等 SSE 才出现。 */
  onRefresh: () => Promise<void>
  /** 当前 thread 被删除/归档后回到空态。 */
  onClearThread: () => void
}

/* Empty states lean on a glyph instead of a paragraph: the shape says "nothing
   here yet" without reading like a manual. */
const centeredEmpty =
  'flex min-h-[240px] flex-1 flex-col items-center justify-center gap-3 px-8 py-10 text-center text-meta text-ink-2'

/* No thread selected: offer openers instead of instructing the reader. Typing in
   the composer already starts a thread, so a hint only repeated what the input
   does; these chips give the empty pane something to act on. */
const starterPrompts: MessageKey[] = [
  'starterRunning',
  'starterChanged',
  'starterDelegate',
  'starterReview',
]

export function ChatView(props: ChatViewProps) {
  const [thread, setThread] = createSignal<ChatThread>()
  const [messages, setMessages] = createSignal<ChatMessage[]>([])
  /*
   * 服务端快照 + 本地已有的：按 id 合并。
   *
   * 不能直接 `setMessages(快照)`：SSE 已经推过来的消息可能还没落进快照
   * （轮询兜底、迟到的一次 loadThread），整份替换会把它们吞掉——
   * 表现就是“刚看到的回答一刷新就没了”。服务端版本优先，本地流式独有的保留。
   */
  const mergeMessages = (
    previous: readonly ChatMessage[],
    incoming: readonly ChatMessage[],
  ): ChatMessage[] => {
    const byId = new Map(incoming.map((message) => [message.id, message]))
    const merged = previous.map((message) => byId.get(message.id) ?? message)
    const seen = new Set(merged.map((message) => message.id))
    for (const message of incoming) {
      if (!seen.has(message.id)) merged.push(message)
    }
    merged.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    return merged
  }
  const [text, setText] = createSignal(readUnsavedDraft())
  const [busy, setBusy] = createSignal(false)
  /* 点过停止之后到 Runtime 真正收尾之间，按钮置灰（避免连点）。 */
  const [stopping, setStopping] = createSignal(false)
  const [error, setError] = createSignal('')
  /* 侧栏的「创建新工作区」把路径放在 draft 里：新开的草稿直接沿用它。
     注意不能在这里“取走”——这一步会重建对话页，旧实例吃掉的路径就丢了。 */
  const [workspace, setWorkspace] = createSignal<string>(draft.workspace() ?? '')
  /* 草稿态是响应式的：侧栏点某个工作区的「+」时不一定重建对话页（已在 /chat），
     所以这里跟着 draft 同步，而不是只在挂载时读一次。 */
  createEffect(
    () => draft.workspace(),
    (fromDraft) => {
      if (fromDraft !== undefined && fromDraft !== '') setWorkspace(fromDraft)
    },
  )
  const [permissionMode, setPermissionMode] = createSignal<PermissionMode>(readPermissionMode())
  const [agentPickerOpen, setAgentPickerOpen] = createSignal(false)
  const [picking, setPicking] = createSignal(false)
  const [hasMore, setHasMore] = createSignal(false)
  const [thinkingMs, setThinkingMs] = createSignal(0)
  /* 卡住判断 / 分轨计时需要的“现在”。与 thinkingMs 同一支 250ms 时钟，不另起一路。 */
  const [nowMs, setNowMs] = createSignal(0)
  const [menuIndex, setMenuIndex] = createSignal(0)
  const [taskDetail, setTaskDetail] = createSignal<TaskView>()
  let taskRequestSeq = 0
  let lastResourceTask: string | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let stream: EventSource | undefined
  let streamSeq: number | undefined
  let messagesEl: HTMLDivElement | undefined
  let composerEl: HTMLTextAreaElement | undefined
  let stick = true
  /* “加载更早”在飞时不重复发（连点会把同一页插两份）。 */
  let loadingOlder = false

  const scrollToBottom = (): void => {
    if (messagesEl !== undefined) messagesEl.scrollTop = messagesEl.scrollHeight
  }

  const isNearBottom = (): boolean =>
    messagesEl === undefined ||
    messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80

  /*
   * 滚动锚点：不贴底时，记住“顶部第一条可见回合 + 它的相对偏移”，
   * 高度变了以后按它把视线拉回原处。
   *
   * 为什么不能只靠“行不重建”：可见区**上方**的任何高度变化（早先回合展开过程流、
   * 图片/表格重排、`content-visibility` 跳过渲染的行按真实高度回来）都会把内容
   * 整体推走。锚点恢复对“为什么高度变了”不做假设。
   */
  let anchor: Anchor | undefined

  const captureAnchor = (): Anchor | undefined => {
    const el = messagesEl
    if (el === undefined) return undefined
    const top = el.getBoundingClientRect().top
    for (const row of el.querySelectorAll<HTMLElement>('[data-turn]')) {
      const box = row.getBoundingClientRect()
      if (box.bottom > top) {
        const key = row.dataset.turn
        return key === undefined || key === '' ? undefined : { key, offset: box.top - top }
      }
    }
    return undefined
  }

  const applyAnchor = (pin: Anchor | undefined): void => {
    const el = messagesEl
    if (el === undefined || pin === undefined) return
    /* 逐行比对而不是拼选择器：回合 key 来自数据库，不该假设它能安全进 attribute selector。 */
    for (const row of el.querySelectorAll<HTMLElement>('[data-turn]')) {
      if (row.dataset.turn !== pin.key) continue
      const delta = row.getBoundingClientRect().top - el.getBoundingClientRect().top - pin.offset
      if (delta !== 0) el.scrollTop += delta
      return
    }
  }

  const restoreAnchor = (): void => {
    applyAnchor(anchor)
  }

  /* 下一帧再校一次：屏幕外的行会在这一帧按 content-visibility 重新估算高度。 */
  let anchorFrame: number | undefined
  const restoreAnchorNextFrame = (): void => {
    if (anchorFrame !== undefined) cancelAnimationFrame(anchorFrame)
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = undefined
      restoreAnchor()
    })
  }

  /*
   * 「加载更早」把一整页插到**列表顶部**：这次更新必须按更新前的视线还原，
   * 与是否贴底无关。不能拿 `scrollHeight` 差值兜：插进来的是 `content-visibility`
   * 的行，此刻只有 40px 占位高，算出来的差值一定是错的（实测点一下跳一页）。
   */
  let pinForNextUpdate: Anchor | undefined

  /*
   * 盯布局，而不是只盯 messages 信号：上方高度变化的来源不止“消息更新”
   * （惰性行按真实高度回来、图片/表格重排、过程区展开），
   * 而原生 scroll anchoring 在 Safari 上并不存在。
   */
  let contentObserver: ResizeObserver | undefined

  /*
   * “稳定期”：内容刚变过（或我们刚调过 scrollTop）的一小段时间里，
   * 浏览器会因为重排、`content-visibility` 重算、`scrollTop` 被夹回而自己滚一下。
   * 那些 scroll 事件不能当成“用户换了阅读位置”——否则就会把噪声当作新锚点，
   * 一路漂到列表顶部（实测：加载更早时 Chrome 把 scrollTop 打成 0，位置直接被吞掉）。
   *
   * 稳定期内的 scroll 事件一律“拉回锚点”；真实输入（滚轮/触摸/按键/拖滚动条）
   * 立即解除稳定期，绝不和用户抢。
   */
  let settleUntil = 0
  const settle = (): void => {
    settleUntil = performance.now() + 400
  }
  const takeOver = (): void => {
    settleUntil = 0
  }
  const settling = (): boolean => performance.now() < settleUntil

  const observeContent = (el: HTMLDivElement): void => {
    if (typeof ResizeObserver === 'undefined') return
    contentObserver?.disconnect()
    contentObserver = new ResizeObserver(() => {
      if (stick || anchor === undefined) return
      settle()
      restoreAnchor()
      restoreAnchorNextFrame()
    })
    contentObserver.observe(el)
  }

  const stopPolling = (): void => {
    if (poll !== undefined) clearInterval(poll)
    poll = undefined
  }

  const stopStream = (): void => {
    stream?.close()
    stream = undefined
  }

  const stopWatching = (): void => {
    stopStream()
    stopPolling()
  }

  /* Incremental push. Messages are appended as the hub writes them, so the
     transcript no longer re-renders the whole page every second. */
  const watch = (id: string): void => {
    stopWatching()
    const token = getToken()
    if (token === '' || typeof EventSource === 'undefined') {
      startPolling(id)
      return
    }
    const after = streamSeq === undefined ? '' : `&after=${streamSeq}`
    const source = new EventSource(
      `/api/v1/chat/threads/${encodeURIComponent(id)}/stream?token=${encodeURIComponent(token)}${after}`,
    )
    stream = source

    source.addEventListener('message', (event) => {
      const message = JSON.parse((event as MessageEvent<string>).data) as ChatMessage
      const id = Number.parseInt((event as MessageEvent<string>).lastEventId, 10)
      if (Number.isFinite(id)) streamSeq = id
      setMessages((previous) =>
        previous.some((item) => item.id === message.id) ? previous : [...previous, message],
      )
      if (stick || isNearBottom()) queueMicrotask(scrollToBottom)
    })

    /* 同一行的原地更新（流式思考、工具状态）：按 id 替换，不新增气泡。 */
    source.addEventListener('message.update', (event) => {
      const message = JSON.parse((event as MessageEvent<string>).data) as ChatMessage
      setMessages((previous) =>
        previous.some((item) => item.id === message.id)
          ? previous.map((item) => (item.id === message.id ? message : item))
          : [...previous, message],
      )
      if (stick || isNearBottom()) queueMicrotask(scrollToBottom)
    })

    source.addEventListener('status', (event) => {
      const payload = JSON.parse((event as MessageEvent<string>).data) as { status: string }
      setThread((previous) =>
        previous === undefined ? previous : { ...previous, status: payload.status },
      )
      if (payload.status !== 'active') {
        stopStream()
        void props.onRefreshThreads()
      }
    })

    source.addEventListener('error', () => {
      /* Reconnect loops against a rejected token or a missing route are worse
         than a slow poll; fall back once and let the poll carry it. */
      stopStream()
      if (poll === undefined) startPolling(id)
    })
  }

  /* 行��切换保护：慢请求返回时，当前会话可能已经变了，不能把旧消息写进来。 */
  let threadRequestSeq = 0

  const loadThread = async (id: string): Promise<void> => {
    /* Without credentials the request falls through to the dev server's HTML
       fallback and surfaces as "Unexpected token '<'". The shell already shows
       the token banner, so stay quiet instead of painting a decode error. */
    if (getToken() === '') return
    threadRequestSeq += 1
    const seq = threadRequestSeq
    try {
      setError('')
      const shouldStick = stick
      const detail = await chatApi.thread(id, { limit: 100 })
      if (seq !== threadRequestSeq) return
      setThread(detail.thread)
      /* Same thread → merge, so a refresh cannot drop a message the stream
         already delivered. Different thread → replace outright. */
      setMessages((previous) =>
        previous[0]?.threadId === detail.thread.id
          ? mergeMessages(previous, detail.messages)
          : detail.messages,
      )
      setHasMore(detail.hasMore === true)
      if (shouldStick) queueMicrotask(scrollToBottom)
      if (detail.thread.status === 'active') watch(id)
      else stopWatching()
      /* 首屏不能把一轮对话从中间切开：一直往前补，直到窗口顶端是用户消息（或到头）。
         必须离开当前批处理再读信号，否则读到的还是写入前的旧值。 */
      queueMicrotask(() => void fillToTurnStart())
    } catch (cause) {
      if (seq !== threadRequestSeq) return
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const loadOlderPage = async (): Promise<void> => {
    const current = thread()
    const first = messages()[0]
    if (current === undefined || first === undefined || !hasMore() || loadingOlder) return
    loadingOlder = true
    try {
      const older = await chatApi.thread(current.id, { limit: 100, before: first.createdAt })
      if (thread()?.id !== current.id) return
      /* 插到顶部之前先记下视线：更新后按它还原（与是否贴底无关）。 */
      pinForNextUpdate = captureAnchor() ?? anchor
      settle()
      setMessages((existing) =>
        /*
         * 必须按 id 合并：连点“加载更早”或并发请求会拿到同一页，
         * 直接插两份会把消息插重——
         * 重复的用户消息会被渲染成两个回合（真实事故：一个提问、两段过程）。
         */
        mergeMessages(existing, older.messages),
      )
      setHasMore(older.hasMore === true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      loadingOlder = false
    }
  }

  /**
   * 往前补页。至少补一页；随后如果窗口顶端仍在一轮中间（不是用户消息），
   * 就继续补到上一个回合边界——界面是按回合读的，不能把一轮从中间切开。
   * 有界（最多 5 页），历史很长时不至于一次拉上千条。
   */
  const loadOlder = async (): Promise<void> => {
    for (let page = 0; page < 5; page += 1) {
      if (!hasMore()) return
      const before = messages().length
      await loadOlderPage()
      const first = messages()[0]
      /* 一页没变化（返回空）：别原地打转。 */
      if (messages().length === before) return
      if (first === undefined || first.role === 'user') return
    }
  }

  /* 首屏之后：窗口如果停在半轮上，自动补到这一轮的开头。 */
  const fillToTurnStart = async (): Promise<void> => {
    const first = messages()[0]
    if (!hasMore() || first === undefined || first.role === 'user') return
    await loadOlder()
  }

  const startPolling = (id: string): void => {
    stopPolling()
    poll = setInterval(() => {
      /* 轮询是旧会话的闭包：切走之后不能把它的消息写进当前会话。 */
      if (thread()?.id !== id) {
        stopPolling()
        return
      }
      const shouldStick = stick || isNearBottom()
      void chatApi
        .thread(id)
        .then((detail) => {
          if (thread()?.id !== id) return
          setThread(detail.thread)
          /* 合并而不是替换：轮询是兜底，不能把刚推过来的那条吞掉。 */
          setMessages((previous) =>
            previous[0]?.threadId === detail.thread.id
              ? mergeMessages(previous, detail.messages)
              : detail.messages,
          )
          if (shouldStick) queueMicrotask(scrollToBottom)
          if (detail.thread.status !== 'active') {
            stopPolling()
            void props.onRefreshThreads()
          }
        })
        .catch(() => undefined)
    }, 1200)
  }

  /** 弹系统目录框；取消不报错。 */
  const chooseWorkspace = async (): Promise<string | undefined> => {
    if (picking()) return undefined
    setPicking(true)
    setError('')
    try {
      const result = await chatApi.pickDirectory()
      if (result.path === undefined) return undefined
      setWorkspace(result.path)
      rememberWorkspace(result.path)
      /* 旧会话（迁移前没有工作区）选完后立即补上，否则它永远不能执行。 */
      const current = thread()
      if (current !== undefined && (current.worktree ?? '') === '') {
        const updated = await chatApi.setWorkspace(current.id, result.path)
        setThread(updated.thread)
      }
      return result.path
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return undefined
    } finally {
      setPicking(false)
    }
  }

  /** 当前会话的工作区：已打开会话用它自己的，新建会话用草稿里的。 */
  const currentWorkspace = (): string => thread()?.worktree ?? workspace()

  /**
   * 开一个「还没有会话记录」的草稿：先选目录，然后回到空对话页。
   *
   * 这里**不写库**。以前点“新会话”就 `POST /chat/threads`，结果历史里堆一堆
   * 空的 “New thread”——那些不是会话，只是被点过。真正建线程发生在第一条消息
   * 发送时（`send`），标题也从那句话里取。
   */
  const startDraft = async (): Promise<void> => {
    const chosen = await chooseWorkspace()
    if (chosen === undefined || chosen === '') {
      setError(props.t('workspaceRequired'))
      return
    }
    setWorkspace(chosen)
    rememberWorkspace(chosen)
    draft.begin(chosen)
    clearCurrentThread()
  }

  const clearCurrentThread = (): void => {
    setThread(undefined)
    setMessages([])
    setHasMore(false)
    streamSeq = undefined
    stopWatching()
    props.onClearThread()
  }

  /* 中断：只发请求，状态收尾由 Runtime 完成（canceled 不是 failed）。 */
  const stopRun = async (): Promise<void> => {
    const current = thread()
    if (current === undefined || stopping()) return
    setStopping(true)
    try {
      await chatApi.cancel(current.id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setStopping(false)
    }
  }

  const send = async (): Promise<void> => {
    const value = text().trim()
    if (value === '' || busy() || active()) return
    setBusy(true)
    setError('')
    try {
      let id = thread()?.id
      if (id === undefined) {
        /* 新建会话必先有工作区；没有就弹系统目录框，取消则不发。 */
        const chosen = currentWorkspace() === '' ? await chooseWorkspace() : currentWorkspace()
        if (chosen === undefined || chosen === '') {
          setError(props.t('workspaceRequired'))
          return
        }
        const created = await chatApi.create({
          worktree: chosen,
          title: value.slice(0, 72),
          ...(permissionMode() === 'workspace-write' ? {} : { permissionMode: permissionMode() }),
          /* 草稿期选的派单范围随建线程一起落库，第一条消息就按它执行。 */
          ...(scopedAgents().length === 0 ? {} : { runSettings: { agents: scopedAgents() } }),
        })
        id = created.thread.id
        draft.end()
        props.onOpenThread(id)
      }
      const result = await chatApi.post(id, value)
      setThread(result.thread)
      setMessages(result.messages)
      setText('')
      writeUnsavedDraft('')
      writeCachedThread(id, { draft: '' })
      stick = true
      queueMicrotask(scrollToBottom)
      watch(id)
      await props.onRefreshThreads()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const decideApproval = async (
    approvalId: string,
    action: 'approve' | 'reject',
  ): Promise<void> => {
    try {
      await (action === 'approve' ? api.approve(approvalId) : api.reject(approvalId))
      toast(props.t(action))
      /* 先把全局快照刷新掉：下一条待批不应等 SSE（或外部的 resume）才出现。 */
      await props.onRefresh()
      const current = thread()
      if (current !== undefined) {
        if (action === 'approve') {
          const resumed = await chatApi.resume(current.id)
          setThread(resumed.thread)
          setMessages(resumed.messages)
          stick = true
          queueMicrotask(scrollToBottom)
          watch(current.id)
        } else {
          await loadThread(current.id)
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const answerClarification = async (clarificationId: string, answer: string): Promise<void> => {
    const current = thread()
    if (current === undefined) return
    try {
      const result = await chatApi.answer(current.id, clarificationId, answer)
      setThread(result.thread)
      setMessages(result.messages)
      stick = true
      queueMicrotask(scrollToBottom)
      watch(current.id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  onSettled(() => {
    queueMicrotask(() => {
      void props.onRefreshThreads()
      if (props.threadId !== undefined) void loadThread(props.threadId)
    })
  })

  /* 先用缓存渲染，再拉服务端：从任务页回来时不会先闪一下空态。 */
  createEffect(
    () => props.threadId,
    (id) => {
      if (id === undefined) {
        /* 没有选中会话 = 草稿态或刚被删掉：清空，不留上一条的残影。 */
        setThread(undefined)
        setMessages([])
        setHasMore(false)
        stopWatching()
        return
      }
      stick = true
      anchor = undefined
      settleUntil = 0
      const cached = readCachedThread(id)
      if (cached === undefined) {
        setThread(undefined)
        setMessages([])
        setHasMore(false)
        setText('')
        streamSeq = undefined
      } else {
        setThread(cached.thread)
        setMessages(cached.messages)
        setHasMore(cached.hasMore)
        setText(cached.draft ?? '')
        streamSeq = cached.seq
        queueMicrotask(() => {
          if (messagesEl === undefined) return
          messagesEl.scrollTop = cached.scrollTop ?? messagesEl.scrollHeight
          stick = isNearBottom()
        })
      }
      rememberThread(id)
      void loadThread(id)
    },
  )

  /* 缓存只负责“回来的第一帧”；服务端仍是唯一事实来源，别在这里做请求。 */
  createEffect(
    () => ({ thread: thread(), messages: messages(), hasMore: hasMore() }),
    (value) => {
      const current = value.thread
      if (current === undefined) return
      writeCachedThread(current.id, {
        thread: current,
        messages: value.messages,
        hasMore: value.hasMore,
        ...(streamSeq === undefined ? {} : { seq: streamSeq }),
      })
    },
  )

  /*
   * 更新后的位置修正（`createEffect` 在 DOM 更新之后跑）：
   *   - 前置插入（「加载更早」）→ 按更新前记下的视线还原；
   *   - 贴底 → 跟到底；
   *   - 已在阅读历史（不贴底）→ 按锚点把顶部那条回合拉回原位置，避免内容被推走。
   */
  createEffect(
    () => messages(),
    () => {
      const pin = pinForNextUpdate
      if (pin !== undefined) {
        pinForNextUpdate = undefined
        anchor = pin
        settle()
        restoreAnchor()
        restoreAnchorNextFrame()
        return
      }
      if (stick) {
        anchor = undefined
        queueMicrotask(scrollToBottom)
        return
      }
      settle()
      restoreAnchor()
      restoreAnchorNextFrame()
      /* 还原本身会触发 onScroll，那里会重新捕获；这里先保持锚点不变。 */
    },
  )

  onCleanup(() => {
    stopElapsedClock()
    if (anchorFrame !== undefined) cancelAnimationFrame(anchorFrame)
    contentObserver?.disconnect()
    contentObserver = undefined
    const current = thread()
    if (current !== undefined && messagesEl !== undefined) {
      writeCachedThread(current.id, { scrollTop: messagesEl.scrollTop })
    }
    stopWatching()
  })

  /* 新建 thread 的占位标题由后端写成 'New thread'（它靠这个字面量决定何时改名），
     展示层换成本地化文案。 */
  const displayTitle = (title: string): string =>
    title === 'New thread' ? props.t('newThread') : title

  /* 用户目录缩成 `~`：路径是给人看的，不是给 shell 看的。 */
  const shortPath = (path: string): string => path.replace(/^\/Users\/[^/]+/, '~')

  /* 权限档的中文/英文文案：可见层与 select 选项共用一份。 */
  const permissionText = (): string => {
    const mode = thread()?.permissionMode ?? permissionMode()
    if (mode === 'read-only') return props.t('permissionReadOnly')
    if (mode === 'full') return props.t('permissionFull')
    return props.t('permissionWorkspaceWrite')
  }

  /* 本次会话圈定的 Agent（空 = 全部可用）；草稿期读草稿态。 */
  const scopedAgents = (): string[] => thread()?.runSettings?.agents ?? draft.agents()

  /**
   * 选择**立刻**落库（ADR 0038）：会话级偏好不是表单，没有「保存」。
   * 只影响之后的回合，所以不碰正在跑的那个；先乐观更新，失败再回滚并报错。
   */
  const saveAgentScope = (agents: string[]): void => {
    const current = thread()
    /* 还没有会话：先存在草稿里，建线程时（`send`）一并带上。 */
    if (current === undefined) {
      draft.setAgents(agents)
      return
    }
    const previous = scopedAgents()
    setThread({ ...current, runSettings: { agents } })
    void chatApi
      .setRunSettings(current.id, { agents })
      .then((result) => {
        setThread(result.thread)
        void props.onRefreshThreads()
      })
      .catch((cause: unknown) => {
        setThread((value) =>
          value === undefined ? value : { ...value, runSettings: { agents: previous } },
        )
        setError(cause instanceof Error ? cause.message : String(cause))
      })
  }

  const toggleScopedAgent = (name: string): void => {
    const selected = scopedAgents()
    saveAgentScope(
      selected.includes(name) ? selected.filter((item) => item !== name) : [...selected, name],
    )
  }

  const contextTask = (): TaskRow | undefined => {
    const id = thread()?.taskId
    return id === undefined ? undefined : props.tasks.find((task) => task.id === id)
  }

  const loadTaskDetail = (taskId: string): void => {
    taskRequestSeq += 1
    const seq = taskRequestSeq
    void api
      .task(taskId)
      .then((view) => {
        if (seq === taskRequestSeq) setTaskDetail(view)
      })
      .catch(() => undefined)
  }

  /* 旧数据里可能存在 status=active 但没有消息的空 thread：不能当成运行中。 */
  const active = (): boolean => thread()?.status === 'active' && messages().length > 0

  /* 旧数据里“新建后没发消息”的 thread 仍是 active；展示成空闲，和新建保持一致。 */
  const threadStatus = (): string => {
    const current = thread()
    if (current === undefined) return 'idle'
    return current.status === 'active' && messages().length === 0 ? 'idle' : current.status
  }

  /* 变更文件清单来自运行证据：它在回合过程里显示，不依赖右栏是否打开。 */
  createEffect(
    () => ({ taskId: thread()?.taskId, status: thread()?.status }),
    (value) => {
      if (value.taskId !== lastResourceTask) {
        lastResourceTask = value.taskId
        setTaskDetail(undefined)
      }
      if (value.taskId === undefined) return
      loadTaskDetail(value.taskId)
    },
  )

  /*
   * 运行期间任务详情一直在变（子任务状态、新证据），而 task.status 整轮都是 running——
   * 只靠它触发的话，dock 与回合里的文件清单会冻在开局那一刻（真实反馈：dsh 跑完了还显示 running）。
   * 跟着新消息节流重拉；没有新消息时由一个 2s 的慢轮询兜住“只是状态变了”。
   */
  let taskDetailAt = 0
  const refreshTaskDetail = (): void => {
    const id = thread()?.taskId
    if (id === undefined || !active()) return
    const now = Date.now()
    if (now - taskDetailAt < 1_200) return
    taskDetailAt = now
    loadTaskDetail(id)
  }

  createEffect(
    () => messages().length,
    () => refreshTaskDetail(),
  )

  createEffect(
    () => (active() ? thread()?.taskId : undefined),
    (id) => {
      if (id === undefined) return
      const timer = setInterval(() => refreshTaskDetail(), 2_000)
      onCleanup(() => clearInterval(timer))
    },
  )

  const changedFiles = (): string[] => {
    const detail = taskDetail()
    if (detail === undefined) return []
    const files = new Set<string>()
    for (const execution of detail.executions) {
      for (const file of execution.evidence?.changedFiles ?? []) files.add(file)
    }
    return [...files]
  }

  /* 产物按子任务/执行分组：lane 行直接显示「几个文件 · +N −M」，展开才看 patch。 */
  const artifacts = createMemo(() => laneArtifacts(taskDetail()?.executions ?? []))

  /* 运行详情是右栏，不是页：点任务/文件只换观察面，不换对话。 */
  const openTask = (taskId: string): void => inspector.openTask(taskId)
  const openFile = (path: string): void => {
    const taskId = thread()?.taskId
    if (taskId !== undefined) inspector.openFile(taskId, path)
  }
  const panelOpen = (taskId: string): boolean => {
    const value = inspector.target()
    return value.kind !== 'closed' && value.taskId === taskId && !inspector.collapsed()
  }

  /* `/` at the start of the box lists commands; a trailing `@word` mentions a task.
     The menu is derived from the text, so it cannot drift from what is typed. */
  interface MenuItem {
    id: string
    label: string
    hint?: string
  }

  const menu = (): { kind: 'slash' | 'mention'; items: MenuItem[] } | undefined => {
    const value = text()
    if (value.startsWith('/')) {
      const query = value.slice(1).toLowerCase()
      const commands: MenuItem[] = [{ id: 'new', label: props.t('newThread'), hint: '/new' }]
      return {
        kind: 'slash',
        items: commands.filter((item) => item.id.includes(query)),
      }
    }
    const match = /(?:^|\s)@([^\s@]*)$/.exec(value)
    if (match === null) return undefined
    const query = (match[1] ?? '').toLowerCase()
    return {
      kind: 'mention',
      items: props.tasks
        .filter(
          (task) =>
            task.title.toLowerCase().includes(query) || task.id.toLowerCase().includes(query),
        )
        .slice(0, 6)
        .map((task) => ({ id: task.id, label: task.title })),
    }
  }

  const applyMenuItem = (item: MenuItem): void => {
    const current = menu()
    setMenuIndex(0)
    if (current === undefined) return
    if (current.kind === 'mention') {
      setText((value) => value.replace(/@[^\s@]*$/, `@${item.label} `))
      return
    }
    setText('')
    if (item.id === 'new') void startDraft()
  }

  const submitOnEnter = (event: KeyboardEvent): void => {
    const current = menu()
    if (current !== undefined && current.items.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setMenuIndex((index) => {
          const next = index + delta
          if (next < 0) return current.items.length - 1
          return next >= current.items.length ? 0 : next
        })
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setText('')
        return
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        const item = current.items[menuIndex()] ?? current.items[0]
        if (item !== undefined) applyMenuItem(item)
        return
      }
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    event.preventDefault()
    if (event.isComposing || event.keyCode === 229) return
    void send()
  }

  /* Real elapsed time for the loading line: no fake progress, just the clock.
     必须显式停掉上一支 interval：切换 thread 时只依赖 effect 的 cleanup，
     旧 timer 会留下来叠加，读数就会“越跳越快”。 */
  let elapsedClock: ReturnType<typeof setInterval> | undefined
  const stopElapsedClock = (): void => {
    if (elapsedClock !== undefined) clearInterval(elapsedClock)
    elapsedClock = undefined
  }

  const startElapsedClock = (): void => {
    stopElapsedClock()
    const current = thread()
    if (!active() || current === undefined) {
      setStopping(false)
      setThinkingMs(0)
      setNowMs(0)
      if (current !== undefined) writeCachedThread(current.id, { runStartedAt: undefined })
      return
    }
    const cached = readCachedThread(current.id)?.runStartedAt
    const started = cached ?? Date.now()
    if (cached === undefined) writeCachedThread(current.id, { runStartedAt: started })
    const tick = (): void => {
      const now = Date.now()
      setThinkingMs(now - started)
      setNowMs(now)
    }
    tick()
    elapsedClock = setInterval(tick, 250)
  }

  createEffect(
    () => ({ running: active(), threadId: thread()?.id }),
    () => startElapsedClock(),
  )

  type TurnView = {
    key: string
    user?: ChatMessage
    steps: ChatMessage[]
    final?: ChatMessage
  }

  /* 一次用户消息 = 一个回合：执行步骤收进同一条折叠头，回答放在它下面。
     这样不会再出现“过程卡 / 任务卡 / 授权卡 / 回答”各带一个身份的三角色观感。

     按 id 去重、按时间重排：增量推送 + 分页合并 + 缓存回填三条来源可能让数组里
     出现重复或错序（真实事故：同一个提问被渲染成两个回合，各自 154/58 步）。
     渲染层收口，不依赖上游一定干净。 */
  const turns = createMemo<TurnView[]>(() => {
    const list: TurnView[] = []
    const seen = new Set<string>()
    const ordered = [...messages()].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    )
    for (const message of ordered) {
      if (message.role === 'system') continue
      if (seen.has(message.id)) continue
      seen.add(message.id)
      if (message.role === 'user') {
        list.push({ key: message.id, user: message, steps: [] })
        continue
      }
      let turn = list.at(-1)
      if (turn === undefined) {
        turn = { key: message.id, steps: [] }
        list.push(turn)
      }
      turn.steps.push(message)
    }
    for (const turn of list) {
      const last = turn.steps.at(-1)
      if (last !== undefined && (last.kind === 'text' || last.kind === 'result')) {
        turn.final = last
        turn.steps.pop()
      }
    }
    return list
  })

  /* 渲染窗口：DOM 里只保留最近 N 个回合。
     历史仍按 100 条一页从服务端拉（「加载更早」），但“已经拉下来”的长度没有上限；
     不设窗口的话 1000 条要一次性建 1000 个行组件（实测最长任务 ~1s），
     而屏幕上一次只看得到三四个回合。多出来的仍留在内存里，点一下就能展开。 */
  const RENDER_TURNS = 200
  const [renderLimit, setRenderLimit] = createSignal(RENDER_TURNS)
  const visibleTurns = createMemo<TurnView[]>(() => {
    const all = turns()
    const size = renderLimit()
    if (all.length <= size) return all
    let start = all.length - size
    /*
     * 不贴底时，窗口不能切过视线：从顶部裁掉一行就是“上方高度变矮”，
     * 而锚点就在被裁掉的那一行上，还原必然失败（表现为突然往上跳一屏）。
     */
    if (!stick && anchor !== undefined) {
      const pinned = all.findIndex((turn) => turn.key === anchor?.key)
      if (pinned >= 0 && pinned < start) start = pinned
    }
    return all.slice(start)
  })
  /*
   * 渲染按**回合 key**（字符串）而不是回合对象：
   * `turns()` 每次更新都会生成新对象，`For` 按引用 diff 会把所有行销毁重建——
   * 这正是“滚上去看历史，一有更新就跳回上方”的原因（行被重建，
   * `content-visibility` 记住的高度归零，容器变矮，`scrollTop` 被夹回去）。
   * 字符串按值比较，同一回合的 DOM 会被复用，只更新内部节点。
   */
  const visibleTurnKeys = createMemo<string[]>(() => visibleTurns().map((turn) => turn.key))
  const turnByKey = createMemo<Map<string, TurnView>>(
    () => new Map(turns().map((turn) => [turn.key, turn])),
  )
  const hiddenTurns = (): number => Math.max(0, turns().length - visibleTurns().length)

  const lastTurnKey = (): string | undefined => turns().at(-1)?.key

  /*
   * 过程区展开状态：按回合 key 存在外面。
   *
   * 回合块每次进度更新都会被重建（For 按引用 diff），组件内的 signal 会被
   * 重置——那正是“展开后一有新步骤就跳回默认值”的根本原因。
   * 默认折叠；唯一例外是回合里有授权/澄清：那是“要你拍板”的现场，不能藏起来。
   */
  const [processOpen, setProcessOpen] = createSignal<Record<string, boolean>>({})
  const hasDecisionStep = (steps: readonly ChatMessage[]): boolean =>
    steps.some((step) => step.kind === 'auth' || step.kind === 'clarification')
  const processIsOpen = (turn: TurnView): boolean => {
    const override = processOpen()[turn.key]
    if (override !== undefined) return override
    if (hasDecisionStep(turn.steps)) return true
    /* 在跑的这一轮默认展开：lane 就是「现在」，折起来等于没有。 */
    return active() && lastTurnKey() === turn.key
  }
  const toggleProcess = (turn: TurnView): void => {
    const next = !processIsOpen(turn)
    setProcessOpen((previous) => ({ ...previous, [turn.key]: next }))
  }

  /* 长回答的折叠：与过程区同理，状态存在回合块外面（回合块可能被重建）。 */
  const [answerOpen, setAnswerOpen] = createSignal<Record<string, boolean>>({})
  const answerIsOpen = (messageId: string): boolean => answerOpen()[messageId] === true
  const toggleAnswer = (messageId: string): void => {
    setAnswerOpen((previous) => ({ ...previous, [messageId]: previous[messageId] !== true }))
  }

  /* 单条 lane 的展开状态：与过程区同理，必须存在回合块外面（回合块会被重建）。 */
  const [laneOpen, setLaneOpen] = createSignal<Record<string, boolean>>({})
  const laneIsOpen = (turnKey: string, laneKey: string): boolean =>
    laneOpen()[`${turnKey}:${laneKey}`] === true
  const toggleLane = (turnKey: string, laneKey: string): void => {
    const key = `${turnKey}:${laneKey}`
    setLaneOpen((previous) => ({ ...previous, [key]: previous[key] !== true }))
  }

  const turnElapsed = (turn: TurnView): number => {
    /* 运行中的回合跟着计时器走，别让标题停在“0秒”。 */
    if (turn.final === undefined && active()) return Math.max(1_000, thinkingMs())
    const start = Date.parse(turn.user?.createdAt ?? turn.steps[0]?.createdAt ?? '')
    const lastStep = turn.steps.at(-1)?.createdAt
    const end = Date.parse(turn.final?.createdAt ?? lastStep ?? '')
    if (!Number.isFinite(start)) return 1_000
    return Math.max(1_000, (Number.isFinite(end) ? end : Date.now()) - start)
  }

  /* ---- dock：「现在怎么了」 ---- */
  /* 默认按状态：在跑/等你展开，跑完收起。用户手动改过就记住（按 thread）。 */
  const [dockOverride, setDockOverride] = createSignal<'open' | 'closed' | undefined>()
  const [dockThread, setDockThread] = createSignal<string | undefined>()

  const dockApprovals = (): ReturnType<typeof deriveAttention> => {
    const taskId = thread()?.taskId
    if (taskId === undefined) return []
    return deriveAttention({ approvals: props.approvals, tasks: props.tasks }).filter(
      (item) => item.taskId === taskId,
    )
  }

  /*
   * dock 只剩「轮到你」：待你仲裁的事为空时不渲染。
   *
   * 在跑时 lane 就在正文里，跑完更不需要一个容器——这同时让「谁在跑」
   * 只有一份数据来源（以前 dock 另算一遍，靠 `split('：')` 解析中文）。
   */
  const dockVisible = (): boolean => thread() !== undefined && dockApprovals().length > 0

  /* 默认展开：要你拍板的事不能藏在折叠里。用户手动改过就记住（按 thread）。 */
  const dockOpen = (): boolean => {
    const override = dockOverride()
    if (override !== undefined && dockThread() === thread()?.id) return override === 'open'
    return true
  }

  const toggleDock = (): void => {
    setDockThread(thread()?.id)
    setDockOverride(dockOpen() ? 'closed' : 'open')
  }

  const handleAuthRetried = (result: { thread: ChatThread; messages: ChatMessage[] }): void => {
    setThread(result.thread)
    setMessages(result.messages)
    stick = true
    queueMicrotask(scrollToBottom)
    if (result.thread.status === 'active') watch(result.thread.id)
    else stopWatching()
    void props.onRefreshThreads()
  }

  /* No credentials: the panes would all be empty, which reads as "broken"
     rather than "not connected yet". Show the reason and the one action
     instead, and keep the shell's own token banner quiet (see AppLayout). */
  if (getToken() === '') {
    return (
      <div class="flex min-h-0 flex-1 items-center justify-center px-6 py-10">
        <div class="flex max-w-[360px] flex-col items-center gap-3 text-center">
          <span class="grid size-12 place-items-center rounded-full bg-subtle text-ink-3">
            <Icon name="key" size={22} />
          </span>
          <h2 class="text-section text-ink">{props.t('daemonOfflineTitle')}</h2>
          <p class="text-meta text-ink-2">{props.t('daemonOfflineHint')}</p>
          <code class="mt-1 rounded-control bg-subtle px-3 py-1.5 font-mono text-meta text-ink-2">
            pnpm ha web
          </code>
        </div>
      </div>
    )
  }

  return (
    <div class="flex min-h-0 flex-1">
      <section class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface" aria-label={props.t('chat')}>
        {/* 中栏的头只回答“这是哪条对话、在哪个目录”，并且留着右栏的开关。
            权限不再在页头重复（§12.6）：它是输入壳控件行里的可点触发器。
            不画下划线：内容在页头下“化开”（§12.2）。 */}
        <header class="flex h-[48px] flex-none items-center gap-2 px-4">
          <h1 class="min-w-0 shrink truncate text-meta font-semibold text-ink">
            {thread() === undefined ? props.t('newThread') : displayTitle(thread()?.title ?? '')}
          </h1>
          <Show when={currentWorkspace() !== ''}>
            <span
              class="min-w-0 truncate font-mono text-badge text-ink-3 max-[720px]:hidden"
              title={currentWorkspace()}
            >
              {shortPath(currentWorkspace())}
            </span>
          </Show>
          <span class="flex-1" />
          <Show when={thread()?.taskId}>
            {(taskId) => (
              <button
                type="button"
                class={`inline-flex h-[28px] w-[28px] shrink-0 items-center justify-center rounded-control transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                  panelOpen(taskId())
                    ? 'bg-accent-soft text-accent'
                    : 'text-ink-2 hover:bg-hover hover:text-ink'
                }`}
                aria-pressed={panelOpen(taskId()) ? 'true' : 'false'}
                aria-label={props.t('chatTaskView')}
                title={props.t('chatTaskView')}
                onClick={() => inspector.toggleTask(taskId())}
              >
                <Icon name="panelRight" size={14} />
              </button>
            )}
          </Show>
        </header>

        <Show when={error() !== ''}>
          <div class="flex-none bg-danger-soft px-5 py-2 text-badge text-danger" role="alert">
            {error()}
          </div>
        </Show>

        <div
          class="hx-mask-chat flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-1 pb-7"
          role="log"
          aria-live="polite"
          ref={(el) => {
            messagesEl = el
          }}
          /* 真实输入 → 立刻解除稳定期（把阅读位置交还给用户）。 */
          onWheel={takeOver}
          onTouchStart={takeOver}
          onKeyDown={takeOver}
          onPointerDown={takeOver}
          onScroll={() => {
            /*
             * 稳定期里的 scroll 事件是重排噪声（也可能是 scrollTop 被夹回），
             * 不能当成用户换了阅读位置：拉回锚点，不动 stick/anchor。
             */
            if (settling()) {
              if (!stick) restoreAnchor()
              return
            }
            stick = isNearBottom()
            /* 贴底时不需要锚点；一旦离开底部，就把当前位置记下来。 */
            anchor = stick ? undefined : captureAnchor()
            const current = thread()
            if (current !== undefined && messagesEl !== undefined) {
              writeCachedThread(current.id, { scrollTop: messagesEl.scrollTop })
            }
          }}
        >
          {/* Reading measure, matching MessageRow's width so the transcript and
              the composer line up instead of the composer running full-bleed. */}
          <div
            class="mx-auto flex w-full max-w-[720px] flex-1 flex-col gap-[22px]"
            ref={(el) => observeContent(el)}
          >
            <Show
              when={thread() !== undefined && messages().length > 0}
              fallback={
                <div class={centeredEmpty}>
                  <div class="flex w-full max-w-[46ch] flex-col gap-1.5">
                    <For each={starterPrompts}>
                      {(key) => (
                        <button
                          type="button"
                          class="w-full rounded-panel bg-subtle px-3.5 py-2.5 text-left text-meta text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          onClick={() => {
                            setText(props.t(key))
                            composerEl?.focus()
                          }}
                        >
                          {props.t(key)}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              }
            >
              {/* 已经拉下来但被渲染窗口挡住的：先展开，不必再请求一次。 */}
              <Show when={hiddenTurns() > 0}>
                <div class="flex justify-center pb-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setRenderLimit((current) => current + RENDER_TURNS)}
                  >
                    {props.t('showOlderTurns', { count: hiddenTurns() })}
                  </Button>
                </div>
              </Show>
              <Show when={hasMore()}>
                <div class="flex justify-center pb-1">
                  <Button variant="ghost" size="sm" onClick={() => void loadOlder()}>
                    {props.t('loadOlder')}
                  </Button>
                </div>
              </Show>
              <For each={visibleTurnKeys()}>
                {(key) => (
                  <Show when={turnByKey().get(key)}>
                    {(turn) => (
                      /* 长历史里只有看得到的那几回合需要参与布局/绘制（motion.css 的
                         hx-virtual-row = content-visibility:auto）：10k 条一次铺开会把首屏
                         拖到几十秒。高度用 auto 记住上一次的大小，避免滚动时跳。
                         `data-turn` 给滚动锚点用：不贴底时更新后按它还原位置。 */
                      <div class="hx-virtual-row" data-turn={key}>
                        <Show when={turn().user}>
                          {(user) => (
                            <MessageRow
                              message={user()}
                              t={props.t}
                              locale={props.locale}
                              streaming={false}
                              showMeta
                              threadId={thread()?.id}
                              onOpenTask={openTask}
                              onApprove={(id) => void decideApproval(id, 'approve')}
                              onReject={(id) => void decideApproval(id, 'reject')}
                              onAnswer={(id, answer) => void answerClarification(id, answer)}
                              onAuthRetried={handleAuthRetried}
                            />
                          )}
                        </Show>
                        <Show
                          when={turn().steps.length > 0}
                          fallback={
                            <Show when={turn().final}>
                              {(final) => (
                                <MessageRow
                                  message={final()}
                                  t={props.t}
                                  locale={props.locale}
                                  streaming={active() && lastTurnKey() === turn().key}
                                  showMeta
                                  threadId={thread()?.id}
                                  answerOpen={answerIsOpen(final().id)}
                                  onToggleAnswer={() => toggleAnswer(final().id)}
                                  onOpenTask={openTask}
                                  onApprove={(id) => void decideApproval(id, 'approve')}
                                  onReject={(id) => void decideApproval(id, 'reject')}
                                  onAnswer={(id, answer) => void answerClarification(id, answer)}
                                  onAuthRetried={handleAuthRetried}
                                />
                              )}
                            </Show>
                          }
                        >
                          <TurnBlock
                            turn={turn()}
                            t={props.t}
                            locale={props.locale}
                            phase={
                              /* 阶段只决定 dock / 收尾区怎么显示；过程区的展开与否由用户控制（默认折叠）。 */
                              lastTurnKey() === turn().key && dockApprovals().length > 0
                                ? 'waiting'
                                : active() && lastTurnKey() === turn().key
                                  ? 'running'
                                  : threadStatus() === 'failed'
                                    ? 'failed'
                                    : threadStatus() === 'waiting'
                                      ? 'waiting'
                                      : 'done'
                            }
                            elapsedMs={turnElapsed(turn())}
                            nowMs={nowMs()}
                            streaming={active() && lastTurnKey() === turn().key}
                            processOpen={processIsOpen(turn())}
                            onToggleProcess={() => toggleProcess(turn())}
                            answerOpen={
                              turn().final === undefined
                                ? false
                                : answerIsOpen(turn().final?.id ?? '')
                            }
                            onToggleAnswer={() => {
                              const id = turn().final?.id
                              if (id !== undefined) toggleAnswer(id)
                            }}
                            laneOpen={(laneKey) => laneIsOpen(turn().key, laneKey)}
                            onToggleLane={(laneKey) => toggleLane(turn().key, laneKey)}
                            threadId={thread()?.id}
                            task={contextTask()}
                            artifacts={artifacts()}
                            files={changedFiles()}
                            onOpenTask={openTask}
                            onOpenFile={openFile}
                            onApprove={(id) => void decideApproval(id, 'approve')}
                            onReject={(id) => void decideApproval(id, 'reject')}
                            onAnswer={(id, answer) => void answerClarification(id, answer)}
                            onAuthRetried={handleAuthRetried}
                          />
                        </Show>
                      </div>
                    )}
                  </Show>
                )}
              </For>
              <Show when={active() && (turns().at(-1)?.steps.length ?? 0) === 0}>
                <LoadingState label={props.t('loading')} elapsedMs={thinkingMs()} />
              </Show>
            </Show>
          </div>
        </div>

        {/* No top border: the transcript and the composer read as one surface
            instead of two stacked panels. */}
        {/* dock 只剩「轮到你」：在跑时 lane 就在正文里，跑完更不需要容器。 */}
        <Show when={dockVisible()}>
          <div class="flex-none px-5 pt-3 pb-2">
            <RunDock
              approvals={dockApprovals()}
              open={dockOpen()}
              onToggle={toggleDock}
              onApprove={(id) => void decideApproval(id, 'approve')}
              onReject={(id) => void decideApproval(id, 'reject')}
              t={props.t}
            />
          </div>
        </Show>
        <form
          class="flex-none px-5 pb-[18px]"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          {/* 与正文同一量度（v9：720px），输入面不会横跨整个面板。 */}
          <div class="mx-auto flex w-full max-w-[720px] flex-col">
            <label class="visually-hidden" for="chat-composer">
              {props.t('chatPlaceholder')}
            </label>
            <Show when={(menu()?.items.length ?? 0) > 0}>
              <div
                class="mb-1.5 max-h-[220px] overflow-y-auto rounded-panel border border-line bg-surface p-1 shadow-popover"
                role="listbox"
                aria-label={menu()?.kind === 'slash' ? props.t('command') : props.t('tasks')}
              >
                <For each={menu()?.items ?? []}>
                  {(item, index) => (
                    <>
                      {/* biome-ignore lint/a11y/useFocusableInteractive: typeahead listbox; focus must stay in the textarea, options are chosen with arrows */}
                      <div
                        role="option"
                        tabindex="-1"
                        aria-selected={index() === menuIndex() ? 'true' : 'false'}
                        class={`flex cursor-default items-center justify-between gap-3 rounded-control px-2 py-1.5 text-meta ${
                          index() === menuIndex() ? 'bg-hover text-ink' : 'text-ink-2'
                        }`}
                        onMouseDown={(event) => {
                          event.preventDefault()
                          applyMenuItem(item)
                        }}
                      >
                        <span class="truncate">{item.label}</span>
                        <Show when={item.hint !== undefined}>
                          <span class="shrink-0 font-mono text-badge text-ink-3">{item.hint}</span>
                        </Show>
                      </div>
                    </>
                  )}
                </For>
              </div>
            </Show>
            {/* 工作区不在输入框里选：新建走抽屉的「+」，已建会话用它自己的 worktree。 */}
            {/* 一个输入壳（§12.6）：`control-surface` + 1px `control-ring`，只“浮起一档”。 */}
            <div class="rounded-panel bg-field px-3 pt-3 pb-[9px] shadow-field ring-1 ring-field-ring transition-shadow focus-within:ring-2 focus-within:ring-ring/35">
              <textarea
                id="chat-composer"
                rows="2"
                ref={(el) => {
                  composerEl = el
                }}
                class="block max-h-[200px] min-h-12 w-full resize-none border-0 bg-transparent px-1 py-0.5 text-body leading-[1.5] text-ink placeholder:text-ink-3 focus-visible:outline-none"
                value={text()}
                placeholder={props.t('chatPlaceholder')}
                onInput={(event) => {
                  const value = event.currentTarget.value
                  setText(value)
                  const current = thread()
                  if (current === undefined) writeUnsavedDraft(value)
                  else writeCachedThread(current.id, { draft: value })
                }}
                onKeyDown={submitOnEnter}
              />
              <div class="mt-2 flex h-[22px] items-center gap-1">
                {/* 权限：可点触发器（盾 11 + 文案 + chevron），不是说明文字（§12.6）。
                    宽度必须由**当前文案**决定：原生 select 的固有宽度取最长选项，
                    会把 “View only” 后面撑出一大片空白，chevron 与文案的间距也随之变。
                    所以可见层用 span，select 透明盖在上面，语义与键盘保持不变。 */}
                <label
                  class="relative inline-flex h-[22px] items-center gap-1 rounded-control px-1 text-badge font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-within:bg-hover focus-within:text-ink focus-within:ring-2 focus-within:ring-ring/35"
                  title={props.t('workspace')}
                >
                  <Icon name="shield" size={11} class="shrink-0" />
                  <span class="pointer-events-none inline-flex items-center gap-1">
                    <span class="whitespace-nowrap">{permissionText()}</span>
                    <Icon name="chevronDown" size={10} class="shrink-0" />
                  </span>
                  <select
                    id="chat-permission"
                    class="absolute inset-0 size-full cursor-pointer appearance-none opacity-0"
                    value={thread()?.permissionMode ?? permissionMode()}
                    disabled={active()}
                    onChange={(event) => {
                      const next = event.currentTarget.value as PermissionMode
                      setPermissionMode(next)
                      writePermissionMode(next)
                      const current = thread()
                      if (current !== undefined) {
                        void chatApi
                          .setPermission(current.id, next)
                          .then(() => props.onRefreshThreads())
                          .catch((cause: unknown) =>
                            setError(cause instanceof Error ? cause.message : String(cause)),
                          )
                      }
                    }}
                  >
                    <option value="read-only">{props.t('permissionReadOnly')}</option>
                    <option value="workspace-write">{props.t('permissionWorkspaceWrite')}</option>
                    <option value="full">{props.t('permissionFull')}</option>
                  </select>
                </label>
                {/* 本次会话能派给谁（ADR 0038）。没选时是漏斗；选了就把 Agent 徽标叠起来。
                    空选择 = 全部可用，所以不选也是“正常状态”，不再画小圆点提醒改过。 */}
                <div class="relative">
                  <button
                    type="button"
                    class={`relative inline-flex h-6 items-center gap-1 rounded-control px-1 transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-45 ${
                      scopedAgents().length > 0 ? 'text-ink-2' : 'text-ink-3 hover:text-ink'
                    }`}
                    title={props.t('agentScope')}
                    aria-label={props.t('agentScope')}
                    aria-haspopup="dialog"
                    aria-expanded={agentPickerOpen() ? 'true' : 'false'}
                    onClick={() => setAgentPickerOpen((open) => !open)}
                  >
                    <Show
                      when={scopedAgents().length > 0}
                      fallback={<Icon name="funnel" size={12} />}
                    >
                      {/* 最多叠 3 个，再多的给一个 +N。叠得不能太狠：每个字母都要看得清。 */}
                      <span class="flex -space-x-1">
                        <For each={scopedAgents().slice(0, 3)}>
                          {(name) => <AgentAvatar name={name} size={18} stacked />}
                        </For>
                      </span>
                      <Show when={scopedAgents().length > 3}>
                        <span class="text-badge tabular-nums text-ink-3">
                          +{scopedAgents().length - 3}
                        </span>
                      </Show>
                    </Show>
                  </button>
                  <Show when={agentPickerOpen()}>
                    <AgentPicker
                      agents={props.agents}
                      selected={scopedAgents()}
                      t={props.t}
                      onToggle={toggleScopedAgent}
                      onClear={() => saveAgentScope([])}
                      onClose={() => setAgentPickerOpen(false)}
                    />
                  </Show>
                </div>
                <span class="flex-1" />
                <span class="hidden items-center gap-[5px] text-badge text-ink-3 min-[560px]:inline-flex">
                  <kbd class="rounded border border-line px-1 text-[10px] leading-4">⏎</kbd>
                  {props.t('sendHint')}
                  <kbd class="ml-1 rounded border border-line px-1 text-[10px] leading-4">⇧⏎</kbd>
                  {props.t('newlineHint')}
                </span>
                <Show
                  when={active()}
                  fallback={
                    <button
                      type="submit"
                      class="grid size-[30px] flex-none place-items-center rounded-full bg-ink text-canvas transition-transform duration-160 ease-[var(--ease-out)] hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.94] disabled:bg-line-strong disabled:text-ink-3 disabled:hover:opacity-100"
                      aria-label={props.t('send')}
                      title={props.t('send')}
                      disabled={busy() || text().trim() === '' || picking()}
                    >
                      <Icon name="arrowUp" size={15} />
                    </button>
                  }
                >
                  {/* 运行中不是“把发送键变灰”：给一个可点的停止键，并说明正在停止。 */}
                  <button
                    type="button"
                    class="grid size-[30px] flex-none place-items-center rounded-full bg-ink text-canvas transition-transform duration-160 ease-[var(--ease-out)] hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.94] disabled:bg-line-strong disabled:text-ink-3"
                    aria-label={stopping() ? props.t('chatStopping') : props.t('chatStop')}
                    title={stopping() ? props.t('chatStopping') : props.t('chatStop')}
                    disabled={stopping()}
                    onClick={() => void stopRun()}
                  >
                    <span class="size-[9px] rounded-[2px] bg-canvas" aria-hidden="true" />
                  </button>
                </Show>
              </div>
            </div>
          </div>
        </form>
      </section>
    </div>
  )
}

/* 时长文案必须跟着语言走：英文界面里出现“1秒”是漏翻（曾经真实发生过）。 */
function formatDuration(ms: number, t: Translator): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (total < 60) return t('durationSeconds', { seconds: total })
  if (minutes < 60) return t('durationMinutes', { minutes, seconds })
  return t('durationHours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
}

function mmss(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

function avatarStateOf(state: RunState): 'running' | 'done' | 'failed' | 'idle' {
  if (state === 'running') return 'running'
  if (state === 'failed') return 'failed'
  if (state === 'done') return 'done'
  return 'idle'
}

function laneTone(state: RunState): string {
  if (state === 'failed') return 'text-danger'
  if (state === 'done') return 'text-success'
  if (state === 'needs_you') return 'text-warning'
  if (state === 'running') return 'text-ink-2'
  return 'text-ink-3'
}

function laneLabel(state: RunState, t: Translator): string {
  if (state === 'failed') return t('stepFailed')
  if (state === 'done') return t('stepDone')
  if (state === 'needs_you') return t('chatTurnWaiting')
  if (state === 'running') return t('stepRunning')
  return t('stepPending')
}

/** lane 在 DOM 里的锚点：计划清单点击后用它定位。 */
function laneDomId(turnKey: string, laneKey: string): string {
  return `lane-${turnKey}-${laneKey}`
}

/** 计划清单项的状态图标；没有新语义，只复用已有图标集。 */
function planIcon(state: RunState): IconName {
  if (state === 'done') return 'check'
  if (state === 'failed') return 'alert'
  if (state === 'running') return 'activity'
  return 'clock'
}

function TurnBlock(props: {
  turn: { key: string; user?: ChatMessage; steps: ChatMessage[]; final?: ChatMessage }
  t: Translator
  locale: Locale
  phase: 'running' | 'failed' | 'waiting' | 'done'
  elapsedMs: number
  /** 当前时钟（毫秒）。只在跑的时候非 0；用于分轨计时与「N 分钟无输出」。 */
  nowMs: number
  streaming: boolean
  /** 过程区展开状态由调用方保存（回合块会被重建，不能放在组件内）。 */
  processOpen: boolean
  onToggleProcess: () => void
  /** 长回答是否展开；同样由调用方保存。 */
  answerOpen: boolean
  onToggleAnswer: () => void
  /** 单条 lane 的展开状态，同样存在调用方。 */
  laneOpen: (laneKey: string) => boolean
  onToggleLane: (laneKey: string) => void
  /** 子任务 → 产物（文件 / diff）；`taskDetail` 没拉到时为空。 */
  artifacts: Map<string, LaneArtifact>
  threadId?: string
  task?: TaskRow
  files: string[]
  onOpenTask: (taskId: string) => void
  onOpenFile: (path: string) => void
  onApprove: (id: string) => void
  onReject: (id: string) => void
  onAnswer: (id: string, answer: string) => void
  onAuthRetried: (result: { thread: ChatThread; messages: ChatMessage[] }) => void
}) {
  /*
   * 派生只读结构化字段（`detail.subtaskId`），不解析散文。
   *
   * 有了 lane，一个子任务只占一行：派单与完成不再各写一句。
   * 同一个 Agent 并行两条子任务也不会被合并（按 subtaskId 而不是 agentName）。
   */
  const run = createMemo(() => buildRunView(props.turn.steps))

  const state = (): RunState => {
    if (run().lanes.length > 0) return run().outcome.state
    /* 没有 lane（只回答的回合，或老数据里没有归属）：沿用原有阶段判断。 */
    return props.phase === 'running'
      ? 'running'
      : props.phase === 'waiting'
        ? 'needs_you'
        : props.phase === 'failed'
          ? 'failed'
          : 'done'
  }

  const title = (): string => {
    const current = state()
    if (current === 'running') return props.t('chatTurnRunning')
    if (current === 'needs_you') return props.t('chatTurnWaiting')
    if (current === 'failed') return props.t('chatTurnFailed')
    if (current === 'queued') return props.t('stepPending')
    return props.t('chatTurnDone')
  }

  const meta = (): string => {
    const duration = props.t('chatTurnElapsed', {
      duration: formatDuration(props.elapsedMs, props.t),
    })
    const view = run()
    if (view.lanes.length === 0) {
      return `${props.turn.steps.length} ${props.t('chatSteps')} · ${duration}`
    }
    /* 「2/3 · 1:07」：几件事做完了几件，不用自己数行。 */
    return `${view.outcome.done}/${view.outcome.total} · ${duration}`
  }

  /* 身份位：按出现顺序去重；状态跟到每一个标上，扫一眼就知道谁在跑。 */
  const identities = createMemo(() => {
    const seen = new Set<string>()
    const list: { name: string; state: 'running' | 'done' | 'failed' | 'idle' }[] = []
    for (const lane of run().lanes) {
      const name = lane.agentName ?? lane.peer
      if (name === undefined || name === '' || seen.has(name)) continue
      seen.add(name)
      list.push({ name, state: avatarStateOf(lane.state) })
    }
    return list
  })

  /* 编排行：thinking / 无法归属的行。
     有 lane 时不再复述「计划 N 个步骤：a / b / c」——lane 已经把清单画出来了。 */
  const shared = createMemo(() =>
    run().lanes.length === 0
      ? run().shared
      : run().shared.filter((step) => step.stage !== 'planned'),
  )

  /*
   * 按 key（字符串）而不是 lane 对象渲染：`buildRunView` 每次都生成新对象，
   * 按引用 diff 会把行销毁重建——展开着的步骤（含 `<details>`）会被关上。
   */
  const laneKeys = createMemo(() => run().lanes.map((lane) => lane.key))
  const laneByKey = createMemo(() => new Map(run().lanes.map((lane) => [lane.key, lane])))

  const laneTitle = (lane: RunLane): string => lane.title ?? lane.agentName ?? lane.peer ?? ''
  const laneSub = (lane: RunLane): string =>
    lane.state === 'done' || lane.state === 'queued' ? '' : (lane.lastLine ?? '')
  const laneTime = (lane: RunLane): string => {
    const elapsed = laneElapsedMs(lane, props.nowMs)
    return elapsed === undefined ? '' : mmss(elapsed)
  }

  /* 「N 分钟无输出」：纯前端从最后一次动静算，不假装后端有心跳。 */
  const stallMinutes = (lane: RunLane): number | undefined => {
    const idle = laneIdleMs(lane, props.nowMs)
    return idle !== undefined && idle >= LANE_STALL_MS ? Math.floor(idle / 60_000) : undefined
  }

  /*
   * 失败 lane 的就地入口：后端只有任务级 / 线程级端点（ADR 0031），
   * 所以这里只打开右栏的运行证据，不做重试/取消的假按钮。
   */
  const canInspect = (lane: RunLane): boolean => lane.state === 'failed' && props.task !== undefined
  const inspectLane = (): void => {
    if (props.task !== undefined) props.onOpenTask(props.task.id)
  }

  /* 计划清单点击后定位到对应 lane：先确保展开，再滚到可见处。 */
  const focusLane = (laneKey: string): void => {
    if (!props.laneOpen(laneKey)) props.onToggleLane(laneKey)
    if (typeof document === 'undefined') return
    document.getElementById(laneDomId(props.turn.key, laneKey))?.scrollIntoView({
      block: 'nearest',
      behavior: 'smooth',
    })
  }

  /* 派单 / 完成不再是单独的行：状态已经在 lane 行上，再写一句就是重复。 */
  const detailSteps = (lane: RunLane): ChatMessage[] =>
    lane.steps.filter(
      (step) =>
        step.stage === 'tool' ||
        step.stage === 'thought' ||
        step.stage === 'output' ||
        step.stage === 'waiting',
    )

  /* 产物：按 executionId 再按 subtaskId 查，两个都没有就为空。 */
  const artifactOf = (lane: RunLane): LaneArtifact | undefined =>
    (lane.executionId === undefined ? undefined : props.artifacts.get(lane.executionId)) ??
    (lane.subtaskId === undefined ? undefined : props.artifacts.get(lane.subtaskId))

  /** 只有收尾了的 lane 才展示产物；在跑的时候数字还在变。 */
  const artifactFor = (lane: RunLane): LaneArtifact | undefined =>
    lane.state === 'done' || lane.state === 'failed' ? artifactOf(lane) : undefined

  return (
    <article class="flex flex-col">
      <ProcessTrace
        title={title()}
        meta={meta()}
        trailing={
          <Show when={identities().length > 0}>
            <span class="flex -space-x-1 pl-1">
              <For each={identities()}>
                {(identity) => (
                  <AgentAvatar name={identity.name} size={16} state={identity.state} stacked />
                )}
              </For>
            </span>
          </Show>
        }
        open={props.processOpen}
        onToggle={() => props.onToggleProcess()}
      >
        {/* 计划清单（§4.4）：一行折叠，展开后点任一项就能定位到对应 lane。 */}
        <Show when={run().plan.length > 0 && run().lanes.length > 0}>
          <ProcessRow
            icon="tasks"
            label={props.t('stepPlan')}
            summary={run()
              .plan.map((item) => item.title)
              .join(' / ')}
          >
            <ul class="flex list-none flex-col gap-0.5 p-0">
              <For each={run().plan}>
                {(item) => (
                  <li>
                    <button
                      type="button"
                      class="flex w-full items-start gap-2 rounded-control py-0.5 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                      title={item.title}
                      onClick={() => focusLane(item.id)}
                    >
                      <span
                        class={`mt-[2px] grid size-[18px] shrink-0 place-items-center ${laneTone(item.state)}`}
                        aria-hidden="true"
                      >
                        <Icon name={planIcon(item.state)} size={11} />
                      </span>
                      <span class="min-w-0 flex-1 truncate text-meta text-ink-2">{item.title}</span>
                      <span class={`shrink-0 text-badge ${laneTone(item.state)}`}>
                        {laneLabel(item.state, props.t)}
                      </span>
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </ProcessRow>
        </Show>

        <Show when={shared().length > 0}>
          <ol class="flex list-none flex-col gap-1.5 p-0">
            <For each={shared()}>
              {(step, index) => (
                <TurnStep
                  step={step}
                  t={props.t}
                  locale={props.locale}
                  threadId={props.threadId}
                  live={props.streaming && index() === shared().length - 1}
                  running={props.phase === 'running'}
                  onOpenTask={props.onOpenTask}
                  onApprove={props.onApprove}
                  onReject={props.onReject}
                  onAnswer={props.onAnswer}
                  onAuthRetried={props.onAuthRetried}
                />
              )}
            </For>
          </ol>
        </Show>

        <Show when={laneKeys().length > 0}>
          <ol class="mt-1.5 flex list-none flex-col p-0">
            <For each={laneKeys()}>
              {(laneKey) => (
                <Show when={laneByKey().get(laneKey)}>
                  {(lane) => (
                    <li id={laneDomId(props.turn.key, laneKey)}>
                      <div class="flex items-start gap-1">
                        <button
                          type="button"
                          class="flex min-w-0 flex-1 items-start gap-2 rounded-control py-1 pr-1 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                          aria-expanded={props.laneOpen(laneKey) ? 'true' : 'false'}
                          onClick={() => props.onToggleLane(laneKey)}
                        >
                          <Show
                            when={(lane().agentName ?? lane().peer ?? '') !== ''}
                            fallback={<span class="size-[18px] shrink-0" aria-hidden="true" />}
                          >
                            <AgentAvatar
                              name={lane().agentName ?? lane().peer ?? ''}
                              size={18}
                              state={avatarStateOf(lane().state)}
                              pulse
                            />
                          </Show>
                          <span class="min-w-0 flex-1">
                            <span class="flex items-center gap-1.5 text-meta text-ink">
                              <span class="truncate">{laneTitle(lane())}</span>
                              <Icon
                                name="chevronRight"
                                size={11}
                                class={`shrink-0 text-ink-3 transition-transform duration-150 ${
                                  props.laneOpen(laneKey) ? 'rotate-90' : ''
                                }`}
                              />
                            </span>
                            <Show when={laneSub(lane()) !== ''}>
                              <span class="mt-0.5 block truncate font-mono text-badge text-ink-3">
                                {laneSub(lane())}
                              </span>
                            </Show>
                          </span>
                          <span class="flex shrink-0 items-baseline gap-2 text-badge">
                            {/* 行数只在有值时才画；`−0` 这种噪声不画。 */}
                            <Show when={artifactFor(lane())}>
                              {(artifact) => (
                                <Show
                                  when={
                                    (artifact().added ?? 0) > 0 || (artifact().removed ?? 0) === 0
                                  }
                                >
                                  <span class="tabular-nums text-success">
                                    +{artifact().added ?? 0}
                                  </span>
                                </Show>
                              )}
                            </Show>
                            <Show when={(artifactFor(lane())?.removed ?? 0) > 0}>
                              <span class="tabular-nums text-danger">
                                −{artifactFor(lane())?.removed}
                              </span>
                            </Show>
                            <Show
                              when={stallMinutes(lane())}
                              fallback={
                                <span class={laneTone(lane().state)}>
                                  {laneLabel(lane().state, props.t)}
                                </span>
                              }
                            >
                              {(minutes) => (
                                <span class="text-warning">
                                  {props.t('laneStalled', { minutes: minutes() })}
                                </span>
                              )}
                            </Show>
                            <Show when={laneTime(lane()) !== ''}>
                              <span class="tabular-nums text-ink-3">{laneTime(lane())}</span>
                            </Show>
                          </span>
                        </button>
                        <Show when={canInspect(lane())}>
                          <button
                            type="button"
                            class="mt-1 grid size-[18px] shrink-0 place-items-center rounded-control text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                            title={props.t('laneEvidence')}
                            aria-label={props.t('laneEvidence')}
                            onClick={() => inspectLane()}
                          >
                            <Icon name="panelRight" size={12} />
                          </button>
                        </Show>
                      </div>
                      <Show
                        when={
                          props.laneOpen(laneKey) &&
                          (detailSteps(lane()).length > 0 || artifactFor(lane()) !== undefined)
                        }
                      >
                        <div class="mt-1 mb-1">
                          <Show when={detailSteps(lane()).length > 0}>
                            <ol class="flex list-none flex-col gap-1.5 p-0">
                              <For each={detailSteps(lane())}>
                                {(step, index) => (
                                  <TurnStep
                                    step={step}
                                    t={props.t}
                                    locale={props.locale}
                                    threadId={props.threadId}
                                    live={
                                      props.streaming && index() === detailSteps(lane()).length - 1
                                    }
                                    running={lane().state === 'running'}
                                    onOpenTask={props.onOpenTask}
                                    onApprove={props.onApprove}
                                    onReject={props.onReject}
                                    onAnswer={props.onAnswer}
                                    onAuthRetried={props.onAuthRetried}
                                  />
                                )}
                              </For>
                            </ol>
                          </Show>
                          <Show when={artifactFor(lane())}>
                            {(artifact) => (
                              <div class="mt-2 rounded-control bg-subtle p-2">
                                <Show when={artifact().files.length > 0}>
                                  <ul class="flex list-none flex-col gap-0.5 p-0">
                                    <For each={artifact().files}>
                                      {(path) => (
                                        <li>
                                          <button
                                            type="button"
                                            class="block w-full truncate text-left font-mono text-badge text-ink-2 transition-colors hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                                            title={path}
                                            onClick={() => props.onOpenFile(path)}
                                          >
                                            {path}
                                          </button>
                                        </li>
                                      )}
                                    </For>
                                  </ul>
                                </Show>
                                <Show when={artifact().diff}>
                                  {(patch) => (
                                    <details class="group mt-1">
                                      <summary class="flex w-fit cursor-pointer items-center gap-1.5 rounded-control py-0.5 text-badge text-ink-3 transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
                                        <Icon
                                          name="chevronRight"
                                          size={11}
                                          class="transition-transform group-open:rotate-90"
                                        />
                                        <span>
                                          {props.t('taskPatchFiles', {
                                            count: artifact().files.length,
                                          })}
                                        </span>
                                      </summary>
                                      <DiffPatch
                                        class="mt-1.5"
                                        patch={patch()}
                                        limitLabel={props.t('patchLimit')}
                                        {...(artifact().diffTruncated ? { truncated: true } : {})}
                                      />
                                    </details>
                                  )}
                                </Show>
                              </div>
                            )}
                          </Show>
                        </div>
                      </Show>
                    </li>
                  )}
                </Show>
              )}
            </For>
          </ol>
        </Show>
      </ProcessTrace>

      <Show when={props.turn.final}>
        {(final) => (
          <TurnAnswer
            class="mt-2"
            content={final().content}
            kind={final().kind}
            streaming={props.streaming}
            open={props.answerOpen}
            onToggle={props.onToggleAnswer}
            t={props.t}
          />
        )}
      </Show>

      <Show
        when={
          (props.phase === 'done' || props.phase === 'failed') &&
          (props.task !== undefined || props.files.length > 0)
        }
      >
        <div class="mt-2.5 flex flex-wrap items-center gap-1.5">
          <Show when={props.task}>
            {(task) => (
              <button
                type="button"
                class="flex max-w-[18rem] items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-badge text-ink-2 transition-colors hover:border-line-strong hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                title={task().id}
                onClick={() => props.onOpenTask(task().id)}
              >
                <Icon name="tasks" size={12} class="shrink-0 text-ink-3" />
                <span class="truncate">{task().title}</span>
                <span class="shrink-0 text-ink-3">{props.t(statusKey(task().status))}</span>
              </button>
            )}
          </Show>
          <For each={props.files.slice(0, 6)}>
            {(file) => (
              <button
                type="button"
                class="flex max-w-[15rem] items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 font-mono text-badge text-ink-2 transition-colors hover:border-line-strong hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                title={file}
                onClick={() => props.onOpenFile(file)}
              >
                <Icon name="file" size={12} class="shrink-0 text-ink-3" />
                <span class="truncate">{file.split('/').at(-1)}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </article>
  )
}

function TurnAnswer(props: {
  content: string
  kind: string
  streaming: boolean
  open: boolean
  onToggle: () => void
  t: Translator
  class?: string
}) {
  /* 长回答默认折成预览：图标按钮切换，不写「展开 / 收起」文字。 */
  const long = (): boolean => answerIsLong(props.content)
  /* 流式追加时不要折：那会把刚到的内容藏起来。 */
  const collapsed = (): boolean => long() && !props.open && !props.streaming

  return (
    <div class={props.class ?? ''}>
      <div class="relative">
        <div class={collapsed() ? 'max-h-[min(70vh,560px)] overflow-hidden' : ''}>
          <RichText
            text={props.content}
            copyLabel={props.t('copy')}
            streaming={props.streaming}
            quiet={props.kind === 'result'}
          />
        </div>
        <Show when={collapsed()}>
          {/* 用与正文同色的渐变收尾，提示“下面还有”，不另加一条横线。 */}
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

function TurnStep(props: {
  step: ChatMessage
  t: Translator
  locale: Locale
  threadId?: string
  /** 正在流式追加的最后一行：折叠态要跟到最新一句。 */
  live?: boolean
  /**
   * 所属 lane / 回合是否还在跑。
   *
   * 历史数据里可能残留 `in_progress` 的工具行（当时没有后续 update），
   * 回合早就结束了却一直转圈。只有还在跑时才显示转圈。
   */
  running?: boolean
  onOpenTask: (taskId: string) => void
  onApprove: (id: string) => void
  onReject: (id: string) => void
  onAnswer: (id: string, answer: string) => void
  onAuthRetried: (result: { thread: ChatThread; messages: ChatMessage[] }) => void
}) {
  const step = props.step

  if (step.kind === 'progress' && step.stage === 'tool') {
    /* 工具行：折叠态是「工具名 · 命令/路径」，在跑时图标位转圈；
       展开才看完整 command / path / output。状态不再写进正文。 */
    const detail = parseDetail(step.detail)
    const row = toolRow(step.content, detail)
    /*
     * 展开块：头行说明这条工具到底做了什么（命令 / 路径），下面才是输出。
     * 头行**固定单行**（过长省略，悬停看全文），不换行、不出现横向滚动条，
     * 所以不会把块撑高；输出预览封顶 10 行。
     */
    const head = (): string | undefined =>
      detail === undefined
        ? undefined
        : detail.command !== undefined
          ? `$ ${detail.command}`
          : (detail.path ?? detail.pattern)
    const preview = (): string | undefined => {
      const output = detail?.output
      return output === undefined || output === '' ? undefined : stripToolWrapper(output)
    }
    const card = (): JSX.Element | undefined => {
      if (head() === undefined && preview() === undefined) return undefined
      return (
        <div class="flex flex-col gap-1 rounded-control bg-subtle p-1.5">
          <Show when={head()}>
            {(line) => (
              <p class="truncate font-mono text-badge text-ink-2" title={line()}>
                {line()}
              </p>
            )}
          </Show>
          <Show when={preview()}>
            {(text) => (
              <pre class="max-h-40 overflow-auto overscroll-contain rounded-control bg-canvas px-1.5 py-1 font-mono text-badge text-ink-2">
                {text()}
              </pre>
            )}
          </Show>
        </div>
      )
    }
    return (
      <li>
        <ProcessRow
          icon="tool"
          {...(row.target === undefined ? {} : { label: row.title })}
          summary={row.target ?? row.title}
          mono
          busy={row.busy && props.running === true}
          live={props.live}
          children={card()}
        />
      </li>
    )
  }

  if (step.kind === 'progress') {
    /* 自由文本行（思考 / 输出 / 分析 / 计划）与无法展开的状态行共用一个组件，
       只有前者给 children，于是“能不能展开”由结构决定，不靠另一个开关。 */
    const freeText =
      step.stage === 'thought' ||
      step.stage === 'output' ||
      step.stage === 'thinking' ||
      step.stage === 'planned'
    const label =
      step.stage === 'planned'
        ? props.t('stepPlan')
        : step.stage === 'output'
          ? props.t('taskOutput')
          : step.stage === 'thought' || step.stage === 'thinking'
            ? props.t('modelThinking')
            : undefined
    const tone =
      step.stage === 'failed'
        ? 'danger'
        : step.stage === 'completed'
          ? 'success'
          : step.stage === 'waiting'
            ? 'warning'
            : 'default'
    return (
      <li>
        <ProcessRow
          icon={stepIcon(step.stage)}
          {...(label === undefined ? {} : { label })}
          summary={step.content}
          tone={tone}
          live={props.live}
          children={
            freeText ? (
              <div class="whitespace-pre-wrap break-words text-meta text-ink-2">{step.content}</div>
            ) : undefined
          }
        />
      </li>
    )
  }

  if (step.kind === 'task') {
    return (
      <li class="flex items-center gap-2 text-meta text-ink-2">
        <Icon name="tasks" size={13} class="shrink-0 text-ink-3" />
        <span class="min-w-0 truncate">{props.t('chatTaskCreated')}</span>
        <button
          type="button"
          class="shrink-0 rounded-control border border-line px-2 py-0.5 text-badge text-ink hover:bg-hover"
          onClick={() => props.onOpenTask(step.taskId ?? '')}
        >
          {props.t('openTask')}
        </button>
      </li>
    )
  }

  if (step.kind === 'approval') {
    /* 审批是判断现场，但体积属于 dock（v9 §3.7.2）：对话里只留一条记录，
       不再同一件事说两遍。 */
    return (
      <li class="flex items-start gap-2 text-ink-2">
        <span class="mt-[2px] grid size-[18px] shrink-0 place-items-center">
          <Icon name="shield" size={12} class="text-warning" />
        </span>
        <span class="min-w-0 whitespace-pre-wrap">{step.content}</span>
      </li>
    )
  }

  if (step.kind === 'clarification' && step.clarificationId !== undefined) {
    return (
      <li>
        <ClarificationCard message={step} t={props.t} onAnswer={props.onAnswer} />
      </li>
    )
  }

  if (step.kind === 'auth') {
    return (
      <li>
        <AuthCard
          message={step}
          t={props.t}
          {...(props.threadId === undefined ? {} : { threadId: props.threadId })}
          onRetried={props.onAuthRetried}
        />
      </li>
    )
  }

  if (step.kind === 'error') {
    return (
      <li class="rounded-panel border border-line bg-danger-soft px-3.5 py-2.5">
        <div class="flex items-center gap-2 text-meta font-medium text-danger">
          <Icon name="alert" size={14} />
          <span>{props.t('statusFailed')}</span>
        </div>
        <p class="mt-1 break-words whitespace-pre-wrap text-meta text-danger">{step.content}</p>
      </li>
    )
  }

  return (
    <li class="text-ink-2">
      <RichText text={step.content} copyLabel={props.t('copy')} quiet />
    </li>
  )
}

function MessageRow(props: {
  message: ChatMessage
  t: Translator
  locale: Locale
  /** Last message of a running thread: its tail is genuinely still arriving. */
  streaming: boolean
  /** 同一角色连续发言时只显示一次名字/时间。 */
  showMeta: boolean
  threadId?: string
  /** 长回答折叠（只对助手正文生效）：状态由调用方保存。 */
  answerOpen?: boolean
  onToggleAnswer?: () => void
  onOpenTask: (id: string) => void
  onApprove: (id: string) => void
  onReject: (id: string) => void
  onAnswer: (id: string, answer: string) => void
  onAuthRetried: (result: { thread: ChatThread; messages: ChatMessage[] }) => void
}) {
  const chips = (): ToolChip[] => {
    const message = props.message
    const list: ToolChip[] = []
    if (message.taskId !== undefined) {
      list.push({
        label: props.t('taskId'),
        icon: 'tasks',
        id: shortenId(message.taskId),
        href: `/tasks/${message.taskId}`,
        title: message.taskId,
      })
    }
    if (message.approvalId !== undefined) {
      list.push({ label: props.t('approvalItems'), icon: 'alert', title: message.approvalId })
    }
    if (message.clarificationId !== undefined) {
      list.push({
        label: props.t('clarification'),
        icon: 'message',
        title: message.clarificationId,
      })
    }
    return list
  }

  if (props.message.role === 'user') {
    return (
      <article class="flex flex-col items-end">
        {/* 用户气泡（v2 §会话）：12px 圆角 + 1px 边框的 raised 块，没有小尾巴。
            v9 正文没有时间戳——时间在会话抽屉里，不在每一句旁边。 */}
        <div class="max-w-[min(70%,60ch)] rounded-panel border border-line bg-raised px-3 py-[9px] text-body text-ink">
          <RichText text={props.message.content} copyLabel={props.t('copy')} />
        </div>
      </article>
    )
  }

  const plan = (): boolean => props.message.kind === 'plan'
  const card = (): boolean =>
    props.message.kind === 'task' ||
    props.message.kind === 'approval' ||
    props.message.kind === 'clarification' ||
    props.message.kind === 'auth'

  /* agent 产出的文本是 `**标题**\n\n正文`（后端这么拼）：拆开画成 v9 的块。 */
  const agentParts = (): { title: string; body: string } | undefined => {
    if (props.message.agentName === undefined) return undefined
    const match = /^\*\*(.+?)\*\*\s*\n+([\s\S]*)$/.exec(props.message.content)
    return match === null ? undefined : { title: match[1] ?? '', body: match[2] ?? '' }
  }

  return (
    <article class={props.message.agentName === undefined ? 'flex flex-col' : 'flex gap-2.5'}>
      {/* v9：助手侧没有头像与“HubAgent · 时间”；只有 agent 产出带 18px 身份位。 */}
      <Show when={props.message.agentName}>
        {(name) => (
          <span class="mt-[3px] shrink-0">
            <AgentAvatar name={name()} size={18} />
          </span>
        )}
      </Show>
      <div class="min-w-0 flex-1">
        <Show when={chips().length > 0 && !card() && props.message.kind !== 'error'}>
          <ToolChips chips={chips()} class="mb-2" />
        </Show>

        <Show
          when={
            props.message.kind === 'clarification' && props.message.clarificationId !== undefined
          }
        >
          <ClarificationCard message={props.message} t={props.t} onAnswer={props.onAnswer} />
        </Show>
        <Show when={props.message.kind === 'approval' && props.message.approvalId !== undefined}>
          <div class="rounded-panel bg-subtle p-3">
            <div class="flex items-center gap-2 text-meta font-medium text-warning">
              <Icon name="alert" size={14} />
              <span>{props.message.content}</span>
            </div>
            <div class="mt-2.5 flex items-center gap-2">
              <Button onClick={() => props.onApprove(props.message.approvalId ?? '')}>
                {props.t('approve')}
              </Button>
              <Button
                variant="ghost"
                onClick={() => props.onReject(props.message.approvalId ?? '')}
              >
                {props.t('reject')}
              </Button>
            </div>
          </div>
        </Show>
        <Show when={props.message.kind === 'task' && props.message.taskId !== undefined}>
          <div class="rounded-panel bg-subtle p-3">
            <div class="flex items-center gap-2 text-meta font-medium text-ink">
              <Icon name="tasks" size={14} />
              <span>{props.message.content}</span>
            </div>
            <div class="mt-2.5">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => props.onOpenTask(props.message.taskId ?? '')}
              >
                {props.t('openTask')}
              </Button>
            </div>
          </div>
        </Show>

        <Show when={props.message.kind === 'auth'}>
          <AuthCard
            message={props.message}
            t={props.t}
            {...(props.threadId === undefined ? {} : { threadId: props.threadId })}
            onRetried={props.onAuthRetried}
          />
        </Show>

        <Show when={props.message.kind === 'error'}>
          <div class="rounded-panel border border-line bg-danger-soft px-3.5 py-2.5">
            <div class="flex items-center gap-2 text-meta font-medium text-danger">
              <Icon name="alert" size={14} />
              <span>{props.t('statusFailed')}</span>
            </div>
            <p class="mt-1 break-words whitespace-pre-wrap text-meta text-danger">
              {props.message.content}
            </p>
          </div>
        </Show>

        <Show when={plan()}>
          <ThinkingTrace title={props.t('stepPlan')} summary={props.message.content.split('\n')[0]}>
            <RichText
              text={props.message.content}
              copyLabel={props.t('copy')}
              streaming={props.streaming}
              quiet
            />
          </ThinkingTrace>
        </Show>

        <Show when={agentParts()}>
          {(parts) => (
            <div>
              <p class="text-meta font-semibold text-ink">{parts().title}</p>
              <div class="mt-1">
                <RichText
                  text={parts().body}
                  copyLabel={props.t('copy')}
                  streaming={props.streaming}
                />
              </div>
            </div>
          )}
        </Show>
        <Show when={agentParts() === undefined}>
          <Show
            when={
              !card() &&
              props.message.kind !== 'error' &&
              props.message.kind !== 'progress' &&
              !plan()
            }
          >
            <Show
              when={props.message.role === 'assistant'}
              fallback={
                <RichText
                  text={props.message.content}
                  copyLabel={props.t('copy')}
                  streaming={props.streaming}
                  quiet={props.message.kind === 'result'}
                />
              }
            >
              <TurnAnswer
                content={props.message.content}
                kind={props.message.kind}
                streaming={props.streaming}
                open={props.answerOpen === true}
                onToggle={() => props.onToggleAnswer?.()}
                t={props.t}
              />
            </Show>
          </Show>
        </Show>
      </div>
    </article>
  )
}

const stepIcon = (stage: ChatMessage['stage']): IconName => {
  switch (stage) {
    case 'thinking':
      return 'activity'
    case 'tool':
      return 'tool'
    case 'thought':
      return 'message'
    case 'output':
      return 'terminal'
    case 'planned':
      return 'tasks'
    case 'dispatching':
      return 'plug'
    case 'waiting':
      return 'clock'
    case 'completed':
      return 'check'
    case 'failed':
      return 'alert'
    default:
      return 'activity'
  }
}

const probeFlights = new Map<string, Promise<ProbeResultView>>()

/** 同一 Agent 的探测在前端也单飞：多张授权卡不互相撞锁。 */
function verifyOnce(name: string): Promise<ProbeResultView> {
  const existing = probeFlights.get(name)
  if (existing !== undefined) return existing
  const promise = api
    .verifyAgent(name)
    .then((result) => result.probe)
    .finally(() => probeFlights.delete(name))
  probeFlights.set(name, promise)
  return promise
}

function AuthCard(props: {
  message: ChatMessage
  t: Translator
  threadId?: string
  onRetried: (result: { thread: ChatThread; messages: ChatMessage[] }) => void
}) {
  const [probe, setProbe] = createSignal<ProbeResultView>()
  const [agents, setAgents] = createSignal<AgentRow[]>([])
  const [checking, setChecking] = createSignal(false)
  const [busy, setBusy] = createSignal('')
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  let retriedCheck = false
  const name = (): string => props.message.agentName ?? ''
  const methods = (): AuthMethodView[] => probe()?.authMethods ?? []
  const alternatives = (): AgentRow[] =>
    agents()
      .filter(
        (agent) =>
          agent.name !== name() &&
          agent.status !== 'offline' &&
          agent.status !== 'disabled' &&
          agent.status !== 'error',
      )
      .slice(0, 3)

  const check = async (): Promise<void> => {
    if (name() === '') return
    setChecking(true)
    setError('')
    setNotice('')
    try {
      setProbe(await verifyOnce(name()))
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      /* 探测单飞被占用不是失败：中性提示 + 稍后自动再试一次。 */
      if (/正在验证|稍后重试/.test(message)) {
        setNotice(props.t('chatAuthChecking'))
        if (!retriedCheck) {
          retriedCheck = true
          setTimeout(() => void check(), 1_500)
        }
      } else {
        setError(message)
      }
    } finally {
      setChecking(false)
    }
  }

  const resumeRun = async (agentName?: string): Promise<void> => {
    if (props.threadId === undefined || busy() !== '') return
    setBusy(agentName ?? 'resume')
    setError('')
    try {
      props.onRetried(await chatApi.resume(props.threadId, agentName))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  const login = async (methodId: string): Promise<void> => {
    if (name() === '' || busy() !== '') return
    setBusy(methodId)
    setError('')
    try {
      const result = await api.loginAgent(name(), methodId)
      if (!result.ok) {
        setError(result.result.error?.message ?? props.t('chatAuthFailed'))
        return
      }
      await resumeRun()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  /* 只读 Agent 列表，不触发探测；检测交给用户点「重新检测」。 */
  onSettled(() => {
    void api
      .agents()
      .then((result) => setAgents(result.agents))
      .catch(() => undefined)
  })

  return (
    <div class="rounded-panel bg-subtle p-3">
      <div class="flex items-center gap-2 text-meta font-medium text-warning">
        <Icon name="key" size={14} />
        <span>{props.t('chatAuthTitle')}</span>
      </div>
      <p class="mt-1.5 text-meta text-ink-2">
        {name() === '' ? props.t('chatAuthHint') : props.t('chatAuthHintAgent', { agent: name() })}
      </p>
      <details class="mt-1.5">
        <summary class="cursor-pointer text-badge text-ink-3">{props.t('chatAuthDetail')}</summary>
        <p class="mt-1 break-words whitespace-pre-wrap font-mono text-badge text-ink-3">
          {props.message.content}
        </p>
      </details>
      <Show when={methods().length > 0}>
        <div class="mt-2.5 flex flex-wrap gap-2">
          <For each={methods()}>
            {(method) => (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy() !== '' || method.type === 'terminal'}
                title={
                  method.type === 'terminal'
                    ? props.t('chatAuthTerminal')
                    : (method.description ?? '')
                }
                onClick={() => void login(method.id)}
              >
                {busy() === method.id ? props.t('chatAuthWorking') : (method.name ?? method.id)}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show when={methods().length === 0 && !checking()}>
        <p class="mt-2 text-badge text-ink-3">{props.t('chatAuthManual')}</p>
      </Show>
      <Show when={probe()?.status === 'online'}>
        <div class="mt-2.5">
          <Button size="sm" disabled={busy() !== ''} onClick={() => void resumeRun()}>
            {busy() === 'resume' ? props.t('chatAuthWorking') : props.t('chatAuthContinue')}
          </Button>
        </div>
      </Show>
      <Show when={alternatives().length > 0}>
        <p class="mt-2.5 text-badge text-ink-3">{props.t('chatAuthSwitch')}</p>
        <div class="mt-1.5 flex flex-wrap gap-2">
          <For each={alternatives()}>
            {(agent) => (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy() !== ''}
                onClick={() => void resumeRun(agent.name)}
              >
                {busy() === agent.name ? props.t('chatAuthWorking') : agent.name}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show when={notice() !== ''}>
        <p class="mt-2 text-badge text-ink-3">{notice()}</p>
      </Show>
      <Show when={error() !== ''}>
        <p class="mt-2 text-badge text-danger">{error()}</p>
      </Show>
      <div class="mt-2.5 flex items-center gap-2">
        <Button variant="ghost" size="sm" disabled={checking()} onClick={() => void check()}>
          {checking() ? props.t('chatAuthWorking') : props.t('chatAuthProbe')}
        </Button>
        <a
          class="text-badge text-ink-3 underline-offset-2 hover:text-ink hover:underline"
          href="/registry"
        >
          {props.t('chatAuthOpenAgents')}
        </a>
      </div>
    </div>
  )
}

function ClarificationCard(props: {
  message: ChatMessage
  t: Translator
  onAnswer: (id: string, answer: string) => void
}) {
  const [value, setValue] = createSignal('')
  const [detail, setDetail] = createSignal<ClarificationView>()

  /* 选项在 clarifications 表里，消息只带 id：卡片自己取一次，
     这样刷新后已作答的卡片也能显示当时的选项和答案。 */
  onSettled(() => {
    const id = props.message.clarificationId
    if (id === undefined) return
    void chatApi
      .clarification(id)
      .then((result) => setDetail(result.clarification))
      .catch(() => undefined)
  })

  const options = (): string[] => detail()?.options ?? []
  const pending = (): boolean => detail() === undefined || detail()?.status === 'pending'
  const submit = (answer: string): void => {
    const text = answer.trim()
    if (text === '' || !pending()) return
    props.onAnswer(props.message.clarificationId ?? '', text)
  }

  return (
    <div class="mt-2 rounded-panel bg-subtle p-3">
      <div class="flex items-center gap-2 text-meta font-medium text-ink">
        <Icon name="message" size={14} />
        <span>{props.t('clarification')}</span>
      </div>
      <p class="mt-1.5 text-meta text-ink-2">{props.message.content}</p>
      <Show
        when={pending()}
        fallback={
          <p class="mt-2 flex items-center gap-1.5 text-badge text-ink-3">
            <Icon name="check" size={12} />
            <span>{props.t('answered')}</span>
            <Show when={detail()?.answer !== undefined}>
              <span class="text-ink-2">{detail()?.answer}</span>
            </Show>
          </p>
        }
      >
        <Show
          when={options().length > 0}
          fallback={
            <form
              class="mt-2 flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                submit(value())
              }}
            >
              <input
                class={`${fieldControl} min-w-0 flex-1`}
                aria-label={props.t('answer')}
                placeholder={props.t('answer')}
                value={value()}
                onInput={(event) => setValue(event.currentTarget.value)}
              />
              <Button type="submit" size="sm">
                {props.t('submit')}
              </Button>
            </form>
          }
        >
          <div class="mt-2 flex flex-wrap gap-2">
            <For each={options()}>
              {(option) => (
                <Button variant="secondary" size="sm" onClick={() => submit(option)}>
                  {option}
                </Button>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  )
}
