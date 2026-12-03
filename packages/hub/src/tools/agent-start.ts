import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { type Static, Type } from 'typebox'
import { ensurePeerAgent } from '../agent/registry'
import { getJob } from '../jobs/store'
import { isPermissionMode } from '../policy/permission-mode'
import { parseExecutorTarget } from '../runs/executor'
import { findRunBySession } from '../runs/store'
import type { RunError } from '../runs/types'
import { newId } from '../shared/id'
import { createAgentFolding } from './fold'
import { resolveScopedAgent } from './resolve-agent'
import { type ModernTool, type ToolBudget, type ToolContext, toolError, toolText } from './types'

const params = Type.Object({
  agent: Type.String({ description: 'agent 名称（见 agent_list）' }),
  prompt: Type.String({ description: '派给 agent 的任务描述' }),
  cwd: Type.Optional(Type.String({ description: '工作区绝对路径；缺省用会话工作区' })),
  model: Type.Optional(
    Type.Object(
      {
        provider: Type.String(),
        model: Type.String(),
      },
      { description: '模型路由；重试时换一个 provider/model 即可' },
    ),
  ),
  effort: Type.Optional(Type.String({ description: '推理档位（见 agent_models.efforts）' })),
  mode: Type.Optional(Type.String({ description: '权限档：read-only / workspace-write / full' })),
  sessionId: Type.Optional(
    Type.String({
      description: '续跑：复用上一个 run 的 session（不支持时自动退回 load / 新会话）',
    }),
  ),
  planItem: Type.Optional(
    Type.String({ description: '本次派活对应任务清单（update_plan）里的哪一项 id' }),
  ),
  executor: Type.Optional(
    Type.String({
      description: "本地（缺省 'local'）或远端：'peer:<连接 id>'（见 agent_list.peers）",
    }),
  ),
})

/** workspace 必须是绝对路径且已存在（拒绝回落到进程 cwd）。 */
function assertWorktree(dir: string): string | undefined {
  if (!isAbsolute(dir)) return undefined
  try {
    return statSync(dir).isDirectory() ? dir : undefined
  } catch {
    return undefined
  }
}

/**
 * `agent_start`：立即返回 run 句柄，prompt 在后台跑。
 * 完成通知由 `agent_wait` 或会话事件流交付。
 */
export function createAgentStartTool(ctx: ToolContext): ModernTool {
  return {
    name: 'agent_start',
    label: 'Start agent',
    description:
      'Dispatch work to an agent. Local by default; pass executor:"peer:<id>" to run it on a remote peer (see agent_list.peers). Returns immediately with a runId; poll agent_wait / agent_status for completion. On provider_quota, retry with a different model via agent_models.',
    promptSnippet: 'agent_start: 把一个任务派给本地 agent（立即返回 runId）',
    parameters: params,
    execute: async (_id, raw: Static<typeof params>) => {
      const target = parseExecutorTarget(raw.executor)
      if (target.kind === 'invalid') {
        return toolError({
          code: 'invalid_params',
          message: `未知的 executor：${target.value}（用 'local' 或 'peer:<id>'）`,
          retryable: false,
        })
      }

      /* 远端：agent 名由对端解析，本地只保证外键有占位行。 */
      const agent =
        target.kind === 'peer'
          ? raw.agent.trim() === ''
            ? undefined
            : { ...ensurePeerAgent(ctx.db, target.peerId), name: raw.agent.trim() }
          : resolveScopedAgent(ctx.db, raw.agent, ctx.allowedAgents)
      if (agent === undefined) {
        return toolError({
          code: 'invalid_params',
          message: `本会话没有可用的 agent：${raw.agent}`,
          retryable: false,
        })
      }
      const cwd = assertWorktree(raw.cwd ?? ctx.worktree ?? '')
      if (cwd === undefined) {
        return toolError({
          code: 'invalid_params',
          message: '没有可用的工作区（会话未选择文件夹或路径不存在）',
          retryable: false,
        })
      }
      const permissionMode = isPermissionMode(raw.mode) ? raw.mode : ctx.permissionMode

      /* 续用参数必须属于本会话的同一个 agent、同一个工作区，否则宁可报错也别串会话。 */
      if (raw.sessionId !== undefined && target.kind === 'local') {
        const previous = findRunBySession(ctx.db, agent.id, raw.sessionId)
        if (previous === undefined || previous.threadId !== ctx.threadId) {
          return toolError({
            code: 'invalid_params',
            message: 'sessionId 不属于本会话的该 agent；要新开就不要传 sessionId',
            retryable: true,
          })
        }
        if (previous.cwd !== cwd) {
          return toolError({
            code: 'invalid_params',
            message: `该 sessionId 的工作区是 ${previous.cwd}，与本次 ${cwd} 不一致；换目录必须新开`,
            retryable: true,
          })
        }
        if (ctx.executor.isActive(previous.id)) {
          return toolError({
            code: 'prompt_inflight',
            message: '该会话对应的 run 还在运行；用 agent_send 追加指令，或先 agent_wait 等它结束',
            retryable: true,
          })
        }
      }

      const budgetError = checkBudget(ctx.budget)
      if (budgetError !== undefined) return toolError(budgetError)

      const planError = checkPlan(ctx, raw.planItem)
      if (planError !== undefined) return toolError(planError)

      const runId = newId()
      const model =
        raw.model === undefined
          ? undefined
          : {
              provider: raw.model.provider,
              model: raw.model.model,
              ...(raw.effort === undefined ? {} : { reasoningEffort: raw.effort }),
            }

      /* 卡片先出，但 run 行还没落库：此时不能写 run_id（外键 chat_messages.run_id → runs.id），
         等 executor.start 建好 run 再补关联。runId 先放在 detail 里供 UI 用。 */
      const cardId = ctx.writer.open({
        agentName: agent.name,
        kind: 'tool',
        content: `交给 ${agent.name}`,
        detail: JSON.stringify({
          runId,
          cwd,
          ...(model === undefined ? {} : { model: `${model.provider}/${model.model}` }),
        }),
        status: 'running',
      })

      const folding = createAgentFolding({ writer: ctx.writer, runId, agentName: agent.name })
      try {
        const started = await ctx.executor.start({
          threadId: ctx.threadId,
          agent,
          prompt: raw.prompt,
          cwd,
          permissionMode,
          runId,
          ...(model === undefined ? {} : { model }),
          ...(raw.sessionId === undefined || target.kind === 'peer'
            ? {}
            : { sessionId: raw.sessionId }),
          ...(raw.planItem === undefined ? {} : { planItem: raw.planItem }),
          ...(ctx.jobId === undefined ? {} : { jobId: ctx.jobId }),
          ...(raw.executor === undefined ? {} : { executor: raw.executor }),
          onEvent: folding.onEvent,
        })
        /* run 已落库：补上卡片与 run 的关联，并把本次接续方式带给 UI。 */
        ctx.writer.update(cardId, {
          runId,
          detail: JSON.stringify({
            runId,
            cwd,
            ...(model === undefined ? {} : { model: `${model.provider}/${model.model}` }),
            ...(started.restored === undefined ? {} : { restored: started.restored }),
            ...(raw.sessionId === undefined ? {} : { sessionRequested: true }),
          }),
        })

        void ctx.executor
          .wait(runId)
          .then((result) => {
            ctx.writer.finalize(cardId, {
              status: result.ok ? 'ok' : 'error',
              detail: JSON.stringify({
                runId,
                status: result.status,
                ...(started.restored === undefined ? {} : { restored: started.restored }),
                ...(raw.sessionId === undefined ? {} : { sessionRequested: true }),
                ...(result.error === undefined ? {} : { error: result.error }),
              }),
            })
            folding.dispose()
          })
          .catch(() => folding.dispose())

        return toolText({
          ok: true,
          runId,
          ...(started.sessionId === undefined ? {} : { sessionId: started.sessionId }),
          worktree: started.cwd,
          ...(started.restored === undefined ? {} : { restored: started.restored }),
        })
      } catch (error) {
        folding.dispose()
        const runError =
          error instanceof Error && typeof (error as { code?: unknown }).code === 'string'
            ? ((error as { details?: { error?: unknown } }).details?.error as
                | { code: string; message: string; retryable: boolean }
                | undefined)
            : undefined
        ctx.writer.finalize(cardId, {
          status: 'error',
          detail: JSON.stringify({ runId, error: runError ?? String(error) }),
        })
        return toolError(
          runError ?? { code: 'agent_offline', message: String(error), retryable: true },
        )
      }
    },
  }
}

/** 批处理预算闸门：在工具层执行（不是提示词层），超额就拒绝派活。 */
function checkBudget(budget: ToolBudget | undefined): RunError | undefined {
  if (budget === undefined) return undefined
  if (budget.currentRuns >= budget.maxRuns) {
    return {
      code: 'budget_exhausted',
      message: `已达到最大 run 数 ${budget.maxRuns}`,
      retryable: false,
    }
  }
  const started = Date.parse(budget.startedAt)
  if (Number.isFinite(started) && Date.now() - started >= budget.maxWallClockSec * 1000) {
    return { code: 'budget_exhausted', message: '已超过墙钟预算', retryable: false }
  }
  return undefined
}

/**
 * 任务清单闸门：后台任务必须先 `update_plan` 再派活。
 *
 * 为什么要挡在工具层：光靠提示词，模型不调用就当没这回事，UI 上的任务条永远是空的。
 * 这里拦下后返回可重试的错误，模型下一轮就会先去申报。普通会话（无 job）不受影响。
 */
function checkPlan(ctx: ToolContext, planItem: string | undefined): RunError | undefined {
  if (ctx.jobId === undefined) return undefined
  const job = getJob(ctx.db, ctx.jobId)
  /* job 已经没了：不因为展示层拦住真正要干的活。 */
  if (job === undefined) return undefined
  if (job.plan.length === 0) {
    return {
      code: 'plan_required',
      message: '先调用 update_plan 申报任务清单（3–8 项），再用 agent_start 派活',
      retryable: true,
    }
  }
  if (planItem === undefined) return undefined
  if (job.plan.some((item) => item.id === planItem)) return undefined
  return {
    code: 'invalid_params',
    message: `planItem 不在清单里：${planItem}（可用：${job.plan.map((item) => item.id).join(', ')}）`,
    retryable: true,
  }
}
