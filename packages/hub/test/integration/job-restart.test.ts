import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { recoverJobs } from '../../src/jobs/reaper'
import { claimJob, getJob } from '../../src/jobs/store'
import { createRun, markRunRunning } from '../../src/runs/ledger'
import { getRun } from '../../src/runs/store'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { appendChatMessage } from '../../src/storage/queries/chat'

/**
 * 模拟 daemon 被 kill -9 后重启的**数据层**行为（不真的杀进程）：
 *
 *   1. 上次进程留下的 `running` run → `interrupted`（终态），job 保留、占位清空；
 *   2. 流中消息收敛（`finalized_at` 补上）；
 *   3. 重启后能重新 claim（可续跑），且用同一幂等键重派**不会**产生第二条 run。
 *
 * OS 级 kill -9 + 真 provider 的端到端仍属手工联调（`REFACTOR-RUNS` Step 4 DoD）。
 */
const NOW = '2026-12-01T00:00:00.000Z'

const dirs: string[] = []
const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

interface Seeded {
  db: Db
  path: string
  runId: string
  jobId: string
  messageId: string
}

/** 建一个「进程正在跑」的现场：job + running run + 流中消息 + 旧 tick 占位。 */
function seedCrashingProcess(): Seeded {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-job-restart-'))
  dirs.push(dir)
  const path = join(dir, 'state.db')
  const db = openDatabase(path)
  dbs.push(db)
  migrate(db)

  db.prepare(
    'INSERT INTO agents (id, name, command, status, network_mode, created_at) VALUES (?,?,?,?,?,?)',
  ).run('ag1', 'dsh', 'cmd', 'ready', 'agent-managed', NOW)
  db.prepare(
    'INSERT INTO projects (id, name, root_path, vcs, allowed_paths, isolation, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run('p1', 'proj', dir, 'git', '["."]', 'worktree', NOW)
  db.prepare(
    'INSERT INTO chat_threads (id, title, status, worktree, created_at, updated_at) VALUES (?,?,?,?,?,?)',
  ).run('th1', 'thread', 'active', dir, NOW, NOW)
  db.prepare(
    `INSERT INTO jobs (id, prompt, project_id, thread_id, status, budget_json, created_at, started_at, tick_owner)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run('job1', 'do it', 'p1', 'th1', 'running', '{}', NOW, NOW, 'dead-process')

  const { run } = createRun(db, {
    id: 'run-crashed',
    threadId: 'th1',
    agentId: 'ag1',
    jobId: 'job1',
    cwd: dir,
    permissionMode: 'workspace-write',
    idempotencyKey: 'job1:run-crashed',
    now: NOW,
  })
  markRunRunning(db, run.id)

  const message = appendChatMessage(db, {
    threadId: 'th1',
    role: 'assistant',
    kind: 'text',
    content: 'still streaming…',
    turnSeq: 1,
  })

  return { db, path, runId: run.id, jobId: 'job1', messageId: message.id }
}

describe('job 重启（崩溃恢复）', () => {
  it('遗留 running run → interrupted；job 保留且占位清空；流中消息定稿', () => {
    const seeded = seedCrashingProcess()
    seeded.db.close()
    dbs.length = 0

    /* 模拟进程重启：同一个库文件重新打开。 */
    const reopened = openDatabase(seeded.path)
    dbs.push(reopened)
    migrate(reopened)
    const report = recoverJobs(reopened, '2026-12-01T01:00:00.000Z')

    expect(report.interruptedRuns).toBe(1)
    expect(report.releasedClaims).toBe(1)

    const run = getRun(reopened, seeded.runId)
    expect(run?.status).toBe('interrupted')
    expect(run?.endedAt).toBe('2026-12-01T01:00:00.000Z')

    const job = getJob(reopened, seeded.jobId)
    expect(job?.status).toBe('running')
    expect(job?.tickOwner).toBeUndefined()

    const message = reopened
      .prepare('SELECT finalized_at FROM chat_messages WHERE id = ?')
      .get(seeded.messageId) as { finalized_at: string | null }
    expect(message.finalized_at).not.toBeNull()

    /* 清空占位后可以重新 claim：job 能续跑。 */
    expect(claimJob(reopened, seeded.jobId, 'new-process', '2026-12-01T01:00:01.000Z', 1_000)).toBe(
      true,
    )
  })

  it('重启后重派同一任务：幂等键命中，不产生第二条 run', () => {
    const seeded = seedCrashingProcess()
    seeded.db.close()
    dbs.length = 0

    const reopened = openDatabase(seeded.path)
    dbs.push(reopened)
    migrate(reopened)
    recoverJobs(reopened)

    /* 重放同一请求：返回既有 run，而不是新建。 */
    const replay = createRun(reopened, {
      threadId: 'th1',
      agentId: 'ag1',
      jobId: seeded.jobId,
      cwd: dirnameOf(reopened),
      permissionMode: 'workspace-write',
      idempotencyKey: 'job1:run-crashed',
    })
    expect(replay.created).toBe(false)
    expect(replay.run.id).toBe(seeded.runId)
    expect(replay.run.status).toBe('interrupted')

    const count = reopened
      .prepare('SELECT COUNT(*) AS n FROM runs WHERE job_id = ?')
      .get(seeded.jobId) as { n: number }
    expect(count.n).toBe(1)
  })
})

function dirnameOf(db: Db): string {
  const row = db.prepare('SELECT worktree FROM chat_threads WHERE id = ?').get('th1') as {
    worktree: string
  }
  return row.worktree
}
