import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addAgent } from '../../src/agent/registry'
import { createJob, getJob, latestJobOfThread } from '../../src/jobs/store'
import type { JobRecord } from '../../src/jobs/types'
import type { RunExecutor } from '../../src/runs/executor'
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { appendChatMessage, createChatThread } from '../../src/storage/queries/chat'
import { createRunInBackgroundTool } from '../../src/tools/run-in-background'
import type { ToolContext } from '../../src/tools/types'
import { ensureProject } from '../../src/workspace/project'

/**
 * `run_in_background`：**先出计划让用户确认，同意后才建 job**。
 *
 * 三条边界必须成立：不自我嵌套、不重复建 job、用户拒绝时不创建任务。
 * 另外确认卡片要带 `form:'plan'` 与清单，前端靠它渲染成等待确认卡。
 */

const dirs: string[] = []
const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function worktree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-bg-'))
  dirs.push(dir)
  return dir
}

function database(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return db
}

const provider: SandboxProvider = {
  describe: () => ({ kind: 'srt', platform: process.platform, ready: true, detail: 'test' }),
  wrap: async () => {
    throw new Error('sandbox not used in run-in-background tests')
  },
  dispose: async () => undefined,
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ text: string }> }).content
  return content[0]?.text ?? ''
}

function runTool(
  tool: ReturnType<typeof createRunInBackgroundTool>,
  params: unknown,
): Promise<unknown> {
  const execute = tool.execute as unknown as (id: string, input: unknown) => Promise<unknown>
  return execute('call', params)
}

const PLAN = [{ title: '跑一遍现有测试' }, { title: '修失败的用例' }, { title: '再跑一遍确认全绿' }]

function context(
  db: Db,
  cwd: string,
  options: { jobId?: string; created?: JobRecord[]; reply?: string; asked?: unknown[] } = {},
): ToolContext {
  addAgent(db, { name: 'dsh', command: 'dsh-acp' })
  ensureProject(db, cwd)
  const thread = createChatThread(db, { title: 'bg', worktree: cwd })
  const executor = {
    start: async () => {
      throw new Error('executor not used')
    },
    wait: async () => ({ runId: 'r', ok: false, status: 'failed' }),
    dispose: async () => undefined,
  } as unknown as RunExecutor

  return {
    db,
    provider,
    executor,
    threadId: thread.id,
    turnSeq: 1,
    worktree: cwd,
    permissionMode: 'workspace-write',
    allowedAgents: [],
    clientVersion: 'test',
    home: cwd,
    writer: { open: () => 'card', update: () => undefined, finalize: () => undefined },
    askUser: async (_question, _options, extra) => {
      options.asked?.push(extra)
      return options.reply ?? '同意'
    },
    ...(options.jobId === undefined ? {} : { jobId: options.jobId }),
    ...(options.created === undefined
      ? {}
      : { onJobCreated: (job: JobRecord) => options.created?.push(job) }),
  }
}

describe('run_in_background', () => {
  it('用户确认后建 job，并把计划预置进去、通知前端', async () => {
    const cwd = worktree()
    const db = database()
    const created: JobRecord[] = []
    const asked: unknown[] = []
    const ctx = context(db, cwd, { created, asked })
    appendChatMessage(db, {
      threadId: ctx.threadId,
      role: 'user',
      kind: 'text',
      content: '把整个测试套件跑绿',
      turnSeq: 1,
      finalize: true,
    })

    const result = await runTool(createRunInBackgroundTool(ctx), { plan: PLAN })
    expect(textOf(result)).toContain('"ok":true')

    /* 确认卡带上了计划与 form，前端据此渲染等待确认卡。 */
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ form: 'plan' })
    expect((asked[0] as { plan: unknown[] }).plan).toHaveLength(PLAN.length)

    const job = latestJobOfThread(db, ctx.threadId)
    expect(job?.prompt).toBe('把整个测试套件跑绿')
    expect(job?.status).toBe('queued')
    expect(job?.plan.map((item) => item.title)).toEqual(PLAN.map((item) => item.title))
    expect(created).toHaveLength(1)
    expect(created[0]?.id).toBe(job?.id)
  })

  it('用户拒绝时不创建 job，返回 rejected', async () => {
    const cwd = worktree()
    const db = database()
    const created: JobRecord[] = []
    const ctx = context(db, cwd, { created, reply: '拒绝' })

    const result = await runTool(createRunInBackgroundTool(ctx), { plan: PLAN })
    expect(textOf(result)).toContain('"rejected":true')

    expect(latestJobOfThread(db, ctx.threadId)).toBeUndefined()
    expect(created).toHaveLength(0)
  })

  it('已经在后台任务里跑时拒绝自我嵌套', async () => {
    const cwd = worktree()
    const db = database()
    const ctx = context(db, cwd)
    const project = ensureProject(db, cwd)
    const job = createJob(db, {
      prompt: 'x',
      projectId: project.id,
      threadId: ctx.threadId,
    })

    const nested = await runTool(createRunInBackgroundTool({ ...ctx, jobId: job.id }), {
      plan: PLAN,
    })
    expect(textOf(nested)).toContain('already_background')
  })

  it('同一条会话已有未结束的 job 时拒绝重复创建', async () => {
    const cwd = worktree()
    const db = database()
    const ctx = context(db, cwd)
    const project = ensureProject(db, cwd)
    createJob(db, { prompt: 'x', projectId: project.id, threadId: ctx.threadId })

    const again = await runTool(createRunInBackgroundTool(ctx), { plan: PLAN })
    expect(textOf(again)).toContain('already_queued')
    expect(getJob(db, 'nope')).toBeUndefined()
  })

  it('没有计划时拒绝（不能凭空转后台）', async () => {
    const cwd = worktree()
    const db = database()
    const ctx = context(db, cwd)

    const result = await runTool(createRunInBackgroundTool(ctx), { plan: [] })
    expect(textOf(result)).toContain('invalid_params')
    expect(latestJobOfThread(db, ctx.threadId)).toBeUndefined()
  })
})
