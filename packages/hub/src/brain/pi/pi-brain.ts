import { HubError } from '../../shared/errors'
import type { BrainDeltaSink, BrainTurnInput, BrainTurnResult, OrchestratorBrain } from '../types'
import type { PiSessionFactory } from './session'

export interface PiBrainOptions {
  factory: PiSessionFactory
  cwd?: string
  agentDir?: string
}

/**
 * PiBrain：用 Pi SDK 的模型配置 / 认证 / session 跑一轮对话（带真实工具）。
 * 副作用由工具执行；这里只负责「跑一轮 + 流式回传 + 给出最终文本」。
 */
export class PiBrain implements OrchestratorBrain {
  private readonly factory: PiSessionFactory
  private readonly cwd: string
  private readonly agentDir: string | undefined

  constructor(options: PiBrainOptions) {
    this.factory = options.factory
    this.cwd = options.cwd ?? process.cwd()
    this.agentDir = options.agentDir
  }

  async run(input: BrainTurnInput, sink?: BrainDeltaSink): Promise<BrainTurnResult> {
    const session = await this.factory.create({
      cwd: input.cwd ?? this.cwd,
      systemPrompt: input.systemPrompt,
      tools: input.tools,
      ...(this.agentDir === undefined ? {} : { agentDir: this.agentDir }),
    })
    const unsubscribe = sink === undefined ? undefined : session.subscribe?.(sink)
    try {
      try {
        await session.prompt(input.userPrompt)
      } catch (error) {
        throw new HubError('BRAIN_UNAVAILABLE', 'Pi 模型调用失败', {
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      return { text: session.getLastAssistantText() ?? '' }
    } finally {
      unsubscribe?.()
      session.dispose()
    }
  }
}
