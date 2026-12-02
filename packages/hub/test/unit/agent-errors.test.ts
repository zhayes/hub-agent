import { describe, expect, it } from 'vitest'
import { classifyAgentError, classifyAgentSelfReport } from '../../src/agent/errors'

describe('agent error 分类', () => {
  it('额度不足（dsh 的真实返回）', () => {
    const e = classifyAgentError({
      message:
        'turn failed: Insufficient Balance (request_id: 1532b6be-2c6a-41d4-8211-95ad5be237b5)',
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
    })
    expect(e.code).toBe('provider_quota')
    expect(e.retryable).toBe(true)
    expect(e.requestId).toBe('1532b6be-2c6a-41d4-8211-95ad5be237b5')
    expect(e.provider).toBe('deepseek-official')
  })

  it('限流可重试', () => {
    expect(classifyAgentError({ message: 'HTTP 429 Too Many Requests' }).code).toBe(
      'provider_rate_limit',
    )
  })

  it('认证不可重试', () => {
    const e = classifyAgentError({ message: '401 Unauthorized: invalid api key' })
    expect(e.code).toBe('provider_auth')
    expect(e.retryable).toBe(false)
  })

  it('模型不存在可换模型', () => {
    const e = classifyAgentError({ message: 'model_not_found: deepseek-v9' })
    expect(e.code).toBe('model_not_found')
    expect(e.retryable).toBe(true)
  })

  it('会话失效可降级', () => {
    expect(classifyAgentError({ message: 'session not found: abc' }).code).toBe('session_gone')
  })

  it('沙箱拒绝需要人', () => {
    expect(classifyAgentError({ message: 'Operation not permitted' }).code).toBe('sandbox_denied')
  })

  it('未识别即 unknown 且不重试', () => {
    const e = classifyAgentError({ message: 'weird internal state' })
    expect(e.code).toBe('unknown')
    expect(e.retryable).toBe(false)
  })

  it('连不上服务端：provider_unreachable 且可重试', () => {
    const e = classifyAgentError({
      message:
        "Codex can't reach chatgpt.com to look up your ChatGPT workspace. (workspace routing discovery timed out)",
    })
    expect(e.code).toBe('provider_unreachable')
    expect(e.retryable).toBe(true)
  })

  it('模型与账号不匹配归 model_not_found', () => {
    expect(
      classifyAgentError({
        message: "The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.",
      }).code,
    ).toBe('model_not_found')
  })
})

describe('Agent 自报失败（end_turn 当正文交回来）', () => {
  it('codex 的连不上提示被识别为失败', () => {
    const e = classifyAgentSelfReport(
      "Codex can't reach chatgpt.com to look up your ChatGPT workspace. Check your network " +
        'connection and any proxy, VPN, or firewall that blocks chatgpt.com, then try again. ' +
        '(workspace routing discovery timed out)',
    )
    expect(e?.code).toBe('provider_unreachable')
  })

  it('实测原文（前面两段 Warning）同样能识别', () => {
    /* 来自 state.db 的 result_text：警告段落把结论挤到 240 字之后。 */
    const text = [
      'Warning: Loaded only 32768 of 50553 bytes from `/Users/chad/fde-tasks/AGENTS.md` in ' +
        'environment `local` under the 32768-byte project instruction budget. Trim your project ' +
        "instructions to fit the budget. If you need to keep them all, increase 'project_doc_max_bytes'.",
      'Warning: Falling back from WebSockets to HTTPS transport. workspace routing discovery timed out',
      "Codex can't reach chatgpt.com to look up your ChatGPT workspace. Check your network " +
        'connection and any proxy, VPN, or firewall that blocks chatgpt.com, then try again. ' +
        '(workspace routing discovery timed out)',
    ].join('\n\n')

    expect(classifyAgentSelfReport(text)?.code).toBe('provider_unreachable')
  })

  it('正常短回答不误判', () => {
    expect(classifyAgentSelfReport('首页已改成单页：外链只剩 logo，未新增依赖。')).toBeUndefined()
  })

  it('只有 websocket 回落警告、后面是真回答时不误判', () => {
    /* 实测：codex 会先发这条警告，HTTPS 回落成功后仍能正常回完。 */
    const text =
      'Warning: Falling back from WebSockets to HTTPS transport. workspace routing discovery failed\n\n' +
      '已把 promo/index.html 改为单页，未新增外链。'
    expect(classifyAgentSelfReport(text)).toBeUndefined()
  })

  it('代码块里的错误字样不误判', () => {
    expect(
      classifyAgentSelfReport('测试输出如下：\n```\nError: operation timed out\n```'),
    ).toBeUndefined()
  })

  it('长文里引用错误字样不误判', () => {
    const text = `## 结论\n\n已修好 3 处。\n\n${'细节'.repeat(400)}\n\n之前失败是因为 can't reach 网络。`
    expect(classifyAgentSelfReport(text)).toBeUndefined()
  })
})
