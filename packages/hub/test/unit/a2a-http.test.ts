import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { A2aRuntime } from '../../src/a2a/runtime'
import { createHttpApp } from '../../src/interfaces/http/app'
import type { RunExecutor } from '../../src/runs/executor'
import { defaultConfig } from '../../src/shared/config'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const TOKEN = 't'
const dbs: Db[] = []
const dirs: string[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function setup(): { app: ReturnType<typeof createHttpApp>; db: Db } {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-a2a-http-'))
  dirs.push(dir)
  const runtime = new A2aRuntime({
    db,
    version: 'test',
    config: defaultConfig.a2a,
    executor: {} as RunExecutor,
    openThread: () => ({ id: 'th' }),
    defaultCwd: '/tmp',
  })
  const app = createHttpApp({
    db,
    token: TOKEN,
    a2a: { db, runtime, keyPath: join(dir, 'a2a-secret.key') },
  })
  return { app, db }
}

function auth(): { authorization: string } {
  return { authorization: `Bearer ${TOKEN}` }
}

describe('A2A HTTP 面', () => {
  it('需要本机 token（未授权 401）', async () => {
    const { app } = setup()
    const response = await app.request('/api/v1/a2a/status')
    expect(response.status).toBe(401)
  })

  it('status：未启用时 running=false', async () => {
    const { app } = setup()
    const response = await app.request('/api/v1/a2a/status', { headers: auth() })
    const body = (await response.json()) as { ok: boolean; status: { running: boolean } }
    expect(body.status.running).toBe(false)
  })

  it('入站 peer：token 只在创建响应出现一次', async () => {
    const { app } = setup()
    const created = await app.request('/api/v1/a2a/peers', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'A 机' }),
    })
    const createdBody = (await created.json()) as { token: string; peer: { id: string } }
    expect(createdBody.token.length).toBeGreaterThan(0)

    const list = await app.request('/api/v1/a2a/peers', { headers: auth() })
    const listText = await list.text()
    expect(listText).not.toContain(createdBody.token)
    expect(listText).toContain('A 机')

    const revoked = await app.request(`/api/v1/a2a/peers/${createdBody.peer.id}`, {
      method: 'DELETE',
      headers: auth(),
    })
    expect(revoked.status).toBe(200)
  })

  it('出站连接：token 不进列表', async () => {
    const { app } = setup()
    const created = await app.request('/api/v1/a2a/connections', {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: 'B 机',
        url: 'http://127.0.0.1:7789',
        token: 'peer-secret',
      }),
    })
    const body = (await created.json()) as { connection: { hasToken: boolean } }
    expect(body.connection.hasToken).toBe(true)

    const list = await app.request('/api/v1/a2a/connections', { headers: auth() })
    const text = await list.text()
    expect(text).not.toContain('peer-secret')
    expect(text).toContain('B 机')
  })
})
