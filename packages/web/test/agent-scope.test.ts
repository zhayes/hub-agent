import { describe, expect, it } from 'vitest'
import { visibleDispatchAgents } from '../src/shared/agent-scope'
import type { AgentRow } from '../src/shared/api'

function agent(name: string, status: string): AgentRow {
  return { id: name, name, status } as unknown as AgentRow
}

describe('visibleDispatchAgents', () => {
  it('只保留在线 agent', () => {
    const agents = [
      agent('workbuddy', 'online'),
      agent('qwen', 'error'),
      agent('dsh', 'discovered'),
      agent('codex', 'online'),
    ]
    expect(visibleDispatchAgents(agents, []).map((item) => item.name)).toEqual([
      'workbuddy',
      'codex',
    ])
  })

  it('已勾选的离线 agent 仍然可见（否则没法取消）', () => {
    const agents = [agent('workbuddy', 'online'), agent('qwen', 'error')]
    expect(visibleDispatchAgents(agents, ['qwen']).map((item) => item.name)).toEqual([
      'workbuddy',
      'qwen',
    ])
  })
})
