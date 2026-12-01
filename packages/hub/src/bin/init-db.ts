#!/usr/bin/env node
import { seedAgents } from '../seed/agents'
/**
 * 独立的建库入口（Step 1 验收用）。
 *
 * 与 `ha init` 等价，但它只依赖 `storage/*` 与 `seed/*`，因此在一个
 * 「接口层还没接好」的重构中间态里也能跑：
 *
 *   pnpm tsx packages/hub/src/bin/init-db.ts
 */
import { dbPath, hubDir } from '../shared/paths'
import { openDatabase } from '../storage/db'
import { migrate } from '../storage/migrate'
import { TABLES } from '../storage/schema'

function main(): void {
  const dir = hubDir()
  const path = dbPath(dir)
  const db = openDatabase(path)

  try {
    const result = migrate(db)
    const seeded = seedAgents(db)
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>

    const payload = {
      ok: true,
      hubDir: dir,
      dbPath: path,
      applied: result.applied,
      skipped: result.skipped,
      seeded,
      expectedTables: TABLES,
      tables: tables.map((row) => row.name),
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } finally {
    db.close()
  }
}

main()
