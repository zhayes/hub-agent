import { type Static, Type } from 'typebox'
import { asRunError, type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  runId: Type.String(),
  provider: Type.String(),
  model: Type.String(),
  effort: Type.Optional(Type.String()),
})

/** `agent_set_model`：切换在跑会话的模型（已结束的 run 请用新的 agent_start）。 */
export function createAgentSetModelTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_set_model',
    label: 'Set model',
    description:
      'Switch the model of a running session. For a finished run, dispatch a new agent_start with the new model instead.',
    promptSnippet: 'agent_set_model: 切换在跑会话的模型',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      try {
        await ctx.executor.setModel(raw.runId, raw.provider, raw.model, raw.effort)
        return toolText({ ok: true })
      } catch (error) {
        return toolError(asRunError(error))
      }
    },
  }
}
