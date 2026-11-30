import type { Context, Hono } from 'hono'
import {
  addRemote,
  checkRemote,
  patchRemote,
  probeRemote,
  type RemoteRegistry,
  removeRemote,
  saveInboundSettingsChecked,
} from '../../runtime/a2a-connections'
import type { A2aListener } from '../../runtime/a2a-listener'
import { listPeers, registerPeer, revokePeer } from '../../runtime/a2a-peers'
import type { ErrorCode } from '../../shared/errors'
import { HubError } from '../../shared/errors'
import type { Db } from '../../storage/db'
import { DEFAULT_MAX_WORKSPACE_BYTES, getInboundSettings } from '../../storage/queries/a2a-remotes'

/**
 * 跨机连接的 HTTP 面（PLAN-A2A-CONNECTIONS §4.10）。
 *
 * 全部挂在现有 `/api/v1/*` Bearer 中间件下（只回环）。三条约定：
 * - 令牌只在 `POST /a2a/peers` 的响应里出现一次，其他任何 GET 都不回显；
 * - 探测失败仍返回 200 + `ok:false`，便于界面就地展示（写入失败才用 4xx）；
 * - 错误码就是界面上的码，不在这里改写成自然语言。
 */

export interface A2aHttpDeps {
  db: Db
  listener: A2aListener
  registry: RemoteRegistry
  /** 覆盖 secret-box 的 key 路径（测试）。 */
  keyPath?: string
}

export function mountA2aRoutes(app: Hono, deps: A2aHttpDeps): void {
  const secret = (): { keyPath?: string } =>
    deps.keyPath === undefined ? {} : { keyPath: deps.keyPath }

  app.get('/api/v1/a2a/status', (context) =>
    context.json({ ok: true, status: deps.listener.status() }),
  )

  app.post('/api/v1/a2a/listener/start', async (context) => {
    try {
      return context.json({ ok: true, status: await deps.listener.start() })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.post('/api/v1/a2a/listener/stop', async (context) => {
    try {
      return context.json({ ok: true, status: await deps.listener.stop() })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.get('/api/v1/a2a/remotes', (context) =>
    context.json({ ok: true, remotes: deps.registry.list() }),
  )

  app.post('/api/v1/a2a/remotes/probe', async (context) => {
    const body = await context.req
      .json<{ address?: unknown }>()
      .catch((): { address?: unknown } => ({}))
    const address = typeof body.address === 'string' ? body.address : ''
    const probe = await probeRemote(address)
    return context.json({ ok: probe.ok, probe })
  })

  app.post('/api/v1/a2a/remotes', async (context) => {
    const body = await context.req
      .json<Record<string, unknown>>()
      .catch(() => ({}) as Record<string, unknown>)
    try {
      const remote = await addRemote(
        deps.db,
        {
          address: typeof body['address'] === 'string' ? body['address'] : '',
          token: typeof body['token'] === 'string' ? body['token'] : '',
          ...(typeof body['displayName'] === 'string' ? { displayName: body['displayName'] } : {}),
          ...(typeof body['fingerprint'] === 'string' ? { fingerprint: body['fingerprint'] } : {}),
          ...(body['workspaceMode'] === 'repo' || body['workspaceMode'] === 'snapshot'
            ? { workspaceMode: body['workspaceMode'] }
            : {}),
        },
        secret(),
      )
      return context.json({ ok: true, remote })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.patch('/api/v1/a2a/remotes/:id', async (context) => {
    const body = await context.req
      .json<Record<string, unknown>>()
      .catch(() => ({}) as Record<string, unknown>)
    try {
      const remote = patchRemote(deps.db, context.req.param('id'), {
        ...(typeof body['displayName'] === 'string' ? { displayName: body['displayName'] } : {}),
        ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
        ...(body['workspaceMode'] === 'repo' || body['workspaceMode'] === 'snapshot'
          ? { workspaceMode: body['workspaceMode'] }
          : {}),
      })
      return context.json({ ok: true, remote })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.delete('/api/v1/a2a/remotes/:id', (context) => {
    try {
      removeRemote(deps.db, context.req.param('id'))
      return context.json({ ok: true, remotes: deps.registry.list() })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.post('/api/v1/a2a/remotes/:id/check', async (context) => {
    try {
      const result = await checkRemote(deps.db, context.req.param('id'), {
        ...secret(),
        resolvePeer: deps.registry.resolvePeer,
      })
      return context.json({
        ok: result.ok,
        result,
        remotes: deps.registry.list(),
      })
    } catch (error) {
      return failed(context, error)
    }
  })

  app.get('/api/v1/a2a/peers', (context) => context.json({ ok: true, peers: listPeers(deps.db) }))

  app.post('/api/v1/a2a/peers', async (context) => {
    const body = await context.req
      .json<Record<string, unknown>>()
      .catch(() => ({}) as Record<string, unknown>)
    const displayName = typeof body['displayName'] === 'string' ? body['displayName'].trim() : ''
    if (displayName === '') {
      return context.json({ ok: false, code: 'CONFIG_INVALID', message: '请填写对方称呼' }, 400)
    }
    try {
      const { peer, token } = registerPeer(deps.db, { displayName })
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

  app.get('/api/v1/a2a/inbound-settings', (context) => {
    const settings = getInboundSettings(deps.db)
    return context.json({
      ok: true,
      settings: {
        agentName: settings?.agentName ?? '',
        repoRoot: settings?.repoRoot ?? '',
        commands: settings?.commands ?? [],
        workspaceMode: settings?.workspaceMode ?? 'repo',
        networkMode: settings?.networkMode ?? 'deny',
        allowedDomains: settings?.allowedDomains ?? [],
        secretsMode: settings?.secretsMode ?? 'deny',
        maxWorkspaceBytes: settings?.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES,
      },
    })
  })

  app.put('/api/v1/a2a/inbound-settings', async (context) => {
    const body = await context.req
      .json<Record<string, unknown>>()
      .catch(() => ({}) as Record<string, unknown>)
    try {
      const commands = Array.isArray(body['commands'])
        ? body['commands'].filter((item): item is string => typeof item === 'string')
        : []
      const allowedDomains = Array.isArray(body['allowedDomains'])
        ? body['allowedDomains'].filter((item): item is string => typeof item === 'string')
        : undefined
      const validated = saveInboundSettingsChecked(deps.db, {
        ...(typeof body['agentName'] === 'string' ? { agentName: body['agentName'] } : {}),
        ...(typeof body['repoRoot'] === 'string' ? { repoRoot: body['repoRoot'] } : {}),
        commands,
        ...(isWorkspaceMode(body['workspaceMode']) ? { workspaceMode: body['workspaceMode'] } : {}),
        ...(isNetworkMode(body['networkMode']) ? { networkMode: body['networkMode'] } : {}),
        ...(allowedDomains === undefined ? {} : { allowedDomains }),
        ...(isSecretsMode(body['secretsMode']) ? { secretsMode: body['secretsMode'] } : {}),
        ...(typeof body['maxWorkspaceBytes'] === 'number'
          ? { maxWorkspaceBytes: body['maxWorkspaceBytes'] }
          : {}),
      })
      return context.json({
        ok: true,
        settings: {
          agentName: validated.agentName ?? '',
          repoRoot: validated.repoRoot ?? '',
          commands: validated.commands,
          workspaceMode: validated.workspaceMode,
          networkMode: validated.networkMode,
          allowedDomains: validated.allowedDomains,
          secretsMode: validated.secretsMode,
          maxWorkspaceBytes: validated.maxWorkspaceBytes,
        },
      })
    } catch (error) {
      return failed(context, error)
    }
  })
}

function isWorkspaceMode(value: unknown): value is 'repo' | 'snapshot' {
  return value === 'repo' || value === 'snapshot'
}

function isNetworkMode(value: unknown): value is 'deny' | 'allowlist' | 'agent-managed' {
  return value === 'deny' || value === 'allowlist' || value === 'agent-managed'
}

function isSecretsMode(value: unknown): value is 'deny' | 'allow' {
  return value === 'deny' || value === 'allow'
}

/**
 * 错误 → HTTP 状态。
 *
 * 只覆盖需要客户端区分的情况；其余沿用「稳定错误码 + 500」，与现有端点一致。
 */
function failed(context: Context, error: unknown): Response {
  if (error instanceof HubError) {
    return context.json(
      { ok: false, code: error.code, message: error.message },
      statusOf(error.code),
    )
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

function statusOf(code: ErrorCode): 400 | 404 | 409 | 500 {
  if (code === 'NOT_FOUND') return 404
  if (code === 'A2A_CERT_CHANGED') return 409
  if (
    code === 'CONFIG_INVALID' ||
    code === 'A2A_TLS_REQUIRED' ||
    code === 'A2A_TLS_UNTRUSTED' ||
    code === 'A2A_VERSION_UNSUPPORTED' ||
    code === 'WORKSPACE_NOT_CONFIGURED'
  ) {
    return 400
  }
  return 500
}
