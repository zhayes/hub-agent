/**
 * 会话与消息的领域类型（runs-first）。
 *
 * 与旧的「任务状态机」版本相比：
 *   - 不再有 goal/task/approval/clarification 外键；
 *   - 消息可以挂一次 `run`（`runId`），工具行用 `status` 表达 running/ok/error；
 *   - 流式中 `finalizedAt` 为 null，落定后写时间戳。
 */
import type { PermissionMode } from '../policy/permission-mode'

/** 品牌类型统一退化为 string：id 体系随任务域删除。 */
export type ChatThreadId = string
export type ChatMessageId = string
export type Timestamp = string

/** idle = 已创建但没有回合；不能当成「运行中」，否则空对话会一直转圈。 */
export type ChatThreadStatus = 'idle' | 'active' | 'waiting' | 'completed' | 'failed'

export type ChatRole = 'user' | 'assistant' | 'system'

/**
 * 一行可渲染内容。
 *
 * - `text`：正文（用户/助手）；
 * - `thought`：模型思考（可折叠）；
 * - `tool`：工具卡，`status` 为 pending / running / ok / error；
 * - `ask_user`：需要用户回答的问题（`detail` 里带 options）；
 * - `notice`：系统提示（模型切换、上下文重置等）；
 * - `error`：失败信息。
 */
export type ChatMessageKind = 'text' | 'thought' | 'tool' | 'ask_user' | 'notice' | 'error'

/** 工具卡状态。 */
export type ChatToolStatus = 'pending' | 'running' | 'ok' | 'error'

/** 会话级运行设置：只保留「允许参与本次运行的 Agent」。 */
export interface ChatRunSettings {
  agents: string[]
}

export const DEFAULT_RUN_SETTINGS: ChatRunSettings = {
  agents: [],
}

const MAX_AGENTS = 16

function readAgents(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  return [...new Set(names)].slice(0, MAX_AGENTS)
}

export function normalizeRunSettings(value: unknown): ChatRunSettings {
  if (value === null || typeof value !== 'object') return DEFAULT_RUN_SETTINGS
  const record = value as Record<string, unknown>
  return { agents: readAgents(record['agents']) }
}

export function parseRunSettings(raw: string | null | undefined): ChatRunSettings {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_RUN_SETTINGS
  try {
    return normalizeRunSettings(JSON.parse(raw))
  } catch {
    return DEFAULT_RUN_SETTINGS
  }
}

export function serializeRunSettings(settings: ChatRunSettings): string {
  return JSON.stringify(settings)
}

export interface ChatThread {
  id: ChatThreadId
  title: string
  /** 「转后台」后指向对应 job；undefined = 纯交互会话。 */
  jobId?: string
  status: ChatThreadStatus
  /** 本会话的工作区（绝对路径）。缺省表示不可执行，不回落进程 cwd。 */
  worktree?: string
  permissionMode: PermissionMode
  runSettings: ChatRunSettings
  archivedAt?: Timestamp
  createdAt: Timestamp
  updatedAt: Timestamp
}

export interface ChatMessage {
  id: ChatMessageId
  threadId: ChatThreadId
  /** 工具卡/文本所属的那次派活。 */
  runId?: string
  /** 每 thread 单调递增（单写者分配，唯一索引兜底）。 */
  seq: number
  /** 一个用户回合内的序号，同回合的消息共享。 */
  turnSeq: number
  role: ChatRole
  kind: ChatMessageKind
  content: string
  /** 结构化明细（工具入参/结果、ask_user options）。 */
  detail?: string
  agentName?: string
  /** tool 行：pending | running | ok | error。 */
  status?: ChatToolStatus
  /** null = 还在流；非 null = 已定稿。 */
  finalizedAt?: Timestamp
  createdAt: Timestamp
  updatedAt: Timestamp
}
