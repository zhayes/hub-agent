import { type Static, Type } from 'typebox'
import { createJob, latestJobOfThread } from '../jobs/store'
import { listChatMessages } from '../storage/queries/chat'
import { ensureProject } from '../workspace/project'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  objective: Type.Optional(
    Type.String({ description: '剩下的工作要做成什么；缺省用最近一条用户消息' }),
  ),
  maxRuns: Type.Optional(
    Type.Number({ description: '预算：最多几次派活（缺省 30）', minimum: 1, maximum: 200 }),
  ),
})

/**
 * `run_in_background`：Pi 自己判断「这活还得跑很久」时，把当前会话转成后台任务。
 *
 * 为什么要有它：拆解归 Pi，什么时候值得无人值守也该归 Pi——用户不该被迫先点按钮。
 *
 * 三条边界：
 *   - 已经在后台任务里（`ctx.jobId` 有值）→ 拒绝，避免自我嵌套；
 *   - 这条会话已有未结束的 job → 拒绝，避免同会话两个 job 抢一条线程；
 *   - 真正开跑由 tick 负责：本回合把话说完就行，不要继续派活。
 */
export function createRunInBackgroundTool(ctx: ToolContext): ModernTool {
  return {
    name: 'run_in_background',
    label: 'Run in background',
    description:
      'Hand this conversation over to a background job when the remaining work is long (many files, repeated verification, waiting on builds). The daemon will keep advancing it unattended. Only call it once, then finish the current turn with a short note; do not dispatch more work afterwards.',
    promptSnippet:
      'run_in_background: 活还很长时把当前会话转成后台任务（之后不要再派活，本轮收尾）',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      if (ctx.jobId !== undefined) {
        return toolError({
          code: 'already_background',
          message: '当前已经在后台任务里跑，不需要再转一次',
          retryable: false,
        })
      }
      const worktree = ctx.worktree
      if (worktree === undefined || worktree === '') {
        return toolError({
          code: 'invalid_params',
          message: '会话没有工作区，无法转后台',
          retryable: false,
        })
      }
      const existing = latestJobOfThread(ctx.db, ctx.threadId)
      if (existing !== undefined) {
        return toolError({
          code: 'already_queued',
          message: `这条会话已经有未结束的后台任务（${existing.status}），直接用就好`,
          retryable: false,
        })
      }

      const prompt = (raw.objective ?? '').trim() || lastUserText(ctx) || '继续推进当前任务'
      const project = ensureProject(ctx.db, worktree)
      const job = createJob(ctx.db, {
        prompt,
        projectId: project.id,
        threadId: ctx.threadId,
        ...(raw.maxRuns === undefined ? {} : { budget: { maxRuns: raw.maxRuns } }),
      })
      ctx.onJobCreated?.(job)

      return toolText({
        ok: true,
        jobId: job.id,
        status: job.status,
        note: '已转后台：本轮请直接给出简短说明并结束，不要再派活或继续执行（后台 tick 会接手）。',
      })
    },
  }
}

/** 最近一条用户消息：没给 objective 时用它当后台任务的 prompt。 */
function lastUserText(ctx: ToolContext): string | undefined {
  const messages = listChatMessages(ctx.db, ctx.threadId, { limit: 40 })
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.role !== 'user' || message.kind !== 'text') continue
    const text = message.content.trim()
    if (text !== '') return text.slice(0, 2_000)
  }
  return undefined
}
