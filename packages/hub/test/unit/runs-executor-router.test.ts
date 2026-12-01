import { afterEach, describe, expect, it } from 'vitest'
import type { AgentRecord } from '../../src/agent/registry'
import {
  ExecutorRouter,
  parseExecutorTarget,
  type RunExecutor,
  type StartRunInput,
} from '../../src/runs/executor'
import { createRun } from '../../src/runs/ledger'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const NOW = '2026-12-01T00:00:00.000Z'

let db: Db | undefined

function open(): Db {
  const opened = openDatabase(':memory:')
  migrate(opened)
  opened
    .prepare(
      'INSERT INTO chat_threads (id, title, status, created_at, updated_at) VALUES (?,?,?,?,?)',
    )
    .run('th1', 'thread', 'active', NOW, NOW)
  opened
    .prepare(
      'INSERT INTO agents (id, name, command, status, network_mode, created_at) VALUES (?,?,?,?,?,?)',
    )
    .run('ag1', 'dsh', 'cmd', 'ready', 'agent-managed', NOW)
  return opened
}

function agent(): AgentRecord {
  return {
    id: 'ag1',
    name: 'dsh',
    command: 'cmd',
    status: 'ready',
    networkMode: 'agent-managed',
    allowedDomains: [],
    allowedWrite: [],
    createdAt: NOW,
  } as unknown as AgentRecord
}

class RecordingExecutor implements RunExecutor {
  readonly starts: string[] = []
  readonly waits: string[] = []

  async start(input: StartRunInput) {
    this.starts.push(input.executor ?? 'local')
    return { runId: input.runId ?? 'r', cwd: input.cwd }
  }

  async wait(runId: string) {
    this.waits.push(runId)
    return { runId, ok: true, status: 'succeeded' as const }
  }

  isActive(): boolean {
    return false
  }
  async cancel(): Promise<boolean> {
    return false
  }
  async cancelThread(): Promise<number> {
    return 0
  }
  async setModel(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const baseStart: StartRunInput = {
  threadId: 'th1',
  agent: agent(),
  prompt: 'x',
  cwd: '/tmp/p1',
  permissionMode: 'workspace-write',
}

afterEach(() => {
  db?.close()
  db = undefined
})

describe('执行器分派', () => {
  it('parseExecutorTarget', () => {
    expect(parseExecutorTarget(undefined)).toEqual({ kind: 'local' })
    expect(parseExecutorTarget('local')).toEqual({ kind: 'local' })
    expect(parseExecutorTarget('peer:abc')).toEqual({ kind: 'peer', peerId: 'abc' })
    expect(parseExecutorTarget('peer:')).toMatchObject({ kind: 'invalid' })
    expect(parseExecutorTarget('weird')).toMatchObject({ kind: 'invalid' })
  })

  it('start 按 executor 参数分派', async () => {
    db = open()
    const local = new RecordingExecutor()
    const peer = new RecordingExecutor()
    const router = new ExecutorRouter({ db, local, peer })

    await router.start({ ...baseStart })
    await router.start({ ...baseStart, executor: 'peer:p1' })

    expect(local.starts).toEqual(['local'])
    expect(peer.starts).toEqual(['peer:p1'])
  })

  it('wait 按库里那条 run 的 executor_kind 分派', async () => {
    db = open()
    const local = new RecordingExecutor()
    const peer = new RecordingExecutor()
    const router = new ExecutorRouter({ db, local, peer })

    const created = createRun(db, {
      threadId: 'th1',
      agentId: 'ag1',
      executorKind: 'peer',
      peerId: 'p1',
      cwd: '/tmp/p1',
      permissionMode: 'workspace-write',
      idempotencyKey: 'k1',
      now: NOW,
    })

    await router.wait(created.run.id)
    expect(peer.waits).toEqual([created.run.id])
    expect(local.waits).toEqual([])
  })

  it('没有 peer 时指定 peer 执行器直接报错', async () => {
    db = open()
    const router = new ExecutorRouter({ db, local: new RecordingExecutor() })
    await expect(router.start({ ...baseStart, executor: 'peer:p1' })).rejects.toThrow(/远端 peer/)
  })
})
