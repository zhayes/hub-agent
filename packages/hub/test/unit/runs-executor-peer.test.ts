import { afterEach, describe, expect, it } from 'vitest'
import type { AgentRecord } from '../../src/agent/registry'
import {
  PeerRunExecutor,
  type PeerSendInput,
  type PeerTransport,
} from '../../src/runs/executor-peer'
import { getRun } from '../../src/runs/store'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const NOW = '2026-12-01T00:00:00.000Z'
const PEER = 'peer-1'

let db: Db | undefined

function open(): Db {
  const opened = openDatabase(':memory:')
  migrate(opened)
  opened
    .prepare(
      'INSERT INTO chat_threads (id, title, status, created_at, updated_at) VALUES (?,?,?,?,?)',
    )
    .run('th1', 'thread', 'active', NOW, NOW)
  return opened
}

function agent(name = 'dsh'): AgentRecord {
  return {
    id: 'ag1',
    name,
    command: 'cmd',
    status: 'remote',
    networkMode: 'agent-managed',
    allowedDomains: [],
    allowedWrite: [],
    createdAt: NOW,
  } as unknown as AgentRecord
}

function base(executor: string) {
  return {
    threadId: 'th1',
    agent: agent(),
    prompt: 'fix the bug',
    cwd: '/tmp/p1',
    permissionMode: 'workspace-write' as const,
    executor,
  }
}

/** 可编程的假传输：记录调用，按队列返回状态。 */
class FakeTransport implements PeerTransport {
  readonly sends: PeerSendInput[] = []
  readonly cancels: string[] = []
  private states: unknown[]
  private readonly failSend: boolean

  constructor(states: unknown[], options: { failSend?: boolean } = {}) {
    this.states = [...states]
    this.failSend = options.failSend === true
  }

  async send(_peerId: string, input: PeerSendInput) {
    if (this.failSend) throw new Error('ECONNREFUSED')
    this.sends.push(input)
    return { taskId: 'task-1', contextId: 'ctx-1', state: 2 }
  }

  async get() {
    const state = this.states.length > 1 ? this.states.shift() : this.states[0]
    return {
      state: state ?? 2,
      ...(state === 4 ? { message: 'done: 3 files changed' } : {}),
    }
  }

  async cancel(_peerId: string, taskId: string) {
    this.cancels.push(taskId)
  }
}

afterEach(() => {
  db?.close()
  db = undefined
})

describe('远端执行器', () => {
  it('成功：落一条 peer run，终态 succeeded 并带回结果', async () => {
    db = open()
    const transport = new FakeTransport([2, 4])
    const executor = new PeerRunExecutor({ db, transport, pollIntervalMs: 1 })
    const started = await executor.start(base(`peer:${PEER}`))

    const result = await executor.wait(started.runId)
    expect(result.ok).toBe(true)
    expect(result.status).toBe('succeeded')
    expect(result.resultText).toBe('done: 3 files changed')

    const run = getRun(db, started.runId)
    expect(run?.executorKind).toBe('peer')
    expect(run?.peerId).toBe(PEER)
    expect(run?.remoteTaskId).toBe('task-1')
    expect(run?.remoteAgent).toBe('dsh')
    expect(transport.sends).toHaveLength(1)
  })

  it('对端离线：直连失败返回 agent_offline（可重试），且不落 run', async () => {
    db = open()
    const executor = new PeerRunExecutor({
      db,
      transport: new FakeTransport([], { failSend: true }),
      pollIntervalMs: 1,
    })

    await expect(executor.start(base(`peer:${PEER}`))).rejects.toMatchObject({
      details: { error: { code: 'agent_offline', retryable: true } },
    })
    const count = db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }
    expect(count.n).toBe(0)
  })

  it('对端 input-required：run 保持 running，wait 立刻带回 needsHuman', async () => {
    db = open()
    const executor = new PeerRunExecutor({
      db,
      transport: new FakeTransport([3]),
      pollIntervalMs: 1,
    })
    const started = await executor.start(base(`peer:${PEER}`))

    await waitFor(() => getRun(db as Db, started.runId)?.remoteState === 'input-required')
    const result = await executor.wait(started.runId)
    expect(result.status).toBe('running')
    expect(result.needsHuman).toBe(true)
    expect(result.remoteState).toBe('input-required')
    expect(getRun(db, started.runId)?.status).toBe('running')
    await executor.dispose()
  })

  it('取消：远端取消 + 本地 run 收为 canceled', async () => {
    db = open()
    const transport = new FakeTransport([2])
    const executor = new PeerRunExecutor({ db, transport, pollIntervalMs: 1 })
    const started = await executor.start(base(`peer:${PEER}`))

    expect(await executor.cancel(started.runId)).toBe(true)
    expect(transport.cancels).toEqual(['task-1'])
    expect(getRun(db, started.runId)?.status).toBe('canceled')
  })

  it('本地执行器目标不会走远端', async () => {
    db = open()
    const executor = new PeerRunExecutor({
      db,
      transport: new FakeTransport([2]),
      pollIntervalMs: 1,
    })
    await expect(executor.start(base('local'))).rejects.toThrow(/peer/)
  })
})

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
