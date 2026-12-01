import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runMaintenance } from '../../src/interfaces/cli/maintenance'
import { acquireLock } from '../../src/shared/lock'
import { dbPath, lockPath } from '../../src/shared/paths'
import { openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

/**
 * maintenance 必须与 daemon 互斥：抢不到实例锁就 LOCK_HELD，而不是冒险并发建表。
 */

let home: string
let previous: string | undefined

beforeEach(() => {
  previous = process.env['HUBAGENT_HOME']
  home = mkdtempSync(join(tmpdir(), 'hubagent-maint-'))
  process.env['HUBAGENT_HOME'] = home
})

afterEach(() => {
  if (previous === undefined) delete process.env['HUBAGENT_HOME']
  else process.env['HUBAGENT_HOME'] = previous
  rmSync(home, { recursive: true, force: true })
})

function seedDb(): void {
  const db = openDatabase(dbPath(home))
  try {
    migrate(db)
  } finally {
    db.close()
  }
}

describe('maintenance: 与 daemon 互斥', () => {
  it('正常执行后释放锁', async () => {
    seedDb()
    const report = await runMaintenance()
    expect(report.ok).toBe(true)
    expect(report.integrity).toBe('ok')
    expect(existsSync(lockPath(home))).toBe(false)
  })

  it('库不存在时会建全表', async () => {
    const report = await runMaintenance()
    expect(report.ok).toBe(true)
    expect(report.pending).toEqual([])
  })

  it('锁被占用时拒绝执行（LOCK_HELD）', async () => {
    seedDb()
    const held = await acquireLock(home, lockPath(home))
    try {
      await expect(runMaintenance()).rejects.toMatchObject({ code: 'LOCK_HELD' })
    } finally {
      await held.release()
    }
  })
})
