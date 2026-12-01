import { afterEach, describe, expect, it } from 'vitest'
import { failInterruptedTasks, getTaskRunId, setTaskRun } from '../../src/a2a/task-store'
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

function insertTask(id: string, state: string): void {
  ;(db as Db)
    .prepare(
      `INSERT INTO a2a_tasks (id, context_id, state, task_json, owner, direction, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'peer-a', 'inbound', ?, ?)`,
    )
    .run(
      id,
      'ctx',
      state,
      JSON.stringify({ id, contextId: 'ctx', status: { state: 'TASK_STATE_WORKING' } }),
      NOW,
      NOW,
    )
}

afterEach(() => {
  db?.close()
  db = undefined
})

describe('A2A 入站任务', () => {
  it('启动恢复：WORKING/SUBMITTED 收敛为 FAILED，INPUT_REQUIRED 不动', () => {
    db = open()
    insertTask('t-working', 'TASK_STATE_WORKING')
    insertTask('t-submitted', 'TASK_STATE_SUBMITTED')
    insertTask('t-input', 'TASK_STATE_INPUT_REQUIRED')

    const failed = failInterruptedTasks(db)
    expect(failed.sort()).toEqual(['t-submitted', 't-working'])

    const stateOf = (id: string): string =>
      (
        (db as Db).prepare('SELECT state FROM a2a_tasks WHERE id = ?').get(id) as {
          state: string
        }
      ).state
    expect(stateOf('t-working')).toBe('TASK_STATE_FAILED')
    expect(stateOf('t-submitted')).toBe('TASK_STATE_FAILED')
    expect(stateOf('t-input')).toBe('TASK_STATE_INPUT_REQUIRED')
  })

  it('task ↔ run 可回填查询', () => {
    db = open()
    insertTask('t-1', 'TASK_STATE_WORKING')
    ;(db as Db)
      .prepare(
        `INSERT INTO runs (id, thread_id, step_seq, agent_id, idempotency_key, cwd, permission_mode, status, started_at)
         VALUES ('r1', 'th1', 1, 'ag1', 'k1', '/tmp/p1', 'workspace-write', 'running', ?)`,
      )
      .run(NOW)

    setTaskRun(db, 't-1', 'r1', 'peer-a')
    expect(getTaskRunId(db, 't-1')).toBe('r1')
  })
})
