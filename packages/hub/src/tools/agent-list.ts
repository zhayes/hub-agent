import { Type } from 'typebox'
import { scopedAgents } from './resolve-agent'
import type { ModernTool, ToolContext } from './types'
import { toolText } from './types'

/** `agent_list`：列出本会话可派活的本地 agent。 */
export function createAgentListTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_list',
    label: 'List agents',
    description: 'List local agents available in this conversation and their status.',
    promptSnippet: 'agent_list: 列出可派活的本地 agent（名字 + 状态）',
    parameters: Type.Object({}),
    execute: async () =>
      toolText({
        ok: true,
        agents: scopedAgents(ctx.db, ctx.allowedAgents).map((agent) => ({
          id: agent.id,
          name: agent.name,
          status: agent.status,
        })),
        ...(ctx.peers === undefined
          ? {}
          : {
              peers: ctx
                .peers()
                .filter((peer) => peer.enabled)
                .map((peer) => ({
                  id: peer.id,
                  displayName: peer.displayName,
                  executor: `peer:${peer.id}`,
                })),
            }),
      }),
  }
}
