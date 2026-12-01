/**
 * `runs` 的唯一写入口。
 *
 * 两条铁律（见 ADR 0041）：
 *   1. 终态不可回退——重试一律新建 run，不复活旧的；
 *   2. `idempotency_key` 唯一——daemon 重启重放不会重复产生副作用。
 */
import type { PermissionMode } from '../policy/permission-mode'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import type { Db } from '../storage/db'
import {
  type ExecutorKind,
  isTerminalRunStatus,
  type RunError,
  type RunModelSelection,
  type RunRecord,
  type RunStatus,
  type TerminalRunStatus,
} from './types'

interface RunRow {
  id: string
  job_id: string | null
  thread_id: string
  step_seq: number
  agent_id: string
  executor_kind: string
  peer_id: string | null
  remote_task_id: string | null
  remote_context_id: string | null
  remote_agent: string | null
  remote_state: string | null
  event_cursor: string | null
  idempotency_key: string
  cwd: string
  branch: string | null
  base_ref: string | null
  session_id: string | null
  model_provider: string | null
  model_id: string | null
  label: string | null
  plan_item: string | null
  reasoning_effort: string | null
  permission_mode: string
  status: string
  stop_reason: string | null
  error_code: string | null
  error_message: string | null
  error_retryable: number | null
  result_text: string | null
  transcript_ref: string | null
  changed_files: string | null
  verify_verdict: string | null
  started_at: string
  ended_at: string | null
}

/** 证据列（改动文件 / 验收结论）是 JSON / 文本，坏数据当没有。 */
function parseEvidence(row: RunRow): { changedFiles?: string[]; verifyVerdict?: string } {
  const out: { changedFiles?: string[]; verifyVerdict?: string } = {}
  if (row.changed_files !== null) {
    try {
      const value: unknown = JSON.parse(row.changed_files)
      if (Array.isArray(value)) {
        const files = value.filter((item): item is string => typeof item === 'string')
        if (files.length > 0) out.changedFiles = files
      }
    } catch {
      // 坏 JSON：当作没有改动记录
    }
  }
  if (row.verify_verdict !== null) out.verifyVerdict = row.verify_verdict
  return out
}

export function toRunRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    ...(row.job_id === null ? {} : { jobId: row.job_id }),
    threadId: row.thread_id,
    stepSeq: row.step_seq,
    agentId: row.agent_id,
    executorKind: row.executor_kind as ExecutorKind,
    ...(row.peer_id === null ? {} : { peerId: row.peer_id }),
    ...(row.remote_task_id === null ? {} : { remoteTaskId: row.remote_task_id }),
    ...(row.remote_context_id === null ? {} : { remoteContextId: row.remote_context_id }),
    ...(row.remote_state === null ? {} : { remoteState: row.remote_state }),
    ...(row.remote_agent === null ? {} : { remoteAgent: row.remote_agent }),
    ...(row.event_cursor === null ? {} : { eventCursor: row.event_cursor }),
    idempotencyKey: row.idempotency_key,
    cwd: row.cwd,
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.base_ref === null ? {} : { baseRef: row.base_ref }),
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(row.model_provider === null ? {} : { modelProvider: row.model_provider }),
    ...(row.model_id === null ? {} : { modelId: row.model_id }),
    ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort }),
    permissionMode: row.permission_mode,
    status: row.status as RunStatus,
    ...(row.label === null ? {} : { label: row.label }),
    ...(row.plan_item === null ? {} : { planItem: row.plan_item }),
    ...(row.stop_reason === null ? {} : { stopReason: row.stop_reason }),
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
    ...(row.error_retryable === null ? {} : { errorRetryable: row.error_retryable === 1 }),
    ...(row.result_text === null ? {} : { resultText: row.result_text }),
    ...(row.transcript_ref === null ? {} : { transcriptRef: row.transcript_ref }),
    ...parseEvidence(row),
    startedAt: row.started_at,
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
  }
}

export interface CreateRunInput {
  /** 预生成的 run id（工具层先建卡，再让执行器落同一条 run）。 */
  readonly id?: string
  readonly threadId: string
  readonly agentId: string
  readonly cwd: string
  readonly permissionMode: PermissionMode
  readonly idempotencyKey: string
  readonly jobId?: string
  /** 执行器：本地 ACP（缺省）或远端 peer。 */
  readonly executorKind?: ExecutorKind
  readonly peerId?: string
  readonly remoteTaskId?: string
  readonly remoteContextId?: string
  readonly remoteState?: string
  /** 远端真正的 agent 名（本地库只有 `peer:<id>` 占位行）。 */
  readonly remoteAgent?: string
  /** 人类可读的任务标题（派活 prompt 的首行），任务清单用它当行名。 */
  readonly label?: string
  /** 归属的任务清单项 id。 */
  readonly planItem?: string
  readonly model?: RunModelSelection
  readonly sessionId?: string
  readonly branch?: string
  readonly baseRef?: string
  readonly transcriptRef?: string
  readonly now?: string
}

export interface CreateRunResult {
  readonly run: RunRecord
  /** false 表示 idempotency_key 命中已有 run（重放场景）。 */
  readonly created: boolean
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')
}

/**
 * 新建一次 run（status 固定为 `starting`）。
 * @param input 派活参数
 * @returns 新建或命中的既有 run
 */
export function createRun(db: Db, input: CreateRunInput): CreateRunResult {
  const now = input.now ?? new Date().toISOString()
  const insert = db.prepare(
    `INSERT INTO runs (
       id, job_id, thread_id, step_seq, agent_id, executor_kind,
       peer_id, remote_task_id, remote_context_id, remote_state, remote_agent,
       idempotency_key, cwd, branch, base_ref, session_id,
       model_provider, model_id, reasoning_effort, permission_mode,
       status, transcript_ref, started_at, label, plan_item
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?)`,
  )

  const nextStep = db
    .prepare('SELECT COALESCE(MAX(step_seq), 0) + 1 AS next FROM runs WHERE thread_id = ?')
    .get(input.threadId) as { next: number }

  const id = input.id ?? newId()

  try {
    insert.run(
      id,
      input.jobId ?? null,
      input.threadId,
      nextStep.next,
      input.agentId,
      input.executorKind ?? 'local',
      input.peerId ?? null,
      input.remoteTaskId ?? null,
      input.remoteContextId ?? null,
      input.remoteState ?? null,
      input.remoteAgent ?? null,
      input.idempotencyKey,
      input.cwd,
      input.branch ?? null,
      input.baseRef ?? null,
      input.sessionId ?? null,
      input.model?.provider ?? null,
      input.model?.model ?? null,
      input.model?.reasoningEffort ?? null,
      input.permissionMode,
      input.transcriptRef ?? null,
      now,
      input.label ?? null,
      input.planItem ?? null,
    )
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const existing = db
      .prepare('SELECT * FROM runs WHERE idempotency_key = ?')
      .get(input.idempotencyKey) as RunRow | undefined
    if (existing === undefined) throw error
    return { run: toRunRecord(existing), created: false }
  }

  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow
  return { run: toRunRecord(row), created: true }
}

/** starting → running。 */
export function markRunRunning(db: Db, runId: string): RunRecord {
  const run = requireRun(db, runId)
  if (run.status !== 'starting') {
    throw new HubError('ACTION_REJECTED', `run ${runId} 不在 starting（当前 ${run.status}）`, {
      runId,
      status: run.status,
    })
  }
  db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(runId)
  return requireRun(db, runId)
}

export interface FinishRunInput {
  readonly runId: string
  readonly status: TerminalRunStatus
  readonly stopReason?: string
  readonly error?: RunError
  readonly resultText?: string
  readonly sessionId?: string
  readonly now?: string
}

/**
 * 写入终态。**不允许**把终态改成别的状态，也不允许对已终态的 run 再收敛。
 * @returns 更新后的 run
 */
export function finishRun(db: Db, input: FinishRunInput): RunRecord {
  const run = requireRun(db, input.runId)
  if (isTerminalRunStatus(run.status)) {
    throw new HubError('ACTION_REJECTED', `run ${run.id} 已是终态（${run.status}），不可改写`, {
      runId: run.id,
      status: run.status,
    })
  }
  if (!isTerminalRunStatus(input.status)) {
    throw new HubError('ACTION_REJECTED', `finishRun 只接受终态，收到 ${input.status}`, {
      runId: run.id,
    })
  }

  const now = input.now ?? new Date().toISOString()
  db.prepare(
    `UPDATE runs SET
       status = ?, stop_reason = ?, error_code = ?, error_message = ?,
       error_retryable = ?, result_text = COALESCE(?, result_text),
       session_id = COALESCE(?, session_id), ended_at = ?
     WHERE id = ?`,
  ).run(
    input.status,
    input.stopReason ?? null,
    input.error?.code ?? null,
    input.error?.message ?? null,
    input.error === undefined ? null : input.error.retryable ? 1 : 0,
    input.resultText ?? null,
    input.sessionId ?? null,
    now,
    run.id,
  )

  return requireRun(db, run.id)
}

/**
 * 启动恢复：把遗留的 `starting` / `running` 收敛为 `interrupted`，并释放它们的写租约。
 * @returns 被收敛的 run id
 */
export function markInterrupted(db: Db, now: string = new Date().toISOString()): string[] {
  const rows = db
    .prepare("SELECT id FROM runs WHERE status IN ('starting', 'running')")
    .all() as Array<{ id: string }>
  if (rows.length === 0) return []

  const ids = rows.map((row) => row.id)
  const placeholders = ids.map(() => '?').join(', ')

  db.transaction(() => {
    db.prepare(
      `UPDATE runs SET status = 'interrupted', ended_at = ? WHERE id IN (${placeholders})`,
    ).run(now, ...ids)
    db.prepare(
      `UPDATE workspace_leases SET status = 'released', released_at = ?
       WHERE released_at IS NULL AND run_id IN (${placeholders})`,
    ).run(now, ...ids)
  })()

  return ids
}

/** 记录远端观测状态（peer run 对账 tick 写入；不改终态）。 */
export function recordRemoteState(
  db: Db,
  runId: string,
  input: { remoteState?: string; eventCursor?: string },
): void {
  db.prepare(
    `UPDATE runs SET
       remote_state = COALESCE(?, remote_state),
       event_cursor = COALESCE(?, event_cursor)
     WHERE id = ?`,
  ).run(input.remoteState ?? null, input.eventCursor ?? null, runId)
}

/** 记录一次 run 的改动文件（空数组也写，表示“确实没改”）。 */
export function recordRunEvidence(
  db: Db,
  runId: string,
  evidence: { changedFiles?: readonly string[] },
): void {
  db.prepare('UPDATE runs SET changed_files = ? WHERE id = ?').run(
    JSON.stringify(evidence.changedFiles ?? []),
    runId,
  )
}

/** 记录 Runtime 的验收结论（verify_run 工具写入，job_done 闸门读取）。 */
export function recordRunVerification(
  db: Db,
  runId: string,
  verification: { verdict: string; checks?: unknown; at?: string },
): void {
  db.prepare('UPDATE runs SET verify_verdict = ?, verify_json = ? WHERE id = ?').run(
    verification.verdict,
    JSON.stringify({
      checks: verification.checks ?? [],
      at: verification.at ?? new Date().toISOString(),
    }),
    runId,
  )
}

function requireRun(db: Db, runId: string): RunRecord {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined
  if (row === undefined) {
    throw new HubError('NOT_FOUND', `run 不存在：${runId}`, { runId })
  }
  return toRunRecord(row)
}
