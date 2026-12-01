import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RunExecutor } from '../../src/agent/executor'
import { addAgent } from '../../src/agent/registry'
import { createJob, setJobPlan } from '../../src/jobs/store'
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { createChatThread } from '../../src/storage/queries/chat'
import { createAgentStartTool } from '../../src/tools/agent-start'
import type { ToolContext } from '../../src/tools/types'
import { ensureProject } from '../../src/workspace/project'

/**
 * `agent_start` 的任务清单闸门：
 * 后台任务（有 jobId）必须先 `update_plan`，否则 UI 的任务条永远是空的。
 * 光靠提示词不可靠，所以挡在工具层并返回可重试错误。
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
  const dir = mkdtempSync(join(tmpdir(), 'hub-plan-'))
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
    throw new Error('sandbox not used in plan-gate tests')
  },
  dispose: async () => undefined,
}

function context(db: Db, cwd: string, jobId: string | undefined): ToolContext {
  addAgent(db, { name: 'dsh', command: 'dsh-acp' })
  const project = ensureProject(db, cwd)
  const thread = createChatThread(db, { title: 'gate', worktree: cwd })
  const executor = {
    start: async () => {
      throw new Error('executor must not be reached when the gate blocks')
    },
    wait: async () => ({ runId: 'r', ok: false, status: 'failed' }),
    dispose: async () => undefined,
  } as unknown as RunExecutor

  const id =
    jobId === undefined
      ? undefined
      : createJob(db, { prompt: 'do it', projectId: project.id, threadId: thread.id }).id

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
    writer: {
      open: () => 'card',
      update: () => undefined,
      finalize: () => undefined,
    },
    askUser: async () => '',
    ...(id === undefined ? {} : { jobId: id }),
  }
}

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ text: string }> }).content
  return content[0]?.text ?? ''
}

/** `ToolDefinition.execute` 有 5 个参数（多出来的都是运行时上下文）；测试只关心前两个。 */
function runTool(tool: ReturnType<typeof createAgentStartTool>, params: unknown): Promise<unknown> {
  const execute = tool.execute as unknown as (id: string, input: unknown) => Promise<unknown>
  return execute('call', params)
}

describe('agent_start 的清单闸门', () => {
  it('普通会话（无 job）不受影响', async () => {
    const cwd = worktree()
    const db = database()
    const tool = createAgentStartTool(context(db, cwd, undefined))
    const result = await runTool(tool, { agent: 'dsh', prompt: 'do it' })
    /* 闸门放过之后才会走到 executor，这里必然失败——但不是 plan_required。 */
    expect(textOf(result)).not.toContain('plan_required')
  })

  it('后台任务没申报清单时拒绝派活', async () => {
    const cwd = worktree()
    const db = database()
    const tool = createAgentStartTool(context(db, cwd, 'job'))
    const result = await runTool(tool, { agent: 'dsh', prompt: 'do it' })
    expect(textOf(result)).toContain('plan_required')
  })

  it('planItem 不在清单里时给出可用 id', async () => {
    const cwd = worktree()
    const db = database()
    const ctx = context(db, cwd, 'job')
    setJobPlan(db, ctx.jobId as string, [
      { id: 'p1', title: '第一项' },
      { id: 'p2', title: '第二项' },
    ])
    const tool = createAgentStartTool(ctx)
    const result = await runTool(tool, {
      agent: 'dsh',
      prompt: 'do it',
      planItem: 'p9',
    })
    const text = textOf(result)
    expect(text).toContain('planItem')
    expect(text).toContain('p1, p2')
  })

  it('清单齐了才放行到执行器', async () => {
    const cwd = worktree()
    const db = database()
    const ctx = context(db, cwd, 'job')
    setJobPlan(db, ctx.jobId as string, [{ id: 'p1', title: '第一项' }])
    const tool = createAgentStartTool(ctx)
    const result = await runTool(tool, {
      agent: 'dsh',
      prompt: 'do it',
      planItem: 'p1',
    })
    const text = textOf(result)
    expect(text).not.toContain('plan_required')
    expect(text).not.toContain('planItem')
  })
})
