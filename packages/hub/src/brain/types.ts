/**
 * 决策层契约（runs-first）。
 *
 * Pi 不再是「输出 intent、由 Runtime 执行」的规划器，而是**直接用工具干活**：
 * 一次回合 = 一次 Pi session（带工具）跑到底，工具本身产生副作用。
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'

export interface BrainDelta {
  kind: 'text' | 'thinking'
  text: string
}

export type BrainDeltaSink = (delta: BrainDelta) => void

export interface BrainTurnInput {
  systemPrompt: string
  userPrompt: string
  tools: ToolDefinition<TSchema, unknown>[]
  /** 工作目录（决定 Pi 能看到哪些上下文文件；默认进程 cwd）。 */
  cwd?: string
  /** 用户取消：中止 Pi 回合，不再继续调模型/工具。 */
  signal?: AbortSignal
  /** 本回合使用的模型；缺省交给 Pi 的全局默认。 */
  model?: { providerId: string; modelId: string }
  /** 本回合使用的思考档；缺省交给 Pi 的全局默认。 */
  thinkingLevel?: string
}

export interface BrainTurnResult {
  /** 本回合助手的最终文本（可能为空：只调了工具没说话）。 */
  text: string
}

export interface OrchestratorBrain {
  run(input: BrainTurnInput, sink?: BrainDeltaSink): Promise<BrainTurnResult>
}
