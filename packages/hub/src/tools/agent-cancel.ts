import { type Static, Type } from 'typebox'
import { type ModernTool, type ToolContext, toolText } from './types'

const params = Type.Object({
  runId: Type.String(),
  reason: Type.Optional(Type.String()),
})

/** `agent_cancel`：请求取消一次 run（协议取消 + 宽限断开）。 */
export function createAgentCancelTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_cancel',
    label: 'Cancel run',
    description: 'Request cancellation of a running run.',
    promptSnippet: 'agent_cancel: 取消一次 run',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      const ok = await ctx.executor.cancel(raw.runId, raw.reason)
      return toolText({ ok })
    },
  }
}
