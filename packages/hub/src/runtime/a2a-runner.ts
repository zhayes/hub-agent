import { createBrainFromEnv } from '../brain/create-brain'
import type { BrainBudget, OrchestratorBrain } from '../brain/types'
import type { VerificationCheck } from '../domain/entities'
import type { SandboxProvider } from '../sandbox/types'
import { HubError } from '../shared/errors'
import type { Db } from '../storage/db'
import { getInboundSettings, type InboundSettings } from '../storage/queries/a2a-remotes'
import type { InboundArtifact, InboundTaskRunner } from './a2a-executor'
import { type AgentRecord, listAgents, resolveAgent } from './agent-registry'
import { runGoalWithBrain } from './brain-run'
import { cancelTask } from './recovery/cancel'
import { setLeaseTaskId } from './workspace/lease'
import { abortWorktreeSession, createWorktreeSession } from './workspace/session'

/**
 * A2A 入站执行（PLAN-A2A-CONNECTIONS §4.8）。
 *
 * 与旧实现的关键差别，都是为了“连上之后真的能成功”：
 * 1. **接收方自己指定 Agent 与仓库**，而不是用 daemon 的 cwd；
 * 2. **每个任务一个 worktree**，并发任务互不覆盖；
 * 3. **默认带 diffScope 验收**，不再因为缺少 checks 而一律 `manual_required → FAILED`。
 *
 * 信任边界：B 只保证“执行完成 + 交付物完整”，**验收在 A**（ADR 0035）。
 * 所以这里的 diffScope 通过不等于任务做成，A 应用 patch 后仍要自己跑检查。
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

export function createInboundTaskRunner(deps: InboundRunnerDeps): InboundTaskRunner {
  const active = new Map<string, { contextId: string; localTaskId?: string }>()
  const maxConcurrency = deps.maxConcurrency ?? 2

  return {
    async run({ taskId, contextId, objective }) {
      if (active.size >= maxConcurrency) {
        return {
          state: 'failed',
          error: 'A2A_BUSY: 接收方正在处理其他委托，请稍后再试',
        }
      }
      const entry: { contextId: string; localTaskId?: string } = { contextId }
      active.set(taskId, entry)
      try {
        const settings = getInboundSettings(deps.db)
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

/**
 * 从本地执行证据里派生交付物。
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
  return {
    artifacts: [
      {
        artifactId: 'changes',
        form: 'patch',
        mediaType: 'text/x-diff',
        name: 'changes.patch',
        content: diff,
      },
    ],
  }
}
