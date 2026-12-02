/**
 * 批处理 tick：每 5s 领一批 job，每个 job 只跑**一轮** Pi 回合，然后释放。
 *
 * 为什么一轮：单 tick 无限长会让「暂停 / 预算 / 无进展」都来不及生效；
 * 一轮结束后把「还要继续」留给下一 tick，由 `runs` 摘要重建上下文。
 *
 * 并发：进程内 `inFlight` + DB `tick_owner` claim 双层保护——
 * 前者防同进程重入，后者防双 daemon 同时领同一个 job。
 */

import { createBrainFromEnv } from '../brain/create-brain'
import type { OrchestratorBrain } from '../brain/types'
import { runTurn } from '../chat/turn'
import type { ChatMessage } from '../chat/types'
import type { RunExecutor } from '../runs/executor'
import { LocalRunExecutor } from '../runs/executor-local'
import { countRunsByJob, listRunsByJob } from '../runs/store'
import type { SandboxProvider } from '../sandbox/types'
import { newId } from '../shared/id'
import { hubDir } from '../shared/paths'
import type { Db } from '../storage/db'
import {
  getChatThread,
  listChatMessages,
  nextTurnSeq,
  updateChatThread,
} from '../storage/queries/chat'
import type { JobNotifier } from './notify'
import {
  completionGate,
  detectNoProgress,
  evaluateBudget,
  listJobRunSummaries,
  renderRunSummary,
} from './policy'
import { activeJobs, claimJob, getJob, latestJobOfThread, releaseJob, updateJob } from './store'
import type { JobRecord } from './types'

const DEFAULT_INTERVAL_MS = 5_000
const DEFAULT_MAX_PARALLEL = 5
const HISTORY_MESSAGES = 40
const HISTORY_CHARS = 6_000

const BATCH_SYSTEM_EXTRA = [
  '## 批处理模式',
  '你正在为一个**后台 job** 工作，用户不在旁边。每一轮只推进一段时间：',
  '- 任务清单已在用户确认计划时申报；如发现拆得不对，用 update_plan 修订整份清单；',
  '- 每次 agent_start 都用 planItem 指向清单里的那一项，用户靠它看进度；',
  '- 需要动手就用 agent_start 派活，agent_wait 等结果；',
  '- 如果所有工作都完成，直接用自然语言给出最终总结，**不要调用任何工具**（不调用即视为本 job 完成）；',
  '- 不要使用 ask_user（后台无人值守）；遇到必须人工介入的情况直接停下。',
].join('\n')

export interface JobsRunnerOptions {
  db: Db
  provider: SandboxProvider
  clientVersion: string
  home?: string
  brain?: OrchestratorBrain
  executor?: RunExecutor
  notifier?: JobNotifier
  intervalMs?: number
  maxParallel?: number
  owner?: string
  now?: () => number
  /** 这条会话是不是正在跑交互回合（同一会话不能两个 Pi 回合）。 */
  isThreadBusy?: (threadId: string) => boolean
  /** 可用的远端连接（agent_list 展示）。 */
  peers?: () => Array<{ id: string; displayName: string; enabled: boolean }>
}

export class JobsRunner {
  private readonly db: Db
  private readonly deps: Parameters<typeof runTurn>[0]
  private readonly notifier: JobNotifier | undefined
  private readonly intervalMs: number
  private readonly maxParallel: number
  private readonly owner: string
  private readonly now: () => number
  private readonly isThreadBusy: (threadId: string) => boolean
  private readonly inFlight = new Map<string, Promise<void>>()
  /** 在跑的 tick 回合：用户取消时用来中止 runTurn（与交互回合同一套 signal）。 */
  private readonly cancels = new Map<string, AbortController>()
  private timer: ReturnType<typeof setInterval> | undefined
  private stopped = false

  constructor(options: JobsRunnerOptions) {
    this.db = options.db
    const executor =
      options.executor ??
      new LocalRunExecutor({
        db: options.db,
        provider: options.provider,
        clientVersion: options.clientVersion,
      })
    this.deps = {
      db: options.db,
      provider: options.provider,
      executor,
      brain: options.brain ?? createBrainFromEnv(),
      clientVersion: options.clientVersion,
      home: options.home ?? hubDir(),
      ...(options.peers === undefined ? {} : { peers: options.peers }),
    }
    this.notifier = options.notifier
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    this.maxParallel = options.maxParallel ?? DEFAULT_MAX_PARALLEL
    this.owner = options.owner ?? `runner-${newId()}`
    this.now = options.now ?? (() => Date.now())
    this.isThreadBusy = options.isThreadBusy ?? (() => false)
  }

  /** 启动周期 tick（立即先跑一轮）。 */
  start(): void {
    if (this.timer !== undefined) return
    this.stopped = false
    void this.tickOnce()
    this.timer = setInterval(() => {
      void this.tickOnce()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await this.waitIdle()
    await this.deps.executor.dispose().catch(() => undefined)
  }

  /** 等到当前所有在跑回合结束（测试/关闭用）。 */
  async waitIdle(): Promise<void> {
    await Promise.all([...this.inFlight.values()].map((promise) => promise.catch(() => undefined)))
  }

  /** 只跑一轮调度（测试直接调用）。 */
  async tickOnce(): Promise<void> {
    if (this.stopped) return
    const jobs = activeJobs(this.db)
    for (const job of jobs) {
      if (this.stopped) return
      if (this.inFlight.has(job.id)) continue
      if (this.inFlight.size >= this.maxParallel) return
      /* 交互回合还在跑：让路，下一 tick 再来（一条会话不能两个 Pi 回合）。 */
      if (this.isThreadBusy(job.threadId)) continue
      const now = new Date(this.now()).toISOString()
      if (!claimJob(this.db, job.id, this.owner, now, this.intervalMs * 3)) continue
      const promise = this.runJob(job).finally(() => {
        this.inFlight.delete(job.id)
        releaseJob(this.db, job.id, this.owner, new Date(this.now()).toISOString())
      })
      this.inFlight.set(job.id, promise)
    }
  }

  /** 用户取消某个会话：中止在跑的 tick 回合，并把 job / 会话收敛到非 active。 */
  cancelThread(threadId: string): boolean {
    const job = latestJobOfThread(this.db, threadId)
    if (job === undefined) return false
    const active = job.status === 'queued' || job.status === 'running' || this.cancels.has(job.id)
    if (!active) return false

    this.cancels.get(job.id)?.abort()
    const updated = updateJob(this.db, job.id, {
      status: 'canceled',
      blockedReason: null,
      endedAt: new Date(this.now()).toISOString(),
    })
    updateChatThread(this.db, threadId, { status: 'completed' })
    if (updated !== undefined) this.emit(updated)
    return true
  }

  private async runJob(job: JobRecord): Promise<void> {
    const now = new Date(this.now()).toISOString()
    const thread = getChatThread(this.db, job.threadId)
    if (thread === undefined) {
      this.block(job, 'needs_human', '会话不存在')
      return
    }
    if (thread.worktree === undefined || thread.worktree === '') {
      this.block(job, 'needs_human', '会话没有工作区')
      return
    }

    const before = evaluateBudget(this.db, job, this.now())
    if (before.exhausted) {
      this.block(job, 'budget_exhausted', before.reason === 'max_runs' ? 'run 数用尽' : '墙钟用尽')
      return
    }

    const firstTick = countRunsByJob(this.db, job.id) === 0
    updateJob(this.db, job.id, {
      status: 'running',
      ...(job.startedAt === undefined ? { startedAt: now } : {}),
    })
    updateChatThread(this.db, thread.id, { status: 'active' })

    const conversation = conversationOf(
      listChatMessages(this.db, thread.id, { limit: HISTORY_MESSAGES }),
    )
    const summaries = listJobRunSummaries(this.db, job.id)
    const message = firstTick
      ? job.prompt
      : [
          '继续推进这个后台任务。',
          '',
          '已完成 runs：',
          renderRunSummary(summaries),
          '',
          '还有未完成的事就继续 agent_start；都完成就直接给出最终总结，不要调用工具。',
        ].join('\n')

    const controller = new AbortController()
    this.cancels.set(job.id, controller)
    try {
      const outcome = await runTurn(this.deps, {
        thread,
        message,
        conversation,
        turnSeq: nextTurnSeq(this.db, thread.id),
        jobId: job.id,
        batch: true,
        signal: controller.signal,
        budget: {
          maxRuns: job.budget.maxRuns,
          maxWallClockSec: job.budget.maxWallClockSec,
          startedAt: job.startedAt ?? now,
          currentRuns: before.runCount,
        },
        systemExtra: BATCH_SYSTEM_EXTRA,
      })

      /* 外部取消可能发生在回合中途：不要再用旧状态写回 completion/job。 */
      if (getJob(this.db, job.id)?.status === 'canceled') return
      this.evaluateCompletion(job, outcome, before.runCount)
    } finally {
      this.cancels.delete(job.id)
    }
  }

  private evaluateCompletion(
    job: JobRecord,
    outcome: { ok: boolean; needsHuman: boolean },
    runsBefore: number,
  ): void {
    if (outcome.needsHuman) {
      this.block(job, 'needs_human', '需要人工介入')
      return
    }

    const after = evaluateBudget(this.db, job, this.now())
    if (after.exhausted) {
      this.block(job, 'budget_exhausted', after.reason === 'max_runs' ? 'run 数用尽' : '墙钟用尽')
      return
    }
    if (detectNoProgress(this.db, job.id)) {
      this.block(job, 'no_progress', '连续多次 run 无改动且错误相同')
      return
    }

    const activeRuns = listRunsByJob(this.db, job.id).filter(
      (run) => run.status === 'starting' || run.status === 'running',
    )
    if (activeRuns.length > 0) return

    const newRuns = after.runCount - runsBefore
    if (newRuns > 0) return /* 本轮刚派活，下一 tick 收尾/验收 */

    if (after.runCount === 0) {
      /* 一次都没派活：Pi 直接给结论，视为完成（没有可验收的改动）。 */
      if (outcome.ok) this.finish(job)
      else this.block(job, 'failed', '回合失败且没有产出 run')
      return
    }

    const gate = completionGate(this.db, job)
    if (gate.ok) {
      this.finish(job)
      return
    }
    if (gate.reason === 'verify_failed') {
      this.block(job, 'verify_failed', '最近 run 的验收未通过')
      return
    }
    if (gate.reason === 'not_succeeded') {
      this.block(job, 'failed', '最近 run 未成功')
      return
    }
    this.block(job, 'needs_human', '没有可用的执行结果')
  }

  private finish(job: JobRecord): void {
    const updated = updateJob(this.db, job.id, {
      status: 'done',
      blockedReason: null,
      endedAt: new Date(this.now()).toISOString(),
    })
    updateChatThread(this.db, job.threadId, { status: 'completed' })
    if (updated !== undefined) this.emit(updated)
  }

  private block(job: JobRecord, reason: string, detail: string): void {
    const updated = updateJob(this.db, job.id, {
      status: 'blocked',
      blockedReason: `${reason}: ${detail}`,
      endedAt: new Date(this.now()).toISOString(),
    })
    /* 会话不再由这个 job 推动：不能把 thread 留在 active（否则刷新后一直 loading）。 */
    updateChatThread(this.db, job.threadId, { status: 'completed' })
    if (updated !== undefined) this.emit(updated)
  }

  private emit(job: JobRecord): void {
    this.notifier?.emit(job)
    /* 让 getJob 读到最新（block/finish 后立即通知） */
    void getJob(this.db, job.id)
  }
}

function conversationOf(
  messages: readonly ChatMessage[],
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const turns: Array<{ role: 'user' | 'assistant'; content: string }> = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.kind !== 'text') continue
    const content = message.content.trim()
    if (content === '') continue
    turns.push({ role: message.role, content: content.slice(0, 4_000) })
  }
  const windowed = turns.slice(-24)
  while (
    windowed.length > 0 &&
    windowed.reduce((total, turn) => total + turn.content.length, 0) > HISTORY_CHARS
  ) {
    windowed.shift()
  }
  return windowed
}
