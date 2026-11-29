import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  type A2aServerHandle,
  type A2aTlsOptions,
  isLoopbackHost,
  startA2aServer,
} from '../interfaces/a2a/server'
import type { SandboxProvider } from '../sandbox/types'
import type { Config } from '../shared/config'
import { HubError } from '../shared/errors'
import type { Db } from '../storage/db'
import { getListenerEnabled } from '../storage/queries/a2a-remotes'
import { saveListenerEnabled } from '../storage/write/a2a-remotes'
import { listPeers } from './a2a-peers'

/**
 * A2A 监听面的生命周期（PLAN-A2A-CONNECTIONS §4.7）。
 *
 * 刻意把“运行时开关”和“证书/端口配置”分开：
 * - 证书永远是**配置**（文件路径），网页不生成私钥；
 * - 开关是**状态**（`a2a_listener_settings`），网页可启停。
 *
 * 启动失败按 ADR 0026 fail-closed：不静默降级成明文或“本地可用、A2A 不启”。
 */

export type A2aConfig = Config['a2a']

export interface A2aCertificateView {
  subject?: string
  validTo?: string
  fingerprint: string
}

export interface A2aListenerStatus {
  running: boolean
  /** 持久化的意图（用户是否打开过）；运行时可能是 false 但 enabled=true（启动失败）。 */
  enabled: boolean
  url?: string
  host?: string
  port?: number
  tls: {
    configured: boolean
    requireClientCert: boolean
    certificate?: A2aCertificateView
  }
  authorizedPeers: number
  lastError?: string
}

export interface A2aListenerOptions {
  db: Db
  provider: SandboxProvider
  version: string
  config: A2aConfig
  /** 入站并发上限；缺省 config 或 2。 */
  maxInboundConcurrency?: number
}

export interface A2aListener {
  status(): A2aListenerStatus
  start(): Promise<A2aListenerStatus>
  stop(): Promise<A2aListenerStatus>
  /** 启动时调用：按持久化开关（无行则按配置）决定是否监听。 */
  startIfEnabled(): Promise<void>
  current(): A2aServerHandle | undefined
}

export function createA2aListener(options: A2aListenerOptions): A2aListener {
  let handle: A2aServerHandle | undefined
  let lastError: string | undefined

  const shouldRun = (): boolean => {
    const persisted = getListenerEnabled(options.db)
    return persisted ?? options.config.enabled
  }

  const certificate = (): A2aCertificateView | undefined => {
    const certFile = options.config.tls?.certFile
    if (certFile === undefined) return undefined
    try {
      const pem = readFileSync(certFile, 'utf8')
      const parsed = new X509Certificate(pem)
      return {
        ...(parsed.subject !== '' ? { subject: parsed.subject } : {}),
        ...(parsed.validTo === undefined ? {} : { validTo: toIso(parsed.validTo) }),
        fingerprint: parsed.fingerprint256.replace(/:/g, '').toLowerCase(),
      }
    } catch {
      return undefined
    }
  }

  const status = (): A2aListenerStatus => {
    const authorizedPeers = listPeers(options.db).filter((peer) => peer.status === 'trusted').length
    const tls = options.config.tls
    const certificateView = certificate()
    return {
      running: handle !== undefined,
      enabled: getListenerEnabled(options.db) ?? options.config.enabled,
      ...(handle === undefined ? {} : { url: handle.url, host: handle.host, port: handle.port }),
      tls: {
        configured: tls !== undefined,
        requireClientCert: tls?.requireClientCert === true,
        ...(certificateView === undefined ? {} : { certificate: certificateView }),
      },
      authorizedPeers,
      ...(lastError === undefined ? {} : { lastError }),
    }
  }

  const start = async (): Promise<A2aListenerStatus> => {
    if (handle !== undefined) return status()
    lastError = undefined
    const config = options.config
    const host = config.host ?? '127.0.0.1'
    try {
      if (!isLoopbackHost(host) && config.tls === undefined) {
        throw new HubError('A2A_LISTENER_FAILED', `监听 ${host} 需要先配置 TLS 证书（ADR 0026）`)
      }
      handle = await startA2aServer({
        db: options.db,
        provider: options.provider,
        version: options.version,
        host,
        ...(config.port === undefined ? {} : { port: config.port }),
        ...(config.publicUrl === undefined ? {} : { publicUrl: config.publicUrl }),
        ...(config.displayName === undefined ? {} : { displayName: config.displayName }),
        ...(options.maxInboundConcurrency === undefined
          ? config.maxInboundConcurrency === undefined
            ? {}
            : { maxInboundConcurrency: config.maxInboundConcurrency }
          : { maxInboundConcurrency: options.maxInboundConcurrency }),
        peers: [...config.peers],
        ...(config.tls === undefined ? {} : { tls: readTls(config.tls) }),
      })
      saveListenerEnabled(options.db, true)
      return status()
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      throw error instanceof HubError
        ? error
        : new HubError('A2A_LISTENER_FAILED', `A2A 监听启动失败：${lastError}`)
    }
  }

  const stop = async (): Promise<A2aListenerStatus> => {
    const running = handle
    handle = undefined
    if (running !== undefined) await running.close().catch(() => undefined)
    saveListenerEnabled(options.db, false)
    return status()
  }

  return {
    status,
    start,
    stop,
    startIfEnabled: async () => {
      if (shouldRun()) await start()
    },
    current: () => handle,
  }
}

function readTls(tls: NonNullable<A2aConfig['tls']>): A2aTlsOptions {
  return {
    key: readTlsFile(tls.keyFile, 'a2a.tls.keyFile'),
    cert: readTlsFile(tls.certFile, 'a2a.tls.certFile'),
    ...(tls.caFile === undefined ? {} : { ca: readTlsFile(tls.caFile, 'a2a.tls.caFile') }),
    ...(tls.requireClientCert === true ? { requireClientCert: true } : {}),
  }
}

function readTlsFile(path: string, key: string): Buffer {
  try {
    return readFileSync(path)
  } catch (error) {
    throw new HubError('A2A_LISTENER_FAILED', `${key} 读不到：${path}`, {
      path,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function toIso(value: string): string | undefined {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}
