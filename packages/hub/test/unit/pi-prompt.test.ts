import { describe, expect, it } from 'vitest'
import { buildSystemPrompt, buildUserPrompt } from '../../src/brain/pi/prompt'

describe('Pi 提示词：会话续用', () => {
  it('把最近会话渲染进 user prompt（含状态、错误码、结果摘要）', () => {
    const prompt = buildUserPrompt({
      conversation: [],
      message: '再调一下',
      sessions: [
        {
          agent: 'workbuddy',
          sessionId: 'sess-1',
          status: 'failed',
          errorCode: 'provider_quota',
          endedAt: '2026-12-01T00:00:00.000Z',
          label: '改 landing page',
          summary: '已调整 hero 区，但验收未通过',
        },
      ],
    })

    expect(prompt).toContain('## 本会话最近用过的 agent 会话')
    expect(prompt).toContain('sessionId=sess-1')
    expect(prompt).toContain('错误=provider_quota')
    expect(prompt).toContain('任务「改 landing page」')
    expect(prompt).toContain('上次结果：已调整 hero 区，但验收未通过')
    expect(prompt).toContain('不传就是新会话')
  })

  it('没有候选会话时不渲染这一块', () => {
    const prompt = buildUserPrompt({ conversation: [], message: '你好' })

    expect(prompt).not.toContain('本会话最近用过的 agent 会话')
    expect(prompt).toBe('用户最新消息：\n你好')
  })

  it('系统提示词包含决策顺序、默认新开与 restored 的正确用法', () => {
    const system = buildSystemPrompt({ worktree: '/tmp/p1', agents: ['workbuddy'] })

    expect(system).toContain('## 续用还是新开（sessionId）')
    expect(system).toContain('拿不准就不传')
    expect(system).toContain('restored 不是决策依据')
    expect(system).toContain('ACP 会话不能跨 agent 共享')
    expect(system).toContain('agent_send 只用于同一回合内')
  })
})
