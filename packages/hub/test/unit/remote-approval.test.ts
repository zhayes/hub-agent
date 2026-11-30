import { afterEach, describe, expect, it } from 'vitest'
import { asAgentId, asGoalId, asSubtaskId, asTaskId, asTimestamp } from '../../src/domain/ids'
import { decideApproval, listApprovals } from '../../src/runtime/approval'
import { enqueueDispatch, resumeWaitingDispatches } from '../../src/runtime/dispatch/queue'
import { drainDispatches } from '../../src/runtime/dispatch/runner'
import { type ConnectRemote, createRemoteDispatchExecutor } from '../../src/runtime/remote-dispatch'
import { findRemoteTaskByIdempotencyKey } from '../../src/runtime/remote-task'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { loadState } from '../../src/storage/queries/state'
import { appendEvent } from '../../src/storage/write/events'

const dbs: Db[] = []
const T0 = new Date('2026-01-01T00:00:00.000Z')

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

function db(): Db {
  const value = openDatabase(':memory:')
  migrate(value)
  seedTask(value)
  dbs.push(value)
  return value
}

/**
 * 审批事件要求目标 Task 存在（`applyEvent` 会校验），生产里 Brain 在派发前
 * 一定已建好 Task；测试里显式补上，避免拿不存在的 task 触发 EVENT_REJECTED。
 */
function seedTask(database: Db): void {
  const at = asTimestamp(T0.toISOString())
  let state = appendEvent(database, loadState(database), {
    type: 'goal.created',
    goal: {
      id: asGoalId('g1'),
      userId: 'local',
      title: 'goal',
      intent: 'goal',
      status: 'active',
      createdAt: at,
      updatedAt: at,
    },
  }).state
  state = appendEvent(database, state, {
    type: 'task.created',
    task: {
      id: asTaskId('t1'),
      goalId: asGoalId('g1'),
      title: 'task',
      description: 'task',
      status: 'draft',
      priority: 0,
      acceptanceCriteria: [],
      createdAt: at,
      updatedAt: at,
    },
  }).state
  appendEvent(database, state, {
    type: 'subtask.created',
    subtask: {
      id: asSubtaskId('s1'),
      taskId: asTaskId('t1'),
      title: 'subtask',
      description: 'subtask',
      status: 'ready',
      required: true,
      dependencies: [],
      requiredCapabilities: [],
      assignedAgentId: asAgentId('a1'),
      priority: 0,
      maxAttempts: 1,
      createdAt: at,
      updatedAt: at,
    },
  })
}

function executor(database: Db, onSend: () => void) {
  const client = {
    card: async () => ({}),
    send: async () => {
      onSend()
      return { taskId: 'remote-1', contextId: 'ctx-1', state: 0 }
    },
    get: async () => ({}),
    cancel: async () => ({}),
  }
  const connect: ConnectRemote = async () => client as never
  return createRemoteDispatchExecutor({
    db: database,
    resolvePeer: () => ({ url: 'https://b.example', token: 'tok' }),
    connect,
    approval: 'required',
  })
}

function enqueue(database: Db, key: string) {
  return enqueueDispatch(database, {
    goalId: 'g1',
    taskId: 't1',
    subtaskId: 's1',
    target: 'remote-a2a',
    objective: '修个 bug',
    idempotencyKey: key,
    payload: { peerId: 'peer-b', verification: { worktree: '/tmp/ws' } },
  })
}

describe('远程派发的人工确认', () => {
  it('未确认：暂停且不发送，生成一条 remote.send 审批', async () => {
    const database = db()
    let sends = 0
    const enqueued = enqueue(database, 'key-1')
    const report = await drainDispatches(database, {
      executor: executor(database, () => {
        sends += 1
      }),
      intentId: enqueued.intent.id,
    })

    expect(report.paused).toEqual([enqueued.intent.id])
    expect(sends).toBe(0)
    expect(findRemoteTaskByIdempotencyKey(database, 'key-1')).toBeUndefined()

    const pending = listApprovals(database).filter((approval) => approval.status === 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]?.action).toBe('remote.send')
  })

  it('批准后真正发送；重放不会重复发送', async () => {
    const database = db()
    let sends = 0
    const exec = executor(database, () => {
      sends += 1
    })
    const enqueued = enqueue(database, 'key-2')
    await drainDispatches(database, { executor: exec, intentId: enqueued.intent.id })

    const approval = listApprovals(database).find((item) => item.status === 'pending')
    expect(approval).toBeDefined()
    decideApproval(database, approval?.id ?? '', 'approved')
    expect(resumeWaitingDispatches(database)).toEqual([enqueued.intent.id])

    await drainDispatches(database, { executor: exec })
    expect(sends).toBe(1)
    expect(findRemoteTaskByIdempotencyKey(database, 'key-2')?.remoteTaskId).toBe('remote-1')

    /* 再放一轮：已派出过的幂等键不再发送。 */
    await drainDispatches(database, { executor: exec })
    expect(sends).toBe(1)
  })

  it('拒绝后不发送并判失败', async () => {
    const database = db()
    let sends = 0
    const exec = executor(database, () => {
      sends += 1
    })
    const enqueued = enqueue(database, 'key-3')
    await drainDispatches(database, { executor: exec, intentId: enqueued.intent.id })

    const approval = listApprovals(database).find((item) => item.status === 'pending')
    decideApproval(database, approval?.id ?? '', 'rejected')
    resumeWaitingDispatches(database)

    const report = await drainDispatches(database, { executor: exec })
    expect(sends).toBe(0)
    expect(report.failed).toEqual([enqueued.intent.id])
  })
})
