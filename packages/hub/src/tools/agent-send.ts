import { type Static, Type } from 'typebox'
import { findAgentById } from '../agent/registry'
import { isPermissionMode } from '../policy/permission-mode'
import { getRun } from '../runs/store'
import { newId } from '../shared/id'
import { createAgentFolding } from './fold'
import { resolveScopedAgent } from './resolve-agent'
import { type ModernTool, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  runId: Type.String({ description: '上一个 run；用它续跑同一 agent 会话' }),
  text: Type.String(),
})

/**
 * `agent_send`：把后续指令发回同一个 agent 会话。
 *
 * ACP 一次 prompt 跑到底；这里用「新的 run + `session/resume`」实现续聊：
 * 上一个 run 结束后进程已退出，新进程 resume 会话再发 prompt。
 */
export function createAgentSendTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_send',
    label: 'Send to agent',
    description:
      'Continue an agent session with a follow-up instruction, reusing the prior run session (resume). Creates a new run.',
    promptSnippet: 'agent_send: 给上一个 agent 会话追加指令（新 run，续用 session）',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      const previous = getRun(ctx.db, raw.runId)
      if (previous === undefined) {
        return toolError({
          code: 'invalid_params',
          message: `run 不存在：${raw.runId}`,
          retryable: false,
        })
      }
      if (previous.sessionId === undefined) {
        return toolError({
          code: 'invalid_params',
          message: '该 run 没有可续的会话；请用 agent_start 新开一次',
          retryable: false,
        })
      }
      const agent = findAgentById(ctx.db, previous.agentId)
      const scoped = resolveScopedAgent(ctx.db, agent?.name, ctx.allowedAgents)
      if (agent === undefined || scoped === undefined) {
        return toolError({
          code: 'invalid_params',
          message: `原 agent 不在本会话可派活范围`,
          retryable: false,
        })
      }
      const permissionMode = isPermissionMode(previous.permissionMode)
        ? previous.permissionMode
        : ctx.permissionMode
      const model =
        previous.modelProvider !== undefined && previous.modelId !== undefined
          ? {
              provider: previous.modelProvider,
              model: previous.modelId,
              ...(previous.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: previous.reasoningEffort }),
            }
          : undefined

      const runId = newId()
      /* 卡片先出，run 行还没落库：此时不写 run_id（外键 chat_messages.run_id → runs.id），
         等 executor.start 建好 run 再补关联。 */
      const cardId = ctx.writer.open({
        agentName: agent.name,
        kind: 'tool',
        content: `继续 ${agent.name}`,
        detail: JSON.stringify({ runId, resumedFrom: previous.id }),
        status: 'running',
      })
      const folding = createAgentFolding({ writer: ctx.writer, runId, agentName: agent.name })
      try {
        await ctx.executor.start({
          threadId: previous.threadId,
          agent,
          prompt: raw.text,
          cwd: previous.cwd,
          permissionMode,
          runId,
          sessionId: previous.sessionId,
          ...(model === undefined ? {} : { model }),
          onEvent: folding.onEvent,
        })
        /* run 已落库：补上卡片与 run 的关联。 */
        ctx.writer.update(cardId, { runId })
        void ctx.executor
          .wait(runId)
          .then((result) => {
            ctx.writer.finalize(cardId, {
              status: result.ok ? 'ok' : 'error',
              detail: JSON.stringify({
                runId,
                status: result.status,
              }),
            })
            folding.dispose()
          })
          .catch(() => folding.dispose())
        return toolText({ ok: true, runId })
      } catch (error) {
        folding.dispose()
        return toolError({ code: 'agent_offline', message: String(error), retryable: true })
      }
    },
  }
}
