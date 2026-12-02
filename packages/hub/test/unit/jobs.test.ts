import { afterEach, describe, expect, it } from 'vitest'
import { addAgent } from '../../src/agent/registry'
import type {
  BrainDeltaSink,
  BrainTurnInput,
  BrainTurnResult,
  OrchestratorBrain,
} from '../../src/brain/types'
import { completionGate, detectNoProgress, evaluateBudget } from '../../src/jobs/policy'
import { recoverJobs } from '../../src/jobs/reaper'
import {
  addJobBudget,
  claimJob,
  countRunningJobs,
  createJob,
  getJob,
  listJobs,
  releaseJob,
  setJobPlan,
  updateJob,
} from '../../src/jobs/store'
import { JobsRunner } from '../../src/jobs/tick'
import { createRun, finishRun, markRunRunning } from '../../src/runs/ledger'
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { createChatThread, getChatThread, updateChatThread } from '../../src/storage/queries/chat'
import { ensureProject } from '../../src/workspace/project'

const dbs: Db[] = []
afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

function database(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return db
}

const provider: SandboxProvider = {
  describe: () => ({ kind: 'srt', platform: process.platform, ready: true, detail: 'test' }),
  wrap: async () => {
    throw new Error('sandbox not used in jobs unit tests')
  },
  dispose: async () => undefined,
}

function seed(db: Db): { agentId: string; projectId: string; worktree: string } {
  const agent = addAgent(db, { name: 'dsh', command: 'dsh-acp' })
  const worktree = '/tmp'
  const project = ensureProject(db, worktree)
  return { agentId: agent.id, projectId: project.id, worktree }
}

function makeJob(
  db: Db,
  seeded: { projectId: string; worktree: string },
  patch: { budget?: { maxRuns?: number; maxWallClockSec?: number } } = {},
): string {
  const thread = createChatThread(db, { title: 'job', worktree: seeded.worktree })
  const job = createJob(db, {
    prompt: 'do it',
    projectId: seeded.projectId,
    threadId: thread.id,
    ...(patch.budget === undefined ? {} : { budget: patch.budget }),
  })
  return job.id
}

function addTerminalRun(
  db: Db,
  seeded: { agentId: string; worktree: string },
  jobId: string,
  status: 'succeeded' | 'failed',
): string {
  const thread = createChatThread(db, { title: 'r', worktree: seeded.worktree })
  const { run } = createRun(db, {
    threadId: thread.id,
    agentId: seeded.agentId,
    cwd: seeded.worktree,
    permissionMode: 'workspace-write',
    idempotencyKey: `k-${jobId}-${Math.random()}`,
    jobId,
  })
  markRunRunning(db, run.id)
  finishRun(db, { runId: run.id, status })
  return run.id
}

class TextBrain implements OrchestratorBrain {
  readonly inputs: BrainTurnInput[] = []
  async run(input: BrainTurnInput, sink?: BrainDeltaSink): Promise<BrainTurnResult> {
    this.inputs.push(input)
    sink?.({ kind: 'text', text: 'done' })
    return { text: 'done' }
  }
}

describe('jobs store', () => {
  it('默认预算与状态', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    const job = getJob(db, id)
    expect(job?.status).toBe('queued')
    expect(job?.budget.maxRuns).toBe(30)
    expect(job?.requireVerify).toBe(true)
  })

  it('任务清单落库，并随 run 绑定计划项', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    expect(getJob(db, id)?.plan).toEqual([])

    setJobPlan(db, id, [
      { id: 'p1', title: '修复 cookie 写入顺序' },
      { id: 'p2', title: '补 Safari 回归用例' },
    ])
    expect(getJob(db, id)?.plan.map((item) => item.title)).toEqual([
      '修复 cookie 写入顺序',
      '补 Safari 回归用例',
    ])

    const thread = createChatThread(db, { title: 'r', worktree: seeded.worktree })
    const { run } = createRun(db, {
      threadId: thread.id,
      agentId: seeded.agentId,
      cwd: seeded.worktree,
      permissionMode: 'workspace-write',
      idempotencyKey: 'k-plan',
      jobId: id,
      label: '修复 cookie 写入顺序',
      planItem: 'p1',
    })
    expect(run.label).toBe('修复 cookie 写入顺序')
    expect(run.planItem).toBe('p1')
  })

  it('claim 只允许持有者或过期后抢', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    const now = '2026-12-01T00:00:00.000Z'
    expect(claimJob(db, id, 'a', now, 1000)).toBe(true)
    expect(claimJob(db, id, 'b', now, 1000)).toBe(false)
    expect(claimJob(db, id, 'b', '2026-12-01T00:00:05.000Z', 1000)).toBe(true)
    releaseJob(db, id, 'b', now)
    expect(getJob(db, id)?.tickOwner).toBeUndefined()
  })

  it('addJobBudget 累加并保留并发', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded, { budget: { maxRuns: 2 } })
    const updated = addJobBudget(db, id, { maxRuns: 3 })
    expect(updated?.budget.maxRuns).toBe(5)
    expect(updated?.budget.maxParallel).toBe(5)
  })

  it('listJobs 按状态过滤', () => {
    const db = database()
    const seeded = seed(db)
    const a = makeJob(db, seeded)
    const b = makeJob(db, seeded)
    updateJob(db, b, { status: 'done' })
    expect(listJobs(db, { status: 'queued' }).map((job) => job.id)).toEqual([a])
  })
})

describe('jobs policy', () => {
  it('maxRuns 预算用尽', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded, { budget: { maxRuns: 1 } })
    addTerminalRun(db, seeded, id, 'succeeded')
    const job = getJob(db, id)
    expect(job).toBeDefined()
    expect(evaluateBudget(db, job as never).exhausted).toBe(true)
  })

  it('墙钟预算用尽', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    updateJob(db, id, { startedAt: '2026-12-01T00:00:00.000Z' })
    const job = getJob(db, id) as never
    const at = Date.parse('2026-12-01T09:00:00.000Z')
    expect(evaluateBudget(db, job, at).exhausted).toBe(true)
  })

  it('连续 3 个 run 无改动且同错误 → no_progress', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    for (let index = 0; index < 3; index += 1) addTerminalRun(db, seeded, id, 'failed')
    expect(detectNoProgress(db, id)).toBe(true)
  })

  it('completionGate：无 run / 失败 / 验收 fail', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    expect(completionGate(db, getJob(db, id) as never).ok).toBe(false)

    addTerminalRun(db, seeded, id, 'succeeded')
    expect(completionGate(db, getJob(db, id) as never).ok).toBe(true)

    db.prepare("UPDATE runs SET verify_verdict = 'fail' WHERE job_id = ?").run(id)
    expect(completionGate(db, getJob(db, id) as never)).toMatchObject({
      ok: false,
      reason: 'verify_failed',
    })
  })
})

describe('jobs tick', () => {
  it('Pi 不派活直接总结 → job done', async () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    const runner = new JobsRunner({
      db,
      provider,
      clientVersion: 'test',
      brain: new TextBrain(),
      intervalMs: 1_000,
    })
    await runner.tickOnce()
    await runner.waitIdle()
    expect(getJob(db, id)?.status).toBe('done')
  })

  it('预算用尽 → blocked(budget_exhausted)', async () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded, { budget: { maxRuns: 1 } })
    addTerminalRun(db, seeded, id, 'succeeded')
    const runner = new JobsRunner({
      db,
      provider,
      clientVersion: 'test',
      brain: new TextBrain(),
      intervalMs: 1_000,
    })
    await runner.tickOnce()
    await runner.waitIdle()
    const job = getJob(db, id)
    expect(job?.status).toBe('blocked')
    expect(job?.blockedReason).toContain('budget_exhausted')
  })

  it('连续无进展 → blocked(no_progress)', async () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    for (let index = 0; index < 3; index += 1) addTerminalRun(db, seeded, id, 'failed')
    const runner = new JobsRunner({
      db,
      provider,
      clientVersion: 'test',
      brain: new TextBrain(),
      intervalMs: 1_000,
    })
    await runner.tickOnce()
    await runner.waitIdle()
    expect(getJob(db, id)?.blockedReason).toContain('no_progress')
  })

  it('maxParallel 限制并发：6 个 job 只起 5 个', async () => {
    const db = database()
    const seeded = seed(db)
    const ids = Array.from({ length: 6 }, () => makeJob(db, seeded))
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocking: OrchestratorBrain = {
      async run() {
        await gate
        return { text: 'done' }
      },
    }
    const runner = new JobsRunner({
      db,
      provider,
      clientVersion: 'test',
      brain: blocking,
      intervalMs: 1_000,
      maxParallel: 5,
    })
    await runner.tickOnce()
    expect(countRunningJobs(db)).toBe(5)
    const queued = listJobs(db, { status: 'queued' })
    expect(queued).toHaveLength(1)

    release?.()
    await runner.waitIdle()
    expect(ids.length).toBe(6)
  })
})

describe('jobs 取消与线程状态', () => {
  it('cancelThread：job 置 canceled，会话不再 active', () => {
    const db = database()
    const seeded = seed(db)
    const jobId = makeJob(db, seeded)
    const job = getJob(db, jobId)
    if (job === undefined) throw new Error('job missing')
    updateChatThread(db, job.threadId, { status: 'active' })

    const runner = new JobsRunner({ db, provider, clientVersion: 'test', intervalMs: 0 })
    expect(runner.cancelThread(job.threadId)).toBe(true)

    expect(getJob(db, jobId)?.status).toBe('canceled')
    expect(getChatThread(db, job.threadId)?.status).toBe('completed')
  })

  it('blocked 后会话不会留在 active（否则刷新后一直 loading）', async () => {
    const db = database()
    const seeded = seed(db)
    const jobId = makeJob(db, seeded)
    const job = getJob(db, jobId)
    if (job === undefined) throw new Error('job missing')

    const brain: OrchestratorBrain = {
      async run(input) {
        const ask = input.tools.find((tool) => tool.name === 'ask_user')
        if (ask !== undefined) {
          const execute = ask.execute as unknown as (
            id: string,
            params: unknown,
          ) => Promise<unknown>
          await execute('call-1', { question: '需要人工确认' })
        }
        return { text: '' }
      },
    }
    const runner = new JobsRunner({ db, provider, clientVersion: 'test', brain, intervalMs: 0 })
    await runner.tickOnce()
    await runner.waitIdle()

    expect(getJob(db, jobId)?.status).toBe('blocked')
    expect(getChatThread(db, job.threadId)?.status).toBe('completed')
  })
})

describe('jobs reaper', () => {
  it('遗留运行中 run → interrupted，清 job 占位', () => {
    const db = database()
    const seeded = seed(db)
    const id = makeJob(db, seeded)
    const runId = addTerminalRun(db, seeded, id, 'failed')
    // 模拟进程被杀时会话还在跑
    const jobThread = getJob(db, id)?.threadId
    if (jobThread === undefined) throw new Error('job missing')
    updateChatThread(db, jobThread, { status: 'active' })
    // 回到运行中，模拟进程被杀
    db.prepare("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?").run(runId)
    claimJob(db, id, 'dead-owner', new Date().toISOString(), 1000)

    const report = recoverJobs(db)
    expect(report.interruptedRuns).toBe(1)
    expect(report.releasedClaims).toBe(1)
    expect(getJob(db, id)?.tickOwner).toBeUndefined()
    const row = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string }
    expect(row.status).toBe('interrupted')
    expect(report.resetThreads).toBe(1)
    expect(getChatThread(db, jobThread)?.status).toBe('completed')
  })
})
