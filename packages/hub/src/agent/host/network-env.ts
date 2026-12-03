import { type ApplyCaResult, applyCaBundleEnv } from './ca-bundle'
import { type ApplyProxyResult, applySystemProxyEnv, type SystemProxyEnv } from './system-proxy'

/**
 * Agent 外部环境（系统代理 + 根证书）的统一入口。
 *
 * 两个来源各自独立、都可能失败（沙箱、机器正忙、没配代理），所以这里做两件事：
 *   1. `prepareAgentNetwork`：入口处跑一次并**把结果说清楚**——静默失败正是
 *      上一轮排查最费时间的地方（daemon 里只有 CA 生效、代理没生效，日志里什么都看不到）。
 *   2. `agentNetworkOverrides`：每次派生 Agent 前再兜一次。启动时没读到（或读失败）
 *      的，这里按节流重试，并**显式返回**要注入的变量，由 `SandboxSpec.env`
 *      写进子进程——不依赖“启动那一刻的 process.env 恰好是对的”。
 */

/** 需要透传到 Agent 子进程的变量。 */
export const AGENT_NETWORK_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
] as const

/** 失败重试节流：派生 Agent 不频繁，但也不该每次都去问系统。 */
const RETRY_AFTER_MS = 30_000

let lastAttemptAt = 0

export interface PrepareNetworkResult {
  proxy: ApplyProxyResult
  ca: ApplyCaResult
}

function describe(result: PrepareNetworkResult): string[] {
  const lines: string[] = []
  const { proxy, ca } = result

  if (proxy.applied) {
    lines.push(`[net] 系统代理 ${proxy.endpoint ?? ''} → ${proxy.vars.join(',')}`)
  } else if (proxy.reason !== 'non-darwin') {
    lines.push(`[net] 未注入系统代理（${proxy.reason}）：Agent 将直连，需要代理时会失败`)
  }

  if (ca.applied) {
    lines.push(
      `[net] 根证书 ${ca.certificates ?? 0} 张 → ${ca.path ?? ''}${ca.cached ? '（缓存）' : ''}`,
    )
  } else if (ca.reason !== 'non-darwin') {
    lines.push(`[net] 未注入根证书（${ca.reason}）：rustls 类 Agent 可能在 TLS 握手处失败`)
  }

  return lines
}

/** 入口处调用一次：应用 + 打印结果（成功与失败都打，失败才看得见）。 */
export function prepareAgentNetwork(
  home: string,
  options: {
    write?: (line: string) => void
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    /** 测试注入 */
    detectProxy?: () => SystemProxyEnv | undefined
    readCa?: () => string | undefined
  } = {},
): PrepareNetworkResult {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const result: PrepareNetworkResult = {
    proxy: applySystemProxyEnv({
      env,
      platform,
      ...(options.detectProxy === undefined ? {} : { detect: options.detectProxy }),
    }),
    ca: applyCaBundleEnv({
      env,
      platform,
      home,
      ...(options.readCa === undefined ? {} : { read: options.readCa }),
    }),
  }

  const sink = options.write ?? ((line: string) => process.stderr.write(`${line}\n`))
  for (const line of describe(result)) sink(line)
  lastAttemptAt = Date.now()
  return result
}

/**
 * 派生 Agent 前调用：补齐还没拿到的变量，并返回要写进 `SandboxSpec.env` 的子集。
 *
 * 启动时读失败是最常见的坑（机器刚起来、scutil 一时超时），这里按 30s 节流重试。
 */
export function agentNetworkOverrides(
  home?: string,
  options: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    /** 测试注入：把时钟拨远就能越过节流 */
    now?: number
    detectProxy?: () => SystemProxyEnv | undefined
    readCa?: () => string | undefined
  } = {},
): Record<string, string> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now()
  const missingProxy = env['HTTPS_PROXY'] === undefined
  const missingCa = env['SSL_CERT_FILE'] === undefined
  if ((missingProxy || missingCa) && now - lastAttemptAt > RETRY_AFTER_MS) {
    lastAttemptAt = now
    if (missingProxy) {
      applySystemProxyEnv({
        env,
        platform,
        ...(options.detectProxy === undefined ? {} : { detect: options.detectProxy }),
      })
    }
    if (missingCa && home !== undefined) {
      applyCaBundleEnv({
        env,
        platform,
        home,
        ...(options.readCa === undefined ? {} : { read: options.readCa }),
      })
    }
  }

  const overrides: Record<string, string> = {}
  for (const key of AGENT_NETWORK_KEYS) {
    const value = env[key]
    if (value !== undefined) overrides[key] = value
  }
  return overrides
}
