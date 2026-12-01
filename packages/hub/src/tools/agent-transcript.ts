import { type Static, Type } from 'typebox'
import { getRun } from '../runs/store'
import { readTranscriptPage } from '../runs/transcript'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  runId: Type.String(),
  offset: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number()),
})

/** `agent_transcript`：分页读取一次 run 的完整过程（大对象不进上下文）。 */
export function createAgentTranscriptTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_transcript',
    label: 'Read transcript',
    description: 'Read a page of the append-only transcript of a run.',
    promptSnippet: 'agent_transcript: 分页读某次 run 的完整过程',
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
      if (run.transcriptRef === undefined) {
        return toolText({ ok: true, entries: [], total: 0, nextOffset: null })
      }
      const page = readTranscriptPage(run.transcriptRef, raw.offset ?? 0, raw.limit ?? 50)
      return toolText({ ok: true, ...page })
    },
  }
}
