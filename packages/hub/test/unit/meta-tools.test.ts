import { describe, expect, it } from 'vitest'
import { createMetaTools } from '../../src/brain/pi/meta-tools'
import { buildBrainInput } from '../../src/brain/snapshot'
import { type BrainInput, DEFAULT_BRAIN_BUDGET } from '../../src/brain/types'
import { asGoalId, asTimestamp } from '../../src/domain/ids'
import { applyEvent, emptyState } from '../../src/domain/machine'

function input(): BrainInput {
  const at = asTimestamp(new Date().toISOString())
  const outcome = applyEvent(emptyState, {
    type: 'goal.created',
    goal: {
      id: asGoalId('g1'),
      userId: 'local',
      title: 'goal',
      intent: 'goal',
      status: 'active',
      createdAt: at,
      updatedAt: at,
    },
  })
  if (!outcome.ok) throw new Error(outcome.error.message)
  return buildBrainInput({
    state: outcome.state,
    goalId: 'g1',
    agents: [{ id: 'a1', name: 'mock', status: 'online' }],
    pending: [],
    budget: DEFAULT_BRAIN_BUDGET,
    stateVersion: 1,
  })
}

async function runTool(
  tools: ReturnType<typeof createMetaTools>['tools'],
  name: string,
  params: unknown,
) {
  const tool = tools.find((item) => item.name === name)
  if (tool === undefined) throw new Error(`missing tool ${name}`)
  const result = await tool.execute('call', params, undefined, undefined, {} as never)
  const first = result.content[0]
  return JSON.parse(first?.type === 'text' ? first.text : '{}')
}

describe('Pi meta tools', () => {
  it('discover_agents / get_agent_detail 只读快照', async () => {
    const { tools } = createMetaTools(input())
    const agents = await runTool(tools, 'discover_agents', {})
    expect(agents.agents[0].id).toBe('a1')
    const detail = await runTool(tools, 'get_agent_detail', { agentId: 'a1' })
    expect(detail.agent.name).toBe('mock')
  })

  it('revise_plan / delegate_task / request_human 记录 intent，不直接执行', async () => {
    const { tools, state } = createMetaTools(input())
    await runTool(tools, 'revise_plan', {
      subtasks: [{ title: 'a', description: 'a', requiredCapabilities: [] }],
      reason: 'r',
    })
    await runTool(tools, 'delegate_task', { subtaskId: 's1', objective: 'do a' })
    await runTool(tools, 'request_human', { question: 'ok?' })
    expect(state.actions.map((action) => action.type)).toEqual([
      'revise_plan',
      'delegate',
      'request_human',
    ])
  })

  it('await_any 不阻塞；没有终态时返回 pending', async () => {
    const { tools } = createMetaTools(input())
    const result = await runTool(tools, 'await_any', {})
    expect(result.timedOut).toBe(false)
    expect(result.pending).toEqual([])
  })
})

describe('read_result', () => {
  /* 注意：截断标记里的数字是真实字数（acp-run 用 `${resultChars}` 插值），不是 20_000 这样的字面量。 */
  const truncated = `${'x'.repeat(16_000)}\n…（已截断，原文共 ${20_000} 字）`

  function tools(archive?: Map<string, string>) {
    return createMetaTools(input(), archive === undefined ? undefined : { results: archive }).tools
  }

  it('读不存在的原文时明确说缺失，不返回空串', async () => {
    const result = await runTool(tools(new Map()), 'read_result', { subtaskId: 'nope' })
    expect(result).toEqual({ error: 'result_not_found', subtaskId: 'nope' })
  })

  it('返回全文，并从截断标记读回真实字数', async () => {
    const archive = new Map([
      ['s1', 'full answer'],
      ['s2', truncated],
    ])
    const list = tools(archive)
    const plain = await runTool(list, 'read_result', { subtaskId: 's1' })
    expect(plain.text).toBe('full answer')
    expect(plain.truncated).toBe(false)
    expect(plain.chars).toBe('full answer'.length)

    const clipped = await runTool(list, 'read_result', { subtaskId: 's2' })
    expect(clipped.truncated).toBe(true)
    expect(clipped.chars).toBe(20_000)
    expect(clipped.text).toContain('已截断')
  })

  it('一回合最多读 3 份，第 4 次明确拒答', async () => {
    const archive = new Map([
      ['a', '1'],
      ['b', '2'],
      ['c', '3'],
      ['d', '4'],
    ])
    const list = tools(archive)
    for (const subtaskId of ['a', 'b', 'c']) {
      await runTool(list, 'read_result', { subtaskId })
    }
    const blocked = await runTool(list, 'read_result', { subtaskId: 'd' })
    expect(blocked.error).toBe('read_limit_reached')
    expect(blocked.limit).toBe(3)
  })
})
