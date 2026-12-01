import { describe, expect, it } from 'vitest'
import { classifyAgentError } from '../../src/agent/errors'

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
})
