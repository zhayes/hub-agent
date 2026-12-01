/**
 * 工具注册表：一次会话回合可用的全部 Pi 原生工具。
 *
 * 不在 `index.ts` 里重导出（R7 禁止 barrel），这里只做**装配**：
 * 每个工具一个文件，注册表把它们拼起来。
 */

import { createAgentCancelTool } from './agent-cancel'
import { createAgentListTool } from './agent-list'
import { createAgentModelsTool } from './agent-models'
import { createAgentSendTool } from './agent-send'
import { createAgentSetModelTool } from './agent-set-model'
import { createAgentStartTool } from './agent-start'
import { createAgentStatusTool } from './agent-status'
import { createAgentTranscriptTool } from './agent-transcript'
import { createAgentWaitTool } from './agent-wait'
import { createAskUserTool } from './ask-user'
import { createGitDiffTool } from './git-diff'
import { createRunInBackgroundTool } from './run-in-background'
import type { ModernTool, ToolContext } from './types'
import { createUpdatePlanTool } from './update-plan'
import { createVerifyRunTool } from './verify-run'

export interface ToolSet {
  tools: ModernTool[]
  /** 按名索引（判断某次调用是不是派活/等待用）。 */
  byName: Map<string, ModernTool>
}

export function createTools(ctx: ToolContext): ToolSet {
  const tools: ModernTool[] = [
    createAgentListTool(ctx),
    createAgentModelsTool(ctx),
    createAgentStartTool(ctx),
    createAgentStatusTool(ctx),
    createAgentWaitTool(ctx),
    createAgentSendTool(ctx),
    createAgentCancelTool(ctx),
    createAgentSetModelTool(ctx),
    createAgentTranscriptTool(ctx),
    createGitDiffTool(ctx),
    createVerifyRunTool(ctx),
    createUpdatePlanTool(ctx),
    createRunInBackgroundTool(ctx),
    createAskUserTool(ctx),
  ]
  return { tools, byName: new Map(tools.map((tool) => [tool.name, tool])) }
}
