import { existsSync, statSync } from 'node:fs'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { listConnections } from '../../a2a/connections'
import { A2aRuntime } from '../../a2a/runtime'
import { createPeerTransport } from '../../a2a/transport'
import { createBrainFromEnv } from '../../brain/create-brain'
import { createChatService } from '../../chat/run'
import { createJobNotifier } from '../../jobs/notify'
import { recoverJobs } from '../../jobs/reaper'
import { JobsRunner } from '../../jobs/tick'
import { ExecutorRouter } from '../../runs/executor'
import { LocalRunExecutor } from '../../runs/executor-local'
import { PeerRunExecutor } from '../../runs/executor-peer'
import { getRun } from '../../runs/store'
import { createSrtProvider } from '../../sandbox/srt-driver'
import { type Config, loadConfig } from '../../shared/config'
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
import { appendChatMessage, nextTurnSeq } from '../../storage/queries/chat'
import { createHttpApp } from './app'
import { ensureHttpToken } from './token'

/**
 * Hub 进程的启动单元：HTTP + SSE + SQLite + 单实例锁 + 沙箱 provider + 批处理 tick。
 *
 * 启动先跑 reaper：遗留 run → interrupted、流中消息定稿、清 job 占位。
 */

export interface StartHubOptions {
  version: string
  /** 0 表示由系统分配；默认 7788 */
  port?: number
  /** 覆盖运行目录（测试用）；默认 ~/.hubagent */
  home?: string
  /** 覆盖控制台构建产物目录；默认按包根解析 packages/web/dist */
  webDist?: string
  /** Chat 的默认工作目录；默认 cwd */
  worktree?: string
  /** 端口被占用时最多尝试多少个后续端口 */
  portAttempts?: number
  /** 批处理 tick 间隔；0 = 关闭（测试用）。默认 5s。 */
  jobsIntervalMs?: number
  /** 并发 job 上限；默认 5。 */
  maxParallel?: number
  /** 覆盖配置（测试）；缺省从运行目录读 config.toml，没有则用默认值。 */
  config?: Config
}

export interface HubRecovery {
  interruptedRuns: number
  sweptMessages: number
  releasedClaims: number
}

export interface HubHandle {
  url: string
  port: number
  home: string
  tokenPath: string
  lockPath: string
  recovery: HubRecovery | { error: string }
  /** A2A 监听面的状态（未启用时 running=false）。 */
  a2a: ReturnType<A2aRuntime['status']>
  /** 控制台构建产物是否存在；缺失时服务仍能起，只是页面 404 */
  webBuilt: boolean
  /** 实际托管的前端目录；排查“页面为什么没更新”时先看这个 */
  webDist: string
  /** index.html 的构建时间（ISO）；未构建时缺省 */
  webBuiltAt?: string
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
  const lock = await acquireLock(home, lockPath(home))
  const db = openDatabase(dbPath(home))
  migrate(db)

  let recovery: HubRecovery | { error: string }
  try {
    recovery = recoverJobs(db)
  } catch (error) {
    /* 恢复失败不能让整个进程起不来。 */
    recovery = { error: error instanceof Error ? error.message : String(error) }
  }

  const token = ensureHttpToken(home)
  const config = options.config ?? (await loadConfig(configPath(home))).config
  const webDist = options.webDist ?? process.env['HUBAGENT_WEB_DIST'] ?? defaultWebDist()
  const webIndex = join(webDist, 'index.html')
  const webBuilt = existsSync(webIndex)
  const webBuiltAt = webBuilt ? statSync(webIndex).mtime.toISOString() : undefined
  const provider = createSrtProvider()
  const brain = createBrainFromEnv()
  const localExecutor = new LocalRunExecutor({
    db,
    provider,
    clientVersion: options.version,
  })
  const peerExecutor = new PeerRunExecutor({
    db,
    transport: createPeerTransport(db, { keyPath: join(home, 'a2a-secret.key') }),
    onNeedsHuman: (info) => {
      console.warn(
        `[a2a] peer ${info.peerId} 在等人工介入（run ${info.runId}，${info.remoteState}）`,
      )
      notifyNeedsHuman(
        info.runId,
        `跨机任务需要人工：对端 ${info.peerId} 停在 ${info.remoteState}，处理后再 agent_wait。`,
      )
    },
  })
  const executor = new ExecutorRouter({ db, local: localExecutor, peer: peerExecutor })
  const notifier = createJobNotifier()

  /** 需要人工时，在该 run 所属会话里落一条 notice（不依赖 job，入站任务也能看到）。 */
  const notifyNeedsHuman = (runId: string, message: string): void => {
    const run = getRun(db, runId)
    if (run === undefined) return
    try {
      appendChatMessage(db, {
        threadId: run.threadId,
        role: 'assistant',
        kind: 'notice',
        content: message,
        turnSeq: nextTurnSeq(db, run.threadId),
        finalize: true,
      })
    } catch {
      // 通知失败不应影响执行
    }
  }

  const peers = (): Array<{ id: string; displayName: string; enabled: boolean }> =>
    listConnections(db).map((connection) => ({
      id: connection.id,
      displayName: connection.displayName,
      enabled: connection.enabled,
    }))

  const chat = createChatService({
    db,
    provider,
    clientVersion: options.version,
    worktree: options.worktree ?? process.cwd(),
    brain,
    executor,
    peers,
    onJobCreated: (job) => notifier.emit(job),
  })
  const jobs = new JobsRunner({
    db,
    provider,
    clientVersion: options.version,
    home,
    brain,
    executor,
    notifier,
    peers,
    isThreadBusy: (threadId) => chat.isRunning(threadId),
    ...(options.maxParallel === undefined ? {} : { maxParallel: options.maxParallel }),
  })
  const a2a = new A2aRuntime({
    db,
    version: options.version,
    config: config.a2a,
    executor: localExecutor,
    openThread: (input) => chat.createThread(input),
    defaultCwd: options.worktree ?? process.cwd(),
    onNeedsHuman: (info) => {
      console.warn(
        `[a2a] 入站任务需要人工（peer ${info.peerId}, run ${info.runId}）：${info.reason}`,
      )
      notifyNeedsHuman(info.runId, `入站任务需要人工（来自 ${info.peerId}）：${info.reason}`)
    },
  })
  const app = createHttpApp({
    db,
    token: token.token,
    version: options.version,
    webDist,
    chat,
    jobs,
    jobNotifier: notifier,
    provider,
    home,
    modelDir: resolvePiAgentDir(),
    a2a: { db, runtime: a2a },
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
    await chat.dispose().catch(() => undefined)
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

  /* 批处理 tick：注册监听后再启动，避免第一个 tick 写到半开的服务上。
     interval=0 关闭（测试）。 */
  if (options.jobsIntervalMs !== 0) jobs.start()

  /* A2A 入站监听：配置启用才起；失败不拖垮本地控制台（状态里会带 lastError）。 */
  try {
    await a2a.startIfEnabled()
  } catch (error) {
    console.warn(`[a2a] 入站监听未启动：${error instanceof Error ? error.message : String(error)}`)
  }

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    clearInterval(keepAlive)
    await new Promise<void>((resolve) => listening?.server.close(() => resolve()))
    await a2a.stop().catch(() => undefined)
    await jobs.stop().catch(() => undefined)
    await chat.dispose().catch(() => undefined)
    await provider.dispose().catch(() => undefined)
    db.close()
    await lock.release()
  }

  return {
    url: `http://127.0.0.1:${listening.port}`,
    port: listening.port,
    home,
    tokenPath: tokenPath(home),
    lockPath: lockPath(home),
    recovery,
    a2a: a2a.status(),
    webBuilt,
    webDist,
    ...(webBuiltAt === undefined ? {} : { webBuiltAt }),
    close,
  }
}
