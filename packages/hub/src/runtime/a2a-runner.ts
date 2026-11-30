import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createBrainFromEnv } from '../brain/create-brain'
import type { BrainBudget, OrchestratorBrain } from '../brain/types'
import type { VerificationCheck } from '../domain/entities'
import type { SandboxProvider } from '../sandbox/types'
import { HubError } from '../shared/errors'
import { hubDir } from '../shared/paths'
import type { Db } from '../storage/db'
import {
  getInboundSettings,
  type InboundPolicy,
  type InboundSettings,
  inboundPolicyOf,
} from '../storage/queries/a2a-remotes'
import type { InboundArtifact, InboundOutcome, InboundTaskRunner } from './a2a-executor'
import { admitInboundWorkspace, REPO_WORKSPACE_REQUEST } from './a2a-workspace-admission'
import { type AgentRecord, listAgents, resolveAgent } from './agent-registry'
import { runGoalWithBrain } from './brain-run'
import { cancelTask } from './recovery/cancel'
import { allowedDirsOf, filterPatch } from './workspace/allowlist'
import { setLeaseTaskId } from './workspace/lease'
import {
  collectWorkspaceDiff,
  destroyWorkspace,
  materializeWorkspace,
} from './workspace/materialize'
import { buildRedactor } from './workspace/redact'
import { isSecretPath } from './workspace/secret-path'
import { abortWorktreeSession, createWorktreeSession } from './workspace/session'

/**
 * A2A 入站执行（PLAN-A2A-CONNECTIONS §4.8 / PLAN-CROSS-MACHINE-WORKSPACE P1）。
 *
 * 两种工作区来源，共用同一套执行与交付：
 * - `repo`：接收方用自己的仓库开 worktree（旧行为，默认）；
 * - `snapshot`：接收方物化发起方发来的快照，跑完回传相对 base commit 的 diff。
 *
 * 信任边界：B 只保证“执行完成 + 交付物完整”，**验收在 A**（ADR 0035 / 0038）。
 */

export interface InboundRunnerDeps {
  db: Db
  provider: SandboxProvider
  /** 缺省在 run 时按 `createBrainFromEnv()` 创建（失败则任务 FAILED，不拖垮 daemon）。 */
  brain?: OrchestratorBrain
  budget?: BrainBudget
  /** 入站并发上限；缺省 2（PLAN §4.8 第 9 条）。 */
  maxConcurrency?: number
}

const VERIFY_TIMEOUT_MS = 10 * 60_000

interface RunEntry {
  contextId: string
  localTaskId?: string
}

export function createInboundTaskRunner(deps: InboundRunnerDeps): InboundTaskRunner {
  const active = new Map<string, RunEntry>()
  const maxConcurrency = deps.maxConcurrency ?? 2

  return {
    async run({ taskId, contextId, objective, workspace, workspaceBundle }) {
      if (active.size >= maxConcurrency) {
        return {
          state: 'failed',
          error: 'A2A_BUSY: 接收方正在处理其他委托，请稍后再试',
        }
      }
      const request = workspace ?? REPO_WORKSPACE_REQUEST
      const entry: RunEntry = { contextId }
      active.set(taskId, entry)
      try {
        const settings = getInboundSettings(deps.db)
        const policy = inboundPolicyOf(settings)
        /* 准入在“选 Agent、建工作区”之前：不满足就不该产生任何执行。 */
        const rejection = admitInboundWorkspace(policy, request)
        if (rejection !== undefined) {
          return { state: 'failed', error: `${rejection.code}: ${rejection.message}` }
        }
        return request.mode === 'snapshot'
          ? await runSnapshotInbound({
              deps,
              taskId,
              objective,
              settings,
              entry,
              policy,
              workspaceBundle,
              secretsIncluded: request.secrets === 'included',
            })
          : await runRepoInbound({ deps, objective, settings, entry })
      } catch (error) {
        return { state: 'failed', error: failureMessage(error) }
      } finally {
        active.delete(taskId)
      }
    },

    async cancel(taskId) {
      const entry = active.get(taskId)
      if (entry?.localTaskId !== undefined) {
        cancelTask(deps.db, entry.localTaskId)
      }
      return { contextId: entry?.contextId ?? '' }
    },
  }
}

/** 旧路径：接收方自己的仓库 → 每任务一个 worktree。 */
async function runRepoInbound(input: {
  deps: InboundRunnerDeps
  objective: string
  settings: InboundSettings | undefined
  entry: RunEntry
}): Promise<InboundOutcome> {
  const { deps, objective, settings, entry } = input
  const agent = resolveInboundAgent(deps.db, settings)
  const repoRoot = settings?.repoRoot
  if (repoRoot === undefined || repoRoot === '') {
    throw new HubError(
      'WORKSPACE_NOT_CONFIGURED',
      '接收方还没有设置仓库目录，请在「跨机连接 → 接收设置」里指定',
    )
  }

  const session = await createWorktreeSession({
    db: deps.db,
    provider: deps.provider,
    repoRoot,
    agentId: agent.id,
  })

  const brain = deps.brain ?? createBrainFromEnv()
  try {
    const result = await runGoalWithBrain({
      db: deps.db,
      provider: deps.provider,
      brain,
      agent,
      objective,
      worktree: session.worktreePath,
      checks: [
        { kind: 'diffScope', allowedPaths: ['.'] },
        ...commandChecks(settings?.commands ?? []),
      ],
      ...(deps.budget === undefined ? {} : { budget: deps.budget }),
      onTaskCreated: ({ taskId: localTaskId }) => {
        entry.localTaskId = localTaskId
        setLeaseTaskId(deps.db, session.leaseId, localTaskId)
      },
    })

    return result.ok && result.verdict === 'pass'
      ? {
          state: 'completed' as const,
          ...(result.reply === undefined ? {} : { summary: result.reply }),
          ...artifactsOf(result),
        }
      : {
          state: 'failed' as const,
          error: failureOf({ ...result, verdict: result.verdict ?? 'not_run' }),
        }
  } finally {
    /* worktree 保留供审计；只释放租约、回收 git host。 */
    await abortWorktreeSession(deps.db, session)
  }
}

/**
 * 新路径：物化发起方的快照 → 在它的目录里跑 → 回传相对 base commit 的 diff。
 *
 * 与仓库模式的三处差别：
 * 1. 不需要接收方仓库，也不需要租约；
 * 2. 交付物由我们**自己**生成（`--binary` + 路径白名单），不复用执行过程中的 diff 证据；
 * 3. 无论成败都在 finally 销毁快照目录（含密钥的任务不能把文件树留在对端磁盘）。
 */
async function runSnapshotInbound(input: {
  deps: InboundRunnerDeps
  taskId: string
  objective: string
  settings: InboundSettings | undefined
  entry: RunEntry
  policy: InboundPolicy
  workspaceBundle: Buffer | undefined
  secretsIncluded: boolean
}): Promise<InboundOutcome> {
  const { deps, taskId, objective, settings, entry, policy } = input
  if (input.workspaceBundle === undefined) {
    return {
      state: 'failed',
      error: 'WORKSPACE_INVALID: 快照模式请求没有携带工作区内容',
    }
  }

  const agent = resolveInboundAgent(deps.db, settings)
  const materialized = await materializeWorkspace({
    bundle: input.workspaceBundle,
    destDir: join(hubDir(), 'incoming', incomingDirName(taskId)),
    maxBytes: policy.maxWorkspaceBytes,
    provider: deps.provider,
  })

  /* 密钥明文只在内存里：从快照文件抽值，用于把回传内容里的同样字节换掉。 */
  const redactor = input.secretsIncluded
    ? buildRedactor({
        root: materialized.root,
        secretPaths: materialized.manifest.files.map((file) => file.path).filter(isSecretPath),
      })
    : undefined
  const redact = (text: string): { text: string; hits: number } =>
    redactor?.redact(text) ?? { text, hits: 0 }

  let body: { summary: string; patch: string; dropped: number; redacted: number } | undefined
  let failure: string | undefined
  let destroyed = false
  try {
    const brain = deps.brain ?? createBrainFromEnv()
    const result = await runGoalWithBrain({
      db: deps.db,
      provider: deps.provider,
      brain,
      agent,
      objective,
      worktree: materialized.root,
      checks: [
        { kind: 'diffScope', allowedPaths: ['.'] },
        ...commandChecks(settings?.commands ?? []),
      ],
      ...(deps.budget === undefined ? {} : { budget: deps.budget }),
      onTaskCreated: ({ taskId: localTaskId }) => {
        entry.localTaskId = localTaskId
      },
    })

    if (!(result.ok && result.verdict === 'pass')) {
      failure = redact(failureOf({ ...result, verdict: result.verdict ?? 'not_run' })).text
    } else {
      const diff = await collectWorkspaceDiff({
        git: materialized.git,
        root: materialized.root,
        baseCommit: materialized.baseCommit,
        maxBytes: policy.maxWorkspaceBytes,
      })
      const filtered = filterPatch(diff.patch, {
        allowedDirs: allowedDirsOf(materialized.manifest),
      })
      const note =
        filtered.dropped.length === 0
          ? undefined
          : `已丢弃 ${filtered.dropped.length} 项越界改动（依赖/构建产物或快照外路径）`
      const summary = [result.reply, note]
        .filter((part): part is string => part !== undefined)
        .join(' · ')
      const redactedSummary = redact(summary)
      const redactedPatch = redact(filtered.patch)
      body = {
        summary: redactedSummary.text,
        patch: redactedPatch.text,
        dropped: filtered.dropped.length,
        redacted: redactedSummary.hits + redactedPatch.hits,
      }
    }
  } catch (error) {
    failure = redact(failureMessage(error)).text
  } finally {
    await materialized.host?.dispose().catch(() => undefined)
    try {
      destroyWorkspace(materialized.root)
      destroyed = true
    } catch {
      /* 销毁失败也要如实反映，不能写成“已销毁”。 */
      destroyed = false
    }
  }

  if (body === undefined) {
    return {
      state: 'failed',
      error: failure ?? 'WORKSPACE_INVALID: 快照任务没有产出结果',
    }
  }

  const summary = [
    body.summary,
    body.redacted > 0 ? `已脱敏 ${body.redacted} 处` : undefined,
    destroyed ? '快照已销毁' : '快照销毁失败',
  ]
    .filter((part): part is string => part !== undefined && part !== '')
    .join(' · ')
  return {
    state: 'completed' as const,
    ...(summary === '' ? {} : { summary }),
    ...patchArtifact(body.patch, {
      dropped: body.dropped,
      redacted: body.redacted,
      workspaceDestroyed: destroyed,
    }),
  }
}

/** 目录名只接受安全字符；否则用哈希，避免 taskId 里的 `/` 把路径带出 incoming。 */
function incomingDirName(taskId: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) return taskId
  return `a2a-${createHash('sha256').update(taskId).digest('hex').slice(0, 16)}`
}

/**
 * 选执行 Agent。
 *
 * - 接收设置指定了名字：必须存在；
 * - 未指定：只有一个就用它；多个则拒绝（`NO_AGENT_CONFIGURED`），
 *   因为“猜一个 Agent 去跑别人的活”比直接拒绝危险得多。
 */
function resolveInboundAgent(db: Db, settings: InboundSettings | undefined): AgentRecord {
  const name = settings?.agentName
  if (name !== undefined && name !== '') return resolveAgent(db, name)
  const agents = listAgents(db)
  const first = agents[0]
  if (first === undefined) {
    throw new HubError('NO_AGENT_AVAILABLE', '本机还没有接入任何 Agent，入站任务无法执行')
  }
  if (agents.length > 1) {
    throw new HubError(
      'NO_AGENT_CONFIGURED',
      '本机有多个 Agent，请在「跨机连接 → 接收设置」里指定一个',
      { agents: agents.map((agent) => agent.name) },
    )
  }
  return first
}

function commandChecks(commands: readonly string[]): VerificationCheck[] {
  return commands.map(
    (cmd): VerificationCheck => ({
      kind: 'command',
      cmd,
      timeoutMs: VERIFY_TIMEOUT_MS,
      expect: { exitCode: 0 },
    }),
  )
}

function failureOf(result: { stopReason: string; verdict: string }): string {
  if (result.verdict === 'fail') return `验收未通过：${result.stopReason}`
  if (result.verdict === 'manual_required') return `无法自动验收：${result.stopReason}`
  return result.stopReason
}

function failureMessage(error: unknown): string {
  if (error instanceof HubError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** 由我们自己过滤后的 diff 产出交付物；空补丁不发（不可应用的产物不得算成功）。 */
function patchArtifact(
  patch: string,
  metadata?: Readonly<Record<string, unknown>>,
): { artifacts?: readonly InboundArtifact[] } {
  if (patch.trim() === '') return {}
  return {
    artifacts: [
      {
        artifactId: 'changes',
        form: 'patch',
        mediaType: 'text/x-diff',
        name: 'changes.patch',
        content: patch,
        ...(metadata === undefined ? {} : { metadata }),
      },
    ],
  }
}

/**
 * 从本地执行证据里派生交付物（仓库模式）。
 *
 * 只把**完整**的 diff 当作 `patch` 交付；被截断的 diff 交付出去也无法应用，
 * 宁可不发，让对方走人工验收（PRD §7.7：不可应用的产物不得算成功）。
 */
function artifactsOf(result: { evidence?: { diff?: string; diffTruncated?: boolean } }): {
  artifacts?: readonly InboundArtifact[]
} {
  const diff = result.evidence?.diff
  if (diff === undefined || diff.trim() === '' || result.evidence?.diffTruncated === true) {
    return {}
  }
  return patchArtifact(diff)
}
