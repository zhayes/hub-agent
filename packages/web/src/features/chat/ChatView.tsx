import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { AgentAvatar } from '../../components/ui/AgentAvatar'
import { BrandMark } from '../../components/ui/BrandMark'
import { Button } from '../../components/ui/Button'
import { fieldControl } from '../../components/ui/Field'
import { Icon } from '../../components/ui/Icon'
import { LoadingState } from '../../components/ui/LoadingState'
import { RichText } from '../../components/ui/Markdown'
import { ProcessRow } from '../../components/ui/ProcessRow'
import { ProcessTrace } from '../../components/ui/ProcessTrace'
import { toast } from '../../components/ui/Toaster'
import {
  type AgentRow,
  type ChatMessage,
  type ChatThread,
  chatApi,
  getToken,
  type JobRow,
  jobsApi,
  type PermissionMode,
  type RunRow,
} from '../../shared/api'
import type { Locale, Translator } from '../../shared/i18n'
import { AgentPicker } from './AgentPicker'
import { draft } from './draft'
import { JobStrip } from './JobStrip'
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
  onRefreshThreads: () => Promise<void>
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
 * 对话页（runs-first）。
 *
 * 每行是一条消息：`text` / `thought` / `tool` / `notice` / `ask_user` / `error`。
 * 界面按回合把它们排成「过程 + 回答」，派活与等待由 Pi 通过工具完成，
 * 这里只如实渲染它落下的行。
 */
export function ChatView(props: ChatViewProps) {
  const [thread, setThread] = createSignal<ChatThread>()
  const [messages, setMessages] = createSignal<ChatMessage[]>([])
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
  const [handing, setHanding] = createSignal(false)
  let source: EventSource | undefined
  let listEl: HTMLDivElement | undefined
  let composerEl: HTMLTextAreaElement | undefined

  const workspace = (): string => thread()?.worktree ?? draft.workspace() ?? ''

  const mergeMessage = (message: ChatMessage): void => {
    setMessages((previous) => {
      const index = previous.findIndex((item) => item.id === message.id)
      const next =
        index === -1
          ? [...previous, message]
          : previous.map((item) => (item.id === message.id ? message : item))
      next.sort((a, b) => a.seq - b.seq)
      return next
    })
  }

  const scrollToBottom = (): void => {
    queueMicrotask(() => {
      if (listEl !== undefined) listEl.scrollTop = listEl.scrollHeight
    })
  }

  const closeStream = (): void => {
    source?.close()
    source = undefined
  }

  const connectStream = (id: string): void => {
    closeStream()
    const token = getToken()
    if (token === '') return
    source = new EventSource(
      `/api/v1/chat/threads/${id}/stream?after=0&token=${encodeURIComponent(token)}`,
    )
    source.addEventListener('message', (event) => {
      try {
        const entry = JSON.parse(event.data) as { message: ChatMessage }
        mergeMessage(entry.message)
        scrollToBottom()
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
          if (payload.status !== 'active') closeStream()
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
    }
    try {
      setError('')
      const detail = await chatApi.thread(id, { limit: 200 })
      setThread(detail.thread)
      setMessages(detail.messages)
      writeCachedThread(id, { thread: detail.thread, messages: detail.messages })
      setBusy(detail.thread.status === 'active')
      rememberThread(id)
      if (detail.thread.status === 'active') connectStream(id)
      scrollToBottom()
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

  /* 跑的时候每秒走一格：回合用时、任务条用时与「处理中」都靠它，不假装后端有心跳。 */
  createEffect(
    () => busy() || jobActive(),
    (active) => {
      if (!active) return
      const timer = window.setInterval(() => setNow(Date.now()), 1_000)
      onCleanup(() => window.clearInterval(timer))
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
    if (busy()) return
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
          runSettings: { agents: draft.agents() },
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
      scrollToBottom()
      void props.onRefreshThreads()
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
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const retry = async (): Promise<void> => {
    const id = props.threadId
    if (id === undefined || busy()) return
    try {
      setBusy(true)
      await chatApi.resume(id)
      connectStream(id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
    }
  }

  const handoff = async (): Promise<void> => {
    const id = props.threadId
    if (id === undefined || handing() || messages().length === 0) return
    try {
      setHanding(true)
      await chatApi.handoff(id)
      toast(props.t('jobQueued'))
      void props.onRefreshThreads()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setHanding(false)
    }
  }

  const answer = async (messageId: string, value: string): Promise<void> => {
    const id = props.threadId
    if (id === undefined) return
    try {
      await chatApi.answer(id, messageId, value)
      setBusy(true)
      connectStream(id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const toggleProcess = (key: string, fallback: boolean): void => {
    setProcessOpen((previous) => ({ ...previous, [key]: !(previous[key] ?? fallback) }))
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
      onCleanup(() => window.clearInterval(timer))
    },
  )

  const selectedAgentScope = createMemo<string[]>(() => {
    const override = scopeOverride()
    if (override !== undefined) return override
    const current = thread()
    return current === undefined ? draft.agents() : (current.runSettings?.agents ?? [])
  })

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
    return order.map((bucket) => {
      const list = groups.get(bucket) ?? []
      const lastText = list
        .filter((message) => message.role === 'assistant' && message.kind === 'text')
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
          parseTime(message.finalizedAt) ??
          parseTime(message.updatedAt) ??
          parseTime(message.createdAt)
        if (at !== undefined && at > ended) ended = at
      }
      turn.endedAt = ended
      return turn
    })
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

  /* 没动过的回合走默认：只有最后一回合且在跑时展开，过程是记录不是现场。 */
  const processIsOpen = (turn: Turn, last: boolean): boolean =>
    processOpen()[turn.key] ?? (last && busy())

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
        <Show when={props.threadId !== undefined && messages().length > 0}>
          <Button variant="secondary" size="sm" disabled={handing()} onClick={() => void handoff()}>
            <Icon name="play" size={13} />
            {props.t('jobHandoff')}
          </Button>
        </Show>
      </header>

      <Show when={error() !== ''}>
        <div class="flex-none bg-danger-soft px-5 py-2 text-badge text-danger" role="alert">
          {error()}
        </div>
      </Show>

      <div
        ref={listEl}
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
            <For each={turns()}>
              {(turn, index) => (
                <TurnView
                  turn={turn}
                  t={props.t}
                  locale={props.locale}
                  running={busy()}
                  streaming={
                    busy() &&
                    index() === turns().length - 1 &&
                    turn.answer?.finalizedAt === undefined
                  }
                  nowMs={now()}
                  processOpen={processIsOpen(turn, index() === turns().length - 1)}
                  onToggleProcess={() =>
                    toggleProcess(turn.key, index() === turns().length - 1 && busy())
                  }
                  answerOpen={(id) => answerOpen()[id] === true}
                  onToggleAnswer={toggleAnswer}
                  onAnswer={(id, value) => void answer(id, value)}
                  onRetry={() => void retry()}
                />
              )}
            </For>
            <Show
              when={
                busy() &&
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
          <div class="flex-none px-5 pt-1">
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
        class="flex-none px-5 pb-[18px]"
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
              disabled={busy()}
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
                if (event.key !== 'Enter' || event.shiftKey) return
                event.preventDefault()
                void send()
              }}
            />
            <div class="mt-2 flex h-[22px] items-center gap-1">
              {/* 权限：可点触发器（盾 11 + 文案 + chevron），原生 select 透明盖在上面。 */}
              <label
                class="relative inline-flex h-[22px] items-center gap-1 rounded-control px-1 text-badge font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-within:bg-hover focus-within:text-ink"
                title={props.t('workspace')}
              >
                <Icon name="shield" size={11} class="shrink-0" />
                <span class="pointer-events-none inline-flex items-center gap-1">
                  <span class="whitespace-nowrap">{permissionText()}</span>
                  <Icon name="chevronDown" size={10} class="shrink-0" />
                </span>
                <select
                  class="absolute inset-0 size-full cursor-pointer appearance-none opacity-0"
                  value={thread()?.permissionMode ?? permissionMode()}
                  disabled={busy()}
                  aria-label={props.t('workspace')}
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
              <Show
                when={busy()}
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
  const pendingAsk = (): boolean => props.turn.asks.some((message) => message.status !== 'ok')

  const state = (): 'running' | 'waiting' | 'failed' | 'done' => {
    if (props.running && props.turn.answer?.finalizedAt === undefined) return 'running'
    if (pendingAsk()) return 'waiting'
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
    Math.max(0, (state() === 'running' ? props.nowMs : props.turn.endedAt) - props.turn.startedAt)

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
        state: failed ? 'failed' : running && props.running ? 'running' : 'done',
      })
    }
    for (const step of props.turn.steps) push(step)
    if (props.turn.answer !== undefined) push(props.turn.answer)
    return list
  })

  return (
    <article class="flex flex-col">
      <For each={props.turn.user}>
        {(message) => (
          <div class="flex justify-end">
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
          <ol class="flex list-none flex-col gap-1.5 p-0">
            <For each={props.turn.steps}>
              {(step, index) => (
                <li>
                  <StepRow
                    step={step}
                    t={props.t}
                    live={props.streaming && index() === props.turn.steps.length - 1}
                    running={props.running}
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

/** 过程区的一行：工具行给命令与输出，思考 / 输出行给正文。 */
function StepRow(props: { step: ChatMessage; t: Translator; live: boolean; running: boolean }) {
  const detail = (): Record<string, unknown> | undefined => parseDetail(props.step.detail)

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
        summary={props.step.content}
        mono
        busy={props.step.status === 'running' && props.running}
        live={props.live}
        children={card()}
      />
    )
  }

  if (props.step.kind === 'thought') {
    return (
      <ProcessRow
        icon="message"
        label={props.t('modelThinking')}
        summary={props.step.content}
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

/** 需要人回答的问题：有选项就点，没有就输入。 */
function AskCard(props: {
  message: ChatMessage
  t: Translator
  onAnswer: (value: string) => void
}) {
  const options = (): string[] => {
    const raw = parseDetail(props.message.detail)?.options
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
  }
  const answered = (): boolean => props.message.status === 'ok'

  return (
    <div class="mt-2 rounded-panel border border-line bg-warning-soft px-3 py-2">
      <p class="text-meta font-medium text-ink">{props.message.content}</p>
      <Show
        when={!answered()}
        fallback={<p class="mt-1 text-badge text-ink-3">{props.t('chatAnswered')}</p>}
      >
        <Show when={options().length > 0}>
          <div class="mt-2 flex flex-wrap gap-1.5">
            <For each={options()}>
              {(option) => (
                <Button variant="secondary" size="sm" onClick={() => props.onAnswer(option)}>
                  {option}
                </Button>
              )}
            </For>
          </div>
        </Show>
        <Show when={options().length === 0}>
          <input
            class={`${fieldControl} mt-2`}
            placeholder={props.t('chatTypeAnswer')}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              const value = event.currentTarget.value.trim()
              if (value !== '') props.onAnswer(value)
            }}
          />
        </Show>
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
