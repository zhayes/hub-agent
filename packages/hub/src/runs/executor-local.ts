/**
 * RunExecutor：把一次 ACP 执行落成一条不可改写的 `run`。
 *
 * 分工：
 *   - `runs/ledger` 只负责事实（create → starting → running → 终态）；
 *   - 这里管理进程、会话、prompt 生命周期与 transcript；
 *   - 谁调用（Pi 工具 / 批处理）不在这里判断——`start()` 立即返回句柄，
 *     prompt 在后台跑，完成由 `wait()` 或事件流交付。
 *
 * 失败一律翻译成 `RunError`（见 `agent/errors.ts`），不抛裸异常给工具层。
 */
import { join } from 'node:path'
import { AcpClient } from '../agent/acp/client'
import { collectGitEvidence, type GitEvidence, readGitHead } from '../agent/acp/git-evidence'
import { classifyAgentError, classifyAgentSelfReport } from '../agent/errors'
import { AgentHost } from '../agent/host/agent-host'
import { agentNetworkOverrides } from '../agent/host/network-env'
import type { AgentProcess } from '../agent/host/types'
import type { PermissionMode } from '../policy/permission-mode'
import { decidePermission, toPermissionResponse } from '../policy/tool-permission'
import type { SandboxNetworkMode, SandboxProvider } from '../sandbox/types'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import { hubDir } from '../shared/paths'
import type { Db } from '../storage/db'
import type { RunExecutor, RunRestore, StartRunInput, StartRunResult, WaitResult } from './executor'
import {
  type CreateRunInput,
  createRun,
  finishRun,
  markRunRunning,
  recordRunEvidence,
} from './ledger'
import { slimTranscriptEvent } from './slim-event'
import { getRun } from './store'
import { appendTranscript } from './transcript'
import { isTerminalRunStatus, type RunError, type RunRecord, type RunStatus } from './types'

/** Agent stdout 上限：ACP 是整段 JSON-RPC 流，留给工具输出/diff。 */
const MAX_STDOUT_BYTES = 32 * 1024 * 1024
const MAX_STDERR_BYTES = 8 * 1024 * 1024
/** 单 run 墙钟硬上限（计划：60 min）。 */
const RUN_TIMEOUT_MS = 60 * 60_000
/** 取消后给 Agent 的收尾宽限。 */
const CANCEL_GRACE_MS = 5_000
/** 结果文本保留上限。 */
const MAX_RESULT_CHARS = 16_000

export interface ExecutorOptions {
  db: Db
  provider: SandboxProvider
  clientVersion: string
  /** transcript 根目录；缺省 `<hubDir>/transcripts`。 */
  transcriptDir?: string
}

interface ActiveRun {
  runId: string
  threadId: string
  agentName: string
  host: AgentHost
  process: AgentProcess
  client: AcpClient
  permissionMode: PermissionMode
  aborted: boolean
  cancelTimer?: ReturnType<typeof setTimeout>
  completion: Promise<WaitResult>
}

/** 任务标题：派活 prompt 的第一行（去掉空行与 markdown 前缀），封顶 120 字。 */
function firstLineOf(prompt: string): string | undefined {
  for (const raw of prompt.split('\n')) {
    const line = raw.replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|>\s+)/, '').trim()
    if (line !== '') return line.slice(0, 120)
  }
  return undefined
}

function renderPrompt(objective: string, cwd: string, permissionMode: PermissionMode): string {
  const constraints = [
    `只在本工作区（${cwd}）内操作，不要读写其他目录。`,
    '不要读取凭据目录，不要访问白名单之外的网络。',
    '串行执行：一次只跑一个命令/一个工具调用；不要并行派出子 agent。',
    ...(permissionMode === 'read-only'
      ? ['本次为只读任务：不要修改文件，也不要执行改变状态的命令。']
      : []),
  ]
  return [
    '## 目标',
    objective.trim(),
    '',
    '## 约束',
    ...constraints.map((line) => `- ${line}`),
    '',
    '## 收尾',
    '- 完成后说明改了什么；最终判定由 HubAgent 的验收检查给出，不要自称「已通过」。',
  ].join('\n')
}

/**
 * 按能力从强到弱接续会话：resume（不重放）→ load（重放历史）→ new。
 *
 * load 的重放事件由调用方通过 `setReplaying` 在 `await` 期间吞掉：协议规定
 * 历史全部推完才响应，所以「await 期间」就是精确的重放窗口。
 */
async function restoreSession(
  client: AcpClient,
  input: StartRunInput,
  transcriptRef: string,
  setReplaying: (value: boolean) => void,
): Promise<RunRestore> {
  if (input.sessionId === undefined) {
    await client.newSession(input.cwd)
    return 'new'
  }

  if (client.supportsSessionResume()) {
    try {
      await client.resumeSession(input.sessionId, input.cwd)
      return 'resume'
    } catch (error) {
      appendTranscript(transcriptRef, 'session.resume_failed', {
        sessionId: input.sessionId,
        error: String(error),
      })
    }
  }

  if (client.supportsSessionLoad()) {
    setReplaying(true)
    try {
      await client.loadSession(input.sessionId, input.cwd)
      return 'load'
    } catch (error) {
      appendTranscript(transcriptRef, 'session.load_failed', {
        sessionId: input.sessionId,
        error: String(error),
      })
    } finally {
      setReplaying(false)
    }
  }

  await client.newSession(input.cwd)
  return 'new'
}

export class LocalRunExecutor implements RunExecutor {
  private readonly db: Db
  private readonly provider: SandboxProvider
  private readonly clientVersion: string
  private readonly transcriptDir: string
  private readonly active = new Map<string, ActiveRun>()
  private readonly byThread = new Map<string, Set<string>>()

  constructor(options: ExecutorOptions) {
    this.db = options.db
    this.provider = options.provider
    this.clientVersion = options.clientVersion
    this.transcriptDir = options.transcriptDir ?? join(hubDir(), 'transcripts')
  }

  isActive(runId: string): boolean {
    return this.active.has(runId)
  }

  /**
   * 启动一次 run：spawn → initialize → session/new（或 resume）→ 后台 prompt。
   * 同步失败（spawn/握手）会把 run 收敛为 failed 并抛出结构化错误。
   */
  async start(input: StartRunInput): Promise<StartRunResult> {
    const runId = input.runId ?? newId()
    const now = new Date().toISOString()
    const transcriptRef = join(this.transcriptDir, `${runId}.jsonl`)
    /* 没显式指定就用该 Agent 的默认模型；两者都没有时保持 Agent 自己的默认。 */
    const model = input.model ?? input.agent.defaultModel
    const gitHost = new AgentHost({ provider: this.provider })
    const baseRef = await readGitHead(gitHost, input.cwd).catch(() => undefined)
    await gitHost.dispose().catch(() => undefined)

    const createInput: CreateRunInput = {
      id: runId,
      threadId: input.threadId,
      agentId: input.agent.id,
      cwd: input.cwd,
      permissionMode: input.permissionMode,
      idempotencyKey: input.idempotencyKey ?? `${input.threadId}:${runId}`,
      transcriptRef,
      ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
      label: input.label ?? firstLineOf(input.prompt),
      ...(input.planItem === undefined ? {} : { planItem: input.planItem }),
      ...(model === undefined ? {} : { model }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(baseRef === undefined ? {} : { baseRef }),
      now,
    }
    const { run } = createRun(this.db, createInput)

    const host = new AgentHost({ provider: this.provider })
    let process: AgentProcess | undefined
    let client: AcpClient | undefined
    const stderrTail: string[] = []
    try {
      process = await host.spawn(`acp-${runId}`, {
        worktree: input.cwd,
        command: input.agent.command,
        maxStdoutBytes: MAX_STDOUT_BYTES,
        maxStderrBytes: MAX_STDERR_BYTES,
        outputRetention: 'bounded',
        sandbox: {
          allowedWrite: [...new Set([...(input.agent.allowedWrite ?? []), input.cwd])],
          networkMode: input.agent.networkMode as SandboxNetworkMode,
          ...(input.agent.allowedDomains.length === 0
            ? {}
            : { allowedDomains: input.agent.allowedDomains }),
          /* 代理/根证书显式下发：不依赖启动那一刻的进程环境。 */
          env: agentNetworkOverrides(hubDir()),
        },
      })

      const resultTextRef = { value: '', chars: 0 }
      /* `session/load` 会把历史重放回来；这段时间里的事件只当上下文，不进 UI/结果。 */
      let replaying = false
      client = new AcpClient({
        process,
        version: this.clientVersion,
        promptTimeoutMs: RUN_TIMEOUT_MS,
        onPermissionRequest: (request) => {
          const { allow } = decidePermission(input.permissionMode, request.toolCall)
          return toPermissionResponse(request, allow)
        },
        onStderr: (line) => {
          if (line.trim() === '') return
          stderrTail.push(line)
          if (stderrTail.length > 20) stderrTail.shift()
          appendTranscript(transcriptRef, 'acp.stderr', { line })
          input.onStderr?.(line)
        },
        onEvent: (event) => {
          if (replaying) return
          if (event.kind === 'message.delta' && event.role === 'agent') {
            resultTextRef.chars += event.text.length
            if (resultTextRef.value.length < MAX_RESULT_CHARS) {
              resultTextRef.value = `${resultTextRef.value}${event.text}`.slice(0, MAX_RESULT_CHARS)
            }
          }
          appendTranscript(transcriptRef, 'acp.event', { event: slimTranscriptEvent(event) })
          input.onEvent?.(event)
        },
      })

      await client.start()

      const restored = await restoreSession(client, input, transcriptRef, (value) => {
        replaying = value
      })

      if (model !== undefined) {
        await client.setModel(model.provider, model.model, model.reasoningEffort)
      }
      this.db
        .prepare(
          'UPDATE runs SET session_id = ?, model_provider = COALESCE(?, model_provider), model_id = COALESCE(?, model_id), reasoning_effort = COALESCE(?, reasoning_effort) WHERE id = ?',
        )
        .run(
          client.state.sessionId ?? null,
          model?.provider ?? null,
          model?.model ?? null,
          model?.reasoningEffort ?? null,
          run.id,
        )
      markRunRunning(this.db, run.id)
      appendTranscript(transcriptRef, 'run.started', {
        runId: run.id,
        agent: { id: input.agent.id, name: input.agent.name },
        sessionId: client.state.sessionId ?? null,
        cwd: input.cwd,
        model: model ?? null,
        restored,
      })

      const active: ActiveRun = {
        runId: run.id,
        threadId: input.threadId,
        agentName: input.agent.name,
        host,
        process,
        client,
        permissionMode: input.permissionMode,
        aborted: false,
        completion: Promise.resolve({ runId: run.id, ok: false, status: 'running' as RunStatus }),
      }
      active.completion = this.execute(active, {
        prompt: renderPrompt(input.prompt, input.cwd, input.permissionMode),
        baseRef,
        transcriptRef,
        stderrTail,
        resultTextRef,
      })
      this.track(active)

      return {
        runId: run.id,
        ...(client.state.sessionId === undefined ? {} : { sessionId: client.state.sessionId }),
        cwd: input.cwd,
        restored,
      }
    } catch (error) {
      const classified = classifyStartError(error, {
        stderrTail,
        provider: input.model?.provider,
        model: input.model?.model,
      })
      this.safeFinish(run, 'failed', classified)
      appendTranscript(transcriptRef, 'run.failed', { runId: run.id, error: classified })
      await client?.dispose().catch(() => undefined)
      await host.dispose().catch(() => undefined)
      throw new HubError('AGENT_HOST_FAILED', classified.message, {
        runId: run.id,
        error: classified,
      })
    }
  }

  private track(active: ActiveRun): void {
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

  private async execute(
    active: ActiveRun,
    ctx: {
      prompt: string
      baseRef: string | undefined
      transcriptRef: string
      stderrTail: string[]
      resultTextRef: { value: string; chars: number }
    },
  ): Promise<WaitResult> {
    const run = getRun(this.db, active.runId)
    if (run === undefined) {
      return { runId: active.runId, ok: false, status: 'failed' }
    }
    let evidence: GitEvidence = {}
    try {
      const response = await active.client.prompt(ctx.prompt)
      evidence = await collectGitEvidence(active.host, run.cwd, ctx.baseRef, {
        networkMode: 'agent-managed',
      }).catch((): GitEvidence => ({}))

      if (active.aborted) {
        const finished = this.safeFinish(run, 'canceled', undefined, undefined)
        appendTranscript(ctx.transcriptRef, 'run.finished', {
          runId: run.id,
          status: 'canceled',
          evidence,
        })
        return {
          runId: run.id,
          ok: false,
          status: 'canceled',
          stopReason: 'cancelled',
          ...(finished.sessionId === undefined ? {} : { sessionId: finished.sessionId }),
        }
      }

      const resultText = finalizeResult(ctx.resultTextRef)
      /*
       * Agent 把「连不上 / 没权限 / 模型不可用」当正文交回来时，`end_turn` 不是成功。
       * 降级为 failed 并保留原文，否则用户看到的是「跑完了却没结果」。
       * 判定宁漏不误，见 `classifyAgentSelfReport`。
       */
      const selfReported =
        resultText === undefined ? undefined : classifyAgentSelfReport(resultText)
      if (selfReported !== undefined) {
        const finished = this.safeFinish(run, 'failed', selfReported, {
          resultText,
          stopReason: response.stopReason,
        })
        appendTranscript(ctx.transcriptRef, 'run.finished', {
          runId: run.id,
          status: 'failed',
          error: selfReported,
          evidence,
        })
        return {
          runId: run.id,
          ok: false,
          status: 'failed',
          stopReason: response.stopReason,
          error: selfReported,
          ...(resultText === undefined ? {} : { resultText }),
          ...(finished.sessionId === undefined ? {} : { sessionId: finished.sessionId }),
        }
      }

      if (response.stopReason === 'end_turn') {
        const finished = this.safeFinish(run, 'succeeded', undefined, {
          resultText,
          stopReason: response.stopReason,
        })
        appendTranscript(ctx.transcriptRef, 'run.finished', {
          runId: run.id,
          status: 'succeeded',
          evidence,
        })
        return {
          runId: run.id,
          ok: true,
          status: 'succeeded',
          stopReason: response.stopReason,
          ...(resultText === undefined ? {} : { resultText }),
          ...(finished.sessionId === undefined ? {} : { sessionId: finished.sessionId }),
        }
      }

      if (response.stopReason === 'cancelled') {
        this.safeFinish(run, 'canceled', undefined, { stopReason: 'cancelled' })
        appendTranscript(ctx.transcriptRef, 'run.finished', {
          runId: run.id,
          status: 'canceled',
          evidence,
        })
        return { runId: run.id, ok: false, status: 'canceled', stopReason: 'cancelled' }
      }

      const error = classifyAgentError({
        message: `agent stopped: ${response.stopReason}`,
        ...(run.modelProvider === undefined ? {} : { provider: run.modelProvider }),
        ...(run.modelId === undefined ? {} : { model: run.modelId }),
      })
      this.safeFinish(run, 'failed', error, { resultText, stopReason: response.stopReason })
      appendTranscript(ctx.transcriptRef, 'run.finished', {
        runId: run.id,
        status: 'failed',
        error,
        evidence,
      })
      return {
        runId: run.id,
        ok: false,
        status: 'failed',
        stopReason: response.stopReason,
        error,
        ...(resultText === undefined ? {} : { resultText }),
      }
    } catch (cause) {
      const error = classifyStartError(cause, {
        stderrTail: ctx.stderrTail,
        ...(run.modelProvider === undefined ? {} : { provider: run.modelProvider }),
        ...(run.modelId === undefined ? {} : { model: run.modelId }),
      })
      const status: RunStatus = active.aborted ? 'canceled' : 'failed'
      this.safeFinish(run, status, status === 'canceled' ? undefined : error, undefined)
      appendTranscript(ctx.transcriptRef, 'run.finished', {
        runId: run.id,
        status,
        error,
        evidence,
      })
      return {
        runId: run.id,
        ok: false,
        status,
        ...(status === 'canceled' ? {} : { error }),
      }
    } finally {
      if (active.cancelTimer !== undefined) clearTimeout(active.cancelTimer)
      try {
        recordRunEvidence(this.db, run.id, {
          ...(evidence.changedFiles === undefined ? {} : { changedFiles: evidence.changedFiles }),
        })
      } catch {
        // 证据写入失败不应覆盖真实执行结果
      }
      await active.client.dispose().catch(() => undefined)
      await active.host.dispose().catch(() => undefined)
    }
  }

  /** 收敛终态；已终态时返回当前记录（重启/双收敛不抛）。 */
  private safeFinish(
    run: RunRecord,
    status: 'succeeded' | 'failed' | 'canceled',
    error?: RunError,
    extra?: { resultText?: string; stopReason?: string },
  ): RunRecord {
    try {
      return finishRun(this.db, {
        runId: run.id,
        status,
        ...(error === undefined ? {} : { error }),
        ...(extra?.resultText === undefined ? {} : { resultText: extra.resultText }),
        ...(extra?.stopReason === undefined ? {} : { stopReason: extra.stopReason }),
      })
    } catch {
      return getRun(this.db, run.id) ?? run
    }
  }

  /** 等待 run 结束；超时返回 `timeout: true`（run 仍在跑）。 */
  async wait(runId: string, timeoutMs?: number): Promise<WaitResult> {
    const active = this.active.get(runId)
    if (active === undefined) {
      const run = getRun(this.db, runId)
      if (run === undefined) {
        return { runId, ok: false, status: 'failed' }
      }
      return fromRecord(run)
    }
    if (timeoutMs === undefined) return active.completion
    return Promise.race([
      active.completion,
      new Promise<WaitResult>((resolve) =>
        setTimeout(
          () => resolve({ runId, ok: false, status: 'running', timeout: true }),
          Math.max(0, timeoutMs),
        ).unref?.(),
      ),
    ])
  }

  /** 取消一个 run（协议取消 + 宽限后断开）。 */
  async cancel(runId: string, _reason?: string): Promise<boolean> {
    const active = this.active.get(runId)
    if (active === undefined) return false
    active.aborted = true
    await active.client.cancel().catch(() => undefined)
    if (active.cancelTimer !== undefined) clearTimeout(active.cancelTimer)
    active.cancelTimer = setTimeout(() => {
      void active.client.dispose().catch(() => undefined)
    }, CANCEL_GRACE_MS)
    active.cancelTimer.unref?.()
    return true
  }

  /** 取消某个 thread 下所有在跑的 run。 */
  async cancelThread(threadId: string): Promise<number> {
    const ids = [...(this.byThread.get(threadId) ?? [])]
    for (const id of ids) await this.cancel(id, 'thread cancelled')
    return ids.length
  }

  /** 切换在跑会话的模型（终态 run 应当用新的 agent_start 重派）。 */
  async setModel(
    runId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ): Promise<void> {
    const active = this.active.get(runId)
    if (active === undefined) {
      const run = getRun(this.db, runId)
      if (run === undefined) throw new HubError('NOT_FOUND', `run 不存在：${runId}`, { runId })
      if (isTerminalRunStatus(run.status)) {
        throw new HubError('ACTION_REJECTED', 'run 已结束，换模型请重新派活（agent_start）', {
          runId,
        })
      }
      throw new HubError('ACTION_REJECTED', 'run 未在本进程执行，无法切换模型', { runId })
    }
    await active.client.setModel(provider, model, reasoningEffort)
    this.db
      .prepare(
        'UPDATE runs SET model_provider = ?, model_id = ?, reasoning_effort = ? WHERE id = ?',
      )
      .run(provider, model, reasoningEffort ?? null, runId)
  }

  /** 停止全部在跑的 run（daemon 关闭时）。 */
  async dispose(): Promise<void> {
    const runs = [...this.active.values()]
    await Promise.all(runs.map((run) => run.client.dispose().catch(() => undefined)))
    this.active.clear()
    this.byThread.clear()
  }
}

function fromRecord(run: RunRecord): WaitResult {
  return {
    runId: run.id,
    ok: run.status === 'succeeded',
    status: run.status,
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    ...(run.resultText === undefined ? {} : { resultText: run.resultText }),
    ...(run.errorCode === undefined
      ? {}
      : {
          error: {
            code: run.errorCode,
            message: run.errorMessage ?? run.errorCode,
            retryable: run.errorRetryable ?? false,
            ...(run.modelProvider === undefined ? {} : { provider: run.modelProvider }),
            ...(run.modelId === undefined ? {} : { model: run.modelId }),
          },
        }),
  }
}

function finalizeResult(ref: { value: string; chars: number }): string | undefined {
  const text = ref.value.trim()
  if (text === '') return undefined
  return ref.chars > MAX_RESULT_CHARS ? `${text}\n…（已截断，原文共 ${ref.chars} 字）` : text
}

function classifyStartError(
  error: unknown,
  context: {
    stderrTail: string[]
    provider?: string | undefined
    model?: string | undefined
  },
): RunError {
  const message =
    error instanceof HubError
      ? `${error.message}${context.stderrTail.length === 0 ? '' : `\n${context.stderrTail.join('\n')}`}`
      : error instanceof Error
        ? `${error.message}${context.stderrTail.length === 0 ? '' : `\n${context.stderrTail.join('\n')}`}`
        : String(error)
  return classifyAgentError({
    message,
    ...(context.provider === undefined ? {} : { provider: context.provider }),
    ...(context.model === undefined ? {} : { model: context.model }),
  })
}
