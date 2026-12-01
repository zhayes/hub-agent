import { createMemo, For, Show } from 'solid-js'
import { Icon } from '../../components/ui/Icon'
import type { JobRow, RunRow } from '../../shared/api'
import type { MessageKey, Translator } from '../../shared/i18n'

/**
 * 输入框上方的任务条（后台任务的进度清单）。
 *
 * 只读：状态、进度、用时。暂停/加预算/重试这些机制不在这里暴露——
 * 用户要知道的是「还剩什么没做完」，不是调度细节。
 *
 * 清单来源是 `job.plan`（Pi 用 `update_plan` 申报）；某项的状态由**绑定到它的
 * run** 推导，不额外存状态，避免双写不一致。没申报计划时退化成「已派出的 run 列表」。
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

  return (
    <section
      class={`rounded-panel border bg-surface shadow-card ${
        alert() ? 'border-danger/40' : 'border-line'
      }`}
      aria-label={props.t('jobsTitle')}
    >
      <button
        type="button"
        class="group/strip flex w-full items-center gap-2 rounded-panel px-3 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        aria-expanded={props.open ? 'true' : 'false'}
        onClick={() => props.onToggle()}
      >
        <Icon
          name="chevronRight"
          size={11}
          class={`shrink-0 text-ink-3 transition-transform duration-150 ${
            props.open ? 'rotate-90' : ''
          }`}
        />
        <span class={`text-badge font-semibold ${alert() ? 'text-danger' : 'text-ink-2'}`}>
          {statusWord()}
        </span>
        <Show when={rows().length > 0}>
          <span class="text-badge tabular-nums text-ink-3">
            {doneCount()}/{rows().length}
          </span>
        </Show>
        <Show when={alert() && props.job.blockedReason !== undefined}>
          <span class="min-w-0 truncate text-badge text-danger">{props.job.blockedReason}</span>
        </Show>
        <span class="flex-1" />
        <span class="shrink-0 text-badge tabular-nums text-ink-3">
          {formatElapsed(elapsedMs())}
        </span>
      </button>

      <Show when={props.open && rows().length > 0}>
        <ul class="flex list-none flex-col gap-0.5 px-3 pt-0.5 pb-1.5 pl-3">
          <For each={rows()}>
            {(row) => (
              <li class="flex items-center gap-2">
                <span class="grid size-[14px] shrink-0 place-items-center">
                  <StateGlyph state={row.state} />
                </span>
                <span class="min-w-0 flex-1 truncate text-meta text-ink" title={row.title}>
                  {row.title}
                </span>
                <Show when={row.agent !== undefined}>
                  <span class="shrink-0 text-badge text-ink-3">{row.agent}</span>
                </Show>
                <Show when={row.state === 'done' && row.files > 0}>
                  <span class="shrink-0 text-badge tabular-nums text-ink-3">{row.files}</span>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}

/** 已完成给绿勾（不是点）——扫一眼就知道哪些落地了；其余用点区分「没开始」与「在跑」。 */
function StateGlyph(props: { state: ItemState }) {
  if (props.state === 'done') {
    return <Icon name="check" size={12} class="text-success" />
  }
  if (props.state === 'running') {
    return (
      <span
        class="size-[10px] animate-spin rounded-full border-[1.5px] border-line-strong border-t-ink-3"
        aria-hidden="true"
      />
    )
  }
  if (props.state === 'failed') {
    return <span class="size-[6px] rounded-full bg-danger" aria-hidden="true" />
  }
  return <span class="size-[6px] rounded-full bg-line-strong" aria-hidden="true" />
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
