import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import type { AcpExecutionEvent } from '../../src/adapters/acp/event'
import { asChatThreadId } from '../../src/domain/ids'
import { createChatEventSink } from '../../src/runtime/chat/event-sink'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { createChatThread, listChatMessages } from '../../src/storage/queries/chat'

/**
 * 过程行的顺序回归。
 *
 * 真实事故：旧实现所有思考增量都追加到**同一条**消息，那条消息的 `created_at`
 * 停在第一次思考，于是它在时间轴上永远排在所有工具行之前——
 * 界面上读起来是「思考全在上、工具全在下」，而 Agent 自己的顺序是
 * 思考 → 工具 → 思考 → 工具。
 */

const dbs: Db[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

/* 这些事件只用到 text/title 等语义字段；raw 在单元测试里不需要真实协议帧。 */
const raw = {} as SessionUpdate

const thought = (text: string): AcpExecutionEvent => ({
  kind: 'message.delta',
  role: 'thought',
  text,
  raw,
})

const agent = (text: string): AcpExecutionEvent => ({
  kind: 'message.delta',
  role: 'agent',
  text,
  raw,
})

const tool = (toolCallId: string, title: string): AcpExecutionEvent => ({
  kind: 'tool.call',
  toolCallId,
  title,
  status: 'completed',
  raw,
})

function setup() {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  const thread = createChatThread(db, { title: 'sink' })
  return { db, threadId: asChatThreadId(thread.id) }
}

describe('createChatEventSink：过程行顺序', () => {
  it('工具调用处封段，思考不会被累加到同一条', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    sink.onEvent(thought('第一条思考'))
    sink.onEvent(tool('t1', '运行命令 · ls'))
    sink.onEvent(thought('第二条思考'))

    const messages = listChatMessages(db, threadId)
    expect(messages.map((message) => message.stage)).toEqual(['thought', 'tool', 'thought'])
    expect(messages.map((message) => message.content)).toEqual([
      '第一条思考',
      '运行命令 · ls',
      '第二条思考',
    ])
    /* 状态不再写进正文，而是放进 detail，供折叠行画转圈用。 */
    expect(JSON.parse(messages[1]?.detail ?? '{}')).toMatchObject({ status: 'completed' })
    /* 关键：第一条思考没有被第二条污染。 */
    expect(messages[0]?.content).toBe('第一条思考')
  })

  it('思考 / 工具 / 输出按到达顺序排列', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    sink.onEvent(thought('先想一下'))
    sink.onEvent(tool('t1', '读取 README.md'))
    sink.onEvent(thought('再看一眼 git'))
    sink.onEvent(tool('t2', '运行命令 · git status'))
    sink.onEvent(agent('结论：没有风险'))
    sink.flush()

    const messages = listChatMessages(db, threadId)
    expect(messages.map((message) => message.stage)).toEqual([
      'thought',
      'tool',
      'thought',
      'tool',
      'output',
    ])
    expect(messages.at(-1)?.content).toBe('结论：没有风险')
  })

  it('同一段内的增量仍然合并（不逐条落库）', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    sink.onEvent(thought('正在'))
    sink.onEvent(thought('分析'))
    sink.onEvent(thought('仓库'))
    sink.flush()

    const messages = listChatMessages(db, threadId)
    expect(messages).toHaveLength(1)
    expect(messages[0]?.content).toBe('正在分析仓库')
  })

  it('同一个 toolCallId 重复 tool_call 只保留一行，并带上后到的命令', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    /* 真实顺序：先一条裸工具名（in_progress），再一条带命令的（pending）。 */
    sink.onEvent({ kind: 'tool.call', toolCallId: 't1', title: 'Bash', status: 'in_progress', raw })
    sink.onEvent({
      kind: 'tool.call',
      toolCallId: 't1',
      title: 'Bash `wc -l x`',
      status: 'pending',
      raw: { rawInput: { command: 'wc -l x' } } as unknown as SessionUpdate,
    })

    const messages = listChatMessages(db, threadId)
    expect(messages).toHaveLength(1)
    expect(messages[0]?.content).toBe('Bash `wc -l x`')
    const detail = JSON.parse(messages[0]?.detail ?? '{}') as { command?: string; status?: string }
    expect(detail.command).toBe('wc -l x')
    expect(detail.status).toBe('pending')
  })

  it('后到的裸工具名不会把带命令的标题盖掉', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    sink.onEvent({
      kind: 'tool.call',
      toolCallId: 't1',
      title: 'Read /a/b.py',
      status: 'in_progress',
      raw: { rawInput: { path: '/a/b.py' } } as unknown as SessionUpdate,
    })
    sink.onEvent({ kind: 'tool.call', toolCallId: 't1', title: 'Read', status: 'completed', raw })

    const messages = listChatMessages(db, threadId)
    expect(messages).toHaveLength(1)
    expect(messages[0]?.content).toBe('Read /a/b.py')
  })

  it('finalizeOutput 只指最后一段非空输出，不重复前面所有段', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    sink.onEvent(agent('第一段解释'))
    sink.onEvent(tool('t1', '运行命令 · ls'))
    sink.onEvent(agent('最终结论'))

    const answer = sink.finalizeOutput()
    expect(answer?.text).toBe('最终结论')

    const messages = listChatMessages(db, threadId)
    const outputs = messages.filter((message) => message.stage === 'output')
    expect(outputs.map((message) => message.content)).toEqual(['第一段解释', '最终结论'])
  })

  it('工具之后没有新输出时，回答仍指向最后一段有内容的输出', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    sink.onEvent(agent('结论在这里'))
    sink.onEvent(tool('t1', '运行命令 · true'))

    expect(sink.finalizeOutput()?.text).toBe('结论在这里')
  })

  it('全程没有输出时返回 undefined（调用方回退成任务编号）', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    sink.onEvent(thought('只想不做'))
    sink.onEvent(tool('t1', '运行命令 · true'))

    expect(sink.finalizeOutput()).toBeUndefined()
  })

  it('单段超过上限会截断，但段仍独立', () => {
    const { db, threadId } = setup()
    const sink = createChatEventSink({ db, threadId, agentName: 'dsh' })

    const long = 'x'.repeat(3_000)
    sink.onEvent(thought(long))
    sink.flush()

    const messages = listChatMessages(db, threadId)
    expect(messages[0]?.content.length).toBe(2_000)
  })
})
