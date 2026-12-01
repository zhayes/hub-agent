import { createMemo, For, Show } from 'solid-js'
import { useApp } from '../../app/store'
import { Icon } from '../../components/ui/Icon'
import type { ActivityAgent, ActivityRun, AgentActivityResponse } from '../../shared/api'
import { epochMinutes, WINDOW_MIN } from './stage/geometry'
import { Stage } from './stage/Stage'
import { createActivityStore } from './stage/use-activity'

/**
 * `/agents`：调度台（Agent 活动）。
 *
 * 一条会走的传送带 = 时间轴：任务按 `started_at` 落到带上、随时刻左移，
 * 同一 10 分钟格里的叠成一摞；上面一排 Agent 用吊索吊起自己此刻在提的那件。
 *
 * 数据只来自 `GET /api/v1/agents/activity`（runs × agents × threads 只读投影），
 * 页面上没有任何本地推断的状态：标题、状态、时长都能追回库里。
 *
 * 接口不可用时**不冒充「没有 Agent」**：Agent 一排退回全局 Agent 列表
 * （`GET /api/v1/agents`，设置页用的同一份），并明说活动数据读不到。
 */

export function AgentsPage() {
  const app = useApp()
  const activity = createActivityStore()

  /** 在场 Agent：优先用活动接口（每 5s 刷新），失败时退回全局列表。 */
  const roster = (): ActivityAgent[] => {
    const data = activity.data()
    if (data !== undefined) return data.agents
    return app.agents().map((agent) => ({
      id: agent.id,
      name: agent.name,
      status: agent.status,
    }))
  }

  const snapshot = createMemo<AgentActivityResponse | undefined>(() => {
    const data = activity.data()
    if (data !== undefined) return data.agents.length === 0 ? undefined : data
    const agents = roster()
    if (agents.length === 0) return undefined
    return { ok: true, asOf: '', agents, runs: [] }
  })

  const failed = (): boolean => activity.error() !== ''

  const runs = (): ActivityRun[] => activity.data()?.runs ?? []

  const liveRuns = createMemo(() =>
    runs().filter((run) => run.status === 'running' || run.status === 'starting'),
  )

  /** 窗口里有没有东西：没有时在带子上留一句解释，避免「空屏 = 坏了」。 */
  const recentRuns = createMemo(() => {
    const now = Date.now() / 60_000
    return runs().filter((run) => {
      const start = epochMinutes(run.startedAt)
      return Number.isFinite(start) && now - start <= WINDOW_MIN
    }).length
  })

  const announcements = createMemo(() =>
    roster().map((agent) => {
      const active = liveRuns().find((run) => run.agentId === agent.id)
      const label = active?.label?.trim()
      const title =
        label !== undefined && label !== '' ? label : (active?.threadTitle?.trim() ?? '')
      return {
        id: agent.id,
        name: agent.name,
        text: active === undefined ? app.t('statusIdle') : title,
      }
    }),
  )

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <header class="flex h-11 flex-none items-center gap-3 border-b border-line px-4">
        <h1 class="min-w-0 flex-1 truncate text-meta font-semibold text-ink">
          {app.t('agentStage')}
        </h1>
        <Show when={failed()}>
          <span class="shrink-0 text-badge text-ink-3" role="status" title={activity.error()}>
            {app.t('stageUnavailable')}
          </span>
          <button
            type="button"
            class="h-[26px] shrink-0 rounded-control px-2 text-badge font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => activity.refresh()}
          >
            {app.t('chatRetry')}
          </button>
        </Show>
        <a
          class="inline-flex h-[30px] shrink-0 items-center gap-1.5 rounded-control px-2 text-badge font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          href="/settings/agents"
        >
          <Icon name="plug" size={14} />
          {app.t('settingsAgents')}
        </a>
      </header>

      <div class="relative min-h-0 flex-1 p-4 max-[860px]:p-3">
        <Show
          when={snapshot()}
          fallback={
            <div class="flex h-full flex-col items-center justify-center gap-3 rounded-panel p-8 text-center">
              <p class="text-meta text-ink-2">
                {failed() ? app.t('stageUnavailable') : app.t('noAgents')}
              </p>
              <Show when={failed()}>
                <p class="max-w-[60ch] break-words text-badge text-ink-3">{activity.error()}</p>
              </Show>
              <Show
                when={failed()}
                fallback={
                  <a
                    class="inline-flex h-[30px] items-center gap-1.5 rounded-control px-2 text-badge font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    href="/settings/agents"
                  >
                    <Icon name="plug" size={14} />
                    {app.t('settingsAgents')}
                  </a>
                }
              >
                <button
                  type="button"
                  class="h-[30px] rounded-control px-3 text-badge font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  onClick={() => activity.refresh()}
                >
                  {app.t('chatRetry')}
                </button>
              </Show>
            </div>
          }
        >
          {(data) => (
            <>
              <Stage data={() => data()} nowLabel={(clock) => `${app.t('stageNow')} · ${clock}`} />

              <Show when={!failed() && recentRuns() === 0}>
                <p class="pointer-events-none absolute inset-x-0 top-[52%] text-center text-badge text-ink-3">
                  {app.t('stageEmptyRuns')}
                </p>
              </Show>

              {/* 传送带是图形，读屏走这份等价清单；空标题不拼多余的分隔符。 */}
              <ul class="sr-only">
                <For each={announcements()}>
                  {(entry) => (
                    <li>{entry.text === '' ? entry.name : `${entry.name}: ${entry.text}`}</li>
                  )}
                </For>
              </ul>
            </>
          )}
        </Show>
      </div>
    </div>
  )
}
