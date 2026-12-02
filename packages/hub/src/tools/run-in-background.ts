import { type Static, Type } from 'typebox'
import { createJob, getJob, latestJobOfThread, setJobPlan } from '../jobs/store'
import type { PlanItem } from '../jobs/types'
import { listChatMessages } from '../storage/queries/chat'
import { ensureProject } from '../workspace/project'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  objective: Type.Optional(
    Type.String({ description: '剩下的工作要做成什么；缺省用最近一条用户消息' }),
  ),
  plan: Type.Array(
    Type.Object({
      id: Type.Optional(
        Type.String({ description: '稳定 id（给 agent_start 的 planItem 用）；缺省按 p1..pN' }),
      ),
      title: Type.String({ description: '这一项要做什么（人类可读的一句话）' }),
    }),
    {
      minItems: 1,
      maxItems: 20,
      description: '任务拆解。**会先展示给用户确认**，同意后才转后台执行。',
    },
  ),
  maxRuns: Type.Optional(
    Type.Number({ description: '预算：最多几次派活（缺省 30）', minimum: 1, maximum: 200 }),
  ),
})

/** 用户对计划的肯定回答（按钮回传「同意」，也兼容自由输入）。 */
const APPROVE = new Set(['同意', '批准', '确定', '执行', '开始', '继续', 'approve', 'ok', 'yes'])

function isApproved(answer: string): boolean {
  const value = answer.trim().toLowerCase()
  if (value === '') return false
  if (APPROVE.has(value)) return true
  return value.startsWith('同意') || value.startsWith('批准') || value.startsWith('approve')
}

function normalizePlan(items: readonly { id?: string; title: string }[]): PlanItem[] {
  return items
    .map((item, index) => ({
      id: item.id === undefined || item.id.trim() === '' ? `p${index + 1}` : item.id.trim(),
      title: item.title.trim().slice(0, 120),
    }))
    .filter((item) => item.title !== '')
}

/**
 * `run_in_background`：把长任务转成后台 job。
 *
 * 流程（用户要的是「先知会、再执行」）：
 *   1. Pi 给出拆解计划，工具把计划作为一张「待确认」卡片落到会话里并**阻塞等待**；
 *   2. 用户点「同意」后才 `createJob`（清单预置），此时输入框上方的任务条才出现；
 *   3. 用户点「拒绝」则不建 job，计划作废，Pi 不要继续派活。
 *
 * 三条边界不变：不自我嵌套、不重复建 job、prompt 落到最近一条用户消息。
 */
export function createRunInBackgroundTool(ctx: ToolContext): ModernTool {
  return {
    name: 'run_in_background',
    label: 'Run in background',
    description:
      'Hand this conversation over to a background job when the remaining work is long (many files, repeated verification, waiting on builds). You MUST pass a concrete `plan` (3–8 items). The plan is shown to the user for confirmation first; only after they agree is the job created. After calling this, finish the current turn with a short note; do not dispatch more work.',
    promptSnippet:
      'run_in_background: 活还很长时，给出拆解计划并等用户确认，通过后转后台任务（之后本轮收尾）',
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

      const plan = normalizePlan(raw.plan)
      if (plan.length === 0) {
        return toolError({
          code: 'invalid_params',
          message: 'plan 不能为空：先给出 3–8 项可验收的任务拆解',
          retryable: true,
        })
      }

      const objective = (raw.objective ?? '').trim() || lastUserText(ctx) || '继续推进当前任务'

      /* 先把计划交给用户确认：同意才建 job。 */
      const answer = await ctx.askUser('确认按以下计划开始后台执行？', ['同意', '拒绝'], {
        form: 'plan',
        plan,
        why: objective,
      })
      if (!isApproved(answer)) {
        return toolText({
          ok: false,
          rejected: true,
          message: '用户拒绝了这个计划；不要创建后台任务，也不要继续派活。',
        })
      }

      const project = ensureProject(ctx.db, worktree)
      const job = createJob(ctx.db, {
        prompt: objective,
        projectId: project.id,
        threadId: ctx.threadId,
        ...(raw.maxRuns === undefined ? {} : { budget: { maxRuns: raw.maxRuns } }),
      })
      /* 计划随 job 一起落库：用户已在确认卡片上看到的就是最终清单。 */
      setJobPlan(ctx.db, job.id, plan)
      const planned = getJob(ctx.db, job.id) ?? job
      ctx.onJobCreated?.(planned)

      return toolText({
        ok: true,
        jobId: planned.id,
        status: planned.status,
        plan: planned.plan.map((item) => ({ id: item.id, title: item.title })),
        note: '已按确认的计划转后台：本轮请直接给出简短说明并结束，不要再派活或继续执行（后台 tick 会接手）。',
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
