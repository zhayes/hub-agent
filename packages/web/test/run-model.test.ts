import { describe, expect, it } from 'vitest'
import { buildRunView, parseDetail } from '../src/features/chat/run-model'
import type { ChatMessage } from '../src/shared/api'

let seq = 0

function msg(input: Partial<ChatMessage> & { content: string }): ChatMessage {
  seq += 1
  return {
    id: `m${seq}`,
    threadId: 't1',
    role: 'assistant',
    kind: 'progress',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
    ...input,
  }
}

const json = (value: Record<string, unknown>): string => JSON.stringify(value)

describe('parseDetail', () => {
  it('拿不到或不是对象时返回 undefined，不抛', () => {
    expect(parseDetail(undefined)).toBeUndefined()
    expect(parseDetail('')).toBeUndefined()
    expect(parseDetail('{')).toBeUndefined()
    expect(parseDetail('[1]')).toBeUndefined()
    expect(parseDetail('null')).toBeUndefined()
  })

  it('对象原样解析', () => {
    expect(parseDetail('{"subtaskId":"s1"}')).toEqual({ subtaskId: 's1' })
  })
})

describe('buildRunView：并行分轨', () => {
  it('3 个 Agent 并行时按 subtaskId 分组，不是按顺序平铺', () => {
    const view = buildRunView([
      msg({
        stage: 'planned',
        content: '计划 3 个步骤：修复 A / 补 B / 改 C',
        detail: json({
          plan: [
            { id: 's1', title: '修复 A' },
            { id: 's2', title: '补 B' },
            { id: 's3', title: '改 C' },
          ],
        }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：修复 A',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'ds',
        content: '派给 ds：补 B',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({ stage: 'tool', agentName: 'cc', content: '执行 node --test' }),
      msg({ stage: 'tool', agentName: 'ds', content: '编辑 test.js' }),
      msg({
        stage: 'completed',
        agentName: 'cc',
        content: 'cc 执行完成（自检 2 项通过）',
        detail: json({ subtaskId: 's1', executionId: 'e1', verdict: 'pass' }),
      }),
    ])

    expect(view.lanes.map((lane) => lane.key)).toEqual(['s1', 's2', 's3'])
    expect(view.lanes.map((lane) => lane.state)).toEqual(['done', 'running', 'queued'])
    expect(view.lanes[0]?.title).toBe('修复 A')
    expect(view.lanes[0]?.verdict).toBe('pass')
    expect(view.lanes[0]?.executionId).toBe('e1')
    /* 工具行没有 subtaskId，按 Agent 落到各自轨道。 */
    expect(view.lanes[0]?.lastLine).toBe('执行 node --test')
    expect(view.lanes[1]?.lastLine).toBe('编辑 test.js')
    expect(view.outcome).toEqual({ state: 'running', done: 1, total: 3 })
    /* 计划行留在编排行，不重复进轨道。 */
    expect(view.shared.map((message) => message.stage)).toEqual(['planned'])
  })

  it('同一个 Agent 并行两个子任务时不合并', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：二',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({ stage: 'tool', agentName: 'cc', content: '读取 x' }),
      msg({
        stage: 'completed',
        agentName: 'cc',
        content: '一 完成',
        detail: json({ subtaskId: 's1' }),
      }),
    ])

    expect(view.lanes).toHaveLength(2)
    expect(view.lanes[0]?.state).toBe('done')
    expect(view.lanes[1]?.state).toBe('running')
    /* 只有 agentName 的工具行归到最近开跑的那条（降级规则），不是随便挑一条。 */
    expect(view.lanes[1]?.lastLine).toBe('读取 x')
    expect(view.lanes[0]?.lastLine).toBeUndefined()
  })

  it('跨机派单单独成轨，身份是 peer 而不是 agent', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        content: '委托远程对端 mac-mini：跑测试',
        detail: json({ subtaskId: 'r1', peer: 'mac-mini' }),
      }),
    ])

    expect(view.lanes).toHaveLength(1)
    expect(view.lanes[0]?.peer).toBe('mac-mini')
    expect(view.lanes[0]?.agentName).toBeUndefined()
    expect(view.lanes[0]?.state).toBe('running')
    expect(view.shared).toHaveLength(0)
  })

  it('计划里已建好的轨道被跨机派单复用时，要补上 peer', () => {
    /* 真实事故：lane 由 planned 建出（只有 id/标题），派单复用它时
       没把 peer 写回去，于是跨机轨道没有身份位，显示成空块。 */
    const view = buildRunView([
      msg({
        stage: 'planned',
        content: '计划 1 个步骤：跑测试',
        detail: json({ plan: [{ id: 'r1', title: '跑测试' }] }),
      }),
      msg({
        stage: 'dispatching',
        content: '委托远程对端 mac-mini：跑测试',
        detail: json({ subtaskId: 'r1', peer: 'mac-mini' }),
      }),
    ])

    expect(view.lanes).toHaveLength(1)
    expect(view.lanes[0]?.key).toBe('r1')
    expect(view.lanes[0]?.peer).toBe('mac-mini')
    expect(view.lanes[0]?.state).toBe('running')
  })

  it('等待审批只落到对应的轨道，不把整轮说成在等', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'ds',
        content: '派给 ds：二',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({
        stage: 'waiting',
        agentName: 'ds',
        content: '等待你批准后继续',
        detail: json({ subtaskId: 's2', executionId: 'e2' }),
      }),
    ])

    expect(view.lanes[0]?.state).toBe('running')
    expect(view.lanes[1]?.state).toBe('needs_you')
    expect(view.lanes[1]?.executionId).toBe('e2')
    expect(view.outcome.state).toBe('needs_you')
  })

  it('回合级等待（依赖未满足）留在编排行', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({ stage: 'waiting', content: '2 个子任务的依赖未满足，停在待派发' }),
    ])

    expect(view.lanes).toHaveLength(1)
    expect(view.shared).toHaveLength(1)
    expect(view.outcome.state).toBe('running')
  })
})

describe('buildRunView：降级与边界', () => {
  it('老数据没有 subtaskId 时按 Agent 相邻配对，且不出现未知行', () => {
    const view = buildRunView([
      msg({ stage: 'planned', content: '计划 2 个步骤：A / B' }),
      msg({ stage: 'dispatching', agentName: 'cc', content: '派给 cc：A' }),
      msg({ stage: 'dispatching', agentName: 'ds', content: '派给 ds：B' }),
      msg({ stage: 'tool', agentName: 'cc', content: '执行 x' }),
      msg({ stage: 'completed', agentName: 'cc', content: 'cc 执行完成' }),
    ])

    expect(view.lanes).toHaveLength(2)
    expect(view.lanes[0]?.state).toBe('done')
    expect(view.lanes[1]?.state).toBe('running')
    expect(view.lanes[0]?.lastLine).toBe('执行 x')
    expect(view.lanes.map((lane) => lane.key)).not.toContain('unknown')
    expect(view.outcome).toEqual({ state: 'running', done: 1, total: 2 })
  })

  it('没有子任务的回合：轨道为空，消息全在编排行', () => {
    const view = buildRunView([
      msg({ stage: 'thinking', content: '正在分析你的请求…' }),
      msg({ kind: 'text', content: '这是个只回答的回合' }),
    ])

    expect(view.lanes).toHaveLength(0)
    expect(view.shared).toHaveLength(2)
    expect(view.outcome).toEqual({ state: 'queued', done: 0, total: 0 })
  })

  it('全部完成时回合判为 done，并按开始/结束时间算耗时', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'completed',
        agentName: 'cc',
        content: '一 完成',
        detail: json({ subtaskId: 's1', verdict: 'pass' }),
      }),
    ])

    expect(view.outcome).toEqual({ state: 'done', done: 1, total: 1 })
    expect(view.lanes[0]?.elapsedMs).toBe(1000)
    expect(view.lanes[0]?.startedAt).toBeDefined()
    expect(view.lanes[0]?.endedAt).toBeDefined()
  })

  it('失败优先于在跑：一条失败就整轮判 failed', () => {
    const view = buildRunView([
      msg({
        stage: 'dispatching',
        agentName: 'cc',
        content: '派给 cc：一',
        detail: json({ subtaskId: 's1' }),
      }),
      msg({
        stage: 'dispatching',
        agentName: 'ds',
        content: '派给 ds：二',
        detail: json({ subtaskId: 's2' }),
      }),
      msg({
        stage: 'failed',
        agentName: 'cc',
        content: 'cc 执行未完成（无文件改动）',
        detail: json({ subtaskId: 's1', executionId: 'e1', verdict: 'fail' }),
      }),
    ])

    expect(view.lanes[0]?.state).toBe('failed')
    expect(view.lanes[0]?.verdict).toBe('fail')
    expect(view.outcome.state).toBe('failed')
  })
})
