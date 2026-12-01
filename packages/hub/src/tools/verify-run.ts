import { join } from 'node:path'
import { type Static, Type } from 'typebox'
import { collectGitEvidence, type GitEvidence } from '../agent/acp/git-evidence'
import { AgentHost } from '../agent/host/agent-host'
import { recordRunVerification } from '../runs/ledger'
import { getRun } from '../runs/store'
import { runVerification } from '../verify/runner'
import type { VerificationCheck } from '../verify/types'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  runId: Type.String(),
  checks: Type.Array(Type.Any(), {
    description:
      '验收检查数组（command / fileExists / diffScope / noUnexpectedChange / llmReview）',
  }),
})

/**
 * `verify_run`：对一次 run 的 worktree 跑确定性验收。
 * 判定来自 Runtime 执行的检查，不采信 agent 自述。
 */
export function createVerifyRunTool(ctx: ToolContext): ModernTool {
  return {
    name: 'verify_run',
    label: 'Verify run',
    description: 'Run deterministic acceptance checks against a run worktree and return a verdict.',
    promptSnippet: 'verify_run: 对某次 run 跑验收检查',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      const run = getRun(ctx.db, raw.runId)
      if (run === undefined) {
        return toolError({
          code: 'invalid_params',
          message: `run 不存在：${raw.runId}`,
          retryable: false,
        })
      }
      if (run.executorKind === 'peer') {
        return toolError({
          code: 'invalid_params',
          message: '远端 run 的验收要在对端或拿回交付物后做；本地没有它的 worktree',
          retryable: false,
        })
      }
      const checks = raw.checks as VerificationCheck[]
      const host = new AgentHost({ provider: ctx.provider })
      try {
        const evidence = await collectGitEvidence(host, run.cwd, run.baseRef).catch(
          (): GitEvidence => ({}),
        )
        const outcome = await runVerification({
          runId: run.id,
          worktree: run.cwd,
          checks,
          changedFiles: evidence.changedFiles ?? [],
          artifactDir: join(ctx.home, 'artifacts', run.id),
          host,
        })
        recordRunVerification(ctx.db, run.id, {
          verdict: outcome.run.verdict,
          checks: outcome.run.checks,
        })
        return toolText({
          ok: outcome.run.verdict === 'pass',
          verdict: outcome.run.verdict,
          details: outcome.run.checks,
        })
      } catch (error) {
        return toolError({ code: 'unknown', message: String(error), retryable: false })
      } finally {
        await host.dispose().catch(() => undefined)
      }
    },
  }
}
