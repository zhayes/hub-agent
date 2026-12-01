/**
 * A2A 入站监听面（独立端口，默认回环，独立鉴权）。
 *
 * 边界（ADR 0026）：
 *   - **先鉴权再解析业务**：未通过 Peer 校验的请求不会进 handler，因此不可能创建任务；
 *   - 不复用本机 token；mTLS 模式下只认客户端证书，绝不回退到 token；
 *   - 非回环监听必须 TLS，否则拒绝启动。
 */

import type { Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { hostname } from 'node:os'
import type { AgentCard } from '@a2a-js/sdk'
import {
  type A2ARequestHandler,
  DefaultRequestHandler,
  JsonRpcTransportHandler,
  ServerCallContext,
  validateVersion,
} from '@a2a-js/sdk/server'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { HubError } from '../shared/errors'
import type { Db } from '../storage/db'
import { buildAgentCard } from './card'
import { fingerprintOfCertificate } from './fingerprint'
import { createA2aAgentExecutor, type InboundTaskRunner } from './ingest'
import { bearerOf, ensurePeer, touchPeer, verifyPeerCertificate, verifyPeerToken } from './peers'
import { createSqliteTaskStore, failInterruptedTasks } from './task-store'

export interface A2aTlsOptions {
  key: string | Buffer
  cert: string | Buffer
  /** 受信 CA；`requireClientCert` 时**必填**。 */
  ca?: string | Buffer | ReadonlyArray<string | Buffer>
  /** true = 要求并校验客户端证书（mTLS）；此时 token 不再作为身份来源。 */
  requireClientCert?: boolean
}

export interface A2aServerOptions {
  db: Db
  version: string
  runner: InboundTaskRunner
  /** 对外显示的机器名（写入 Agent Card）；缺省 `os.hostname()`。 */
  displayName?: string
  /** 默认 127.0.0.1。绑定非回环必须同时给 tls。 */
  host?: string
  /** 0 = 系统分配；默认 7789。 */
  port?: number
  /** 对外公开地址（写入 Agent Card）；缺省按 host/port 拼。 */
  publicUrl?: string
  /** 启动时幂等注册的入站 peer。 */
  peers?: ReadonlyArray<{ displayName: string; token: string; certFingerprint?: string }>
  tls?: A2aTlsOptions
}

export interface A2aServerHandle {
  url: string
  port: number
  host: string
  close: () => Promise<void>
}

const DEFAULT_A2A_PORT = 7789
/** 规范：缺省版本头按 0.3 处理，而本卡只声明 1.0。 */
const DEFAULT_REQUESTED_VERSION = '0.3'

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
  if (normalized === 'localhost' || normalized === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)
}

function defaultDisplayName(): string {
  const name = hostname().trim()
  return name === '' ? 'HubAgent' : name
}

export async function startA2aServer(options: A2aServerOptions): Promise<A2aServerHandle> {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? DEFAULT_A2A_PORT
  const requireCertificate = options.tls?.requireClientCert === true

  if (!isLoopbackHost(host) && options.tls === undefined) {
    throw new HubError(
      'CONFIG_INVALID',
      `A2A 监听 ${host} 属于非回环地址，必须配置 tls（ADR 0026）`,
      {
        host,
      },
    )
  }
  if (requireCertificate && options.tls?.ca === undefined) {
    throw new HubError('CONFIG_INVALID', 'requireClientCert 必须同时提供 ca，否则无法校验证书链')
  }

  for (const peer of options.peers ?? []) ensurePeer(options.db, peer)

  /* 上一个进程没跑完的入站任务必须收敛，否则对端永远看到 WORKING。 */
  failInterruptedTasks(options.db)

  const scheme = options.tls === undefined ? 'http' : 'https'
  const card: AgentCard = buildAgentCard({
    name: options.displayName ?? defaultDisplayName(),
    description: '本地优先的多 Agent 编排器（A2A 入站面）',
    version: options.version,
    url: options.publicUrl ?? `${scheme}://${host}:${port}/a2a`,
    streaming: true,
  })

  const handler = new DefaultRequestHandler(
    card,
    createSqliteTaskStore(options.db),
    createA2aAgentExecutor(options.runner),
  )

  const app = createA2aApp({
    handler,
    agentCard: card,
    requireCertificate,
    identify: ({ authorization, certificateFingerprint }) => {
      if (requireCertificate) {
        if (certificateFingerprint === undefined) return undefined
        const peerId = verifyPeerCertificate(options.db, certificateFingerprint)
        if (peerId !== undefined) touchPeer(options.db, peerId)
        return peerId
      }
      const token = bearerOf(authorization)
      const peerId = token === undefined ? undefined : verifyPeerToken(options.db, token)
      if (peerId !== undefined) touchPeer(options.db, peerId)
      return peerId
    },
  })

  const listening = await listen(app.fetch, host, port, options.tls)
  const url = options.publicUrl ?? `${scheme}://${host}:${listening.port}/a2a`
  if (card.supportedInterfaces[0] !== undefined) card.supportedInterfaces[0].url = url

  return {
    url,
    port: listening.port,
    host,
    close: async () => {
      await new Promise<void>((resolve) => listening.server.close(() => resolve()))
    },
  }
}

interface A2aIdentity {
  authorization?: string
  certificateFingerprint?: string
}

interface A2aAppOptions {
  handler: A2ARequestHandler
  agentCard: AgentCard
  identify: (identity: A2aIdentity) => string | undefined
  requireCertificate?: boolean
}

/** 入站 HTTP 面（JSON-RPC + SSE）。 */
function createA2aApp(options: A2aAppOptions): Hono {
  const transport = new JsonRpcTransportHandler(options.handler)
  const app = new Hono()

  app.get('/.well-known/agent-card.json', async (c) => {
    const card: AgentCard = await options.handler.getAgentCard()
    return c.json(card)
  })

  app.post('/a2a', async (c) => {
    const certificateFingerprint = clientCertificateFingerprint(incomingOf(c.env))
    const identity: A2aIdentity = {
      ...(certificateFingerprint === undefined ? {} : { certificateFingerprint }),
      ...(options.requireCertificate === true
        ? {}
        : authorizationOf(c.req.header('authorization'))),
    }
    const peerId = options.identify(identity)
    if (peerId === undefined) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'unauthorized' } },
        401,
      )
    }

    const user = {
      get isAuthenticated(): boolean {
        return true
      },
      get userName(): string {
        return peerId
      },
    }
    const requestedVersion = c.req.header('a2a-version') ?? DEFAULT_REQUESTED_VERSION
    const context = new ServerCallContext({ user, requestedVersion })

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } },
        400,
      )
    }

    try {
      validateVersion(requestedVersion, options.agentCard, 'JSONRPC')
    } catch (error) {
      const id =
        typeof body === 'object' && body !== null && 'id' in body
          ? ((body as { id?: string | number | null }).id ?? null)
          : null
      return c.json({
        jsonrpc: '2.0',
        id,
        error: JsonRpcTransportHandler.mapToJSONRPCError(error),
      })
    }

    const result = await transport.handle(body as Record<string, unknown>, context)

    const streaming = result as { [Symbol.asyncIterator]?: unknown }
    if (typeof streaming[Symbol.asyncIterator] === 'function') {
      return streamSSE(c, async (stream) => {
        for await (const item of streaming as AsyncGenerator<unknown>) {
          await stream.writeSSE({ data: JSON.stringify(item) })
        }
      })
    }

    return c.json(result as Record<string, unknown>)
  })

  return app
}

function authorizationOf(value: string | undefined): { authorization?: string } {
  return value === undefined ? {} : { authorization: value }
}

function incomingOf(env: unknown): unknown {
  return (env as { incoming?: unknown } | undefined)?.incoming
}

function clientCertificateFingerprint(incoming: unknown): string | undefined {
  const socket = (incoming as { socket?: unknown } | undefined)?.socket as
    | {
        encrypted?: boolean
        getPeerCertificate?: (detailed?: boolean) => { raw?: Buffer } | null | undefined
      }
    | undefined
  if (socket === undefined || socket.encrypted !== true) return undefined
  const certificate = socket.getPeerCertificate?.(true)
  const raw = certificate?.raw
  if (raw === undefined || raw.length === 0) return undefined
  return fingerprintOfCertificate(raw)
}

function listen(
  fetch: (request: Request) => Response | Promise<Response>,
  host: string,
  port: number,
  tls: A2aTlsOptions | undefined,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    let server: Server
    try {
      server =
        tls === undefined
          ? (serve({ fetch, hostname: host, port }) as unknown as Server)
          : (serve({
              fetch,
              hostname: host,
              port,
              createServer: createHttpsServer,
              serverOptions: {
                key: tls.key,
                cert: tls.cert,
                ...(tls.ca === undefined
                  ? {}
                  : { ca: tls.ca as string | Buffer | string[] | Buffer[] }),
                ...(tls.requireClientCert === true
                  ? { requestCert: true, rejectUnauthorized: true }
                  : {}),
              },
            }) as unknown as Server)
    } catch (error) {
      reject(error)
      return
    }
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)
      server.off('error', onError)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      const address = server.address()
      const actual = typeof address === 'object' && address !== null ? address.port : port
      resolve({ server, port: actual })
    }
    server.once('error', onError)
    server.once('listening', onListening)
  })
}
