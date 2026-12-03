import { createMemo, For, Show } from 'solid-js'
import type { AgentAvatarState } from '../../components/ui/AgentAvatar'
import { AgentAvatar } from '../../components/ui/AgentAvatar'
import { Icon } from '../../components/ui/Icon'
import type { JobRow, RunRow } from '../../shared/api'
import type { MessageKey, Translator } from '../../shared/i18n'

/**
 * 输入框上方的任务条（后台任务的进度清单）。
 *
 * 视觉对齐设计稿 `v9.html` 的 dock：白底 + 1px 边线的卡片，头部是「状态 + 右侧元信息」，
 * 每行是「Agent 身份位 + `agent · 标题` + 行内状态」，左侧缩进与头部状态文字对齐。
 *
 * 只读：状态、进度、用时。暂停/加预算/重试这些机制不在这里暴露——
 * 用户要知道的是「还剩什么没做完」，不是调度细节。
 *
 * 清单来源是 `job.plan`；某项的状态由**绑定到它的 run** 推导，不额外存状态。
 */

type ItemState = 'pending' | 'running' | 'done' | 'failed'

interface Row {
  id: string
  title: string
  state: ItemState
  agent?: string
  files: number
}

const STATUS_KEY: Readonly<Record<string, MessageKey>> = {
  queued: 'statusQueued',
  running: 'statusRunning',
  paused: 'statusPaused',
  blocked: 'statusBlocked',
  done: 'statusCompleted',
}

export interface JobStripProps {
  job: JobRow
  runs: readonly RunRow[]
  t: Translator
  /** 当前时钟（父组件每秒推进）；用它算用时，组件自己不起定时器。 */
  nowMs: number
  open: boolean
  onToggle: () => void
}

export function JobStrip(props: JobStripProps) {
  const rows = createMemo<Row[]>(() => {
    const byItem = new Map<string, RunRow[]>()
    for (const run of props.runs) {
      const key = run.planItem ?? run.id
      const list = byItem.get(key)
      if (list === undefined) byItem.set(key, [run])
      else list.push(run)
    }

    const stateOf = (runs: readonly RunRow[]): ItemState => {
      if (runs.length === 0) return 'pending'
      if (runs.some((run) => run.status === 'running' || run.status === 'starting'))
        return 'running'
      const last = runs[runs.length - 1]
      if (last === undefined) return 'pending'
      if (last.status === 'succeeded') return 'done'
      if (last.status === 'failed' || last.status === 'interrupted') return 'failed'
      return 'pending'
    }

    const toRow = (id: string, title: string): Row => {
      const mine = byItem.get(id) ?? []
      const last = mine[mine.length - 1]
      return {
        id,
        title,
        state: stateOf(mine),
        ...(last?.agentName === undefined ? {} : { agent: last.agentName }),
        files: last?.changedFiles?.length ?? 0,
      }
    }

    const plan = props.job.plan ?? []
    if (plan.length > 0) return plan.map((item) => toRow(item.id, item.title))

    /* 没有计划：把已派出的 run 当成行，至少能看见「在跑什么、做完了什么」。 */
    return props.runs.map((run) =>
      toRow(run.planItem ?? run.id, run.label ?? run.agentName ?? `#${run.stepSeq}`),
    )
  })

  const doneCount = (): number => rows().filter((row) => row.state === 'done').length

  const elapsedMs = (): number => {
    const from = Date.parse(props.job.startedAt ?? props.job.createdAt)
    const to = props.job.endedAt === undefined ? props.nowMs : Date.parse(props.job.endedAt)
    if (Number.isNaN(from) || Number.isNaN(to)) return 0
    return Math.max(0, to - from)
  }

  const statusWord = (): string => {
    const key = STATUS_KEY[props.job.status]
    return key === undefined ? props.job.status : props.t(key)
  }

  const alert = (): boolean => props.job.status === 'blocked'

  /* 状态配色对齐 v9：在跑=前景色，等你/排队=预警色，完成=成功色，其余弱化。 */
  const statusTone = (): string => {
    if (props.job.status === 'done') return 'text-success'
    if (alert()) return 'text-warning'
    if (props.job.status === 'queued' || props.job.status === 'paused') return 'text-warning'
    if (props.job.status === 'running') return 'text-ink'
    return 'text-ink-3'
  }

  /* 头部右侧元信息：进度 + 用时，等宽字体（v9 `.dock-head .meta`）。 */
  const metaText = (): string => {
    const elapsed = formatElapsed(elapsedMs())
    if (rows().length === 0) return elapsed
    return `${doneCount()}/${rows().length} · ${elapsed}`
  }

  return (
    <section
      class={`rounded-panel border bg-surface px-3 pt-2 pb-2.5 ${
        alert() ? 'border-danger' : 'border-line'
      }`}
      aria-label={props.t('jobsTitle')}
    >
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-control py-1 text-left text-[12px] text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        aria-expanded={props.open ? 'true' : 'false'}
        onClick={() => props.onToggle()}
      >
        <span class="grid size-[18px] shrink-0 place-items-center">
          <Icon
            name="chevronRight"
            size={10}
            class={`text-ink-3 transition-transform duration-150 ${props.open ? 'rotate-90' : ''}`}
          />
        </span>
        <span class={`font-medium ${statusTone()}`}>{statusWord()}</span>
        <Show when={alert() && props.job.blockedReason !== undefined}>
          <span class="min-w-0 truncate text-[11px] text-danger">{props.job.blockedReason}</span>
        </Show>
        <span class="flex-1" />
        <span class="shrink-0 font-mono text-[11px] tabular-nums text-ink-3">{metaText()}</span>
      </button>

      <Show when={props.open && rows().length > 0}>
        <ul class="flex list-none flex-col pb-1 pl-[26px]">
          <For each={rows()} keyed={(entry) => entry.id}>
            {(row) => (
              <li class="grid grid-cols-[18px_minmax(0,1fr)_auto] items-center gap-x-2.5 py-[5px]">
                <span class="grid size-[18px] place-items-center">
                  <Show
                    when={row().agent}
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
                        state={avatarState(row().state)}
                        pulse={row().state === 'running'}
                      />
                    )}
                  </Show>
                </span>

                <span class="flex min-w-0 items-center gap-1.5 text-[13px] leading-[1.5]">
                  <Show when={row().agent}>
                    {(name) => (
                      <>
                        <span
                          class={`shrink-0 ${row().state === 'running' ? 'text-ink' : 'text-ink-2'}`}
                        >
                          {name()}
                        </span>
                        <span class="shrink-0 text-ink-3">·</span>
                      </>
                    )}
                  </Show>
                  <span
                    class={`min-w-0 truncate ${
                      row().state === 'running' ? 'text-ink' : 'text-ink-2'
                    }`}
                    title={row().title}
                  >
                    {row().title}
                  </span>
                </span>

                <span class="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                  <Show when={row().state !== 'pending'}>
                    <span class="text-line-strong">·</span>
                  </Show>
                  <Show when={row().state === 'running'}>
                    <span
                      class="size-[5px] animate-pulse rounded-full bg-ink-2"
                      aria-hidden="true"
                    />
                  </Show>
                  <Show when={row().state === 'done'}>
                    <span class="text-success">{props.t('statusCompleted')}</span>
                    <Show when={row().files > 0}>
                      <span class="text-ink-3">{row().files}</span>
                    </Show>
                  </Show>
                  <Show when={row().state === 'failed'}>
                    <span class="text-danger">{props.t('statusFailed')}</span>
                  </Show>
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}

function avatarState(state: ItemState): AgentAvatarState {
  if (state === 'running') return 'running'
  if (state === 'done') return 'done'
  if (state === 'failed') return 'failed'
  return 'idle'
}

/** `mm:ss`，超过一小时给 `h:mm:ss`；纯数字，不随语言变。 */
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}
