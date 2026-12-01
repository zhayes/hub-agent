import { type Static, Type } from 'typebox'
import { getAgentModelOptions } from '../agent/registry'
import { parseModelOptions } from './model-options'
import { resolveScopedAgent } from './resolve-agent'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({ agent: Type.String() })

/**
 * `agent_models`：读取 agent 广播的模型/provider/effort。
 * `value` 是不透明串，必须原样回传给 `agent_start` / `agent_set_model`。
 */
export function createAgentModelsTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_models',
    label: 'Agent models',
    description:
      'List providers, models and reasoning efforts an agent advertises. Use the returned `value` verbatim when switching models.',
    promptSnippet: 'agent_models: 查看某 agent 可选的 provider / 模型 / effort',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      const agent = resolveScopedAgent(ctx.db, raw.agent, ctx.allowedAgents)
      if (agent === undefined) {
        return toolError({
          code: 'invalid_params',
          message: `本会话没有可用的 agent：${raw.agent}`,
          retryable: false,
        })
      }
      const catalog = parseModelOptions(getAgentModelOptions(ctx.db, agent.id) ?? [])
      if (catalog.providers.length === 0) {
        return toolText({
          ok: true,
          providers: [],
          efforts: [],
          hint: '该 agent 尚未探测过模型；先执行 agent verify/probe 再重试。',
        })
      }
      return toolText({ ok: true, ...catalog })
    },
  }
}
