import { afterEach, describe, expect, it } from 'vitest'
import { createRun, finishRun, markInterrupted, markRunRunning } from '../../src/runs/ledger'
import { countRunsByJob, getRun, listRunsByThread } from '../../src/runs/store'
import { isTerminalRunStatus } from '../../src/runs/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const NOW = '2026-12-01T00:00:00.000Z'

function open(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  const t = NOW
  db.prepare(
    'INSERT INTO agents (id, name, command, status, network_mode, created_at) VALUES (?,?,?,?,?,?)',
  ).run('ag1', 'dsh', 'cmd', 'online', 'agent-managed', t)
  db.prepare(
    'INSERT INTO projects (id, name, root_path, vcs, allowed_paths, isolation, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('p1', 'proj', '/tmp/p1', 'git', '["/tmp/p1"]', 'worktree', t)
  db.prepare(
    'INSERT INTO chat_threads (id, title, status, created_at, updated_at) VALUES (?,?,?,?,?)',
  ).run('th1', 'thread', 'active', t, t)
  db.prepare(
    'INSERT INTO jobs (id, prompt, project_id, thread_id, status, budget_json, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('j1', 'do it', 'p1', 'th1', 'running', '{"maxRuns":30}', t)
  return db
}

function base(idKey: string) {
  return {
    threadId: 'th1',
    agentId: 'ag1',
    cwd: '/tmp/p1',
    permissionMode: 'workspace-write' as const,
    idempotencyKey: idKey,
    now: NOW,
  }
}

let db: Db | undefined
afterEach(() => {
  db?.close()
  db = undefined
})

describe('runs ledger', () => {
  it('step_seq 按 thread 单调递增', () => {
    db = open()
    const a = createRun(db, base('k1'))
    const b = createRun(db, base('k2'))
    expect(a.created).toBe(true)
    expect(a.run.stepSeq).toBe(1)
    expect(b.run.stepSeq).toBe(2)
    expect(a.run.status).toBe('starting')
    expect(listRunsByThread(db, 'th1').map((r) => r.stepSeq)).toEqual([1, 2])
  })

  it('幂等键命中时返回既有 run，不新建', () => {
    db = open()
    const first = createRun(db, base('same'))
    const second = createRun(db, base('same'))
    expect(second.created).toBe(false)
    expect(second.run.id).toBe(first.run.id)
    expect(listRunsByThread(db, 'th1')).toHaveLength(1)
    expect(countRunsByJob(db, 'j1')).toBe(0)
  })

  it('终态写入后不可再改写', () => {
    db = open()
    const { run } = createRun(db, base('k1'))
    markRunRunning(db, run.id)
    const done = finishRun(db, {
      runId: run.id,
      status: 'succeeded',
      stopReason: 'end_turn',
      resultText: 'ok',
      now: NOW,
    })
    expect(done.status).toBe('succeeded')
    expect(done.endedAt).toBe(NOW)
    expect(isTerminalRunStatus(done.status)).toBe(true)

    expect(() => finishRun(db!, { runId: run.id, status: 'failed' })).toThrow(/终态/)
  })

  it('启动恢复把 running 收敛为 interrupted 并释放写租约', () => {
    db = open()
    const { run } = createRun(db, base('k1'))
    markRunRunning(db, run.id)
    db.prepare(
      'INSERT INTO workspace_leases (id, project_id, run_id, mode, path, holder_agent_id, status, acquired_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run('l1', 'p1', run.id, 'write', '/tmp/p1', 'ag1', 'active', NOW)

    const ids = markInterrupted(db, NOW)
    expect(ids).toEqual([run.id])
    expect(getRun(db, run.id)?.status).toBe('interrupted')

    const lease = db
      .prepare('SELECT status, released_at FROM workspace_leases WHERE id = ?')
      .get('l1') as {
      status: string
      released_at: string | null
    }
    expect(lease.status).toBe('released')
    expect(lease.released_at).toBe(NOW)
  })

  it('同一 worktree 只允许一个活跃写租约', () => {
    db = open()
    const a = createRun(db, base('k1'))
    const b = createRun(db, base('k2'))
    const insert = db.prepare(
      'INSERT INTO workspace_leases (id, project_id, run_id, mode, path, holder_agent_id, status, acquired_at) VALUES (?,?,?,?,?,?,?,?)',
    )
    insert.run('l1', 'p1', a.run.id, 'write', '/tmp/p1', 'ag1', 'active', NOW)
    expect(() =>
      insert.run('l2', 'p1', b.run.id, 'write', '/tmp/p1', 'ag1', 'active', NOW),
    ).toThrow(/UNIQUE|constraint/i)
  })
})
