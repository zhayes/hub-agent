import { readFileSync } from 'node:fs'
import type { RemoteAgentClient } from '../adapters/a2a/client'
import { connectRemoteAgent } from '../adapters/a2a/client'
import { isTaskNotFound } from '../adapters/a2a/errors'
import { fromTaskState } from '../adapters/a2a/mapping'
import type { FailureCategory, WorkspaceEvidence, WorkspaceFailureCode } from '../domain/entities'
import { isTerminalRemoteState, type RemoteObservedState } from '../domain/status'
import type { Db } from '../storage/db'
import { enqueueDecisionPoint } from './decision-queue'
import type { RemoteArtifactForm } from './remote-artifact'
import type { ConnectRemote, ResolvePeerEndpoint } from './remote-dispatch'
import { DEFAULT_REMOTE_TASK_TIMEOUT_MS, outboxPath } from './remote-dispatch'
import {
  ensureRemoteExecution,
  type RemoteSettlementArtifact,
  type RemoteVerifyResult,
  remoteFailureCategory,
  settleRemoteExecution,
} from './remote-execution'
import {
  closeRemoteTask,
  listRemoteTasksNeedingPoll,
  observeRemoteTask,
  type RemoteTaskRef,
} from './remote-task'

/** 默认多久对一次账；太小会打爆对端，太大会让结果迟到。 */
export const DEFAULT_RECONCILE_STALE_MS = 15_000

export interface ReconcileRemotesOptions {
  db: Db
  resolvePeer: ResolvePeerEndpoint
  /** 缺省用真实 SDK 客户端；测试注入假实现。 */
  connect?: ConnectRemote
  now?: Date
  limit?: number
  staleAfterMs?: number
  /** 远端任务截止时间（毫秒）；旧行 `deadline_at` 为空时按 `created_at + 默认值` 计算。 */
  remoteTaskTimeoutMs?: number
  /**
   * 本地验收钩子（会做 I/O：应用 patch、跑命令），因此**在事务外**执行。
   * 不传 → 远端完成一律 `manual_required`（fail-closed）。
   */
  verify?: (input: {
    ref: RemoteTaskRef
    executionId: string
    observed: RemoteObservedState
    artifacts: readonly RemoteSettlementArtifact[]
  }) => Promise<RemoteVerifyResult | undefined>
}

export interface ReconcileReport {
  /** 成功刷新、仍在运行的关联。 */
  polled: string[]
  /** 到达远端终态并产出决策点的关联。 */
  terminal: string[]
  /** 远端已无此任务、被关单的关联。 */
  closed: string[]
  /** 超过截止时间、被收口为 `unknown` 的关联。 */
  timedOut: string[]
  failed: Array<{ id: string; error: string }>
}

/**
 * 远端任务对账（A3 §5.2）。
 *
 * 每一轮只做三件事：`GetTask` 读一次 → 写回观测值 → 终态时产出一条决策点。
 *
 * 三条不变量：
 * 1. **只读远端**：`observed_state` 只能来自 `GetTask`，本地不推断（PRD §7.6.4）。
 * 2. **终态才产出决策点**：运行中的远端任务不唤醒 Brain，避免空转回合。
 * 3. **绝不重发**：对账失败只记 `failed`，不重新 `SendMessage`——重发是派发器的事，
 *    且“未知”按 PRD 不重试。
 *
 * 观测写入与决策点在同一事务内提交：崩在中间会整体回滚，下一轮重来，
 * 不会出现“观测到终态却没人继续决策”的半状态。
 */
export async function reconcileRemoteTasks(
  options: ReconcileRemotesOptions,
): Promise<ReconcileReport> {
  const now = options.now ?? new Date()
  const connect = options.connect ?? connectRemoteAgent

  const refs = listRemoteTasksNeedingPoll(options.db, {
    now,
    staleAfterMs: options.staleAfterMs ?? DEFAULT_RECONCILE_STALE_MS,
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  })

  const report: ReconcileReport = { polled: [], terminal: [], closed: [], timedOut: [], failed: [] }
  const clients = new Map<string, RemoteAgentClient>()
  const timeoutMs = options.remoteTaskTimeoutMs ?? DEFAULT_REMOTE_TASK_TIMEOUT_MS
  const nowIso = now.toISOString()

  for (const ref of refs) {
    /* 截止时间先于一切：过期就不再联系对端，也不重发（PRD §7.6.4）。 */
    const deadline = ref.deadlineAt ?? fallbackDeadline(ref, timeoutMs)
    if (deadline !== undefined && deadline <= nowIso) {
      try {
        options.db.transaction(() => {
          closeRemoteTask(options.db, { id: ref.id, observedState: 'unknown', now })
          settleRemoteExecution(options.db, {
            ref,
            observed: 'unknown',
            now,
            failure: { code: 'timeout', detail: '远端任务超过截止时间仍未给出终态' },
          })
          enqueueDecisionPoint(options.db, {
            goalId: ref.goalId,
            reason: 'remote_timeout',
            dedupeKey: `remote:${ref.id}:timeout`,
            payload: refPayload(ref, 'unknown', {
              code: 'timeout',
              category: 'protocol',
              detail: '远端任务超过截止时间仍未给出终态',
            }),
          })
        })()
        report.timedOut.push(ref.id)
      } catch (error) {
        report.failed.push({ id: ref.id, error: messageOf(error) })
      }
      continue
    }

    const endpoint = options.resolvePeer(ref.peerId)
    if (endpoint === undefined) {
      report.failed.push({ id: ref.id, error: `未配置的 peer：${ref.peerId}` })
      continue
    }

    let client = clients.get(ref.peerId)
    if (client === undefined) {
      try {
        client = await connect(endpoint)
      } catch (error) {
        report.failed.push({ id: ref.id, error: `连接失败：${messageOf(error)}` })
        continue
      }
      clients.set(ref.peerId, client)
    }

    let task: Awaited<ReturnType<RemoteAgentClient['get']>>
    try {
      task = await client.get(ref.remoteTaskId)
    } catch (error) {
      if (isTaskNotFound(error)) {
        /* 远端已没有这个任务：关单并交人工，不重发（PRD §7.6.3）。 */
        options.db.transaction(() => {
          closeRemoteTask(options.db, { id: ref.id, observedState: 'unknown', now })
          settleRemoteExecution(options.db, {
            ref,
            observed: 'unknown',
            now,
            failure: { code: 'remote_failed', detail: '远端已没有这个任务（可能被清理或重启）' },
          })
          enqueueDecisionPoint(options.db, {
            goalId: ref.goalId,
            reason: 'remote_task_lost',
            dedupeKey: `remote:${ref.id}:lost`,
            payload: refPayload(ref, 'unknown', {
              code: 'remote_failed',
              category: 'protocol',
              detail: '远端已没有这个任务（可能被清理或重启）',
            }),
          })
        })()
        report.closed.push(ref.id)
        continue
      }
      report.failed.push({ id: ref.id, error: messageOf(error) })
      continue
    }

    const observed = fromTaskState(task.status?.state ?? 0)
    const cursor = task.status?.timestamp
    const artifacts = settlementArtifactsOf(task, ref.idempotencyKey)

    if (isTerminalRemoteState(observed)) {
      try {
        /* 先把观测值落库：即使验收失败/抛错，也不会每轮重复打对端。 */
        observeRemoteTask(options.db, {
          id: ref.id,
          observedState: observed,
          ...(cursor === undefined ? {} : { eventCursor: cursor }),
          now,
        })

        /* 本地验收有 I/O（应用 patch、跑命令），必须在事务外；
           结果确定后再用**同一个事务**写“验收 + 关单 + 决策点”。 */
        let precomputed: RemoteVerifyResult | undefined
        if (observed === 'completed' && options.verify !== undefined) {
          const execution = ensureRemoteExecution(options.db, ref)
          precomputed = await options.verify({
            ref,
            executionId: execution.executionId,
            observed,
            artifacts,
          })
        }

        /* 失败终态要把远端原文带回来：B 把拒绝/环境失败的原因写在 `status.message` 里。 */
        const failure = failureOfTerminal(observed, precomputed, messageTextOf(task))

        options.db.transaction(() => {
          settleRemoteExecution(options.db, {
            ref,
            observed,
            artifacts,
            now,
            ...(precomputed === undefined ? {} : { verify: () => precomputed }),
            ...(failure === undefined
              ? {}
              : {
                  failure: {
                    ...(failure.code === undefined ? {} : { code: failure.code }),
                    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
                  },
                }),
          })
          closeRemoteTask(options.db, { id: ref.id, now })
          enqueueDecisionPoint(options.db, {
            goalId: ref.goalId,
            reason: 'remote_task_terminal',
            dedupeKey: `remote:${ref.id}:terminal`,
            payload: refPayload(ref, observed, failure),
          })
        })()
        report.terminal.push(ref.id)
      } catch (error) {
        /* 单条脏数据不能卡死整轮对账；下轮重试（事务已回滚）。 */
        report.failed.push({ id: ref.id, error: messageOf(error) })
      }
      continue
    }

    try {
      options.db.transaction(() => {
        observeRemoteTask(options.db, {
          id: ref.id,
          observedState: observed,
          ...(cursor === undefined ? {} : { eventCursor: cursor }),
          now,
        })
        /* 运行中/等待输入等中间态也要落到本地 Execution（PRD §7.6.1）。 */
        settleRemoteExecution(options.db, { ref, observed, now })
      })()
      report.polled.push(ref.id)
    } catch (error) {
      report.failed.push({ id: ref.id, error: messageOf(error) })
    }
  }

  return report
}

/**
 * A2A `Task.artifacts` → 本地 manifest 输入。
 *
 * 只在 metadata 显式声明 `form` 时采信；否则按是否含 diff 推断，**不猜测**签者与 hash。
 */
function settlementArtifactsOf(
  task: { artifacts?: readonly unknown[] },
  idempotencyKey: string,
): RemoteSettlementArtifact[] {
  const artifacts = task.artifacts ?? []
  return artifacts.flatMap((raw) => {
    if (typeof raw !== 'object' || raw === null) return []
    const record = raw as {
      artifactId?: unknown
      metadata?: unknown
      parts?: unknown
    }
    const artifactId = typeof record.artifactId === 'string' ? record.artifactId : undefined
    if (artifactId === undefined || artifactId === '') return []

    const declared = formOf(record.metadata)
    const parts = Array.isArray(record.parts) ? record.parts : []
    const texts = parts
      .map((part) => {
        const content = (part as { content?: { $case?: string; value?: unknown } } | null)?.content
        return content?.$case === 'text' && typeof content.value === 'string' ? content.value : ''
      })
      .filter((text) => text !== '')

    const looksLikePatch = texts.some(
      (text) => text.startsWith('diff --git') || text.includes('\n--- '),
    )
    const form = declared ?? (looksLikePatch ? 'patch' : 'analysis')
    /* 内容只随返回值在内存里传给验收器（应用 patch 需要正文），不写入 manifest。 */
    const content = texts.join('\n')
    const workspace = workspaceEvidenceOf(record.metadata, idempotencyKey)
    return [
      {
        artifactId,
        form,
        ...(content === '' ? {} : { content }),
        ...(mediaTypeOf(parts) === undefined ? {} : { mediaType: mediaTypeOf(parts) }),
        ...(workspace === undefined ? {} : { workspace }),
      },
    ]
  })
}

/** 取第一个 part 声明的 mediaType（SDK 的 Part 上有这个字段）。 */
function mediaTypeOf(parts: readonly unknown[]): string | undefined {
  for (const part of parts) {
    const mediaType = (part as { mediaType?: unknown } | null)?.mediaType
    if (typeof mediaType === 'string' && mediaType !== '') return mediaType
  }
  return undefined
}

function formOf(metadata: unknown): RemoteArtifactForm | undefined {
  if (typeof metadata !== 'object' || metadata === null) return undefined
  const form = (metadata as Record<string, unknown>)['form']
  return form === 'patch' || form === 'commit' || form === 'bundle' || form === 'analysis'
    ? form
    : undefined
}

/**
 * 工作区证据 = 发送侧 outbox（A 自己写的） + 回传侧 artifact metadata（B 报的）。
 * 只读 outbox 元数据；读不到就退到只有回传侧信息。
 */
function workspaceEvidenceOf(
  metadata: unknown,
  idempotencyKey: string,
): WorkspaceEvidence | undefined {
  const record =
    typeof metadata === 'object' && metadata !== null ? (metadata as Record<string, unknown>) : {}
  const sent = readOutboxRecord(idempotencyKey)
  const dropped = numberField(record, 'dropped')
  const redacted = numberField(record, 'redacted')
  const destroyed =
    record['workspaceDestroyed'] === true
      ? true
      : record['workspaceDestroyed'] === false
        ? false
        : undefined
  if (
    sent === undefined &&
    dropped === undefined &&
    redacted === undefined &&
    destroyed === undefined
  ) {
    return undefined
  }
  return {
    ...(sent ?? {}),
    ...(dropped === undefined ? {} : { dropped }),
    ...(redacted === undefined ? {} : { redacted }),
    ...(destroyed === undefined ? {} : { destroyed }),
  }
}

function readOutboxRecord(
  idempotencyKey: string,
):
  | Pick<WorkspaceEvidence, 'files' | 'bytes' | 'platform' | 'baseSha' | 'sha256' | 'secretFiles'>
  | undefined {
  try {
    const raw = JSON.parse(readFileSync(outboxPath(idempotencyKey), 'utf8')) as Record<
      string,
      unknown
    >
    return {
      ...(typeof raw['files'] === 'number' ? { files: raw['files'] } : {}),
      ...(typeof raw['bytes'] === 'number' ? { bytes: raw['bytes'] } : {}),
      ...(typeof raw['platform'] === 'string' ? { platform: raw['platform'] } : {}),
      ...(typeof raw['baseSha'] === 'string' ? { baseSha: raw['baseSha'] } : {}),
      ...(typeof raw['sha256'] === 'string' ? { sha256: raw['sha256'] } : {}),
      ...(Array.isArray(raw['secretFiles'])
        ? {
            secretFiles: raw['secretFiles'].filter(
              (item): item is string => typeof item === 'string',
            ),
          }
        : {}),
    }
  } catch {
    return undefined
  }
}

function numberField(value: Record<string, unknown>, key: string): number | undefined {
  const raw = value[key]
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

function refPayload(
  ref: RemoteTaskRef,
  observedState: string,
  failure?: { code?: WorkspaceFailureCode; category?: FailureCategory; detail?: string },
): Record<string, unknown> {
  return {
    remoteTaskId: ref.remoteTaskId,
    peerId: ref.peerId,
    contextId: ref.contextId,
    observedState,
    ...(ref.localExecutionId === undefined ? {} : { localExecutionId: ref.localExecutionId }),
    ...(failure?.code === undefined ? {} : { failureCode: failure.code }),
    ...(failure?.category === undefined ? {} : { failureCategory: failure.category }),
    ...(failure?.detail === undefined ? {} : { failureDetail: failure.detail }),
  }
}

/**
 * 终态失败的原因码：让 Brain/人在决策点上直接看到“为什么”。
 *
 * - 远端 `failed` / `rejected` / `unknown` → `remote_failed` + 对应五值粗分类；
 * - `completed` 但本地验收未通过 → 用验收器给的 `failureCode`（如 `apply_conflict`），
 *   并归为 `verification`（这是本地判定，不是远端执行失败）。
 */
function failureOfTerminal(
  observed: RemoteObservedState,
  verify: RemoteVerifyResult | undefined,
  remoteText: string | undefined,
): { code?: WorkspaceFailureCode; category?: FailureCategory; detail?: string } | undefined {
  if (observed === 'completed') {
    if (verify === undefined || verify.verdict === 'pass') return undefined
    return {
      ...(verify.failureCode === undefined ? {} : { code: verify.failureCode }),
      ...(verify.detail === undefined ? {} : { detail: verify.detail }),
      category: verify.verdict === 'fail' ? 'verification' : undefined,
    }
  }
  if (observed === 'failed' || observed === 'rejected' || observed === 'unknown') {
    return {
      code: 'remote_failed',
      category: remoteFailureCategory(observed),
      ...(remoteText === undefined ? {} : { detail: remoteText }),
    }
  }
  return undefined
}

/** 取远端 `status.message` 的纯文本（B 把失败原因写在这里）；截断防脏。 */
function messageTextOf(task: { status?: { message?: unknown } }): string | undefined {
  const message = task.status?.message as { parts?: readonly unknown[] } | undefined
  const parts = Array.isArray(message?.parts) ? message.parts : []
  const texts: string[] = []
  for (const part of parts) {
    const content = (part as { content?: { $case?: string; value?: unknown } } | null)?.content
    if (content?.$case === 'text' && typeof content.value === 'string') {
      const value = content.value.trim()
      if (value !== '') texts.push(value)
    }
  }
  const text = texts.join('\n')
  return text === '' ? undefined : text.slice(0, 500)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 旧行没有 `deadline_at`：按 `created_at + 默认超时` 推算，**不重发**。 */
function fallbackDeadline(ref: RemoteTaskRef, timeoutMs: number): string | undefined {
  const created = new Date(ref.createdAt)
  if (Number.isNaN(created.getTime())) return undefined
  return new Date(created.getTime() + timeoutMs).toISOString()
}
