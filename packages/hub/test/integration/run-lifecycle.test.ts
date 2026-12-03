import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentRecord } from '../../src/agent/registry'
import { LocalRunExecutor } from '../../src/runs/executor-local'
import { getRun } from '../../src/runs/store'
import type {
  SandboxDescription,
  SandboxedCommand,
  SandboxProvider,
  SandboxSpec,
} from '../../src/sandbox/types'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

/**
 * run 生命周期集成测试：真 ACP 子进程 + 假 SandboxProvider。
 *
 * 覆盖三类最容易出重复副作用的路径（测试策略 §6 的铁律）：
 *   1. 终态：一次 run 从 starting → succeeded 只落一条事实，证据/transcript 齐全；
 *   2. 取消：stopReason=cancelled，run 落 canceled；
 *   3. 失败：非 end_turn 的 stopReason 归一成结构化错误码，不抛裸异常。
 *
 * 沙箱不参与：`FakeProvider` 把 `git …` 原样放行、把 agent 命令换成 mock agent。
 */
const mockAgent = fileURLToPath(new URL('../fixtures/acp/mock-agent.mjs', import.meta.url))
const NOW = '2026-12-01T00:00:00.000Z'

const dirs: string[] = []
const dbs: Db[] = []
const executors: LocalRunExecutor[] = []

afterEach(async () => {
  while (executors.length > 0) await executors.pop()?.dispose()
  while (dbs.length > 0) dbs.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

/** git 走真命令；agent 命令换成 mock ACP。 */
class FakeProvider implements SandboxProvider {
  readonly env: NodeJS.ProcessEnv

  constructor(env: NodeJS.ProcessEnv = {}) {
    this.env = { ...process.env, ...env }
  }

  describe(): SandboxDescription {
    return { kind: 'srt', platform: process.platform, ready: true, detail: 'test' }
  }

  async wrap(command: string, _spec: SandboxSpec): Promise<SandboxedCommand> {
    if (command.startsWith('git ')) {
      return { argv: ['git', ...command.slice(4).split(' ').filter(Boolean)], env: this.env }
    }
    return { argv: [process.execPath, mockAgent], env: this.env }
  }

  async dispose(): Promise<void> {}
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-run-lifecycle-'))
  dirs.push(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# mock repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'init'],
    { cwd: dir },
  )
  return dir
}

function database(worktree: string): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  db.prepare(
    'INSERT INTO agents (id, name, command, status, network_mode, created_at) VALUES (?,?,?,?,?,?)',
  ).run('ag1', 'mock-acp', 'mock-acp', 'ready', 'agent-managed', NOW)
  db.prepare(
    'INSERT INTO chat_threads (id, title, status, worktree, created_at, updated_at) VALUES (?,?,?,?,?,?)',
  ).run('th1', 'thread', 'active', worktree, NOW, NOW)
  return db
}

function agent(): AgentRecord {
  return {
    id: 'ag1',
    name: 'mock-acp',
    command: 'mock-acp',
    status: 'ready',
    networkMode: 'agent-managed',
    allowedDomains: [],
    allowedWrite: [],
    createdAt: NOW,
  } as unknown as AgentRecord
}

function executor(db: Db, provider: FakeProvider, transcriptDir: string): LocalRunExecutor {
  const created = new LocalRunExecutor({
    db,
    provider,
    clientVersion: 'test',
    transcriptDir,
  })
  executors.push(created)
  return created
}

describe('run 生命周期（真 ACP + 假沙箱）', () => {
  it('成功：一条 succeeded 事实 + transcript + 改动文件', async () => {
    const worktree = repo()
    const db = database(worktree)
    const transcriptDir = join(worktree, '.transcripts')
    const provider = new FakeProvider({ MOCK_ACP_DELAY_MS: '0' })
    const runner = executor(db, provider, transcriptDir)

    const started = await runner.start({
      threadId: 'th1',
      agent: agent(),
      prompt: 'write mock-output.txt',
      cwd: worktree,
      permissionMode: 'workspace-write',
    })
    const result = await runner.wait(started.runId)

    expect(result.ok).toBe(true)
    expect(result.status).toBe('succeeded')
    expect(result.sessionId).toBe('mock-session-1')

    const run = getRun(db, started.runId)
    expect(run?.status).toBe('succeeded')
    expect(run?.stopReason).toBe('end_turn')
    expect(run?.endedAt).toBeDefined()
    expect(run?.changedFiles).toContain('mock-output.txt')

    const transcript = readFileSync(join(transcriptDir, `${started.runId}.jsonl`), 'utf8')
    expect(transcript).toContain('"run.started"')
    expect(transcript).toContain('"run.finished"')
    expect(existsSync(join(worktree, 'mock-output.txt'))).toBe(true)
  })

  it('取消：stopReason=cancelled，run 落 canceled（不是 failed）', async () => {
    const worktree = repo()
    const db = database(worktree)
    const provider = new FakeProvider({ MOCK_ACP_DELAY_MS: '5000' })
    const runner = executor(db, provider, join(worktree, '.transcripts'))

    const started = await runner.start({
      threadId: 'th1',
      agent: agent(),
      prompt: 'slow task',
      cwd: worktree,
      permissionMode: 'workspace-write',
    })

    expect(await runner.cancel(started.runId)).toBe(true)
    const result = await runner.wait(started.runId)
    expect(result.status).toBe('canceled')
    expect(getRun(db, started.runId)?.status).toBe('canceled')
  })

  it('失败：非 end_turn 归一成结构化错误码，不抛裸异常', async () => {
    const worktree = repo()
    const db = database(worktree)
    const provider = new FakeProvider({ MOCK_ACP_ALWAYS_FAIL: '1', MOCK_ACP_DELAY_MS: '0' })
    const runner = executor(db, provider, join(worktree, '.transcripts'))

    const started = await runner.start({
      threadId: 'th1',
      agent: agent(),
      prompt: 'this always fails',
      cwd: worktree,
      permissionMode: 'workspace-write',
    })
    const result = await runner.wait(started.runId)

    expect(result.status).toBe('failed')
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBeDefined()
    expect(getRun(db, started.runId)?.status).toBe('failed')
  })

  it('Agent 用 end_turn 交回错误文本：run 落 failed，不记成成功', async () => {
    const worktree = repo()
    const db = database(worktree)
    const provider = new FakeProvider({
      MOCK_ACP_DELAY_MS: '0',
      MOCK_ACP_FINAL_TEXT:
        "Codex can't reach chatgpt.com to look up your ChatGPT workspace. Check your network " +
        'connection and any proxy, VPN, or firewall that blocks chatgpt.com, then try again. ' +
        '(workspace routing discovery timed out)',
    })
    const runner = executor(db, provider, join(worktree, '.transcripts'))

    const started = await runner.start({
      threadId: 'th1',
      agent: agent(),
      prompt: 'inspect the page',
      cwd: worktree,
      permissionMode: 'read-only',
    })
    const result = await runner.wait(started.runId)

    expect(result.ok).toBe(false)
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('provider_unreachable')

    const run = getRun(db, started.runId)
    expect(run?.status).toBe('failed')
    expect(run?.stopReason).toBe('end_turn')
    expect(run?.errorCode).toBe('provider_unreachable')
    /* 原文仍保留：用户要能看到 Agent 到底说了什么。 */
    expect(run?.resultText).toContain("can't reach chatgpt.com")
  })

  it('续跑：声明 resume 时走 session/resume（不重放历史）', async () => {
    const worktree = repo()
    const db = database(worktree)
    const provider = new FakeProvider({ MOCK_ACP_DELAY_MS: '0', MOCK_ACP_RESUME: '1' })
    const runner = executor(db, provider, join(worktree, '.transcripts'))

    const started = await runner.start({
      threadId: 'th1',
      agent: agent(),
      prompt: 'continue the work',
      cwd: worktree,
      permissionMode: 'workspace-write',
      sessionId: 'sess-old-resume',
    })
    const result = await runner.wait(started.runId)

    expect(started.restored).toBe('resume')
    expect(result.ok).toBe(true)
    expect(result.sessionId).toBe('sess-old-resume')
    expect(getRun(db, started.runId)?.sessionId).toBe('sess-old-resume')
  })

  it('续跑：只有 loadSession 时走 session/load，重放的历史不进结果/transcript', async () => {
    const worktree = repo()
    const db = database(worktree)
    const provider = new FakeProvider({ MOCK_ACP_DELAY_MS: '0', MOCK_ACP_LOAD_SESSION: '1' })
    const runner = executor(db, provider, join(worktree, '.transcripts'))

    const started = await runner.start({
      threadId: 'th1',
      agent: agent(),
      prompt: 'continue the work',
      cwd: worktree,
      permissionMode: 'workspace-write',
      sessionId: 'sess-old-load',
    })
    const result = await runner.wait(started.runId)

    expect(started.restored).toBe('load')
    expect(result.ok).toBe(true)
    expect(result.sessionId).toBe('sess-old-load')
    /* 重放只当上下文：既不算这次的结果，也不落 transcript。 */
    expect(result.resultText ?? '').not.toContain('mock history line')
    const transcript = readFileSync(
      join(worktree, '.transcripts', `${started.runId}.jsonl`),
      'utf8',
    )
    expect(transcript).toContain('"run.started"')
    expect(transcript).not.toContain('mock history line')
  })

  it('续跑失败：load 报错时降级新会话，restored=new', async () => {
    const worktree = repo()
    const db = database(worktree)
    const provider = new FakeProvider({
      MOCK_ACP_DELAY_MS: '0',
      MOCK_ACP_LOAD_SESSION: '1',
      MOCK_ACP_LOAD_FAIL: '1',
    })
    const runner = executor(db, provider, join(worktree, '.transcripts'))

    const started = await runner.start({
      threadId: 'th1',
      agent: agent(),
      prompt: 'continue the work',
      cwd: worktree,
      permissionMode: 'workspace-write',
      sessionId: 'sess-gone',
    })
    const result = await runner.wait(started.runId)

    expect(started.restored).toBe('new')
    expect(result.ok).toBe(true)
    expect(result.sessionId).toBe('mock-session-1')
  })
})
