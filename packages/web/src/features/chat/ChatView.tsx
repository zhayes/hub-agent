import { createEffect, createMemo, createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { AgentAvatar } from '../../components/ui/AgentAvatar'
import { Button } from '../../components/ui/Button'
import { fieldControl } from '../../components/ui/Field'
import { Icon } from '../../components/ui/Icon'
import { RichText } from '../../components/ui/Markdown'
import { StatusDot } from '../../components/ui/StatusBadge'
import { Textarea } from '../../components/ui/Textarea'
import { toast } from '../../components/ui/Toaster'
import {
  type AgentRow,
  type ChatMessage,
  type ChatThread,
  chatApi,
  getToken,
} from '../../shared/api'
import { shortenId } from '../../shared/format'
import type { Locale, Translator } from '../../shared/i18n'
import { AgentPicker } from './AgentPicker'
import { draft } from './draft'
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

export interface ChatViewProps {
  threadId?: string
  locale: Locale
  t: Translator
  agents: AgentRow[]
  onOpenThread: (id: string) => void
  onRefreshThreads: () => Promise<void>
  onClearThread: () => void
}

/**
 * 对话页（runs-first）。
 *
 * 每行是一条消息：`text` / `thought` / `tool` / `notice` / `ask_user` / `error`。
 * 派活、等待、失败换模型都由 Pi 通过工具完成，界面只如实渲染它落下的行。
 */
export function ChatView(props: ChatViewProps) {
  const [thread, setThread] = createSignal<ChatThread>()
  const [messages, setMessages] = createSignal<ChatMessage[]>([])
  const [text, setText] = createSignal(readUnsavedDraft())
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [agentPicker, setAgentPicker] = createSignal(false)
  const [handing, setHanding] = createSignal(false)
  let source: EventSource | undefined
  let listEl: HTMLDivElement | undefined

  const workspace = (): string => thread()?.worktree ?? draft.workspace() ?? ''
  const scoped = (): string[] => thread()?.runSettings?.agents ?? []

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
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  createEffect(
    () => props.threadId,
    (id) => {
      closeStream()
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
  onSettled(() => {
    if (props.threadId !== undefined) void loadThread(props.threadId)
  })

  /* 草稿期：没有线程时用 draft 里选的工作区；发送第一条时建线程。 */
  const pickWorkspace = async (): Promise<void> => {
    try {
      const result = await chatApi.pickDirectory()
      if (result.cancelled === true || result.path === undefined) return
      draft.begin(result.path)
      rememberWorkspace(result.path)
      setThread(undefined)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const toggleAgent = (name: string): void => {
    const current = scoped()
    const next = current.includes(name)
      ? current.filter((item) => item !== name)
      : [...current, name]
    if (thread() === undefined) {
      draft.setAgents(next)
      return
    }
    void chatApi
      .setRunSettings(thread()!.id, { agents: next })
      .then((result) => setThread(result.thread))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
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
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const toggleExpanded = (id: string): void => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const selectedAgentScope = createMemo(() => (thread() === undefined ? draft.agents() : scoped()))

  return (
    <section class="flex min-h-0 flex-1 flex-col bg-surface">
      <header class="flex h-12 flex-none items-center gap-2 px-4">
        <span class="min-w-0 flex-1 truncate text-meta font-semibold text-ink">
          {thread()?.title ?? props.t('chatNewTitle')}
        </span>
        <Show when={workspace() !== ''}>
          <span
            class="hidden max-w-[280px] truncate font-mono text-badge text-ink-3 sm:block"
            title={workspace()}
          >
            {workspace()}
          </span>
        </Show>
        <Show when={props.threadId !== undefined && messages().length > 0}>
          <Button variant="secondary" size="sm" disabled={handing()} onClick={() => void handoff()}>
            <Icon name="play" size={13} />
            {props.t('jobHandoff')}
          </Button>
        </Show>
      </header>

      <Show when={error() !== ''}>
        <div
          class="mx-4 mb-2 rounded-panel bg-danger-soft px-3 py-2 text-meta text-danger"
          role="alert"
        >
          {error()}
        </div>
      </Show>

      <div ref={listEl} class="min-h-0 flex-1 overflow-y-auto px-4">
        <Show
          when={messages().length > 0}
          fallback={
            <div class="flex min-h-[240px] flex-col items-center justify-center gap-3 text-center text-meta text-ink-2">
              <span class="text-body text-ink">{props.t('chatEmptyTitle')}</span>
              <Show when={workspace() === ''}>
                <Button variant="secondary" size="sm" onClick={() => void pickWorkspace()}>
                  <Icon name="folderOpen" size={14} />
                  {props.t('chatPickWorkspace')}
                </Button>
              </Show>
            </div>
          }
        >
          <div class="mx-auto flex w-full max-w-[760px] flex-col gap-2.5 py-4">
            <For each={messages()}>
              {(message) => (
                <MessageRow
                  message={message}
                  expanded={expanded().has(message.id)}
                  t={props.t}
                  onToggle={() => toggleExpanded(message.id)}
                  onAnswer={(value) => void answer(message.id, value)}
                  onRetry={() => void retry()}
                />
              )}
            </For>
          </div>
        </Show>
      </div>

      <div class="flex-none px-4 pb-4">
        <div class="mx-auto w-full max-w-[760px]">
          <div class="relative flex flex-col gap-2 rounded-panel border border-line bg-surface p-2 shadow-popover">
            <div class="flex items-center gap-1.5 px-1">
              <button
                type="button"
                class="inline-flex items-center gap-1.5 rounded-control px-1.5 py-1 text-badge text-ink-2 hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                onClick={() => setAgentPicker((open) => !open)}
              >
                <Icon name="agents" size={12} />
                {selectedAgentScope().length === 0
                  ? props.t('agentScopeAllowAll')
                  : selectedAgentScope().join(' / ')}
              </button>
              <span class="flex-1" />
              <Show when={busy()}>
                <Button variant="danger-ghost" size="sm" onClick={() => void stop()}>
                  {props.t('chatStop')}
                </Button>
              </Show>
            </div>
            <Show when={agentPicker()}>
              <AgentPicker
                agents={props.agents}
                selected={selectedAgentScope()}
                t={props.t}
                onToggle={toggleAgent}
                onClear={() => {
                  if (thread() === undefined) draft.setAgents([])
                  else {
                    void chatApi
                      .setRunSettings(thread()!.id, { agents: [] })
                      .then((result) => setThread(result.thread))
                      .catch(() => undefined)
                  }
                }}
                onClose={() => setAgentPicker(false)}
              />
            </Show>
            <Textarea
              value={text()}
              onInput={(value) => {
                setText(value)
                writeUnsavedDraft(value)
              }}
              rows={2}
              placeholder={
                workspace() === ''
                  ? props.t('chatPickWorkspaceHint')
                  : props.t('chatComposerPlaceholder')
              }
              disabled={busy()}
              class="border-0 bg-transparent shadow-none focus-visible:outline-none"
              aria-label={props.t('chatComposerPlaceholder')}
            />
            <div class="flex items-center justify-end gap-2">
              <Show when={busy()}>
                <span class="text-badge text-ink-3">{props.t('chatWorking')}</span>
              </Show>
              <Button
                variant="primary"
                size="sm"
                disabled={busy() || text().trim() === ''}
                onClick={() => void send()}
              >
                {props.t('chatSend')}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

function MessageRow(props: {
  message: ChatMessage
  expanded: boolean
  t: Translator
  onToggle: () => void
  onAnswer: (value: string) => void
  onRetry: () => void
}) {
  const m = props.message
  const detail = (): Record<string, unknown> => {
    if (m.detail === undefined) return {}
    try {
      return JSON.parse(m.detail) as Record<string, unknown>
    } catch {
      return { text: m.detail }
    }
  }

  /* 用户消息：右对齐气泡 */
  if (m.role === 'user' && m.kind === 'text') {
    return (
      <div class="flex justify-end">
        <div class="max-w-[85%] whitespace-pre-wrap rounded-panel bg-ink px-3 py-2 text-meta text-canvas">
          {m.content}
        </div>
      </div>
    )
  }

  if (m.kind === 'thought') {
    return (
      <button
        type="button"
        class="flex w-full items-start gap-2 rounded-panel bg-subtle px-3 py-2 text-left text-badge text-ink-3 hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        aria-expanded={props.expanded ? 'true' : 'false'}
        onClick={() => props.onToggle()}
      >
        <Icon
          name={props.expanded ? 'chevronDown' : 'chevronRight'}
          size={12}
          class="mt-0.5 shrink-0"
        />
        <span class="min-w-0 flex-1 whitespace-pre-wrap">
          {props.expanded ? m.content : props.t('chatThought')}
        </span>
      </button>
    )
  }

  if (m.kind === 'tool') {
    const d = detail()
    const command = typeof d['command'] === 'string' ? d['command'] : undefined
    const output = typeof d['output'] === 'string' ? d['output'] : undefined
    const target = command ?? (typeof d['path'] === 'string' ? d['path'] : '')
    return (
      <div class="rounded-panel border border-line bg-surface px-3 py-2">
        <button
          type="button"
          class="flex w-full items-center gap-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          aria-expanded={props.expanded ? 'true' : 'false'}
          onClick={() => props.onToggle()}
        >
          <StatusDot status={m.status ?? 'running'} />
          <span class="min-w-0 flex-1 truncate font-mono text-badge text-ink" title={target}>
            {m.content}
          </span>
          <Show when={m.agentName !== undefined}>
            <span class="shrink-0 text-badge text-ink-3">{m.agentName}</span>
          </Show>
          <Show when={m.runId !== undefined}>
            <span class="shrink-0 font-mono text-badge text-ink-3">{shortenId(m.runId ?? '')}</span>
          </Show>
        </button>
        <Show when={props.expanded}>
          <div class="mt-2 flex flex-col gap-1.5">
            <Show when={command !== undefined}>
              <pre class="overflow-auto rounded-control bg-subtle p-2 font-mono text-badge text-ink-2">
                {command}
              </pre>
            </Show>
            <Show when={output !== undefined}>
              <pre class="max-h-[280px] overflow-auto rounded-control bg-subtle p-2 font-mono text-badge text-ink-2">
                {output}
              </pre>
            </Show>
            <Show when={m.detail !== undefined && command === undefined && output === undefined}>
              <pre class="overflow-auto rounded-control bg-subtle p-2 font-mono text-badge text-ink-3">
                {m.detail}
              </pre>
            </Show>
          </div>
        </Show>
      </div>
    )
  }

  if (m.kind === 'ask_user') {
    const options = Array.isArray(detail()['options'])
      ? (detail()['options'] as unknown[]).filter(
          (item): item is string => typeof item === 'string',
        )
      : []
    const answered = m.status === 'ok'
    return (
      <div class="rounded-panel border border-line bg-warning-soft px-3 py-2">
        <p class="text-meta font-medium text-ink">{m.content}</p>
        <Show
          when={!answered}
          fallback={<p class="mt-1 text-badge text-ink-3">{props.t('chatAnswered')}</p>}
        >
          <Show when={options.length > 0}>
            <div class="mt-2 flex flex-wrap gap-1.5">
              <For each={options}>
                {(option) => (
                  <Button variant="secondary" size="sm" onClick={() => props.onAnswer(option)}>
                    {option}
                  </Button>
                )}
              </For>
            </div>
          </Show>
          <Show when={options.length === 0}>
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

  if (m.kind === 'error') {
    return (
      <div class="rounded-panel bg-danger-soft px-3 py-2">
        <p class="whitespace-pre-wrap text-meta text-danger">{m.content}</p>
        <Button variant="secondary" size="sm" class="mt-2" onClick={() => props.onRetry()}>
          <Icon name="refresh" size={13} />
          {props.t('chatRetry')}
        </Button>
      </div>
    )
  }

  if (m.kind === 'notice') {
    return <p class="px-1 text-badge text-ink-3">{m.content}</p>
  }

  /* text（助手） */
  return (
    <div class="rounded-panel px-1 py-1">
      <Show when={m.agentName !== undefined}>
        <span class="mb-1 block text-badge text-ink-3">{m.agentName}</span>
      </Show>
      <RichText text={m.content} copyLabel={props.t('copy')} />
    </div>
  )
}
