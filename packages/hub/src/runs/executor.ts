/**
 * 执行器契约：一次 run 由谁真正去跑（本地 ACP / 远端 peer）。
 *
 * 两层：
 *   - `RunExecutor` 是**接口**，工具只依赖它（不知道本地还是远端）；
 *   - `ExecutorRouter` 按 `agent_start.executor`（`'local'` / `'peer:<id>'`）分派，
 *     并在 `wait / cancel / set-model` 时按库里那条 run 的 `executor_kind` 找回原执行器。
 *
 * 依赖方向（docs/REFACTOR-RUNS.md §3.1）：`tools → runs → (agent, policy, storage)`；
 * `runs` 不得 import `tools / chat / jobs / a2a`，所以远端实现通过构造注入。
 */
import type { AcpExecutionEvent } from '../agent/acp/event'
import type { AgentRecord } from '../agent/registry'
import type { PermissionMode } from '../policy/permission-mode'
import { HubError } from '../shared/errors'
import type { Db } from '../storage/db'
import { getRun } from './store'
import type { RunError, RunModelSelection, RunStatus } from './types'

export interface StartRunInput {
  threadId: string
  /** 目标 agent（远端执行时是**对端**的 agent 名，本地库可能没有）。 */
  agent: AgentRecord
  prompt: string
  cwd: string
  permissionMode: PermissionMode
  jobId?: string
  /** 人类可读的任务标题（缺省由 prompt 首行推导）。 */
  label?: string
  /** 归属的任务清单项 id（`update_plan` 声明的）。 */
  planItem?: string
  model?: RunModelSelection
  /** 续跑：复用上一个 run 的 session；不支持时依次退回 load、新会话。 */
  sessionId?: string
  idempotencyKey?: string
  /** 预生成的 run id（工具层需要先建卡再启动）。 */
  runId?: string
  onEvent?: (event: AcpExecutionEvent) => void
  onStderr?: (line: string) => void
  /** `'local'`（缺省）或 `'peer:<connectionId>'`。 */
  executor?: string
}

/**
 * 本次 run 的会话接续方式。
 *
 *   - `resume`：接上旧会话，协议不重放历史（最省）；
 *   - `load`：接上旧会话，协议会把历史重放回来（ACP 要求），调用方只当上下文用；
 *   - `new`：全新会话（没给 sessionId，或旧会话已无法恢复）。
 */
export type RunRestore = 'resume' | 'load' | 'new'

export interface StartRunResult {
  runId: string
  sessionId?: string
  cwd: string
  branch?: string
  /** 本次接续方式；远端执行不填。 */
  restored?: RunRestore
}

export interface WaitResult {
  runId: string
  ok: boolean
  status: RunStatus
  stopReason?: string
  sessionId?: string
  resultText?: string
  error?: RunError
  /** `agent_wait` 超时：run 仍在跑。 */
  timeout?: boolean
  /** 远端 wire 状态（仅 peer run）；`input_required` 表示对端在等人。 */
  remoteState?: string
  /** 远端在等人工介入（Pi 应 `ask_user`）。 */
  needsHuman?: boolean
}

/** 执行器统一接口：本地与远端都实现它。 */
export interface RunExecutor {
  isActive(runId: string): boolean
  start(input: StartRunInput): Promise<StartRunResult>
  wait(runId: string, timeoutMs?: number): Promise<WaitResult>
  cancel(runId: string, reason?: string): Promise<boolean>
  cancelThread(threadId: string): Promise<number>
  setModel(runId: string, provider: string, model: string, reasoningEffort?: string): Promise<void>
  dispose(): Promise<void>
}

export interface ExecutorRouterOptions {
  db: Db
  local: RunExecutor
  /** 配置了出站 peer 才有；没有时 `executor:'peer:*'` 直接报错。 */
  peer?: RunExecutor
}

/** 解析 `executor` 参数：`local`（缺省）或 `peer:<id>`。 */
export type ExecutorTarget = { kind: 'local' } | { kind: 'peer'; peerId: string }

export function parseExecutorTarget(
  executor: string | undefined,
): ExecutorTarget | { kind: 'invalid'; value: string } {
  if (executor === undefined || executor === '' || executor === 'local') return { kind: 'local' }
  if (executor.startsWith('peer:')) {
    const peerId = executor.slice('peer:'.length).trim()
    if (peerId !== '') return { kind: 'peer', peerId }
  }
  return { kind: 'invalid', value: executor }
}

/**
 * 按 run 的归属分派。`wait / cancel / setModel` 必须看**库里那条 run**，
 * 否则会拿本地执行器去等一个远端 run（永远等不到）。
 */
export class ExecutorRouter implements RunExecutor {
  private readonly db: Db
  private readonly local: RunExecutor
  private readonly peer: RunExecutor | undefined

  constructor(options: ExecutorRouterOptions) {
    this.db = options.db
    this.local = options.local
    this.peer = options.peer
  }

  isActive(runId: string): boolean {
    return this.forRun(runId).isActive(runId)
  }

  async start(input: StartRunInput): Promise<StartRunResult> {
    return this.forTarget(input).start(input)
  }

  async wait(runId: string, timeoutMs?: number): Promise<WaitResult> {
    return this.forRun(runId).wait(runId, timeoutMs)
  }

  async cancel(runId: string, reason?: string): Promise<boolean> {
    return this.forRun(runId).cancel(runId, reason)
  }

  async cancelThread(threadId: string): Promise<number> {
    const local = await this.local.cancelThread(threadId)
    if (this.peer === undefined) return local
    const remote = await this.peer.cancelThread(threadId)
    return local + remote
  }

  async setModel(
    runId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ): Promise<void> {
    return this.forRun(runId).setModel(runId, provider, model, reasoningEffort)
  }

  async dispose(): Promise<void> {
    await this.local.dispose().catch(() => undefined)
    if (this.peer !== undefined) await this.peer.dispose().catch(() => undefined)
  }

  private forTarget(input: StartRunInput): RunExecutor {
    const target = parseExecutorTarget(input.executor)
    if (target.kind === 'invalid') {
      throw new HubError('CONFIG_INVALID', `未知的执行器：${target.value}`, {
        executor: target.value,
      })
    }
    if (target.kind === 'local') return this.local
    if (this.peer === undefined) {
      throw new HubError('CONFIG_INVALID', '没有配置任何远端 peer（先添加跨机连接）', {
        peerId: target.peerId,
      })
    }
    return this.peer
  }

  private forRun(runId: string): RunExecutor {
    if (this.peer === undefined) return this.local
    const run = getRun(this.db, runId)
    return run?.executorKind === 'peer' ? this.peer : this.local
  }
}
