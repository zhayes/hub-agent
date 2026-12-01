import { type Static, Type } from 'typebox'
import { type ModernTool, type ToolContext, toolText } from './types'

const params = Type.Object({
  runId: Type.String(),
  timeoutMs: Type.Optional(Type.Number({ description: '最多等多久；超时返回 status=running' })),
})

/** `agent_wait`：等 run 结束（或超时）。 */
export function createAgentWaitTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_wait',
    label: 'Wait for agent',
    description:
      'Wait until a run reaches a terminal status (or the timeout elapses). Returns the error with a structured code so you can decide whether to switch model or agent.',
    promptSnippet: 'agent_wait: 等 run 结束并拿到结果/错误码',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      const result = await ctx.executor.wait(raw.runId, raw.timeoutMs)
      return toolText({
        ok: result.ok,
        status: result.status,
        ...(result.timeout === true ? { timeout: true } : {}),
        ...(result.stopReason === undefined ? {} : { stopReason: result.stopReason }),
        ...(result.resultText === undefined ? {} : { result: result.resultText }),
        ...(result.error === undefined ? {} : { error: result.error }),
      })
    },
  }
}
