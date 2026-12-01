import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RunExecutor } from '../../src/agent/executor'
import { addAgent } from '../../src/agent/registry'
import { createJob, getJob, latestJobOfThread } from '../../src/jobs/store'
import type { JobRecord } from '../../src/jobs/types'
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { appendChatMessage, createChatThread } from '../../src/storage/queries/chat'
import { createRunInBackgroundTool } from '../../src/tools/run-in-background'
import type { ToolContext } from '../../src/tools/types'
import { ensureProject } from '../../src/workspace/project'

/**
 * `run_in_background`：拆解归 Pi，什么时候值得无人值守也归 Pi。
 * 三条边界必须成立：不自我嵌套、不重复建 job、prompt 落到最近一条用户消息。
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

function context(
  db: Db,
  cwd: string,
  options: { jobId?: string; created?: JobRecord[] } = {},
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
    askUser: async () => '',
    ...(options.jobId === undefined ? {} : { jobId: options.jobId }),
    ...(options.created === undefined
      ? {}
      : { onJobCreated: (job: JobRecord) => options.created?.push(job) }),
  }
}

describe('run_in_background', () => {
  it('把会话转成后台任务，用最近一条用户消息当 prompt，并通知前端', async () => {
    const cwd = worktree()
    const db = database()
    const created: JobRecord[] = []
    const ctx = context(db, cwd, { created })
    appendChatMessage(db, {
      threadId: ctx.threadId,
      role: 'user',
      kind: 'text',
      content: '把整个测试套件跑绿',
      turnSeq: 1,
      finalize: true,
    })

    const result = await runTool(createRunInBackgroundTool(ctx), {})
    expect(textOf(result)).toContain('"ok":true')

    const job = latestJobOfThread(db, ctx.threadId)
    expect(job?.prompt).toBe('把整个测试套件跑绿')
    expect(job?.status).toBe('queued')
    expect(created).toHaveLength(1)
    expect(created[0]?.id).toBe(job?.id)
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

    const nested = await runTool(createRunInBackgroundTool({ ...ctx, jobId: job.id }), {})
    expect(textOf(nested)).toContain('already_background')
  })

  it('同一条会话已有未结束的 job 时拒绝重复创建', async () => {
    const cwd = worktree()
    const db = database()
    const ctx = context(db, cwd)
    const project = ensureProject(db, cwd)
    createJob(db, { prompt: 'x', projectId: project.id, threadId: ctx.threadId })

    const again = await runTool(createRunInBackgroundTool(ctx), { objective: '再来一份' })
    expect(textOf(again)).toContain('already_queued')
    expect(getJob(db, 'nope')).toBeUndefined()
  })
})
