import { afterEach, describe, expect, it } from 'vitest'
import { addAgent } from '../../src/agent/registry'
import { createHttpApp } from '../../src/interfaces/http/app'
import { createRun, finishRun, markRunRunning } from '../../src/runs/ledger'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { createChatThread } from '../../src/storage/queries/chat'
import { listAgentActivity } from '../../src/storage/queries/run-activity'

const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

function freshDb(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return db
}

function seedRun(
  db: Db,
  input: { agentId: string; threadTitle: string; label?: string; startedAt: string },
): string {
  const thread = createChatThread(db, { title: input.threadTitle, worktree: '/tmp' })
  const { run } = createRun(db, {
    threadId: thread.id,
    agentId: input.agentId,
    cwd: '/tmp',
    permissionMode: 'workspace-write',
    idempotencyKey: `k-${input.agentId}-${input.startedAt}`,
    ...(input.label === undefined ? {} : { label: input.label }),
  })
  /* createRun 的 started_at 取当前时刻；这里直接改库，构造可控的时间窗。 */
  db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(input.startedAt, run.id)
  return run.id
}

describe('listAgentActivity', () => {
  it('空库返回空的 agents 与 runs', () => {
    const snapshot = listAgentActivity(freshDb(), new Date('2026-12-01T10:00:00.000Z'))
    expect(snapshot.agents).toEqual([])
    expect(snapshot.runs).toEqual([])
    expect(snapshot.asOf).toBe('2026-12-01T10:00:00.000Z')
  })

  it('联出 agent 名、会话标题与 run label，缺省字段不出现', () => {
    const db = freshDb()
    const agent = addAgent(db, { name: 'Claude-Code', command: 'claude' })
    const withLabel = seedRun(db, {
      agentId: agent.id,
      threadTitle: '修 cookie',
      label: '修复 cookie 写入顺序',
      startedAt: '2026-12-01T09:58:00.000Z',
    })
    const withoutLabel = seedRun(db, {
      agentId: agent.id,
      threadTitle: '补 e2e',
      startedAt: '2026-12-01T09:55:00.000Z',
    })

    const snapshot = listAgentActivity(db, new Date('2026-12-01T10:00:00.000Z'))
    expect(snapshot.agents).toEqual([{ id: agent.id, name: 'Claude-Code', status: 'discovered' }])
    expect(snapshot.runs).toHaveLength(2)

    const labelled = snapshot.runs.find((run) => run.id === withLabel)
    expect(labelled?.label).toBe('修复 cookie 写入顺序')
    expect(labelled?.threadTitle).toBe('修 cookie')
    expect(labelled?.agentName).toBe('Claude-Code')
    expect(labelled?.endedAt).toBeUndefined()

    const plain = snapshot.runs.find((run) => run.id === withoutLabel)
    expect(plain?.label).toBeUndefined()
    expect(plain?.threadTitle).toBe('补 e2e')
  })

  it('仍在跑的 run 不受回溯窗口限制；早于窗口的终态 run 不返回', () => {
    const db = freshDb()
    const agent = addAgent(db, { name: 'dsh', command: 'dsh' })
    const now = new Date('2026-12-01T10:00:00.000Z')

    const longRunning = seedRun(db, {
      agentId: agent.id,
      threadTitle: '长任务',
      startedAt: '2026-12-01T05:00:00.000Z',
    })
    const oldFinished = seedRun(db, {
      agentId: agent.id,
      threadTitle: '旧任务',
      startedAt: '2026-12-01T05:10:00.000Z',
    })
    finishRun(db, { runId: oldFinished, status: 'succeeded', now: '2026-12-01T05:20:00.000Z' })
    markRunRunning(db, longRunning)

    const snapshot = listAgentActivity(db, now)
    expect(snapshot.runs.map((run) => run.id)).toEqual([longRunning])
    expect(snapshot.runs[0]?.status).toBe('running')
  })

  it('按 started_at 倒序返回，最近的在最前', () => {
    const db = freshDb()
    const agent = addAgent(db, { name: 'hermes', command: 'hermes-acp' })
    const early = seedRun(db, {
      agentId: agent.id,
      threadTitle: '早',
      startedAt: '2026-12-01T09:40:00.000Z',
    })
    const late = seedRun(db, {
      agentId: agent.id,
      threadTitle: '晚',
      startedAt: '2026-12-01T09:59:00.000Z',
    })

    const snapshot = listAgentActivity(db, new Date('2026-12-01T10:00:00.000Z'))
    expect(snapshot.runs.map((run) => run.id)).toEqual([late, early])
  })
})

describe('GET /api/v1/agents/activity', () => {
  it('无 token 401', async () => {
    const app = createHttpApp({ db: freshDb(), token: 't' })
    const response = await app.request('/api/v1/agents/activity')
    expect(response.status).toBe(401)
  })

  it('带 token 返回 asOf / agents / runs', async () => {
    const app = createHttpApp({ db: freshDb(), token: 't' })
    const response = await app.request('/api/v1/agents/activity', {
      headers: { authorization: 'Bearer t' },
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as {
      ok: boolean
      asOf: string
      agents: unknown[]
      runs: unknown[]
    }
    expect(payload.ok).toBe(true)
    expect(typeof payload.asOf).toBe('string')
    expect(payload.agents).toEqual([])
    expect(payload.runs).toEqual([])
  })
})
