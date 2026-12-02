/**
 * Pi 原生工具的类型与公共上下文。
 *
 * 约定（docs/REFACTOR-RUNS.md §3.3）：
 *   - 所有工具遇到业务失败返回 `{ok:false,error}`，**不抛裸异常**；
 *   - `agent_start` 立即返回句柄，不阻塞；
 *   - `value` 一律回传 `agent_models` 给的原文（不透明串）。
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'
import type { JobRecord, PlanItem } from '../jobs/types'
import type { PermissionMode } from '../policy/permission-mode'
import type { RunExecutor } from '../runs/executor'
import type { RunError } from '../runs/types'
import type { SandboxProvider } from '../sandbox/types'
import type { Db } from '../storage/db'

/** 聊天写入门面：工具用它把工具卡/思考/提示落到会话里。 */
export interface ChatWriter {
  open(input: {
    runId?: string
    agentName?: string
    kind: 'text' | 'thought' | 'tool' | 'notice' | 'ask_user' | 'error'
    content: string
    detail?: string
    status?: string
  }): string
  /** `runId` 只在 run 行已落库后才能补写（外键 `chat_messages.run_id → runs.id`）。 */
  update(
    id: string,
    patch: { content?: string; detail?: string; status?: string; runId?: string },
  ): void
  finalize(id: string, patch?: { content?: string; detail?: string; status?: string }): void
}

/** 会话级 Agent 范围：`allowedAgents` 为空表示不限（与会话 run settings 同一口径）。 */
export interface ToolBudget {
  readonly maxRuns: number
  readonly maxWallClockSec: number
  readonly startedAt: string
  /** 本次 run 开始前已用的 run 数（快照）。 */
  readonly currentRuns: number
}

export interface ToolContext {
  db: Db
  provider: SandboxProvider
  executor: RunExecutor
  threadId: string
  turnSeq: number
  /** 会话工作区（绝对路径）；缺失时 agent_start 必须拒绝。 */
  worktree?: string
  permissionMode: PermissionMode
  /** 允许派活的 agent 名；空数组 = 不限。 */
  allowedAgents: string[]
  clientVersion: string
  /** HubAgent 运行目录（验收日志落这里）。 */
  home: string
  writer: ChatWriter
  /**
   * 向用户提问并阻塞等待回答。
   *
   * `extra` 会把结构化内容一并落到 `ask_user` 消息的 `detail` 里，供前端渲染成
   * 富卡片（目前用于「计划确认」：`form:'plan'` + `plan` + `why`）。
   */
  askUser(
    question: string,
    options?: string[],
    extra?: { form?: 'plan'; plan?: PlanItem[]; why?: string },
  ): Promise<string>
  signal?: AbortSignal
  /** 批处理：所属 job；run 会挂到它上面，供预算/闸门统计。 */
  jobId?: string
  /** 批处理预算；超了就拒绝派活。 */
  budget?: ToolBudget
  /** 批处理模式：ask_user 不阻塞，直接标记需要人工。 */
  batch?: boolean
  /** 回合里新建 job（`run_in_background`）时通知订阅者（SSE）。 */
  onJobCreated?: (job: JobRecord) => void
  /** 可用的远端连接（`agent_start(executor:'peer:<id>')`）；缺省不暴露。 */
  peers?: () => Array<{ id: string; displayName: string; enabled: boolean }>
}

export type ModernTool = ToolDefinition<TSchema, unknown>

/** 工具返回的统一文本封装（Pi 只认 content 数组）。 */
export function toolText(value: unknown): {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, never>
} {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    details: {},
  }
}

export function toolError(error: RunError): ReturnType<typeof toolText> {
  return toolText({ ok: false, error })
}

/** 把任意异常归一成 `RunError`（工具兜底用）。 */
export function asRunError(error: unknown): RunError {
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'unknown', message, retryable: false }
}
