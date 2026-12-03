import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addAgent, setAgentModelOptions } from '../../src/agent/registry'
import { createHttpApp } from '../../src/interfaces/http/app'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

const dbs: Db[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
})

function seed(): Db {
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return db
}

describe('HTTP API', () => {
  it('缺 token 401；/health 带 token 返回版本', async () => {
    const app = createHttpApp({ db: seed(), token: 'test-token' })
    const denied = await app.request('/api/v1/health')
    expect(denied.status).toBe(401)

    const health = await app.request('/api/v1/health', {
      headers: { authorization: 'Bearer test-token' },
    })
    expect(health.status).toBe(200)
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true)
  })

  it('runs 端点：未知 run 返回 404', async () => {
    const app = createHttpApp({ db: seed(), token: 't' })
    const response = await app.request('/api/v1/runs/nope', {
      headers: { authorization: 'Bearer t' },
    })
    expect(response.status).toBe(404)
  })

  it('已删除的过渡端点不再返回空集合', async () => {
    const app = createHttpApp({ db: seed(), token: 't' })
    for (const path of ['/api/v1/tasks', '/api/v1/approvals']) {
      const response = await app.request(path, { headers: { authorization: 'Bearer t' } })
      expect(response.status).toBe(404)
    }
  })

  it('agent models：未知 agent 404', async () => {
    const app = createHttpApp({ db: seed(), token: 't' })
    const response = await app.request('/api/v1/agents/nope/models', {
      headers: { authorization: 'Bearer t' },
    })
    expect(response.status).toBe(404)
  })

  it('agent 默认模型：只接受已广播的模型，可清除', async () => {
    const db = seed()
    const agent = addAgent(db, { name: 'opencode', command: 'opencode acp' })
    setAgentModelOptions(db, agent.id, [
      { id: 'model', type: 'select', options: [{ value: 'anthropic/opus', name: 'Opus' }] },
      { id: 'effort', type: 'select', options: [{ value: 'high', name: 'High' }] },
    ])
    const app = createHttpApp({ db, token: 't' })
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }

    const unknown = await app.request('/api/v1/agents/opencode/model', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'anthropic', model: 'nope' }),
    })
    expect(unknown.status).toBe(400)

    const saved = await app.request('/api/v1/agents/opencode/model', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ provider: 'anthropic', model: 'opus', effort: 'high' }),
    })
    expect(saved.status).toBe(200)
    const payload = (await saved.json()) as {
      agent: { defaultModel?: { provider: string; model: string; reasoningEffort?: string } }
    }
    expect(payload.agent.defaultModel).toEqual({
      provider: 'anthropic',
      model: 'opus',
      reasoningEffort: 'high',
    })

    const reset = await app.request('/api/v1/agents/opencode/model', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ reset: true }),
    })
    expect(reset.status).toBe(200)
    expect(((await reset.json()) as { agent: { defaultModel?: unknown } }).agent.defaultModel).toBe(
      undefined,
    )
  })
})

describe('模型设置端点', () => {
  function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'hubagent-http-model-'))
  }

  it('GET 未配置时返回空视图，不读用户 home', async () => {
    const app = createHttpApp({ db: seed(), token: 't', modelDir: tempDir() })
    const response = await app.request('/api/v1/settings/model', {
      headers: { authorization: 'Bearer t' },
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as {
      model: { apiKeySet: boolean; providerId?: string }
    }
    expect(payload.model.apiKeySet).toBe(false)
    expect(payload.model.providerId).toBeUndefined()
  })

  it('PUT 写入后 GET 能读回，且不回传明文 key', async () => {
    const dir = tempDir()
    const app = createHttpApp({ db: seed(), token: 't', modelDir: dir })
    const put = await app.request('/api/v1/settings/model', {
      method: 'PUT',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'local-proxy',
        modelId: 'qwen2.5-coder:7b',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: 'sk-secret-9876wxyz',
      }),
    })
    expect(put.status).toBe(200)
    const saved = (await put.json()) as { model: { apiKeyHint?: string }; providers: unknown[] }
    expect(saved.model.apiKeyHint).toBe('…wxyz')
    expect(saved.providers).toHaveLength(1)

    const get = await app.request('/api/v1/settings/model', {
      headers: { authorization: 'Bearer t' },
    })
    const text = await get.text()
    expect(text).not.toContain('sk-secret-9876wxyz')
    expect(text).toContain('local-proxy')
  })

  it('DELETE 移除 provider 并返回剩余列表', async () => {
    const dir = tempDir()
    const app = createHttpApp({ db: seed(), token: 't', modelDir: dir })
    for (const id of ['alpha', 'beta']) {
      await app.request('/api/v1/settings/model', {
        method: 'PUT',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: id, modelId: `m-${id}` }),
      })
    }

    const removed = await app.request('/api/v1/settings/model/providers/beta', {
      method: 'DELETE',
      headers: { authorization: 'Bearer t' },
    })
    expect(removed.status).toBe(200)
    const payload = (await removed.json()) as { providers: Array<{ providerId: string }> }
    expect(payload.providers.map((item) => item.providerId)).toEqual(['alpha'])

    const missing = await app.request('/api/v1/settings/model/providers/nope', {
      method: 'DELETE',
      headers: { authorization: 'Bearer t' },
    })
    expect(missing.status).toBe(404)
  })

  it('非法请求体返回 400 与稳定错误码', async () => {
    const app = createHttpApp({ db: seed(), token: 't', modelDir: tempDir() })
    const response = await app.request('/api/v1/settings/model', {
      method: 'PUT',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'Bad Id', modelId: 'm1' }),
    })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { code: string }).code).toBe('CONFIG_INVALID')
  })
})

describe('Agent 扫描端点', () => {
  it('需要 token；返回目录结构（不启动进程）', async () => {
    const app = createHttpApp({
      db: seed(),
      token: 't',
      modelDir: mkdtempSync(join(tmpdir(), 'hubagent-http-scan-')),
    })

    const unauthorized = await app.request('/api/v1/agents/scan', { method: 'POST' })
    expect(unauthorized.status).toBe(401)

    const response = await app.request('/api/v1/agents/scan', {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
    })
    expect(response.status).toBe(200)
    const payload = (await response.json()) as {
      ok: boolean
      version: number
      agents: Array<{ catalogId: string; variants: Array<{ command: string }> }>
      problems: unknown[]
    }
    expect(payload.ok).toBe(true)
    expect(typeof payload.version).toBe('number')
    expect(Array.isArray(payload.agents)).toBe(true)
    expect(Array.isArray(payload.problems)).toBe(true)
    for (const entry of payload.agents) {
      expect(entry.variants.length).toBeGreaterThan(0)
      expect(entry.variants[0]?.command.length).toBeGreaterThan(0)
    }
  })
})

describe('Web Console 静态托管', () => {
  it('index 注入 token，且入口不可缓存', async () => {
    const app = createHttpApp({
      db: seed(),
      token: 'web-token',
      webDist: resolve('packages/web/dist'),
    })
    const index = await app.request('/')
    expect(index.status).toBe(200)
    expect(index.headers.get('cache-control')).toBe('no-store')
    const html = await index.text()
    expect(html).toContain('__HUBAGENT_TOKEN__')
    expect(html).toContain('web-token')
  })
})
