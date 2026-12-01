/**
 * 跨机连接的 HTTP 面（挂在现有 `/api/v1/*` Bearer 中间件下，只回环）。
 *
 * 三条约定：
 *   - 入站 peer 的 token 只在 `POST /a2a/peers` 响应里出现**一次**，其他 GET 不回显；
 *   - 出站连接的 token 只写不读（`hasToken` 标记），未配置时不显示；
 *   - 错误码就是界面上的码，不改写成自然语言。
 */
import type { Context, Hono } from 'hono'
import {
  addConnection,
  listConnections,
  patchConnection,
  removeConnection,
} from '../../a2a/connections'
import { listPeers, registerPeer, revokePeer } from '../../a2a/peers'
import type { A2aRuntime } from '../../a2a/runtime'
import { HubError } from '../../shared/errors'
import type { Db } from '../../storage/db'

export interface A2aHttpDeps {
  db: Db
  runtime: A2aRuntime
  /** 覆盖 secret-box 的 key 路径（测试）。 */
  keyPath?: string
}

export function mountA2aRoutes(app: Hono, deps: A2aHttpDeps): void {
  const secret = (): { keyPath?: string } =>
    deps.keyPath === undefined ? {} : { keyPath: deps.keyPath }

  app.get('/api/v1/a2a/status', (context) =>
    context.json({ ok: true, status: deps.runtime.status() }),
  )

  app.post('/api/v1/a2a/listener/start', async (context) => {
    try {
      return context.json({ ok: true, status: await deps.runtime.start() })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.post('/api/v1/a2a/listener/stop', async (context) => {
    try {
      return context.json({ ok: true, status: await deps.runtime.stop() })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.get('/api/v1/a2a/peers', (context) => context.json({ ok: true, peers: listPeers(deps.db) }))

  app.post('/api/v1/a2a/peers', async (context) => {
    const body = await context.req
      .json<Record<string, unknown>>()
      .catch((): Record<string, unknown> => ({}))
    const displayName = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
    if (displayName === '') {
      return context.json({ ok: false, code: 'CONFIG_INVALID', message: '请填写对方称呼' }, 400)
    }
    try {
      const { peer, token } = registerPeer(deps.db, {
        displayName,
        ...(typeof body['certFingerprint'] === 'string'
          ? { certFingerprint: body['certFingerprint'] }
          : {}),
      })
      return context.json({ ok: true, peer, token })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.delete('/api/v1/a2a/peers/:id', (context) => {
    const revoked = revokePeer(deps.db, context.req.param('id'))
    if (!revoked) {
      return context.json({ ok: false, code: 'NOT_FOUND', message: '授权不存在或已撤销' }, 404)
    }
    return context.json({ ok: true, peers: listPeers(deps.db) })
  })

  app.get('/api/v1/a2a/connections', (context) =>
    context.json({ ok: true, connections: listConnections(deps.db) }),
  )

  app.post('/api/v1/a2a/connections', async (context) => {
    const body = await context.req
      .json<Record<string, unknown>>()
      .catch((): Record<string, unknown> => ({}))
    const displayName = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
    const url = typeof body['url'] === 'string' ? body['url'].trim() : ''
    if (displayName === '' || url === '') {
      return context.json({ ok: false, code: 'CONFIG_INVALID', message: '请填写称呼与地址' }, 400)
    }
    try {
      const connection = addConnection(
        deps.db,
        {
          displayName,
          url,
          ...(typeof body['token'] === 'string' ? { token: body['token'] } : {}),
          ...(body['trustMode'] === 'pinned' || body['trustMode'] === 'system'
            ? { trustMode: body['trustMode'] }
            : {}),
          ...(typeof body['trustPem'] === 'string' ? { trustPem: body['trustPem'] } : {}),
          ...(typeof body['certFingerprint'] === 'string'
            ? { certFingerprint: body['certFingerprint'] }
            : {}),
          ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
        },
        secret(),
      )
      return context.json({ ok: true, connection })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.patch('/api/v1/a2a/connections/:id', async (context) => {
    const body = await context.req
      .json<Record<string, unknown>>()
      .catch((): Record<string, unknown> => ({}))
    try {
      const connection = patchConnection(
        deps.db,
        context.req.param('id'),
        {
          ...(typeof body['displayName'] === 'string' ? { displayName: body['displayName'] } : {}),
          ...(typeof body['url'] === 'string' ? { url: body['url'] } : {}),
          ...(typeof body['token'] === 'string' ? { token: body['token'] } : {}),
          ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
          ...(body['trustMode'] === 'pinned' || body['trustMode'] === 'system'
            ? { trustMode: body['trustMode'] }
            : {}),
          ...(typeof body['trustPem'] === 'string' ? { trustPem: body['trustPem'] } : {}),
          ...(typeof body['certFingerprint'] === 'string'
            ? { certFingerprint: body['certFingerprint'] }
            : {}),
        },
        secret(),
      )
      return context.json({ ok: true, connection })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.delete('/api/v1/a2a/connections/:id', (context) => {
    if (!removeConnection(deps.db, context.req.param('id'))) {
      return context.json({ ok: false, code: 'NOT_FOUND', message: '连接不存在' }, 404)
    }
    return context.json({ ok: true, connections: listConnections(deps.db) })
  })
}

function failed(context: Context, error: unknown): Response {
  if (error instanceof HubError) {
    const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFIG_INVALID' ? 400 : 500
    return context.json({ ok: false, code: error.code, message: error.message }, status)
  }
  return context.json(
    {
      ok: false,
      code: 'UNEXPECTED',
      message: error instanceof Error ? error.message : String(error),
    },
    500,
  )
}
