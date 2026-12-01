import { afterEach, describe, expect, it } from 'vitest'
import { addAgent, markAgentSeen } from '../../src/agent/registry'
import { createRun, markRunRunning } from '../../src/runs/ledger'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { derivePresence, listAgentPresence } from '../../src/storage/queries/agent-presence'
import { createChatThread } from '../../src/storage/queries/chat'

const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

function freshDb(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return db
}

function seedRun(db: Db, agentId: string): void {
  const thread = createChatThread(db, { title: 't', worktree: '/tmp' })
  const { run } = createRun(db, {
    threadId: thread.id,
    agentId,
    cwd: '/tmp',
    permissionMode: 'workspace-write',
    idempotencyKey: `k-${agentId}`,
  })
  markRunRunning(db, run.id)
}

describe('derivePresence', () => {
  it('disabled 优先于一切', () => {
    expect(derivePresence({ status: 'disabled', lastSeenAt: 'x', hasActiveExecution: true })).toBe(
      'disabled',
    )
  })

  it('error / degraded / offline 直接映射', () => {
    expect(derivePresence({ status: 'error', lastSeenAt: 'x', hasActiveExecution: false })).toBe(
      'error',
    )
    expect(derivePresence({ status: 'degraded', lastSeenAt: 'x', hasActiveExecution: false })).toBe(
      'degraded',
    )
    expect(derivePresence({ status: 'offline', lastSeenAt: 'x', hasActiveExecution: true })).toBe(
      'offline',
    )
  })

  it('从未握手 → discovered（即使有残留 run）', () => {
    expect(derivePresence({ status: 'online', hasActiveExecution: true })).toBe('discovered')
  })

  it('有活跃 run → busy，否则 online', () => {
    expect(derivePresence({ status: 'online', lastSeenAt: 'x', hasActiveExecution: true })).toBe(
      'busy',
    )
    expect(derivePresence({ status: 'online', lastSeenAt: 'x', hasActiveExecution: false })).toBe(
      'online',
    )
  })
})

describe('listAgentPresence', () => {
  it('空库返回空 agents 与 asOf', () => {
    const snapshot = listAgentPresence(freshDb(), new Date('2026-11-25T10:00:00.000Z'))
    expect(snapshot.agents).toEqual([])
    expect(snapshot.asOf).toBe('2026-11-25T10:00:00.000Z')
  })

  it('未握手的 Agent → discovered，且不带 activity', () => {
    const db = freshDb()
    addAgent(db, { name: 'Claude-Code', command: 'claude' })
    const [agent] = listAgentPresence(db).agents
    expect(agent?.presence).toBe('discovered')
    expect(agent?.activity).toBeUndefined()
    expect(agent?.parallelCount).toBe(0)
  })

  it('握手 + 活跃 run → busy，activity 带 run 信息', () => {
    const db = freshDb()
    const record = addAgent(db, { name: 'Claude-Code', command: 'claude' })
    markAgentSeen(db, record.id, { status: 'online', capabilities: ['coding'] })
    seedRun(db, record.id)

    const [agent] = listAgentPresence(db).agents
    expect(agent?.presence).toBe('busy')
    expect(agent?.capabilities).toEqual(['coding'])
    expect(agent?.activity?.executionStatus).toBe('running')
    expect(agent?.activity?.waitingOn).toBeNull()
  })

  it('握手但无活跃 run → online', () => {
    const db = freshDb()
    const record = addAgent(db, { name: 'Claude-Code', command: 'claude' })
    markAgentSeen(db, record.id, { status: 'online' })

    const [agent] = listAgentPresence(db).agents
    expect(agent?.presence).toBe('online')
    expect(agent?.activity).toBeUndefined()
  })
})
