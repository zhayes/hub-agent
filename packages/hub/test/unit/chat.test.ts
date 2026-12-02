import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addAgent } from '../../src/agent/registry'
import type {
  BrainDelta,
  BrainDeltaSink,
  BrainTurnInput,
  BrainTurnResult,
  OrchestratorBrain,
} from '../../src/brain/types'
import { ChatService } from '../../src/chat/run'
import { getThread } from '../../src/chat/threads'
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import {
  appendChatMessage,
  createChatThread,
  listChatMessages,
  listChatMessagesAfter,
  listChatThreadsChangedAfter,
  maxThreadChangeCursor,
  nextTurnSeq,
} from '../../src/storage/queries/chat'

const dbs: Db[] = []
const workspaces: string[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
  while (workspaces.length > 0) {
    const dir = workspaces.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function ws(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-chat-ws-'))
  workspaces.push(dir)
  writeFileSync(join(dir, 'README.md'), '# hi\n')
  return dir
}

function database(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return db
}

const provider: SandboxProvider = {
  describe: () => ({ kind: 'srt', platform: process.platform, ready: true, detail: 'test' }),
  wrap: async () => {
    throw new Error('sandbox not used in chat unit tests')
  },
  dispose: async () => undefined,
}

type FakeStep = { delta: BrainDelta } | { act: (input: BrainTurnInput) => void | Promise<void> }

class FakeBrain implements OrchestratorBrain {
  constructor(
    private readonly handler: (input: BrainTurnInput) => {
      deltas?: BrainDelta[]
      /** 按顺序播放：可以在两段 delta 之间调工具，用来验「思考 → 工具 → 思考」。 */
      script?: FakeStep[]
      text?: string
      fail?: Error
    },
  ) {}
  readonly inputs: BrainTurnInput[] = []
  async run(input: BrainTurnInput, sink?: BrainDeltaSink): Promise<BrainTurnResult> {
    this.inputs.push(input)
    const outcome = this.handler(input)
    for (const step of outcome.script ?? []) {
      if ('delta' in step) sink?.(step.delta)
      else await step.act(input)
    }
    for (const delta of outcome.deltas ?? []) sink?.(delta)
    if (outcome.fail !== undefined) throw outcome.fail
    return { text: outcome.text ?? '' }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function service(db: Db, brain: OrchestratorBrain): ChatService {
  addAgent(db, { name: 'dsh', command: 'dsh-acp' })
  return new ChatService({ db, provider, clientVersion: 'test', brain })
}

describe('chat storage', () => {
  it('分配单调 seq，按 seq 翻页且游标增量正确', () => {
    const db = database()
    const thread = createChatThread(db, { title: 't', worktree: '/tmp' })
    const turn = nextTurnSeq(db, thread.id)
    for (let index = 0; index < 5; index += 1) {
      appendChatMessage(db, {
        threadId: thread.id,
        role: 'user',
        kind: 'text',
        content: `m${index}`,
        turnSeq: turn,
        finalize: true,
      })
    }
    const all = listChatMessages(db, thread.id, { limit: 100 })
    expect(all.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5])

    const older = listChatMessages(db, thread.id, { limit: 2, beforeSeq: 4 })
    expect(older.map((message) => message.content)).toEqual(['m1', 'm2'])

    const after = listChatMessagesAfter(db, thread.id, 3, 100)
    expect(after.map((entry) => entry.seq)).toEqual([4, 5])
  })

  it('会话摘要增量：按 (updated_at, id) 水位推进，同一毫秒也不漏', () => {
    const db = database()
    const first = createChatThread(db, { title: 'first', worktree: '/tmp/first' })
    const second = createChatThread(db, { title: 'second', worktree: '/tmp/second' })
    /* 固定到同一毫秒：验证并列时用 id 做次级键。 */
    db.prepare('UPDATE chat_threads SET updated_at = ?').run('2026-01-01T00:00:00.000Z')
    const ids = [first.id, second.id].sort()

    const baseline = maxThreadChangeCursor(db)
    expect(baseline).toEqual({ updatedAt: '2026-01-01T00:00:00.000Z', id: ids[1] })
    /* 没有新变更就是空。 */
    expect(listChatThreadsChangedAfter(db, baseline)).toEqual([])

    /* 同一毫秒里的两条都能按 id 顺序拿到（同一毫秒批量写入不会漏）。 */
    const tied = listChatThreadsChangedAfter(db, { updatedAt: '2026-01-01T00:00:00.000Z', id: '' })
    expect(tied.map((item) => item.id)).toEqual(ids)

    /* 一条消息就让摘要前移：updated_at 前进，计数与末句也跟着更新。 */
    appendChatMessage(db, {
      threadId: first.id,
      role: 'user',
      kind: 'text',
      content: 'hi',
      turnSeq: 1,
      finalize: true,
    })
    const changed = listChatThreadsChangedAfter(db, baseline)
    expect(changed.map((item) => item.id)).toEqual([first.id])
    expect(changed[0]?.messageCount).toBe(1)
    expect(changed[0]?.lastMessage).toBe('hi')

    /* 归档的会话不再进入增量（侧栏也不该再出现）。 */
    db.prepare('UPDATE chat_threads SET archived_at = ? WHERE id = ?').run(
      '2026-01-02T00:00:00.000Z',
      first.id,
    )
    expect(listChatThreadsChangedAfter(db, baseline)).toEqual([])
  })

  it('分页不切断回合：窗口落在回合中间时把回合开头补齐', () => {
    const db = database()
    const thread = createChatThread(db, { title: 't', worktree: '/tmp' })
    const turnRows = 30
    for (let turn = 0; turn < 3; turn += 1) {
      const seq = nextTurnSeq(db, thread.id)
      appendChatMessage(db, {
        threadId: thread.id,
        role: 'user',
        kind: 'text',
        content: `u${turn}`,
        turnSeq: seq,
        finalize: true,
      })
      for (let row = 0; row < turnRows; row += 1) {
        appendChatMessage(db, {
          threadId: thread.id,
          role: 'assistant',
          kind: 'thought',
          content: `t${turn}-${row}`,
          turnSeq: seq,
          finalize: true,
        })
      }
    }

    const pages: string[] = []
    let cursor: number | undefined
    let hasMore = true
    let pageCount = 0
    while (hasMore) {
      const page = getThread(db, thread.id, {
        limit: 20,
        ...(cursor === undefined ? {} : { beforeSeq: cursor }),
      })
      expect(page).toBeDefined()
      if (page === undefined) break
      pageCount += 1
      /* 每页都必须从用户提问开始——否则就是「没有提问的回答」。 */
      expect(page.messages[0]?.kind).toBe('text')
      expect(page.messages[0]?.role).toBe('user')
      expect(new Set(page.messages.map((m) => m.turnSeq)).size).toBe(1)
      pages.push(...page.messages.map((message) => message.id))
      hasMore = page.hasMore
      cursor = page.oldestSeq
    }

    expect(pageCount).toBe(3)
    expect(pages).toHaveLength(3 * (turnRows + 1))
    expect(new Set(pages).size).toBe(pages.length)
  })
})

describe('ChatService', () => {
  it('流式文本落成一条助手消息，回合结束线程 completed', async () => {
    const db = database()
    const brain = new FakeBrain(() => ({
      deltas: [
        { kind: 'text', text: '你' },
        { kind: 'text', text: '好' },
      ],
      text: '你好',
    }))
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree: ws() })

    await chat.postMessage(thread.id, { text: 'hi' })
    await waitFor(() => chat.getThread(thread.id)?.thread.status === 'completed')

    const detail = chat.getThread(thread.id)
    expect(detail?.thread.status).toBe('completed')
    const textMessages = detail?.messages.filter((message) => message.kind === 'text') ?? []
    expect(textMessages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(textMessages[1]?.content).toBe('你好')
    expect(textMessages[1]?.finalizedAt).toBeDefined()
  })

  it('思考收尾写全文：流式刷新上限不当作最终内容', async () => {
    const db = database()
    const thought = 'x'.repeat(5_000)
    const brain = new FakeBrain(() => ({
      deltas: [{ kind: 'thinking', text: thought }],
      text: 'ok',
    }))
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree: ws() })

    await chat.postMessage(thread.id, { text: 'go' })
    await waitFor(() => chat.getThread(thread.id)?.thread.status === 'completed')

    const row = chat.getThread(thread.id)?.messages.find((message) => message.kind === 'thought')
    expect(row?.content.length).toBe(thought.length)
    expect(row?.finalizedAt).toBeDefined()
  })

  it('思考按工具调用切段：思考 → 派活 → 思考', async () => {
    const db = database()
    const worktree = ws()
    const brain = new FakeBrain(() => ({
      script: [
        { delta: { kind: 'thinking', text: '先确认有没有可用 agent' } },
        {
          act: async (input) => {
            /* 只为了让 agent_start 落一张卡：单测里起不了进程，但卡片先于执行落库。 */
            const tool = input.tools.find((item) => item.name === 'agent_start')
            await Promise.resolve(
              tool?.execute(
                'call-1',
                { agent: 'dsh', prompt: 'do it' } as never,
                undefined,
                undefined,
                {} as never,
              ),
            ).catch(() => undefined)
          },
        },
        { delta: { kind: 'thinking', text: '已派出，等结果' } },
      ],
      text: 'done',
    }))
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree })

    await chat.postMessage(thread.id, { text: 'go' })
    await waitFor(() => chat.getThread(thread.id)?.thread.status === 'completed')

    const messages = chat.getThread(thread.id)?.messages ?? []
    const thoughts = messages.filter((message) => message.kind === 'thought')
    /* 两段思考各自一行、各自收口——不是挤成一行。 */
    expect(thoughts.map((message) => message.content)).toEqual([
      '先确认有没有可用 agent',
      '已派出，等结果',
    ])
    expect(thoughts.every((message) => message.finalizedAt !== undefined)).toBe(true)

    /* 派活卡夹在两段之间。 */
    const card = messages.find((message) => message.agentName === 'dsh')
    expect(card).toBeDefined()
    const cardSeq = card?.seq ?? -1
    expect(thoughts[0]?.seq ?? -1).toBeLessThan(cardSeq)
    expect(thoughts[1]?.seq ?? -1).toBeGreaterThan(cardSeq)
  })

  it('把上一轮带进上下文', async () => {
    const db = database()
    const brain = new FakeBrain(() => ({ text: 'ok' }))
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree: ws() })

    await chat.postMessage(thread.id, { text: '第一句' })
    await waitFor(() => chat.getThread(thread.id)?.thread.status === 'completed')
    await chat.postMessage(thread.id, { text: '第二句' })
    await waitFor(() => (chat.getThread(thread.id)?.messages.length ?? 0) >= 4)

    const second = brain.inputs[1]?.userPrompt ?? ''
    expect(second).toContain('第一句')
    expect(second).toContain('第二句')
  })

  it('brain 失败 → 落 error 消息，线程 failed', async () => {
    const db = database()
    const brain = new FakeBrain(() => ({ fail: new Error('boom') }))
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree: ws() })

    await chat.postMessage(thread.id, { text: 'go' })
    await waitFor(() => chat.getThread(thread.id)?.thread.status === 'failed')

    const errors = chat.getThread(thread.id)?.messages.filter((m) => m.kind === 'error') ?? []
    expect(errors).toHaveLength(1)
    expect(errors[0]?.content).toContain('boom')
  })

  it('没有工作区时拒绝发消息', async () => {
    const db = database()
    const chat = service(db, new FakeBrain(() => ({})))
    const thread = chat.createThread({})
    await expect(chat.postMessage(thread.id, { text: 'hi' })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    })
  })

  it('取消时收尾 pending ask：线程 completed、问题置 cancelled、不写 error 卡', async () => {
    const db = database()
    let asked = false
    const brain: OrchestratorBrain = {
      async run(input) {
        const ask = input.tools.find((tool) => tool.name === 'ask_user')
        if (ask !== undefined) {
          asked = true
          const execute = ask.execute as unknown as (
            id: string,
            params: unknown,
          ) => Promise<unknown>
          await execute('call-1', { question: '要派给 dsh 的具体任务是什么？', options: ['A'] })
        }
        return { text: '' }
      },
    }
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree: ws() })

    await chat.postMessage(thread.id, { text: 'do it' })
    await waitFor(
      () =>
        asked &&
        (chat.getThread(thread.id)?.messages.some((message) => message.kind === 'ask_user') ??
          false),
    )

    expect(chat.cancel(thread.id)).toBe(true)
    /* cancel 会先把线程置 completed；等回合真正收尾（notice 落库）后再断言。 */
    await waitFor(
      () =>
        chat.getThread(thread.id)?.messages.some((message) => message.kind === 'notice') ?? false,
    )
    await waitFor(() => chat.getThread(thread.id)?.thread.status === 'completed')

    const messages = chat.getThread(thread.id)?.messages ?? []
    const ask = messages.find((message) => message.kind === 'ask_user')
    expect(ask?.status).toBe('error')
    expect(messages.some((message) => message.kind === 'error')).toBe(false)
    expect(messages.some((message) => message.kind === 'notice')).toBe(true)
  })

  it('回答 ask_user 不再追加用户消息，答案进入后续上下文', async () => {
    const db = database()
    const brain = new FakeBrain(() => ({
      script: [
        {
          act: async (input) => {
            const ask = input.tools.find((tool) => tool.name === 'ask_user')
            if (ask === undefined) return
            const execute = ask.execute as unknown as (
              id: string,
              params: unknown,
            ) => Promise<unknown>
            await execute('call-1', {
              question: '用哪个配置？',
              options: ['工作区配置', '全局配置'],
            })
          },
        },
      ],
      text: '好的',
    }))
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree: ws() })

    const running = chat.postMessage(thread.id, { text: '改配置' })
    await waitFor(
      () => chat.getThread(thread.id)?.messages.some((m) => m.kind === 'ask_user') ?? false,
    )
    const ask = chat.getThread(thread.id)?.messages.find((message) => message.kind === 'ask_user')
    expect(ask).toBeDefined()

    chat.answer(thread.id, ask?.id ?? '', '工作区配置')
    await waitFor(() => !chat.isRunning(thread.id))
    await running

    const messages = chat.getThread(thread.id)?.messages ?? []
    /* 回答只有一处：问题卡自己；消息流里不能多出一条“我的提问”。 */
    const userTexts = messages.filter((m) => m.role === 'user' && m.kind === 'text')
    expect(userTexts.map((m) => m.content)).toEqual(['改配置'])
    const answered = messages.find((m) => m.id === ask?.id)
    expect(answered?.status).toBe('ok')
    expect(JSON.parse(String(answered?.detail))).toMatchObject({ answer: '工作区配置' })

    /* 下一轮的上下文里要带上这个回答。 */
    await chat.postMessage(thread.id, { text: '继续' })
    await waitFor(() => brain.inputs.length >= 2)
    expect(brain.inputs[1]?.userPrompt ?? '').toContain('工作区配置')
  })

  it('resume 重跑最后一条用户消息', async () => {
    const db = database()
    const brain = new FakeBrain(() => ({ text: 'done' }))
    const chat = service(db, brain)
    const thread = chat.createThread({ worktree: ws() })

    await chat.postMessage(thread.id, { text: 'do it' })
    await waitFor(() => chat.getThread(thread.id)?.thread.status === 'completed')
    await chat.resume(thread.id)
    await waitFor(
      () => (chat.getThread(thread.id)?.messages.filter((m) => m.kind === 'text').length ?? 0) >= 3,
    )

    expect(brain.inputs).toHaveLength(2)
    expect(brain.inputs[1]?.userPrompt).toContain('do it')
  })
})
