import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { describe, expect, it } from 'vitest'
import { mapSessionUpdate } from '../../src/agent/acp/event'

function update(value: Record<string, unknown>): SessionUpdate {
  return value as unknown as SessionUpdate
}

describe('ACP → 内部事件映射', () => {
  it('session_info_update 是心跳，不进「未知协议」分支', () => {
    const event = mapSessionUpdate(
      update({ sessionUpdate: 'session_info_update', title: '把首页改成单页' }),
    )
    expect(event.kind).toBe('session.info')
    if (event.kind === 'session.info') expect(event.title).toBe('把首页改成单页')
  })

  it('available_commands_update 只留计数', () => {
    const event = mapSessionUpdate(
      update({
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'plan' }, { name: 'status' }],
      }),
    )
    expect(event.kind).toBe('session.commands')
    if (event.kind === 'session.commands') expect(event.count).toBe(2)
  })

  it('未知类型仍走 session.notice（协议升级不失明）', () => {
    const event = mapSessionUpdate(update({ sessionUpdate: 'brand_new_update' }))
    expect(event.kind).toBe('session.notice')
    if (event.kind === 'session.notice') expect(event.sessionUpdate).toBe('brand_new_update')
  })
})
