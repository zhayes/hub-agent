import { acquireLock } from '../../shared/lock'
import { dbPath as defaultDbPath, hubDir, lockPath } from '../../shared/paths'
import { integrityCheck, openDatabase } from '../../storage/db'
import { migrate, pendingMigrations } from '../../storage/migrate'

/**
 * 维护命令：runs-first 下没有投影可重建，只做确定性自检 + 建全表。
 *
 * **必须与 daemon 互斥**：migrate 会建表，daemon 正在写时抢锁失败就报
 * LOCK_HELD，而不是冒险并发。
 */
export interface MaintenanceOptions {
  verify?: boolean
  dbPath?: string
}

export interface MaintenanceReport {
  ok: boolean
  dbPath: string
  migrations: { applied: string[]; skipped: string[] }
  integrity: string
  pending: string[]
}

export async function runMaintenance(options: MaintenanceOptions = {}): Promise<MaintenanceReport> {
  const dir = hubDir()
  const path = options.dbPath ?? defaultDbPath(dir)
  const lock = await acquireLock(dir, lockPath(dir))
  try {
    const db = openDatabase(path)
    try {
      const migrations = migrate(db)
      const integrity = integrityCheck(db)
      const pending = pendingMigrations(db)
      return { ok: integrity === 'ok', dbPath: path, migrations, integrity, pending }
    } finally {
      db.close()
    }
  } finally {
    await lock.release()
  }
}

export function formatReport(report: MaintenanceReport): string {
  return [
    `数据库：${report.dbPath}`,
    report.migrations.applied.length > 0
      ? `迁移：应用 ${report.migrations.applied.join(', ')}`
      : `迁移：已是最新（跳过 ${report.migrations.skipped.join(', ')}）`,
    `完整性：${report.integrity}`,
  ].join('\n')
}
