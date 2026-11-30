import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  connectRemoteAgent,
  type RemoteAgentClient,
  type RemoteSendResult,
} from '../adapters/a2a/client'
import { fromTaskState } from '../adapters/a2a/mapping'
import type { MutualTlsMaterial } from '../adapters/a2a/mtls'
import { AgentHost } from '../agent-host/agent-host'
import type { Approval } from '../domain/entities'
import { asApprovalId, asTaskId, asTimestamp } from '../domain/ids'
import type { SandboxProvider } from '../sandbox/types'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import { hubDir } from '../shared/paths'
import type { Db } from '../storage/db'
import { loadState } from '../storage/queries/state'
import { appendEvent } from '../storage/write/events'
import type { DispatchExecutor, DispatchIntent, DispatchOutcome } from './dispatch/types'
import { ensureRemoteExecution } from './remote-execution'
import { findRemoteTaskByIdempotencyKey, rememberRemoteTask } from './remote-task'
import { createAgentHostGitRunner } from './workspace/git'
import { collectWorkspace } from './workspace/snapshot'

/**
 * 出站所需的最小对端信息。
 *
 * token 与 tls 二选一或共存：`tls` 给出时用客户端证书（mTLS），token 只作为兼容。
 * token 只在执行时从配置解析，绝不落库（dispatch payload 与 DB 都不存）。
 */
export interface PeerEndpoint {
  url: string
  token?: string
  tls?: MutualTlsMaterial
  /** 固定证书（TOFU）：UI 添加的对端用它建连，与 `tls` 互斥。 */
  pinned?: { chainPem: string; fingerprint: string; serverName?: string }
  /**
   * 发起方要用哪种工作区发给这个对端（ADR 0040）。
   * 缺省 `repo`：只发文本，对端用自己仓库（旧行为）。
   */
  workspace?: 'repo' | 'snapshot'
}

export type ResolvePeerEndpoint = (peerId: string) => PeerEndpoint | undefined

export type ConnectRemote = (options: PeerEndpoint) => Promise<RemoteAgentClient>

export interface RemoteDispatchExecutorOptions {
  db: Db
  /** peerId → 端点与 token；未配置即失败关闭（不猜默认值）。 */
  resolvePeer: ResolvePeerEndpoint
  /** 缺省用真实 SDK 客户端；测试注入假实现。 */
  connect?: ConnectRemote
  /** 远端任务截止时间（毫秒）；缺省 2h（PLAN-A2A-CONNECTIONS §4.9）。 */
  remoteTaskTimeoutMs?: number
  /** 快照模式需要它来采集工作区（git 经 AgentHost = 经 SandboxProvider）。 */
  provider?: SandboxProvider
  /** 采集时的内容上限；缺省 512 MiB。 */
  maxCollectBytes?: number
  /**
   * 发送前是否必须人工确认。`required`：生成审批并暂停；`skip`：直接发送（仅测试/受控）。
   * 生产路径由 `brain-run` 显式传 `required`。
   */
  approval?: 'required' | 'skip'
  now?: Date
}

/** 远端任务没有配置截止时间时的默认值。 */
export const DEFAULT_REMOTE_TASK_TIMEOUT_MS = 2 * 60 * 60_000

/** 远程派发意图的载荷：只放“派给谁”，其余语义复用 intent 自身字段。 */
export interface RemoteDispatchSpec {
  peerId: string
}

/**
 * `target='remote-a2a'` 的执行器（A3）。
 *
 * **只提交**：发一次 `SendMessage`，把 `remoteTaskId` 记进 `remote_task_refs` 就收尾。
 * 之后的状态一律由对账轮询（`listRemoteTasksNeedingPoll` + `GetTask`）推进——
 * 远程执行可能以分钟计，绝不能在派发这一步同步等它，那正是 ADR 0027 否掉的形态。
 *
 * 三条不变量：
 * 1. **重放不重发**：同一 `idempotencyKey` 已有 ref 时直接当成功，不再发请求。
 * 2. **不发下一决策点**：提交成功不代表有结果，决策点等对账看到远端终态再产生。
 * 3. **失败不自动重试**：发送抛错时请求可能已经到达远端（“未知”），
 *    按 PRD §7.6.4 第 6 条不盲目重发，标失败交对账/人工。
 */
export function createRemoteDispatchExecutor(
  options: RemoteDispatchExecutorOptions,
): DispatchExecutor {
  const connect = options.connect ?? connectRemoteAgent

  return async (intent: DispatchIntent): Promise<DispatchOutcome> => {
    if (intent.target !== 'remote-a2a') {
      throw new HubError('CONFIG_INVALID', '远程执行器只处理 remote-a2a 意图', {
        dispatchId: intent.id,
        target: intent.target,
      })
    }

    /* 1) 幂等：同一键早已派出过，绝不发第二次。 */
    if (findRemoteTaskByIdempotencyKey(options.db, intent.idempotencyKey) !== undefined) {
      return { ok: true }
    }

    const spec = parseRemoteSpec(intent.payload)
    const endpoint = options.resolvePeer(spec.peerId)
    if (endpoint === undefined) {
      return { ok: false, error: `未配置的 peer：${spec.peerId}` }
    }

    /* 发送前人工确认：未确认就暂停，不产生任何远端副作用。 */
    const gate = remoteSendGate(options.db, intent, spec, options.approval ?? 'skip')
    if (gate !== undefined) return gate

    const messageId = deriveMessageId(intent.idempotencyKey)
    let sent: RemoteSendResult
    try {
      const client = await connect(endpoint)
      sent =
        endpoint.workspace === 'snapshot'
          ? await sendWorkspaceSnapshot({
              client,
              intent,
              messageId,
              provider: options.provider,
              ...(options.maxCollectBytes === undefined
                ? {}
                : { maxCollectBytes: options.maxCollectBytes }),
            })
          : await client.send({ text: intent.objective, messageId })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, error: `远端派发失败：${detail}` }
    }

    rememberRemoteTask(options.db, {
      goalId: intent.goalId,
      taskId: intent.taskId,
      subtaskId: intent.subtaskId,
      peerId: spec.peerId,
      idempotencyKey: intent.idempotencyKey,
      remoteTaskId: sent.taskId,
      contextId: sent.contextId,
      messageId,
      observedState: fromTaskState(sent.state),
      deadlineAt: new Date(
        (options.now ?? new Date()).getTime() +
          (options.remoteTaskTimeoutMs ?? DEFAULT_REMOTE_TASK_TIMEOUT_MS),
      ).toISOString(),
      ...(options.now === undefined ? {} : { now: options.now }),
    })

    /* 立刻建本地 Execution：Brain 的快照里才会有这条子任务，UI 也才看得到。
       崩在这一步之前也没关系：对账会用同一份 ref 自愈式补建。 */
    const ref = findRemoteTaskByIdempotencyKey(options.db, intent.idempotencyKey)
    if (ref !== undefined) ensureRemoteExecution(options.db, ref)

    return { ok: true }
  }
}

/**
 * `Message.messageId` 是 A2A 的协议级去重抓手（PRD §4.4）。
 * 由幂等键确定性派生，重试时对端看到的仍是同一个 messageId，能按规范去重。
 */
export function deriveMessageId(idempotencyKey: string): string {
  if (idempotencyKey === '') {
    throw new HubError('CONFIG_INVALID', 'deriveMessageId 需要非空 idempotencyKey')
  }
  return `msg-${idempotencyKey}`
}

/** 发起方采集快照后的本地记录（`remote-verify` 用 `baseSha` 做漂移检测）。 */
export interface WorkspaceOutboxRecord {
  idempotencyKey: string
  baseSha: string
  sha256: string
  bytes: number
  files: number
  platform: string
  createdAt: string
  /** 命中的密钥文件路径（不含内容）；空数组表示无敏感文件。 */
  secretFiles: string[]
}

/** 幂等键可能含任意字符，用哈希做文件名，避免路径逃逸。 */
export function outboxPath(idempotencyKey: string): string {
  const digest = createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)
  return join(hubDir(), 'outbox', `${digest}.json`)
}

/**
 * 快照模式发送：采集 → 记录 outbox → 把字节作为 raw part 发出去。
 *
 * 字节只进内存与 outbox 目录，不进 dispatch payload / SQLite（不变量 I1）。
 */
async function sendWorkspaceSnapshot(input: {
  client: RemoteAgentClient
  intent: DispatchIntent
  messageId: string
  provider: SandboxProvider | undefined
  maxCollectBytes?: number | undefined
}): Promise<RemoteSendResult> {
  const worktree = worktreeOfPayload(input.intent.payload)
  if (worktree === undefined) {
    throw new HubError('WORKSPACE_NOT_CONFIGURED', '远程快照派发缺少 worktree 规格')
  }
  if (input.provider === undefined) {
    throw new HubError('SANDBOX_UNAVAILABLE', '采集工作区快照需要沙箱（fail-closed）')
  }

  const host = new AgentHost({ provider: input.provider })
  try {
    const git = createAgentHostGitRunner(host, { allowedWrite: [worktree] })
    const collected = await collectWorkspace({
      git,
      worktree,
      ...(input.maxCollectBytes === undefined ? {} : { maxBytes: input.maxCollectBytes }),
    })
    writeOutbox({
      idempotencyKey: input.intent.idempotencyKey,
      baseSha: collected.manifest.baseSha,
      sha256: collected.sha256,
      bytes: collected.bytes,
      files: collected.manifest.files.length,
      platform: collected.manifest.platform,
      createdAt: collected.manifest.createdAt,
      secretFiles: collected.secretFiles,
    })

    return await input.client.send({
      text: input.intent.objective,
      messageId: input.messageId,
      parts: [
        {
          kind: 'workspace',
          filename: 'workspace.wsb.gz',
          mediaType: 'application/gzip',
          data: collected.bundle,
        },
      ],
      metadata: {
        workspace: {
          mode: 'snapshot',
          secrets: collected.secrets ? 'included' : 'none',
          platform: collected.manifest.platform,
          bytes: collected.bytes,
          sha256: collected.sha256,
          files: collected.manifest.files.length,
          ref: input.intent.idempotencyKey,
        },
      },
    })
  } finally {
    await host.dispose().catch(() => undefined)
  }
}

function writeOutbox(record: WorkspaceOutboxRecord): void {
  mkdirSync(join(hubDir(), 'outbox'), { recursive: true })
  writeFileSync(outboxPath(record.idempotencyKey), JSON.stringify(record), 'utf8')
}

function worktreeOfPayload(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const verification = (payload as Record<string, unknown>)['verification']
  if (typeof verification !== 'object' || verification === null) return undefined
  const worktree = (verification as Record<string, unknown>)['worktree']
  return typeof worktree === 'string' && worktree !== '' ? worktree : undefined
}

/** 载荷是 Runtime 自己写进库的，这里只做形状校验，不接受外部伪造。 */
export function parseRemoteSpec(payload: unknown): RemoteDispatchSpec {
  if (typeof payload !== 'object' || payload === null) {
    throw new HubError('CONFIG_INVALID', '远程派发意图缺少 payload')
  }
  const peerId = (payload as Record<string, unknown>)['peerId']
  if (typeof peerId !== 'string' || peerId === '') {
    throw new HubError('CONFIG_INVALID', '远程派发意图 payload.peerId 无效')
  }
  return { peerId }
}

/**
 * 发送前的人工确认。
 *
 * - `skip`：直接放行（仅测试/受控环境）；
 * - 已有审批：`approved` 放行、`rejected` 失败、`pending` 继续暂停；
 * - 没有审批：创建一条 `remote.send` 审批并暂停。
 */
function remoteSendGate(
  db: Db,
  intent: DispatchIntent,
  spec: RemoteDispatchSpec,
  mode: 'required' | 'skip',
): DispatchOutcome | undefined {
  if (mode === 'skip') return undefined
  const state = loadState(db)
  if (intent.approvalId !== undefined) {
    const approval = state.approvals[asApprovalId(intent.approvalId)]
    if (approval === undefined) {
      return { ok: false, error: 'APPROVAL_NOT_FOUND: 远程派发的确认记录不存在，请重新派发' }
    }
    if (approval.status === 'approved') return undefined
    if (approval.status === 'rejected') {
      return { ok: false, error: 'APPROVAL_REJECTED: 人工拒绝了这次远程发送' }
    }
    return { ok: false, paused: true, approvalId: approval.id }
  }
  const approval = createRemoteSendApproval(db, state, intent, spec)
  return { ok: false, paused: true, approvalId: approval.id }
}

function createRemoteSendApproval(
  db: Db,
  state: ReturnType<typeof loadState>,
  intent: DispatchIntent,
  spec: RemoteDispatchSpec,
): Approval {
  const now = new Date()
  const approval: Approval = {
    id: asApprovalId(newId()),
    taskId: asTaskId(intent.taskId),
    action: 'remote.send',
    resource: approvalResource(intent, spec),
    riskLevel: 'medium',
    requestedBy: 'runtime',
    reason: '发送给对端任务前确认',
    decisionMode: 'once',
    status: 'pending',
    createdAt: asTimestamp(now.toISOString()),
    expiresAt: asTimestamp(new Date(now.getTime() + 60 * 60_000).toISOString()),
  }
  appendEvent(db, state, { type: 'approval.requested', approval })
  return approval
}

function approvalResource(intent: DispatchIntent, spec: RemoteDispatchSpec): string {
  const worktree = worktreeOfPayload(intent.payload) ?? '(未声明工作区)'
  return truncate(`对端 ${spec.peerId}\n工作区 ${worktree}\n任务 ${intent.objective}`, 500)
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
