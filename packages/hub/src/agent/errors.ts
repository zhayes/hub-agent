/**
 * 把 agent 侧失败翻译成结构化错误。
 *
 * dsh 把 provider 失败包成 JSON-RPC internal error，message 形如
 * `turn failed: Insufficient Balance (request_id: ...)`；这里只做「文本 → 错误码」的
 * 归一，**不猜业务语义**。判定顺序即优先级。
 */
import type { RunError } from '../runs/types'

export type AgentErrorCode =
  | 'provider_quota'
  | 'provider_rate_limit'
  | 'provider_auth'
  | 'model_not_found'
  | 'agent_offline'
  | 'agent_crash'
  | 'sandbox_denied'
  | 'timeout'
  | 'session_gone'
  | 'prompt_inflight'
  | 'invalid_params'
  | 'unknown'

interface Rule {
  readonly code: AgentErrorCode
  readonly retryable: boolean
  readonly hint: string
  readonly pattern: RegExp
}

/** 顺序敏感：额度先于限流，认证先于「模型不存在」。 */
const RULES: readonly Rule[] = [
  {
    code: 'provider_quota',
    retryable: true,
    hint: '该 provider 额度耗尽，可换 provider 或换模型后重试',
    pattern: /insufficient\s*balance|insufficient_quota|\bquota\b|\b402\b|余额不足|额度/i,
  },
  {
    code: 'provider_rate_limit',
    retryable: true,
    hint: 'provider 限流，退避后重试',
    pattern: /rate\s*limit|too\s*many\s*requests|\b429\b/i,
  },
  {
    code: 'provider_auth',
    retryable: false,
    hint: '凭据无效或过期，需要重新登录 / 配置 API key',
    pattern:
      /\b401\b|\b403\b|unauthor|forbidden|sign\s*in\s*required|authentication\s*required|not\s*authenticated|login\s*required|需要登录/i,
  },
  {
    code: 'model_not_found',
    retryable: true,
    hint: '该模型路由不可用，换模型或换 provider',
    pattern: /model\s*not\s*found|model_not_found|no\s*adapter|unknown\s*model|模型不存在/i,
  },
  {
    code: 'sandbox_denied',
    retryable: false,
    hint: '被沙箱拒绝，需要人工确认或放开对应范围',
    pattern: /sandbox_denied|operation\s*not\s*permitted|eacces|permission\s*denied/i,
  },
  {
    code: 'session_gone',
    retryable: true,
    hint: '会话已失效；续跑会降级为新会话（上下文重置）',
    pattern: /session\s*not\s*found|session\s*gone|no\s*such\s*session|unknown\s*session/i,
  },
  {
    code: 'prompt_inflight',
    retryable: false,
    hint: '该会话已有进行中的请求，等待其结束后再发',
    pattern: /already\s*in\s*flight/i,
  },
  {
    code: 'timeout',
    retryable: true,
    hint: '执行超时，可换模型或重派',
    pattern: /timed?\s*out|timeout|超时/i,
  },
  {
    code: 'agent_offline',
    retryable: true,
    hint: 'agent 进程未能启动，检查命令与安装路径',
    pattern: /spawn|enoent|not\s*found:.*acp|agent\s*offline|启动失败/i,
  },
  {
    code: 'agent_crash',
    retryable: true,
    hint: 'agent 进程异常退出，可重派或换 agent',
    pattern: /process\s*exited|exit\s*code|stdout|output_limit|killed|崩溃/i,
  },
  {
    code: 'invalid_params',
    retryable: false,
    hint: '参数不合法，修正后重试',
    pattern: /invalid\s*params|-32602|参数/i,
  },
]

const REQUEST_ID = /request[_\s-]?id["':=\s]+([A-Za-z0-9._-]+)/i

export interface ClassifyInput {
  readonly message?: string
  readonly provider?: string
  readonly model?: string
}

/**
 * @param input 原始错误文本（ACP message / stderr / 进程退出原因）
 * @returns 结构化错误；无法归类时为 `unknown`，`retryable=false`
 */
export function classifyAgentError(input: ClassifyInput): RunError {
  const message = (input.message ?? '').trim()
  const requestId = REQUEST_ID.exec(message)?.[1]

  const base = {
    message: message === '' ? 'unknown agent failure' : message,
    ...(input.provider === undefined ? {} : { provider: input.provider }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(requestId === undefined ? {} : { requestId }),
  }

  for (const rule of RULES) {
    if (rule.pattern.test(message)) {
      return { code: rule.code, retryable: rule.retryable, hint: rule.hint, ...base }
    }
  }

  return {
    code: 'unknown',
    retryable: false,
    hint: '未识别的失败；先看 transcript 与 stderr',
    ...base,
  }
}
