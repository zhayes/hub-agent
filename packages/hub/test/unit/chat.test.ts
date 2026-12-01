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
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import {
  appendChatMessage,
  createChatThread,
  listChatMessages,
  listChatMessagesAfter,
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

class FakeBrain implements OrchestratorBrain {
  constructor(
    private readonly handler: (input: BrainTurnInput) => {
      deltas?: BrainDelta[]
      text?: string
      fail?: Error
    },
  ) {}
  readonly inputs: BrainTurnInput[] = []
  async run(input: BrainTurnInput, sink?: BrainDeltaSink): Promise<BrainTurnResult> {
    this.inputs.push(input)
    const outcome = this.handler(input)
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
