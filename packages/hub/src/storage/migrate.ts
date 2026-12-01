import type { Db } from './db'
import { SCHEMA_SQL, SCHEMA_VERSION } from './schema'

export interface MigrateResult {
  applied: string[]
  skipped: string[]
}

const META_SQL =
  'CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'

/**
 * 幂等建库。
 *
 * 本地开发阶段没有历史数据：库不存在就建全表，已建就跳过。
 * 不再有「按顺序追加迁移」这套东西——旧库请直接删除后重建。
 */
export function migrate(db: Db): MigrateResult {
  db.exec(META_SQL)

  const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get() as
    | { value: string }
    | undefined

  if (row?.value === SCHEMA_VERSION) {
    return { applied: [], skipped: [SCHEMA_VERSION] }
  }

  db.transaction(() => {
    db.exec(SCHEMA_SQL)
    db.prepare(
      "INSERT INTO schema_meta (key, value) VALUES ('version', ?) " +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(SCHEMA_VERSION)
  })()

  return { applied: [SCHEMA_VERSION], skipped: [] }
}

/** 尚未建库（或版本不符）时返回待建版本号，供 doctor / init 自检使用。 */
export function pendingMigrations(db: Db): string[] {
  const hasTable = db
    .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'")
    .get() as { hit: number } | undefined
  if (hasTable === undefined) return [SCHEMA_VERSION]

  const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get() as
    | { value: string }
    | undefined
  return row?.value === SCHEMA_VERSION ? [] : [SCHEMA_VERSION]
}
