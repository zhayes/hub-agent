import { type Static, Type } from 'typebox'
import { setJobPlan } from '../jobs/store'
import type { PlanItem } from '../jobs/types'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  items: Type.Array(
    Type.Object({
      id: Type.Optional(
        Type.String({ description: '稳定 id（给 agent_start 的 planItem 用）；缺省按 p1..pN' }),
      ),
      title: Type.String({ description: '这一项要做什么（人类可读的一句话）' }),
    }),
    { minItems: 1, maxItems: 20 },
  ),
})

/**
 * `update_plan`：把任务清单报给 UI。
 *
 * 只服务后台任务（job）：清单落在 `jobs.plan_json`，前端在输入框上方画成
 * 「未开始 / 进行中 / 已完成」的清单。runtime 不解释它——谁在做哪一项，
 * 看 `agent_start.planItem` 绑定到哪个 run。
 *
 * 允许多次调用（整份替换）：中途发现拆得不对就重报一次。
 */
export function createUpdatePlanTool(ctx: ToolContext): ModernTool {
  return {
    name: 'update_plan',
    label: 'Update plan',
    description:
      'Declare (or revise) the task list of the current background job. Call it once before dispatching work, then pass each item id to agent_start as planItem.',
    promptSnippet: 'update_plan: 申报/修订后台任务的任务清单（items: [{id?, title}]）',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      if (ctx.jobId === undefined) {
        return toolError({
          code: 'invalid_params',
          message: '当前会话没有后台任务，不需要任务清单；直接做即可',
          retryable: false,
        })
      }
      const items: PlanItem[] = raw.items.map((item, index) => ({
        id: item.id === undefined || item.id.trim() === '' ? `p${index + 1}` : item.id.trim(),
        title: item.title.trim().slice(0, 120),
      }))
      const updated = setJobPlan(ctx.db, ctx.jobId, items)
      if (updated === undefined) {
        return toolError({
          code: 'not_found',
          message: '后台任务已不存在',
          retryable: false,
        })
      }
      return toolText({
        ok: true,
        items: updated.plan.map((item) => ({ id: item.id, title: item.title })),
      })
    },
  }
}
