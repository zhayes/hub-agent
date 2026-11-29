import { afterEach, describe, expect, it } from 'vitest'
import { failInterruptedA2aTasks } from '../../src/runtime/a2a-recovery'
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

function insertTask(database: Db, id: string, state: string, taskJson: unknown): void {
  database
    .prepare(
      `INSERT INTO a2a_tasks (id, context_id, state, task_json, owner, created_at, updated_at)
       VALUES (?, 'ctx', ?, ?, 'peer-a', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(id, state, JSON.stringify(taskJson))
}

describe('入站任务启动恢复', () => {
  it('submitted / working 收敛为 failed，input_required 保留', () => {
    const database = db()
    insertTask(database, 't-submitted', 'TASK_STATE_SUBMITTED', {
      id: 't-submitted',
      status: { state: 'TASK_STATE_SUBMITTED' },
    })
    insertTask(database, 't-working', 'TASK_STATE_WORKING', {
      id: 't-working',
      status: { state: 'TASK_STATE_WORKING' },
    })
    insertTask(database, 't-input', 'TASK_STATE_INPUT_REQUIRED', {
      id: 't-input',
      status: { state: 'TASK_STATE_INPUT_REQUIRED' },
    })

    const report = failInterruptedA2aTasks(database, { now: new Date('2026-01-02T00:00:00.000Z') })
    expect(report.failed.sort()).toEqual(['t-submitted', 't-working'])

    const row = database.prepare('SELECT state, task_json FROM a2a_tasks WHERE id = ?')
    const working = row.get('t-working') as { state: string; task_json: string }
    expect(working.state).toBe('TASK_STATE_FAILED')
    const parsed = JSON.parse(working.task_json) as { status: { state: string } }
    expect(parsed.status.state).toBe('TASK_STATE_FAILED')

    const input = row.get('t-input') as { state: string }
    expect(input.state).toBe('TASK_STATE_INPUT_REQUIRED')
  })

  it('重复调用幂等（已 failed 的不再算一次）', () => {
    const database = db()
    insertTask(database, 't-working', 'TASK_STATE_WORKING', {
      id: 't-working',
      status: { state: 'TASK_STATE_WORKING' },
    })
    expect(failInterruptedA2aTasks(database).failed).toEqual(['t-working'])
    expect(failInterruptedA2aTasks(database).failed).toEqual([])
  })

  it('数字态的历史行也能改写', () => {
    const database = db()
    insertTask(database, 't-num', 'TASK_STATE_WORKING', {
      id: 't-num',
      status: { state: 3 },
    })
    failInterruptedA2aTasks(database)
    const row = database.prepare('SELECT task_json FROM a2a_tasks WHERE id = ?').get('t-num') as {
      task_json: string
    }
    const parsed = JSON.parse(row.task_json) as { status: { state: number } }
    expect(typeof parsed.status.state).toBe('number')
  })
})
