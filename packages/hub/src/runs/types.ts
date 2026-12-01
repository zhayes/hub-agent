/** 一次派活的不可改写事实。终态不回退；重试 = 新 run。 */

export type RunStatus = 'starting' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'interrupted'

export const TERMINAL_RUN_STATUSES = [
  'succeeded',
  'failed',
  'canceled',
  'interrupted',
] as const satisfies readonly RunStatus[]

export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number]

export function isTerminalRunStatus(status: string): status is TerminalRunStatus {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)
}

/** 执行器：本地 ACP 或远端 peer（A2A，尚未启用）。 */
export type ExecutorKind = 'local' | 'peer'

export interface RunModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 结构化错误：所有工具都返回这个形状，而不是抛裸异常。 */
export interface RunError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly provider?: string
  readonly model?: string
  readonly requestId?: string
  readonly hint?: string
}

export interface RunRecord {
  readonly id: string
  readonly jobId?: string
  readonly threadId: string
  readonly stepSeq: number
  readonly agentId: string
  readonly executorKind: ExecutorKind
  readonly peerId?: string
  readonly remoteTaskId?: string
  readonly remoteContextId?: string
  readonly remoteState?: string
  /** 远端真正的 agent 名（本地库只有 `peer:<id>` 占位行）。 */
  readonly remoteAgent?: string
  readonly eventCursor?: string
  readonly idempotencyKey: string
  readonly cwd: string
  readonly branch?: string
  readonly baseRef?: string
  readonly sessionId?: string
  readonly modelProvider?: string
  readonly modelId?: string
  readonly reasoningEffort?: string
  readonly permissionMode: string
  readonly status: RunStatus
  /** 人类可读的任务标题（派活 prompt 的首行）；任务清单里用它当行名。 */
  readonly label?: string
  /** 归属的任务清单项（对应 `jobs.plan_json` 里的 id）；缺省表示未绑定计划。 */
  readonly planItem?: string
  readonly stopReason?: string
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly errorRetryable?: boolean
  readonly resultText?: string
  readonly transcriptRef?: string
  /** 本次 run 改动的文件（任务条用来显示「N 个文件」）。 */
  readonly changedFiles?: string[]
  /** 验收结论：pass / fail（没跑验收就没有）。 */
  readonly verifyVerdict?: string
  readonly startedAt: string
  readonly endedAt?: string
}
