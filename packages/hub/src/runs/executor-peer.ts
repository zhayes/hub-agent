/**
 * 远端执行器：一次 run = 对端的一条 A2A Task。
 *
 * 三条边界（docs/REFACTOR-RUNS.md Step 6）：
 *   1. **连不上就不建 run**：对端离线/拒连时 `start` 直接抛 `agent_offline`（可重试），
 *      不留下一条「失败的 run」——没跑过就不算一次尝试；
 *   2. 连上后立即落 run（`executor_kind='peer'`），在后台轮询对账，终态不可回退；
 *   3. 对端 `input-required` 不算失败：本地 run 保持 running，只标 `needsHuman`。
 *
 * 传输层通过注入（`PeerTransport`），本文件不依赖 `a2a/*` 的具体实现，
 * 由组合根把 `a2a/client.ts` 适配进来。
 */

import { wireStateOf, wireToRunOutcome } from '../a2a/state'
import { ensurePeerAgent } from '../agent/registry'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import type { Db } from '../storage/db'
import {
  type ExecutorTarget,
  parseExecutorTarget,
  type RunExecutor,
  type StartRunInput,
  type StartRunResult,
  type WaitResult,
} from './executor'
import { createRun, finishRun, markRunRunning, recordRemoteState } from './ledger'
import { getRun } from './store'
import type { RunError, RunRecord, RunStatus } from './types'

/** SDK `Task` 的**最小**视图：只要状态、末尾消息与交付物。 */
export interface PeerTaskView {
  /** `TaskState` 数值或名字（`wireStateOf` 两种都认）。 */
  state: unknown
  /** 对端最后一条 agent 消息（终态时作为结果）。 */
  message?: string
  /** 交付物文本（按顺序拼接）。 */
  artifacts?: readonly string[]
}

export interface PeerSendInput {
  text: string
  /** 透传给对端的元信息（agent / cwd / 模型），不含凭据。 */
  metadata?: Readonly<Record<string, unknown>>
}

export interface PeerSendResult {
  taskId: string
  contextId: string
  /** 发送后的即时状态。 */
  state: unknown
}

/** 出站传输：`a2a/client.ts` 实现它。 */
export interface PeerTransport {
  send(peerId: string, input: PeerSendInput): Promise<PeerSendResult>
  get(peerId: string, taskId: string): Promise<PeerTaskView>
  cancel(peerId: string, taskId: string): Promise<void>
}

export interface PeerExecutorOptions {
  db: Db
  transport: PeerTransport
  /** 对账轮询间隔；默认 2s。 */
  pollIntervalMs?: number
  /** 单 run 墙钟上限；默认 60 min。 */
  runTimeoutMs?: number
  /** 对端在等人时通知一次（UI 通知/日志）。 */
  onNeedsHuman?: (info: { runId: string; peerId: string; remoteState: string }) => void
}

interface ActivePeerRun {
  runId: string
  threadId: string
  peerId: string
  taskId: string
  aborted: boolean
  needsHuman: boolean
  remoteState?: string
  lastText?: string
  completion: Promise<WaitResult>
}

const DEFAULT_POLL_MS = 2_000
const DEFAULT_TIMEOUT_MS = 60 * 60_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export class PeerRunExecutor implements RunExecutor {
  private readonly db: Db
  private readonly transport: PeerTransport
  private readonly pollIntervalMs: number
  private readonly runTimeoutMs: number
  private readonly onNeedsHuman: PeerExecutorOptions['onNeedsHuman']
  private readonly active = new Map<string, ActivePeerRun>()
  private readonly byThread = new Map<string, Set<string>>()

  constructor(options: PeerExecutorOptions) {
    this.db = options.db
    this.transport = options.transport
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS
    this.runTimeoutMs = options.runTimeoutMs ?? DEFAULT_TIMEOUT_MS
    this.onNeedsHuman = options.onNeedsHuman
  }

  isActive(runId: string): boolean {
    return this.active.has(runId)
  }

  async start(input: StartRunInput): Promise<StartRunResult> {
    const target = requirePeer(parseExecutorTarget(input.executor))
    const runId = input.runId ?? newId()
    const prompt = input.prompt

    let sent: PeerSendResult
    try {
      sent = await this.transport.send(target.peerId, {
        text: prompt,
        metadata: {
          agent: input.agent.name,
          cwd: input.cwd,
          permissionMode: input.permissionMode,
          ...(input.model === undefined
            ? {}
            : {
                model: {
                  provider: input.model.provider,
                  model: input.model.model,
                  ...(input.model.reasoningEffort === undefined
                    ? {}
                    : { effort: input.model.reasoningEffort }),
                },
              }),
        },
      })
    } catch (error) {
      /* 没跑过就不算一次尝试：不留 run，返回可重试的 agent_offline。 */
      throw new HubError('AGENT_HOST_FAILED', offlineMessage(error), {
        peerId: target.peerId,
        error: {
          code: 'agent_offline',
          message: offlineMessage(error),
          retryable: true,
          hint: '对端不可达；确认对端 daemon 在跑且地址/token 正确后重试',
        } satisfies RunError,
      })
    }

    const agent = ensurePeerAgent(this.db, target.peerId)
    const { run } = createRun(this.db, {
      id: runId,
      threadId: input.threadId,
      agentId: agent.id,
      executorKind: 'peer',
      peerId: target.peerId,
      remoteTaskId: sent.taskId,
      remoteContextId: sent.contextId,
      remoteState: wireStateOf(sent.state),
      remoteAgent: input.agent.name,
      cwd: input.cwd,
      permissionMode: input.permissionMode,
      idempotencyKey: input.idempotencyKey ?? `${input.threadId}:${runId}`,
      ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
      label: input.label,
      ...(input.planItem === undefined ? {} : { planItem: input.planItem }),
      ...(input.model === undefined ? {} : { model: input.model }),
    })
    markRunRunning(this.db, run.id)

    const active: ActivePeerRun = {
      runId: run.id,
      threadId: input.threadId,
      peerId: target.peerId,
      taskId: sent.taskId,
      aborted: false,
      needsHuman: false,
      remoteState: run.remoteState,
      completion: Promise.resolve({ runId: run.id, ok: false, status: 'running' as RunStatus }),
    }
    active.completion = this.monitor(active, run)
    this.track(active)

    return { runId: run.id, cwd: input.cwd }
  }

  private track(active: ActivePeerRun): void {
    this.active.set(active.runId, active)
    const set = this.byThread.get(active.threadId) ?? new Set<string>()
    set.add(active.runId)
    this.byThread.set(active.threadId, set)
    void active.completion.finally(() => {
      this.active.delete(active.runId)
      const runs = this.byThread.get(active.threadId)
      runs?.delete(active.runId)
      if (runs !== undefined && runs.size === 0) this.byThread.delete(active.threadId)
    })
  }

  /** 后台对账：轮询对端 → 写 remote_state → 终态时收敛本地 run。 */
  private async monitor(active: ActivePeerRun, run: RunRecord): Promise<WaitResult> {
    const startedAt = Date.now()
    while (true) {
      if (active.aborted) return fromRecord(safeGetRun(this.db, active.runId) ?? run)

      let view: PeerTaskView
      try {
        view = await this.transport.get(active.peerId, active.taskId)
      } catch (error) {
        if (Date.now() - startedAt >= this.runTimeoutMs) {
          return this.finish(active, run, 'failed', {
            code: 'agent_offline',
            message: offlineMessage(error),
            retryable: true,
            hint: '对端在任务执行中失联；确认对端后重派',
          })
        }
        await sleep(this.pollIntervalMs)
        continue
      }

      const state = wireStateOf(view.state)
      active.remoteState = state
      active.lastText = collectText(view)
      try {
        recordRemoteState(this.db, run.id, { remoteState: state })
      } catch {
        // 对账写入失败不该覆盖真实执行结果
      }

      const outcome = wireToRunOutcome(state)
      if (outcome.needsHuman) {
        if (!active.needsHuman) {
          active.needsHuman = true
          this.onNeedsHuman?.({ runId: run.id, peerId: active.peerId, remoteState: state })
        }
      } else {
        active.needsHuman = false
      }

      if (outcome.status !== null) {
        return this.finish(active, run, outcome.status, undefined)
      }
      if (Date.now() - startedAt >= this.runTimeoutMs) {
        return this.finish(active, run, 'failed', {
          code: 'timeout',
          message: `远端 run 超过 ${Math.round(this.runTimeoutMs / 60_000)} 分钟`,
          retryable: true,
          hint: '检查对端任务是否卡住；可取消后重派',
        })
      }
      await sleep(this.pollIntervalMs)
    }
  }

  private finish(
    active: ActivePeerRun,
    run: RunRecord,
    status: 'succeeded' | 'failed' | 'canceled',
    error: RunError | undefined,
  ): WaitResult {
    const resultText = active.lastText
    try {
      finishRun(this.db, {
        runId: run.id,
        status,
        ...(error === undefined ? {} : { error }),
        ...(resultText === undefined ? {} : { resultText }),
      })
    } catch {
      // 已终态（被取消/双收敛）：以库里为准
    }
    const stored = getRun(this.db, run.id) ?? run
    return {
      ...fromRecord(stored),
      ...(active.remoteState === undefined ? {} : { remoteState: active.remoteState }),
    }
  }

  async wait(runId: string, timeoutMs?: number): Promise<WaitResult> {
    const active = this.active.get(runId)
    if (active === undefined) {
      const run = getRun(this.db, runId)
      if (run === undefined) return { runId, ok: false, status: 'failed' }
      return fromRecord(run)
    }
    /* 对端在等人：立刻交还给 Pi，让它决定问谁；后台继续对账。 */
    if (active.needsHuman) {
      return {
        runId,
        ok: false,
        status: 'running',
        needsHuman: true,
        ...(active.remoteState === undefined ? {} : { remoteState: active.remoteState }),
      }
    }
    if (timeoutMs === undefined) return active.completion
    return Promise.race([
      active.completion,
      new Promise<WaitResult>((resolve) => {
        const timer = setTimeout(
          () =>
            resolve({
              runId,
              ok: false,
              status: 'running',
              timeout: true,
              ...(active.remoteState === undefined ? {} : { remoteState: active.remoteState }),
              ...(active.needsHuman ? { needsHuman: true } : {}),
            }),
          Math.max(0, timeoutMs),
        )
        timer.unref?.()
      }),
    ])
  }

  async cancel(runId: string, _reason?: string): Promise<boolean> {
    const active = this.active.get(runId)
    if (active === undefined) return false
    active.aborted = true
    await this.transport.cancel(active.peerId, active.taskId).catch(() => undefined)
    try {
      finishRun(this.db, { runId, status: 'canceled', stopReason: 'cancelled' })
    } catch {
      // 已终态：忽略
    }
    return true
  }

  async cancelThread(threadId: string): Promise<number> {
    const ids = [...(this.byThread.get(threadId) ?? [])]
    for (const id of ids) await this.cancel(id, 'thread cancelled')
    return ids.length
  }

  async setModel(): Promise<void> {
    throw new HubError('ACTION_REJECTED', '远端 run 不能中途换模型；请用新 run 指定模型', {})
  }

  async dispose(): Promise<void> {
    for (const active of this.active.values()) active.aborted = true
    this.active.clear()
    this.byThread.clear()
  }
}

function requirePeer(target: ExecutorTarget | { kind: 'invalid'; value: string }): {
  kind: 'peer'
  peerId: string
} {
  if (target.kind === 'peer') return target
  throw new HubError('CONFIG_INVALID', '远端执行器需要 executor=peer:<连接 id>', {})
}

function safeGetRun(db: Db, runId: string): RunRecord | undefined {
  try {
    return getRun(db, runId)
  } catch {
    /* daemon 已关闭 / 测试已收尾：没有库就不再查。 */
    return undefined
  }
}

function offlineMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  return `对端不可达：${detail}`
}

function collectText(view: PeerTaskView): string | undefined {
  const parts = [
    ...(view.message === undefined || view.message === '' ? [] : [view.message]),
    ...(view.artifacts ?? []),
  ]
  const text = parts.join('\n').trim()
  return text === '' ? undefined : text
}

function fromRecord(run: RunRecord): WaitResult {
  return {
    runId: run.id,
    ok: run.status === 'succeeded',
    status: run.status,
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    ...(run.resultText === undefined ? {} : { resultText: run.resultText }),
    ...(run.remoteState === undefined ? {} : { remoteState: run.remoteState }),
    ...(run.errorCode === undefined
      ? {}
      : {
          error: {
            code: run.errorCode,
            message: run.errorMessage ?? run.errorCode,
            retryable: run.errorRetryable ?? false,
          },
        }),
  }
}
