import { existsSync, statSync } from 'node:fs'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { AgentHost } from '../../agent-host/agent-host'
import { createRemoteRegistry } from '../../runtime/a2a-connections'
import { createA2aListener } from '../../runtime/a2a-listener'
import { createChatService } from '../../runtime/chat/chat-service'
import { type RecoveryReport, scanRecovery } from '../../runtime/recovery/scan'
import type { ReconcileRemotesOptions } from '../../runtime/remote-reconcile'
import { createRemoteVerifier } from '../../runtime/remote-verify'
import { createLocalAcpExecutor } from '../../runtime/scheduler/local-executor'
import { runSchedulerTick } from '../../runtime/scheduler/tick'
import { createSrtProvider } from '../../sandbox/srt-driver'
import { loadConfig } from '../../shared/config'
import { HubError } from '../../shared/errors'
import { acquireLock } from '../../shared/lock'
import {
  configPath,
  dbPath,
  hubDir,
  lockPath,
  resolvePiAgentDir,
  tokenPath,
} from '../../shared/paths'
import { openDatabase } from '../../storage/db'
import { migrate } from '../../storage/migrate'
import { type A2aServerHandle, type A2aTlsOptions, startA2aServer } from '../a2a/server'
import { createHttpApp } from './app'
import { ensureHttpToken } from './token'

/**
 * Hub 进程的启动单元：HTTP + SSE + SQLite + 单实例锁 + 沙箱 provider。
 *
 * 放在这一层的理由：它只负责「把服务端起来」，不解析命令行；`ha web` 与
 * `hubagentd` 共用同一份实现，避免两套启动路径长出不同行为。
 */

export interface StartHubOptions {
  version: string
  /** 0 表示由系统分配；默认 7788 */
  port?: number
  /** 覆盖运行目录（测试用）；默认 ~/.hubagent */
  home?: string
  /** 覆盖控制台构建产物目录；默认按包根解析 packages/web/dist */
  webDist?: string
  /** Chat 的工作目录；默认 cwd */
  worktree?: string
  /** 端口被占用时最多尝试多少个后续端口 */
  portAttempts?: number
  /** 调度器 tick 间隔；0 = 关闭（测试用）。默认 5s。 */
  schedulerIntervalMs?: number
  /**
   * A2A 入站面（ADR 0026）：**默认关闭**，必须显式 `enabled: true` 才监听。
   * 独立端口与独立鉴权，不复用本地 token。
   */
  a2a?: {
    enabled: boolean
    port?: number
    host?: string
    publicUrl?: string
    /** 对外显示的机器名（Agent Card）。 */
    displayName?: string
    peers?: Array<{ displayName: string; token: string; certFingerprint?: string }>
    /**
     * TLS / mTLS 配置。**非回环 host 必填**，否则 A2A 面拒绝启动（ADR 0026）。
     * 需要双向 TLS 时同时给 `ca` 与 `requireClientCert: true`。
     */
    tls?: A2aTlsOptions
  }
}

export type HubRecovery = RecoveryReport | { error: string }

export interface HubHandle {
  url: string
  port: number
  home: string
  tokenPath: string
  lockPath: string
  recovery: HubRecovery
  /** 控制台构建产物是否存在；缺失时服务仍能起，只是页面 404 */
  webBuilt: boolean
  /** 实际托管的前端目录；排查“页面为什么没更新”时先看这个 */
  webDist: string
  /** index.html 的构建时间（ISO）；未构建时缺省 */
  webBuiltAt?: string
  /** A2A 入站面；未启用时为 undefined。 */
  a2a?: { url: string; port: number; host: string }
  close: () => Promise<void>
}

const DEFAULT_PORT = 7788

/** 包内的控制台构建产物：相对本文件解析，不依赖 cwd。 */
export function defaultWebDist(): string {
  return fileURLToPath(new URL('../../../../../packages/web/dist/', import.meta.url))
}

function listenOn(
  app: ReturnType<typeof createHttpApp>,
  port: number,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    let server: Server
    try {
      server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }) as unknown as Server
    } catch (error) {
      reject(error)
      return
    }
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off('listening', onListening)
      server.off('error', onError)
      // 绑定失败的 server 从未 listening；这里不调 close()，否则它可能再抛一个
      // ERR_SERVER_NOT_RUNNING 的 'error'，把整个进程带走（端口被占用时尤其明显）。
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

export async function startHub(options: StartHubOptions): Promise<HubHandle> {
  const home = options.home ?? hubDir()
  /* 配置是 a2a 的唯一来源（入站 peer / TLS / 出站目标）；文件不存在就用默认值。 */
  const loadedConfig = await loadConfig(configPath(home))
  const a2aConfig = loadedConfig.config.a2a

  const lock = await acquireLock(home, lockPath(home))
  const db = openDatabase(dbPath(home))
  migrate(db)

  let recovery: HubRecovery
  try {
    recovery = scanRecovery(db)
  } catch (error) {
    // 恢复失败不能让整个进程起不来——否则一次异常执行会永久挡住启动。
    recovery = { error: error instanceof Error ? error.message : String(error) }
  }

  const token = ensureHttpToken(home)
  const webDist = options.webDist ?? process.env['HUBAGENT_WEB_DIST'] ?? defaultWebDist()
  /* 以 index.html 为准：目录存在但没有入口时，页面同样 404。 */
  const webIndex = join(webDist, 'index.html')
  const webBuilt = existsSync(webIndex)
  const webBuiltAt = webBuilt ? statSync(webIndex).mtime.toISOString() : undefined
  const provider = createSrtProvider()
  /* 出站对端：**数据库为准**，config.remotePeers 只补数据库里没有的 id（兼容旧配置）。 */
  const registry = createRemoteRegistry({ db, configEntries: a2aConfig.remotePeers })
  /* getter：每次 Brain 回合都拿最新快照，网页新增的对端立即可见。 */
  const remote = {
    get peers() {
      return registry.peers()
    },
    resolvePeer: registry.resolvePeer,
    timeoutMs: a2aConfig.remoteTaskTimeoutMs,
  }
  const remoteHost = new AgentHost({ provider })
  /* 监听面：证书/端口仍来自配置，开关可来自网页（持久化在库）。 */
  const listener = createA2aListener({
    db,
    provider,
    version: options.version,
    config: a2aConfig,
  })
  const chat = createChatService({
    db,
    provider,
    clientVersion: options.version,
    worktree: options.worktree ?? process.cwd(),
    remote,
  })
  const app = createHttpApp({
    db,
    token: token.token,
    version: options.version,
    webDist,
    chat,
    provider,
    home,
    modelDir: resolvePiAgentDir(),
    a2a: { db, listener, registry },
  })

  const basePort =
    options.port ?? Number.parseInt(process.env['HUBAGENT_PORT'] ?? `${DEFAULT_PORT}`, 10)
  const attempts = options.portAttempts ?? 10
  let listening: { server: Server; port: number } | undefined
  let lastError: unknown
  for (let index = 0; index < attempts; index += 1) {
    try {
      listening = await listenOn(app, basePort + index)
      break
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EADDRINUSE') break
    }
  }

  if (listening === undefined) {
    db.close()
    await provider.dispose().catch(() => undefined)
    await lock.release()
    throw new HubError(
      'CONFIG_INVALID',
      `无法监听端口 ${basePort}–${basePort + attempts - 1}：${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    )
  }

  // 显式保活：即使未来 server 不再持有事件循环，进程也不会瞬间退出。
  const keepAlive = setInterval(() => undefined, 60_000)
  keepAlive.unref?.()

  /* A2A 入站面：**独立监听器 + 独立鉴权**（ADR 0026）。
     两条路径：
     - 嵌入式/测试传 `options.a2a`：直接起（保留原行为）；
     - 其余：由 `a2a_listener_settings` / 配置决定，网页可启停。
     启动失败就停下整个 daemon——运营者要求了它，静默降级比启动失败更危险。 */
  const legacyA2a = options.a2a
  let a2a: A2aServerHandle | undefined
  /* 启动失败时的回滚：不留下半开的监听器/数据库/锁。 */
  const shutdownFailedStart = async (): Promise<void> => {
    clearInterval(keepAlive)
    await new Promise<void>((resolve) => listening?.server.close(() => resolve()))
    await provider.dispose().catch(() => undefined)
    db.close()
    await lock.release()
  }
  if (legacyA2a?.enabled === true) {
    try {
      a2a = await startA2aServer({
        db,
        provider,
        version: options.version,
        worktree: options.worktree ?? process.cwd(),
        ...(legacyA2a.port === undefined ? {} : { port: legacyA2a.port }),
        ...(legacyA2a.host === undefined ? {} : { host: legacyA2a.host }),
        ...(legacyA2a.publicUrl === undefined ? {} : { publicUrl: legacyA2a.publicUrl }),
        ...(legacyA2a.displayName === undefined ? {} : { displayName: legacyA2a.displayName }),
        ...(legacyA2a.peers === undefined ? {} : { peers: legacyA2a.peers }),
        ...(legacyA2a.tls === undefined ? {} : { tls: legacyA2a.tls }),
      })
    } catch (error) {
      await shutdownFailedStart()
      throw new HubError(
        'CONFIG_INVALID',
        `A2A 入站面启动失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  } else {
    try {
      await listener.startIfEnabled()
    } catch (error) {
      await shutdownFailedStart()
      throw error instanceof HubError
        ? error
        : new HubError(
            'A2A_LISTENER_FAILED',
            `A2A 入站面启动失败：${error instanceof Error ? error.message : String(error)}`,
          )
    }
  }

  /* 常驻调度：回收过期 claim + 消费派发意图（ADR 0027）。
     首轮异步启动，不拖延监听；单次失败只记不抛，不能把 daemon 带下去。
     关闭时要等在途 tick 收尾——否则它可能在 db 关掉之后才回来。 */
  const localExecutor = createLocalAcpExecutor({ db, provider })
  /* 远端对账：注册表读库，所以即使启动时没有对端，运行中新增的也能对账。 */
  const reconcile = {
    resolvePeer: registry.resolvePeer,
    remoteTaskTimeoutMs: a2aConfig.remoteTaskTimeoutMs,
    verify: remoteVerifyHook({
      verifier: createRemoteVerifier({ db, host: remoteHost }),
    }),
  }
  let closing = false
  let inFlight: Promise<void> | undefined
  const tick = async (): Promise<void> => {
    if (closing) return
    try {
      await runSchedulerTick(db, {
        createExecutor: () => localExecutor,
        reconcile,
      })
    } catch {
      // 调度失败留给下一轮重试；持久化状态本身是完整的。
    }
  }
  const intervalMs = options.schedulerIntervalMs ?? 5_000
  const schedulerTimer =
    intervalMs > 0
      ? setInterval(() => {
          if (inFlight !== undefined) return
          inFlight = tick().finally(() => {
            inFlight = undefined
          })
        }, intervalMs)
      : undefined
  schedulerTimer?.unref?.()
  inFlight = tick().finally(() => {
    inFlight = undefined
  })

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    closing = true
    if (schedulerTimer !== undefined) clearInterval(schedulerTimer)
    clearInterval(keepAlive)
    /* 等在途 tick 结束：它可能正在写库，不能让 db 先关。 */
    await inFlight?.catch(() => undefined)
    await a2a?.close().catch(() => undefined)
    /* 关闭监听器，但**不改持久化开关**：daemon 退出不等于用户关掉了跨机接入。 */
    await listener
      .current()
      ?.close()
      .catch(() => undefined)
    await new Promise<void>((resolve) => listening?.server.close(() => resolve()))
    await remoteHost.dispose().catch(() => undefined)
    await provider.dispose().catch(() => undefined)
    db.close()
    await lock.release()
  }

  const listenerStatus = listener.status()
  const a2aInfo =
    a2a !== undefined
      ? { url: a2a.url, port: a2a.port, host: a2a.host }
      : listenerStatus.running &&
          listenerStatus.url !== undefined &&
          listenerStatus.port !== undefined &&
          listenerStatus.host !== undefined
        ? { url: listenerStatus.url, port: listenerStatus.port, host: listenerStatus.host }
        : undefined

  return {
    url: `http://127.0.0.1:${listening.port}`,
    port: listening.port,
    home,
    tokenPath: tokenPath(home),
    lockPath: lockPath(home),
    recovery,
    webBuilt,
    webDist,
    ...(webBuiltAt === undefined ? {} : { webBuiltAt }),
    ...(a2aInfo === undefined ? {} : { a2a: a2aInfo }),
    close,
  }
}

/**
 * 把“应用 patch + 跑本地检查”的验收器接成对账钩子。
 *
 * 交付物内容只在内存里传递（`content`），不落库；manifest 只存元数据。
 */
function remoteVerifyHook(input: {
  verifier: ReturnType<typeof createRemoteVerifier>
}): NonNullable<ReconcileRemotesOptions['verify']> {
  return async ({ ref, executionId, artifacts }) => {
    const patch = artifacts.find(
      (artifact) =>
        artifact.form === 'patch' && artifact.content !== undefined && artifact.content !== '',
    )
    const result = await input.verifier({
      ref,
      executionId,
      ...(patch === undefined || patch.content === undefined
        ? {}
        : { patch: { content: patch.content, filename: `${patch.artifactId}.patch` } }),
    })
    if (result === undefined) return undefined
    return {
      verdict: result.verdict,
      checks: result.checks,
      ...(result.detail === undefined ? {} : { detail: result.detail }),
    }
  }
}
