import { type Static, Type } from 'typebox'
import { collectGitEvidence } from '../agent/acp/git-evidence'
import { AgentHost } from '../agent/host/agent-host'
import { getRun } from '../runs/store'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({ runId: Type.String() })

/** `git_diff`：看一次 run 在 worktree 里改了什么（证据面）。 */
export function createGitDiffTool(ctx: ToolContext): ModernTool {
  return {
    name: 'git_diff',
    label: 'Git diff',
    description: 'Show changed files, diffstat and (capped) patch produced by a run.',
    promptSnippet: 'git_diff: 查看某次 run 改了哪些文件',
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
          message: '远端 run 的改动在对端，本地没有 worktree 可查；用 agent_wait 拿交付物',
          retryable: false,
        })
      }
      const host = new AgentHost({ provider: ctx.provider })
      try {
        const evidence = await collectGitEvidence(host, run.cwd, run.baseRef)
        return toolText({
          ok: true,
          files: evidence.changedFiles ?? [],
          ...(evidence.diffstat === undefined ? {} : { diffstat: evidence.diffstat }),
          ...(evidence.diff === undefined ? {} : { patch: evidence.diff }),
          ...(evidence.diffTruncated === true ? { diffTruncated: true } : {}),
          ...(evidence.branch === undefined ? {} : { branch: evidence.branch }),
        })
      } catch (error) {
        return toolError({ code: 'unknown', message: String(error), retryable: false })
      } finally {
        await host.dispose().catch(() => undefined)
      }
    },
  }
}
