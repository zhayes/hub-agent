/**
 * A2A 监听面的生命周期（启动/停止/状态）。
 *
 * 开关与证书分离：证书永远是配置里的**文件路径**，网页不生成私钥；
 * 是否监听由 `config.a2a.enabled` 决定。启动失败 fail-closed：不静默降级成明文。
 */
import { readFileSync } from 'node:fs'
import type { RunExecutor } from '../runs/executor'
import type { Config } from '../shared/config'
import { HubError } from '../shared/errors'
import type { Db } from '../storage/db'
import { createInboundRunner, type InboundTaskRunner } from './ingest'
import { listPeers } from './peers'
import { type A2aServerHandle, type A2aTlsOptions, isLoopbackHost, startA2aServer } from './server'

type A2aConfig = Config['a2a']

export interface A2aRuntimeStatus {
  running: boolean
  enabled: boolean
  displayName?: string
  url?: string
  host?: string
  port?: number
  tls: {
    configured: boolean
    requireClientCert: boolean
  }
  /** 已授权（trusted）的入站 peer 数。 */
  peers: number
  lastError?: string
}

export interface A2aRuntimeOptions {
  db: Db
  version: string
  config: A2aConfig
  /** 入站 run 用本地执行器（router 的 local 也可以）。 */
  executor: RunExecutor
  /** 建会话承载入站 run。 */
  openThread: (input: { title: string; worktree: string }) => { id: string }
  /** 没有配置 `a2a.inboundRepoRoot` 时的入站工作目录。 */
  defaultCwd: string
  onNeedsHuman?: (info: { peerId: string; taskId: string; runId: string; reason: string }) => void
}

export class A2aRuntime {
  private readonly options: A2aRuntimeOptions
  private handle: A2aServerHandle | undefined
  private lastError: string | undefined

  constructor(options: A2aRuntimeOptions) {
    this.options = options
  }

  status(): A2aRuntimeStatus {
    const config = this.options.config
    return {
      running: this.handle !== undefined,
      enabled: config.enabled,
      ...(config.displayName === undefined ? {} : { displayName: config.displayName }),
      ...(this.handle === undefined
        ? {}
        : { url: this.handle.url, host: this.handle.host, port: this.handle.port }),
      tls: {
        configured: config.tls !== undefined,
        requireClientCert: config.tls?.requireClientCert === true,
      },
      peers: listPeers(this.options.db).filter((peer) => peer.status === 'trusted').length,
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    }
  }

  current(): A2aServerHandle | undefined {
    return this.handle
  }

  /** 按配置决定是否监听；未启用时什么都不做。 */
  async startIfEnabled(): Promise<void> {
    if (!this.options.config.enabled) return
    await this.start()
  }

  async start(): Promise<A2aRuntimeStatus> {
    if (this.handle !== undefined) return this.status()
    this.lastError = undefined

    const config = this.options.config
    const host = config.host ?? '127.0.0.1'
    try {
      if (!isLoopbackHost(host) && config.tls === undefined) {
        throw new HubError('A2A_LISTENER_FAILED', `监听 ${host} 需要先配置 TLS 证书（ADR 0026）`)
      }
      const inbox = config.inboundRepoRoot ?? this.options.defaultCwd
      const runner: InboundTaskRunner = createInboundRunner({
        db: this.options.db,
        executor: this.options.executor,
        cwd: () => inbox,
        ...(config.inboundAgent === undefined ? {} : { agentName: () => config.inboundAgent }),
        permissionMode: config.inboundPermissionMode,
        openThread: this.options.openThread,
        maxConcurrency: config.maxInboundConcurrency,
        ...(this.options.onNeedsHuman === undefined
          ? {}
          : { onNeedsHuman: this.options.onNeedsHuman }),
      })

      this.handle = await startA2aServer({
        db: this.options.db,
        version: this.options.version,
        runner,
        host,
        peers: config.peers,
        ...(config.port === undefined ? {} : { port: config.port }),
        ...(config.publicUrl === undefined ? {} : { publicUrl: config.publicUrl }),
        ...(config.displayName === undefined ? {} : { displayName: config.displayName }),
        ...(config.tls === undefined ? {} : { tls: readTls(config.tls) }),
      })
      return this.status()
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      throw error instanceof HubError
        ? error
        : new HubError('A2A_LISTENER_FAILED', `A2A 监听启动失败：${this.lastError}`)
    }
  }

  async stop(): Promise<A2aRuntimeStatus> {
    const handle = this.handle
    this.handle = undefined
    if (handle !== undefined) await handle.close().catch(() => undefined)
    return this.status()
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
