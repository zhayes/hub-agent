import { afterEach, describe, expect, it } from 'vitest'
import { createRun, finishRun } from '../../src/runs/ledger'
import { findRunBySession, listRecentSessions } from '../../src/runs/store'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const NOW = '2026-12-01T00:00:00.000Z'
const CWD = '/tmp/p1'

function open(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  db.prepare(
    'INSERT INTO agents (id, name, command, status, network_mode, created_at) VALUES (?,?,?,?,?,?)',
  ).run('ag1', 'dsh', 'cmd', 'online', 'agent-managed', NOW)
  db.prepare(
    'INSERT INTO agents (id, name, command, status, network_mode, created_at) VALUES (?,?,?,?,?,?)',
  ).run('ag2', 'codex', 'cmd', 'online', 'agent-managed', NOW)
  db.prepare(
    'INSERT INTO chat_threads (id, title, status, created_at, updated_at) VALUES (?,?,?,?,?)',
  ).run('th1', 'thread', 'active', NOW, NOW)
  db.prepare(
    'INSERT INTO chat_threads (id, title, status, created_at, updated_at) VALUES (?,?,?,?,?)',
  ).run('th2', 'other', 'active', NOW, NOW)
  return db
}

function base(
  id: string,
  options: { agentId?: string; threadId?: string; sessionId?: string } = {},
) {
  return {
    threadId: options.threadId ?? 'th1',
    agentId: options.agentId ?? 'ag1',
    cwd: CWD,
    permissionMode: 'workspace-write' as const,
    idempotencyKey: id,
    now: NOW,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  }
}

let db: Db | undefined
afterEach(() => {
  db?.close()
  db = undefined
})

describe('listRecentSessions', () => {
  it('同一 agent + session 只留最新一条，并按新到旧排序', () => {
    db = open()
    createRun(db, base('k1', { sessionId: 's1' }))
    createRun(db, base('k2', { sessionId: 's1' })) // s1 的续跑
    createRun(db, base('k3', { sessionId: 's2' }))

    const sessions = listRecentSessions(db, 'th1')
    expect(sessions).toHaveLength(2)
    /* 最新的在前：s2（step 3）→ s1（step 2） */
    expect(sessions.map((run) => run.sessionId)).toEqual(['s2', 's1'])
    expect(sessions[1]?.stepSeq).toBe(2)
  })

  it('没有 session 的 run 不进候选，也不跨 thread', () => {
    db = open()
    createRun(db, base('k1')) // 还没建会话就失败了
    createRun(db, base('k2', { sessionId: 's-other-thread', threadId: 'th2' }))

    expect(listRecentSessions(db, 'th1')).toHaveLength(0)
  })

  it('保留最新一条的终态与错误码，供判断是否续用', () => {
    db = open()
    const first = createRun(db, base('k1', { sessionId: 's1' }))
    finishRun(db, {
      runId: first.run.id,
      status: 'failed',
      stopReason: 'end_turn',
      error: { code: 'provider_quota', message: 'quota', retryable: true },
      now: NOW,
    })
    const second = createRun(db, base('k2', { sessionId: 's1' }))
    finishRun(db, {
      runId: second.run.id,
      status: 'succeeded',
      stopReason: 'end_turn',
      resultText: 'done',
      now: NOW,
    })

    const [latest] = listRecentSessions(db, 'th1')
    expect(latest?.status).toBe('succeeded')
    expect(latest?.resultText).toBe('done')
    expect(latest?.errorCode).toBeUndefined()

    /* 留在旧 run 上的错误码仍可按 run 查。 */
    const older = createRun(db, base('k3', { sessionId: 's2' }))
    finishRun(db, {
      runId: older.run.id,
      status: 'failed',
      error: { code: 'provider_quota', message: 'quota', retryable: true },
      now: NOW,
    })
    const withError = listRecentSessions(db, 'th1').find((run) => run.sessionId === 's2')
    expect(withError?.errorCode).toBe('provider_quota')
  })
})

describe('findRunBySession', () => {
  it('按 agent + session 找到最近一次 run', () => {
    db = open()
    createRun(db, base('k1', { sessionId: 's1' }))
    const latest = createRun(db, base('k2', { sessionId: 's1' }))

    expect(findRunBySession(db, 'ag1', 's1')?.id).toBe(latest.run.id)
  })

  it('session 属于别的 agent 时找不到', () => {
    db = open()
    createRun(db, base('k1', { agentId: 'ag2', sessionId: 's1' }))

    expect(findRunBySession(db, 'ag1', 's1')).toBeUndefined()
    expect(findRunBySession(db, 'ag2', 's1')).toBeDefined()
  })
})
