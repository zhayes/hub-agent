import { afterEach, describe, expect, it } from 'vitest'
import { createInboundTaskRunner } from '../../src/runtime/a2a-runner'
import type { InboundWorkspaceRequest } from '../../src/runtime/a2a-workspace-admission'
import { addAgent } from '../../src/runtime/agent-registry'
import type { SandboxProvider } from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { getInboundSettings } from '../../src/storage/queries/a2a-remotes'
import { saveInboundSettings } from '../../src/storage/write/a2a-remotes'

const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

/* 这些用例全部在“建 worktree 之前”就返回，因此不需要真的起沙箱。 */
const provider = { describe: () => ({}) } as unknown as SandboxProvider

function db(): Db {
  const value = openDatabase(':memory:')
  migrate(value)
  dbs.push(value)
  return value
}

function run(database: Db, maxConcurrency?: number, workspace?: InboundWorkspaceRequest) {
  const runner = createInboundTaskRunner({
    db: database,
    provider,
    ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
  })
  return runner.run({
    taskId: 'remote-task-1',
    contextId: 'ctx-1',
    objective: '修个 bug',
    peerId: 'peer-a',
    ...(workspace === undefined ? {} : { workspace }),
  })
}

describe('入站执行的启动前校验', () => {
  it('并发已满时直接 A2A_BUSY，不排队', async () => {
    const outcome = await run(db(), 0)
    expect(outcome.state).toBe('failed')
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('A2A_BUSY')
  })

  it('本机没有 Agent 时报 NO_AGENT_AVAILABLE', async () => {
    const database = db()
    const outcome = await run(database)
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('NO_AGENT_AVAILABLE')
  })

  it('多个 Agent 且未指定：NO_AGENT_CONFIGURED（不猜）', async () => {
    const database = db()
    addAgent(database, { name: 'a1', command: 'echo a1' })
    addAgent(database, { name: 'a2', command: 'echo a2' })
    const outcome = await run(database)
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('NO_AGENT_CONFIGURED')
  })

  it('只有一个 Agent 时用它；缺仓库仍拒绝并给出稳定错误码', async () => {
    const database = db()
    addAgent(database, { name: 'solo', command: 'echo solo' })
    const outcome = await run(database)
    expect(outcome.state).toBe('failed')
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('WORKSPACE_NOT_CONFIGURED')
  })

  it('接收设置指定了不存在的 Agent 时报错', async () => {
    const database = db()
    addAgent(database, { name: 'solo', command: 'echo solo' })
    saveInboundSettings(database, { agentName: 'ghost', commands: [] })
    const outcome = await run(database)
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('NO_AGENT_AVAILABLE')
  })
})

describe('入站工作区准入闸门', () => {
  /* 这些用例都在“选 Agent、建 worktree”之前返回，所以不需要真实沙箱与 Agent。 */
  it('默认仓库模式拒绝快照请求', async () => {
    const outcome = await run(db(), undefined, { mode: 'snapshot', secrets: 'none' })
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('WORKSPACE_MODE_REJECTED')
  })

  it('快照模式拒绝仓库请求', async () => {
    const database = db()
    saveInboundSettings(database, { commands: [], workspaceMode: 'snapshot' })
    const outcome = await run(database)
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('WORKSPACE_MODE_REJECTED')
  })

  it('不接受敏感文件时，携带敏感文件的请求被拒绝', async () => {
    const database = db()
    saveInboundSettings(database, { commands: [], secretsMode: 'deny' })
    const outcome = await run(database, undefined, { mode: 'repo', secrets: 'included' })
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('SECRETS_REJECTED')
  })

  it('快照超过体积上限即拒绝', async () => {
    const database = db()
    saveInboundSettings(database, {
      commands: [],
      workspaceMode: 'snapshot',
      maxWorkspaceBytes: 1024,
    })
    const outcome = await run(database, undefined, {
      mode: 'snapshot',
      secrets: 'none',
      bytes: 2048,
    })
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('WORKSPACE_TOO_LARGE')
  })

  it('快照模式缺少快照内容：明确失败，不退回仓库模式', async () => {
    const database = db()
    saveInboundSettings(database, { commands: [], workspaceMode: 'snapshot' })
    const outcome = await run(database, undefined, { mode: 'snapshot', secrets: 'none' })
    expect(outcome.state === 'failed' ? outcome.error : '').toContain('WORKSPACE_INVALID')
  })

  it('准入策略能落库并按默认值补齐', () => {
    const database = db()
    saveInboundSettings(database, {
      commands: [],
      workspaceMode: 'snapshot',
      networkMode: 'allowlist',
      allowedDomains: ['registry.npmjs.org'],
      secretsMode: 'allow',
      maxWorkspaceBytes: 2048,
    })
    const settings = getInboundSettings(database)
    expect(settings?.workspaceMode).toBe('snapshot')
    expect(settings?.networkMode).toBe('allowlist')
    expect(settings?.allowedDomains).toEqual(['registry.npmjs.org'])
    expect(settings?.secretsMode).toBe('allow')
    expect(settings?.maxWorkspaceBytes).toBe(2048)
  })
})
