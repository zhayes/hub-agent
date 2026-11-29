import { afterEach, describe, expect, it } from 'vitest'
import type { RemoteAgentClient } from '../../src/adapters/a2a/client'
import { listDecisionPoints } from '../../src/runtime/decision-queue'
import { reconcileRemoteTasks } from '../../src/runtime/remote-reconcile'
import { findRemoteTaskByIdempotencyKey, rememberRemoteTask } from '../../src/runtime/remote-task'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

function db(): Db {
  const value = openDatabase(':memory:')
  migrate(value)
  dbs.push(value)
  return value
}

const T0 = new Date('2026-01-01T00:00:00.000Z')
function at(minutes: number): Date {
  return new Date(T0.getTime() + minutes * 60_000)
}

describe('远端任务截止时间', () => {
  it('超过截止时间：关单为 unknown、产出一次决策点、不再联系对端、不重发', async () => {
    const database = db()
    const ref = rememberRemoteTask(database, {
      goalId: 'g1',
      peerId: 'peer-b',
      idempotencyKey: 'key-1',
      remoteTaskId: 'rt-1',
      contextId: 'ctx-1',
      messageId: 'msg-1',
      observedState: 'submitted',
      deadlineAt: at(30).toISOString(),
      now: at(0),
    }).ref

    let connected = 0
    const connect = async (): Promise<RemoteAgentClient> => {
      connected += 1
      throw new Error('超时后不得再联系对端')
    }

    const report = await reconcileRemoteTasks({
      db: database,
      resolvePeer: () => ({ url: 'https://b.example', token: 'tok' }),
      connect,
      now: at(31),
      remoteTaskTimeoutMs: 30 * 60_000,
    })

    expect(report.timedOut).toEqual([ref.id])
    expect(connected).toBe(0)

    const seen = findRemoteTaskByIdempotencyKey(database, 'key-1')
    expect(seen?.observedState).toBe('unknown')
    expect(seen?.closedAt).toBeDefined()

    const decisions = listDecisionPoints(database, 'g1')
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.reason).toBe('remote_timeout')
    expect(decisions[0]?.dedupeKey).toBe(`remote:${ref.id}:timeout`)
  })

  it('旧行没有 deadline_at 时按 created_at + 默认超时推算', async () => {
    const database = db()
    /* 直接写一条 deadline_at 为 NULL 的行，模拟迁移前的历史数据。 */
    database
      .prepare(
        `INSERT INTO remote_task_refs (
           id, goal_id, peer_id, idempotency_key, remote_task_id, context_id,
           message_id, observed_state, created_at, last_seen_at
         ) VALUES ('ref-old', 'g1', 'peer-b', 'key-old', 'rt-old', 'ctx', 'msg', 'submitted', ?, ?)`,
      )
      .run(at(0).toISOString(), at(0).toISOString())

    const report = await reconcileRemoteTasks({
      db: database,
      resolvePeer: () => ({ url: 'https://b.example', token: 'tok' }),
      connect: async () => {
        throw new Error('不得联系对端')
      },
      now: at(121),
      remoteTaskTimeoutMs: 60 * 60_000,
    })

    expect(report.timedOut).toEqual(['ref-old'])
  })
})
