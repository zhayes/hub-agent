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
  | 'provider_unreachable'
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
    code: 'provider_unreachable',
    retryable: true,
    hint: '连不上 Agent 的服务端（网络/代理/防火墙）；先确认出网与代理配置再重试',
    pattern:
      /can'?t\s*reach|cannot\s+reach|unable\s+to\s+reach|could\s+not\s+connect|connection\s+(?:timed\s*out|refused|reset|closed)|network\s+(?:is\s+)?unreachable|check\s+your\s+network\s+connection|workspace\s+routing\s+discovery|\b(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EAI_AGAIN)\b|无法连接|网络不可达/i,
  },
  {
    code: 'model_not_found',
    retryable: true,
    hint: '该模型路由不可用，换模型或换 provider',
    pattern:
      /model\s*not\s*found|model_not_found|no\s*adapter|unknown\s*model|模型不存在|not\s+supported\s+when\s+using/i,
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

/**
 * Agent 自报失败的最大长度：真报错很短，长文多半是正文。
 */
const SELF_REPORT_MAX_CHARS = 600
/** 关键词必须在开头这一段里，避免正文引用了错误字样被误判。 */
const SELF_REPORT_HEAD_CHARS = 240

/**
 * 强信号：宁可漏判（当普通回答），不可误判（把真结果当失败）。
 *
 * 注意**不能**把 `workspace routing discovery` 当信号：codex 在 WebSocket 失败、
 * 回落到 HTTPS 时也会先发一条 `Warning: Falling back … workspace routing discovery failed`，
 * 而 HTTPS 随后可能成功。真正的失败一定会带 `can't reach` 这类断言。
 */
const SELF_REPORT_SIGNAL =
  /can'?t\s*reach|cannot\s+reach|unable\s+to\s+reach|could\s+not\s+connect|connection\s+(?:timed\s*out|refused|reset|closed)|network\s+(?:is\s+)?unreachable|check\s+your\s+network\s+connection|not\s+supported\s+when\s+using|failed\s+to\s+authenticate|authentication\s+failed|invalid\s+api\s+key|unauthori[sz]ed|forbidden|login\s+required|not\s+authenticated|\b(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EAI_AGAIN)\b|无法连接|网络不可达|连接超时|需要登录/i

/**
 * 识别「Agent 用 `end_turn` 把失败当正文交回来」的情况。
 *
 * 实测：codex 连不上服务端时不会报 ACP 错误，而是回一段
 * `Codex can't reach chatgpt.com … (workspace routing discovery timed out)`，
 * `stopReason` 仍是 `end_turn`。若直接当成功，run 会记成 `succeeded`，
 * 用户看到的是「跑完了但没结果」。
 *
 * 边界（与 PRD「验收不得自证」一致）：
 *   - 只在 `end_turn` 的最终文本上判定，**从不**因为 Agent 自称成功而放行任何验收；
 *   - 宁漏不误：先剔除 `Warning:` 开头的提示段（codex 的 websocket 回落、AGENTS.md
 *     超预算都走这个前缀，删掉它们才看得到真正的结论），再要求文本短、不含代码块、
 *     且**开头就命中**强信号；
 *   - 返回的错误码仍走 `classifyAgentError` 的同一套归一。
 */
export function classifyAgentSelfReport(text: string): RunError | undefined {
  const substance = stripWarnings(text.trim())
  if (substance === '' || substance.length > SELF_REPORT_MAX_CHARS) return undefined
  if (substance.includes('```')) return undefined

  const head = substance.slice(0, SELF_REPORT_HEAD_CHARS)
  if (!SELF_REPORT_SIGNAL.test(head)) return undefined
  return classifyAgentError({ message: head })
}

/** 掉以 `Warning:` 开头的提示段（按空行分段），其余原样保留。 */
function stripWarnings(text: string): string {
  if (!/^warning:/im.test(text)) return text
  return text
    .split(/\n{2,}/)
    .filter((part) => !/^warning:/i.test(part.trim()))
    .join('\n\n')
    .trim()
}
