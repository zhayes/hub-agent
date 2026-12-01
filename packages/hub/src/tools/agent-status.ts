import { type Static, Type } from 'typebox'
import { getRun } from '../runs/store'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({ runId: Type.String() })

/** `agent_status`：只读一次 run 的状态。 */
export function createAgentStatusTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_status',
    label: 'Agent status',
    description: 'Read the current status of a run.',
    promptSnippet: 'agent_status: 查看某次 run 的状态',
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
      return toolText({
        ok: true,
        status: run.status,
        executor: run.executorKind,
        ...(run.peerId === undefined ? {} : { peerId: run.peerId }),
        ...(run.remoteAgent === undefined ? {} : { remoteAgent: run.remoteAgent }),
        ...(run.remoteState === undefined ? {} : { remoteState: run.remoteState }),
        startedAt: run.startedAt,
        lastEventAt: run.endedAt ?? run.startedAt,
      })
    },
  }
}
