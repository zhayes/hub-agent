import type { ApprovalStatus, ExecutionStatus, SubtaskStatus, TaskStatus } from '../domain/status'

/**
 * Brain 层契约（PRD §6.10 / ARCHITECTURE §5）。
 *
 * 这个目录只能看到渲染好的快照与结构化 intent，拿不到 DB、文件或 shell。
 */

export interface BrainBudget {
  /** 单回合最大动作数 */
  maxActions: number
  /** 单回合输入 token 估算上限 */
  maxInputTokens: number
  /** 单回合输出 token 上限（当前用于约束/记录，不强制截断） */
  maxOutputTokens: number
  /** 单回合墙钟超时 */
  timeoutMs: number
}

export const DEFAULT_BRAIN_BUDGET: BrainBudget = {
  maxActions: 16,
  maxInputTokens: 32_000,
  maxOutputTokens: 4_000,
  timeoutMs: 90_000,
}

export interface AgentSummary {
  id: string
  name: string
  status: string
  capabilities?: unknown
}

/**
 * 可委托的远程 HubAgent 对端（只读快照，A3）。
 *
 * 只给 Brain 看“能委托给谁”；能力声明不代表授权或质量（PRD §7.2）。
 * `id` 是**本机**给对端起的 peerId，不是对端自报的名字（ADR 0026）。
 */
export interface RemotePeerSummary {
  id: string
  displayName: string
  /** 对端公开给本机的能力白名单；缺省表示未声明。 */
  capabilities?: unknown
}

export interface ExecutionView {
  id: string
  status: ExecutionStatus
  /**
   * Agent 侧的会话标识。留着它才能事后去 Agent 那边回查原会话
   * （ACP `session/load`），与本地 transcript 互为补充。
   */
  sessionId?: string
  evidence?: {
    branch?: string
    commitSha?: string
    diffstat?: string
    changedFiles?: string[]
    transcriptRef?: string
    /** Agent 的最终回答（已按 Brain 上下文预算截断，见 buildBrainInput）。 */
    result?: string
    resultTruncated?: boolean
  }
  verification?: {
    verdict: 'pass' | 'fail' | 'manual_required'
  }
}

export interface SubtaskView {
  id: string
  title: string
  description: string
  status: SubtaskStatus
  required: boolean
  execution?: ExecutionView
}

export interface TaskView {
  id: string
  title: string
  status: TaskStatus
  subtasks: SubtaskView[]
}

export interface PendingDecisionView {
  id: string
  reason: string
  createdAt: string
}

/** Brain 在生成过程中流出的增量：Chat 用来做逐字回复。 */
export interface BrainDelta {
  kind: 'text' | 'thinking'
  text: string
}

export type BrainDeltaSink = (delta: BrainDelta) => void

/** 控制台对话的最近若干轮；只带用户可见文本，不带工具流水。 */
export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

/**
 * 本会话此前一次成功执行的「目录项」。
 *
 * 它不是材料，只是目录：`preview` 只为让 Brain 认出是哪份，
 * 真正要读内容必须调 `read_result({ subtaskId })`（全文不进 prompt）。
 */
export interface HistoryResultRow {
  subtaskId: string
  taskId: string
  title: string
  agentName: string
  /** 未截断时的真实字数。 */
  chars: number
  /** 前若干字（缺省 300）。 */
  preview: string
}

export interface BrainHistory {
  results: HistoryResultRow[]
}

/**
 * 只给元工具用、**不进 prompt** 的回合上下文。
 *
 * `BrainInput` 会被 `JSON.stringify` 进用户提示，所以大文本不能放那里；
 * 全文通过这个旁路交给元工具，由模型主动读取（ADR 0037）。
 */
export interface BrainTurnContext {
  /** subtaskId → 该执行的完整回答（证据上限 16k）。 */
  results?: ReadonlyMap<string, string>
}

export interface BrainInput {
  goal: {
    id: string
    title: string
    intent: string
    status: string
  }
  /**
   * 本会话的工作区（绝对路径）。
   *
   * 没这个字段时 Brain 只能按 daemon 的 `process.cwd()` 猜“当前项目”，
   * 已经真实发生过“会话选了 A 目录，Brain 却去 review HubAgent 自己”的事故。
   */
  workspace?: { path: string }
  planRevision: number
  /** Chat 入口的对话历史；`hubagent run` 等任务路径不传。 */
  conversation?: ChatTurn[]
  /**
   * 本会话此前成功执行的「目录项」。
   *
   * 只放 id / 标题 / agent / 字数 / 前 300 字——让 Brain 知道“有哪些原文可读”，
   * 全文不进 prompt（见 ADR 0037）；`read_result` 元工具按 id 取全文。
   */
  history?: BrainHistory
  tasks: TaskView[]
  agents: AgentSummary[]
  /** 可委托的远程对端；没有配置时省略，Brain 也就看不到任何 peer。 */
  peers?: readonly RemotePeerSummary[]
  pending: PendingDecisionView[]
  approvals: Array<{
    id: string
    status: ApprovalStatus
    reason: string
    resource: string
  }>
  budget: BrainBudget
  stateVersion: number
}

export interface SubtaskDraft {
  title: string
  description: string
  requiredCapabilities: string[]
  maxAttempts?: number
  /**
   * 依赖哪些兄弟子任务（按同一次 revise_plan 里的 title 引用）。
   *
   * 缺省或空 = 互不依赖，Runtime 可以在安全前提下同时执行；
   * 写了就等这些子任务完成后再派。这是 Brain 表达“能不能并行”的唯一入口，
   * 调度顺序由 Runtime 按依赖 + 安全边界决定，Brain 不直接指挥并发。
   */
  dependsOn?: string[]
  /**
   * 只读子任务（评审、检索、分析、对比）。
   *
   * Runtime 用只读沙箱档位**强制**执行，所以这类子任务彼此可以并行，
   * 不会因为两个 Agent 同时写一个 worktree 而互相覆盖。声明了就一定只读：
   * 越权的写入会被沙箱拒绝，而不是靠 Agent 自觉。
   */
  readOnly?: boolean
}

export interface DelegateRequest {
  subtaskId: string
  objective: string
  /** 本地 Agent（与 `peerId` 互斥）。 */
  agentId?: string
  /**
   * 远程 HubAgent 对端的 peerId（与 `agentId` 互斥，A3）。
   *
   * 表达“把这件活委托给另一台机器上的 HubAgent”；Runtime 只提交、不阻塞回合，
   * 远端结果由对账推进，且仍要本地验收（PRD §7.7）。
   */
  peerId?: string
}

export type BrainAction =
  /** 直接回复用户，不建任务（对话模式的主路径）。 */
  | { type: 'reply'; text: string }
  | { type: 'revise_plan'; subtasks: SubtaskDraft[]; reason: string }
  | { type: 'delegate'; request: DelegateRequest }
  | { type: 'cancel'; executionId: string; reason: string }
  | { type: 'accept'; subtaskId: string; rationale: string }
  | { type: 'reject'; subtaskId: string; reason: string; next: 'retry' | 'replan' }
  | {
      type: 'request_human'
      kind?: 'clarify' | 'decide'
      question: string
      options?: string[]
      questionId?: string
      executionId?: string
    }
  | { type: 'finish'; summary: string }

export type DecisionRecordType =
  | 'decompose'
  | 'select_agent'
  | 'replan'
  | 'retry'
  | 'abort'
  | 'merge'
  | 'accept_result'

export interface DecisionRationale {
  type: DecisionRecordType
  rationale: string
  alternatives?: string[]
}

export interface DecisionRecord {
  id: string
  goalId: string
  planRevision?: number
  type: DecisionRecordType
  rationale: string
  inputs: Record<string, unknown>
  alternatives?: string[]
  decidedAt: string
}

export interface Clarification {
  id: string
  goalId: string
  kind: 'clarify' | 'decide'
  executionId?: string
  question: string
  options: string[]
  status: 'pending' | 'answered' | 'expired'
  answer?: string
  answeredBy?: 'human'
  createdAt: string
  expiresAt: string
  answeredAt?: string
}

export interface OrchestratorBrain {
  step(input: BrainInput, sink?: BrainDeltaSink, context?: BrainTurnContext): Promise<BrainAction[]>
  explain(input: BrainInput): Promise<DecisionRationale[]>
}
