import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { fieldControl } from '../../components/ui/Field'
import { Icon } from '../../components/ui/Icon'
import { StatusBadge } from '../../components/ui/StatusBadge'
import { Textarea } from '../../components/ui/Textarea'
import { toast } from '../../components/ui/Toaster'
import { chatApi, type JobRow, jobsApi, type RunRow } from '../../shared/api'
import { shortenId } from '../../shared/format'
import type { Translator } from '../../shared/i18n'

/**
 * 后台任务页：一个 job = 一段自然语言 + 预算，由 daemon 的 tick 推进。
 *
 * 这里只做「看 + 干预」：暂停/继续/取消/加预算，以及在需要人时提醒。
 */
export function JobsView() {
  const app = useApp()
  const [prompt, setPrompt] = createSignal('')
  const [worktree, setWorktree] = createSignal('')
  const [maxRuns, setMaxRuns] = createSignal(30)
  const [creating, setCreating] = createSignal(false)
  const [error, setError] = createSignal('')
  const [openRuns, setOpenRuns] = createSignal<ReadonlySet<string>>(new Set())
  const [runs, setRuns] = createSignal<Record<string, RunRow[]>>({})
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())

  onSettled(() => {
    void app.refreshJobs()
  })

  const jobs = createMemo(() =>
    [...app.jobs()].sort((a, b) => {
      const rank = (job: JobRow): number =>
        job.status === 'blocked' ? 0 : job.status === 'running' || job.status === 'queued' ? 1 : 2
      return rank(a) - rank(b) || b.createdAt.localeCompare(a.createdAt)
    }),
  )

  const pick = async (): Promise<void> => {
    try {
      const result = await chatApi.pickDirectory()
      if (result.cancelled !== true && result.path !== undefined) setWorktree(result.path)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const create = async (): Promise<void> => {
    const value = prompt().trim()
    if (value === '' || worktree() === '' || creating()) return
    try {
      setCreating(true)
      setError('')
      await jobsApi.create({
        prompt: value,
        worktree: worktree(),
        budget: { maxRuns: maxRuns() },
      })
      setPrompt('')
      toast(app.t('jobQueued'))
      await app.refreshJobs()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCreating(false)
    }
  }

  const mark = (id: string, busy: boolean): void => {
    setPending((previous) => {
      const next = new Set(previous)
      if (busy) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const act = async (
    job: JobRow,
    action: 'pause' | 'resume' | 'cancel' | 'budget',
  ): Promise<void> => {
    if (pending().has(job.id)) return
    try {
      mark(job.id, true)
      if (action === 'pause') await jobsApi.pause(job.id)
      else if (action === 'resume') await jobsApi.resume(job.id)
      else if (action === 'cancel') await jobsApi.cancel(job.id)
      else await jobsApi.budget(job.id, { maxRuns: 10 })
      await app.refreshJobs()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      mark(job.id, false)
    }
  }

  const toggleRuns = async (job: JobRow): Promise<void> => {
    const open = openRuns().has(job.id)
    setOpenRuns((previous) => {
      const next = new Set(previous)
      if (open) next.delete(job.id)
      else next.add(job.id)
      return next
    })
    if (open || runs()[job.id] !== undefined) return
    try {
      const result = await jobsApi.runs(job.id)
      setRuns((previous) => ({ ...previous, [job.id]: result.runs }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <section class="flex min-h-0 flex-1 flex-col bg-surface">
      <header class="flex h-12 flex-none items-center gap-2 px-4">
        <span class="text-meta font-semibold text-ink">{app.t('jobsTitle')}</span>
        <Show when={app.jobBadge() > 0}>
          <StatusBadge status="blocked" label={`${app.jobBadge()} ${app.t('jobNeedsYou')}`} />
        </Show>
        <span class="flex-1" />
        <Button
          variant="ghost"
          size="sm"
          aria-label={app.t('refresh')}
          onClick={() => void app.refreshJobs()}
        >
          <Icon name="refresh" size={13} />
        </Button>
      </header>

      <Show when={error() !== ''}>
        <div
          class="mx-4 mb-2 rounded-panel bg-danger-soft px-3 py-2 text-meta text-danger"
          role="alert"
        >
          {error()}
        </div>
      </Show>

      <div class="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
        <div class="mx-auto w-full max-w-[820px] py-2">
          <div class="mb-4 rounded-panel border border-line bg-surface p-3">
            <p class="mb-2 text-meta font-semibold text-ink">{app.t('jobNew')}</p>
            <Textarea
              value={prompt()}
              onInput={setPrompt}
              rows={2}
              placeholder={app.t('jobPromptPlaceholder')}
              aria-label={app.t('jobPrompt')}
            />
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => void pick()}>
                <Icon name="folderOpen" size={13} />
                {worktree() === '' ? app.t('chatPickWorkspace') : worktree()}
              </Button>
              <label class="flex items-center gap-1 text-badge text-ink-3">
                {app.t('jobBudget')}
                <input
                  type="number"
                  min="1"
                  class={`${fieldControl} h-7 w-20`}
                  value={maxRuns()}
                  onInput={(event) =>
                    setMaxRuns(Math.max(1, Number.parseInt(event.currentTarget.value, 10) || 1))
                  }
                />
              </label>
              <span class="flex-1" />
              <Button
                variant="primary"
                size="sm"
                disabled={creating() || prompt().trim() === '' || worktree() === ''}
                onClick={() => void create()}
              >
                {app.t('jobCreate')}
              </Button>
            </div>
          </div>

          <Show
            when={jobs().length > 0}
            fallback={<p class="py-10 text-center text-meta text-ink-3">{app.t('jobEmpty')}</p>}
          >
            <div class="flex flex-col gap-2">
              <For each={jobs()}>
                {(job) => (
                  <JobCard
                    job={job}
                    busy={pending().has(job.id)}
                    open={openRuns().has(job.id)}
                    runs={runs()[job.id]}
                    t={app.t}
                    onAction={(action) => void act(job, action)}
                    onToggleRuns={() => void toggleRuns(job)}
                  />
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
    </section>
  )
}

function JobCard(props: {
  job: JobRow
  busy: boolean
  open: boolean
  runs: RunRow[] | undefined
  t: Translator
  onAction: (action: 'pause' | 'resume' | 'cancel' | 'budget') => void
  onToggleRuns: () => void
}) {
  const job = (): JobRow => props.job
  const canPause = (): boolean => job().status === 'queued' || job().status === 'running'
  const canResume = (): boolean => job().status === 'paused' || job().status === 'blocked'
  const canCancel = (): boolean =>
    job().status === 'queued' ||
    job().status === 'running' ||
    job().status === 'paused' ||
    job().status === 'blocked'

  return (
    <div class="rounded-panel border border-line bg-surface p-3">
      <div class="flex items-center gap-2">
        <StatusBadge status={job().status} label={job().status} />
        <span class="min-w-0 flex-1 truncate text-meta text-ink" title={job().prompt}>
          {job().prompt}
        </span>
        <span class="shrink-0 font-mono text-badge text-ink-3">{shortenId(job().id)}</span>
      </div>
      <Show when={job().blockedReason !== undefined}>
        <p class="mt-1 text-badge text-danger">
          {props.t('jobBlockedReason', { reason: job().blockedReason ?? '' })}
        </p>
      </Show>
      <p class="mt-1 text-badge text-ink-3">
        {Math.round(job().budget.maxWallClockSec / 60)}min · maxRuns {job().budget.maxRuns}
      </p>
      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <Show when={canPause()}>
          <Button
            variant="ghost"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onAction('pause')}
          >
            {props.t('jobPause')}
          </Button>
        </Show>
        <Show when={canResume()}>
          <Button
            variant="secondary"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onAction('resume')}
          >
            {props.t('jobResume')}
          </Button>
        </Show>
        <Button
          variant="ghost"
          size="sm"
          disabled={props.busy}
          onClick={() => props.onAction('budget')}
        >
          {props.t('jobAddRuns', { count: 10 })}
        </Button>
        <Show when={canCancel()}>
          <Button
            variant="danger-ghost"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onAction('cancel')}
          >
            {props.t('jobCancel')}
          </Button>
        </Show>
        <span class="flex-1" />
        <Button variant="ghost" size="sm" onClick={() => props.onToggleRuns()}>
          <Icon name={props.open ? 'chevronDown' : 'chevronRight'} size={12} />
          {props.t('jobRuns')}
        </Button>
      </div>
      <Show when={props.open}>
        <div class="mt-2 flex flex-col gap-1.5 border-t border-line pt-2">
          <Show
            when={(props.runs ?? []).length > 0}
            fallback={<p class="text-badge text-ink-3">{props.t('jobNoRuns')}</p>}
          >
            <For each={props.runs ?? []}>
              {(run) => (
                <div class="flex items-center gap-2 text-badge">
                  <span class="w-8 shrink-0 font-mono text-ink-3">#{run.stepSeq}</span>
                  <StatusBadge status={run.status} label={run.status} />
                  <span
                    class="min-w-0 flex-1 truncate text-ink-2"
                    title={run.errorMessage ?? run.resultText ?? ''}
                  >
                    {run.errorCode ?? run.resultText?.slice(0, 120) ?? ''}
                  </span>
                  <span class="shrink-0 font-mono text-ink-3">{shortenId(run.agentId)}</span>
                </div>
              )}
            </For>
          </Show>
        </div>
      </Show>
    </div>
  )
}
