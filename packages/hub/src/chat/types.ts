/**
 * 会话与消息的领域类型。
 *
 * 从 `domain/chat.ts` 迁出：任务域（goal/task）字段已删除，改为
 * 「会话可挂一个 job」+「消息可挂一次 run」。
 */
import type { PermissionMode } from '../policy/permission-mode'

/** 品牌类型统一退化为 string：任务域的 id 体系已随状态机删除。 */
export type ChatThreadId = string
export type ChatMessageId = string
export type Timestamp = string

/** idle = 已创建但没有回合；不能当成「运行中」，否则空对话会一直转圈。 */
export type ChatThreadStatus = 'idle' | 'active' | 'waiting' | 'completed' | 'failed'

export type ChatRole = 'user' | 'assistant' | 'system'

/** 一行可渲染内容。`text`/`thought`/`tool`/`ask_user`/`notice` 是新模型的种类。 */
export type ChatMessageKind =
  | 'text'
  | 'thought'
  | 'tool'
  | 'ask_user'
  | 'notice'
  | 'error'

/** 交付方式（只保留用户能真正拿走的两种）。 */
export type DeliveryMode = 'branch-only' | 'patch-export'

export function isDeliveryMode(value: unknown): value is DeliveryMode {
  return value === 'branch-only' || value === 'patch-export'
}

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
  /** 「转后台」后指向对应 job；null/undefined = 纯交互会话。 */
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
  seq: number
  turnSeq: number
  role: ChatRole
  kind: ChatMessageKind
  content: string
  /** 结构化明细（工具入参/结果 JSON）。 */
  detail?: string
  agentName?: string
  /** tool 行：pending | running | ok | error。 */
  status?: string
  /** null = 还在流；非 null = 已定稿。 */
  finalizedAt?: Timestamp
  createdAt: Timestamp
  updatedAt: Timestamp
}

/** 进度阶段（旧 UI 用；Step 3 收敛为 tool/thought/text）。 */
export type ChatProgressStage =
  | 'thinking'
  | 'planned'
  | 'dispatching'
  | 'retrying'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'tool'
  | 'thought'
  | 'output'
