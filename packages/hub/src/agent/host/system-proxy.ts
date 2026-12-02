import { execFileSync } from 'node:child_process'

/**
 * macOS 系统代理 → 子进程环境变量。
 *
 * 为什么需要：macOS 的「系统代理」只对读系统配置的应用生效；CLI / 守护进程
 * 只认 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 环境变量。于是浏览器能上外网、
 * Agent 却直连超时（实测 codex 报 `workspace routing discovery timed out`）。
 * 这里在入口处读一次 `scutil --proxy`，把结果写进 `process.env`，
 * 之后所有子进程（Agent、git、srt）自然继承。
 *
 * 边界：
 *   - 只读不写系统配置，不常驻、不轮询；
 *   - **显式环境变量优先**：用户已经设了 `HTTPS_PROXY` 等就完全不碰；
 *   - 只处理 macOS；其它平台直接跳过（Linux/Windows 习惯上已经用环境变量）；
 *   - 全部 best-effort：读不到就静默跳过，不能因此拖住启动。
 *
 * 注：PAC（`ProxyAutoConfigEnable`）无法表达成环境变量，遇到只配 PAC 的情况
 * 视为「没有可注入的代理」。
 */

/** 要注入的变量子集；未启用的协议不出现。 */
export interface SystemProxyEnv {
  HTTP_PROXY?: string
  HTTPS_PROXY?: string
  ALL_PROXY?: string
  NO_PROXY?: string
}

export type ApplyProxyReason = 'applied' | 'non-darwin' | 'already-set' | 'no-proxy' | 'read-failed'

export interface ApplyProxyResult {
  applied: boolean
  reason: ApplyProxyReason
  /** 实际写入的变量名（不含值，避免把代理地址当凭据到处打）。 */
  vars: string[]
  /** 代理地址，仅用于启动日志。 */
  endpoint?: string
  detail?: string
}

/** 无论系统怎么配，回环与本地名一律不走代理。 */
const ALWAYS_BYPASS = ['localhost', '127.0.0.1', '::1']

function field(output: string, key: string): string | undefined {
  const match = new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, 'm').exec(output)
  const value = match?.[1]?.trim()
  return value === undefined || value === '' ? undefined : value
}

function enabled(output: string, key: string): boolean {
  return field(output, key) === '1'
}

/** `scutil --proxy` 的输出是 plist 风格文本；这里只取需要的几个键。 */
function exceptions(output: string): string[] {
  const start = output.indexOf('ExceptionsList')
  if (start === -1) return []
  const open = output.indexOf('{', start)
  if (open === -1) return []
  const close = output.indexOf('}', open)
  if (close === -1) return []
  return output
    .slice(open + 1, close)
    .split('\n')
    .map((line) => line.replace(/^\s*\d+\s*:\s*/, '').trim())
    .filter((item) => item.length > 0)
}

function endpointOf(host: string, port: string | undefined): string | undefined {
  if (host === '') return undefined
  return port === undefined || port === '' ? host : `${host}:${port}`
}

/**
 * 纯函数：把 `scutil --proxy` 的输出翻成环境变量。
 *
 * @returns 没有任何可注入的代理时返回 `undefined`（例如只开了 PAC）。
 */
export function parseMacSystemProxy(output: string): SystemProxyEnv | undefined {
  const env: SystemProxyEnv = {}

  if (enabled(output, 'HTTPEnable')) {
    const endpoint = endpointOf(field(output, 'HTTPProxy') ?? '', field(output, 'HTTPPort'))
    if (endpoint !== undefined) env.HTTP_PROXY = `http://${endpoint}`
  }
  if (enabled(output, 'HTTPSEnable')) {
    const endpoint = endpointOf(field(output, 'HTTPSProxy') ?? '', field(output, 'HTTPSPort'))
    if (endpoint !== undefined) env.HTTPS_PROXY = `http://${endpoint}`
  }
  if (enabled(output, 'SOCKSEnable')) {
    const endpoint = endpointOf(field(output, 'SOCKSProxy') ?? '', field(output, 'SOCKSPort'))
    if (endpoint !== undefined) env.ALL_PROXY = `socks5://${endpoint}`
  }

  if (
    env.HTTP_PROXY === undefined &&
    env.HTTPS_PROXY === undefined &&
    env.ALL_PROXY === undefined
  ) {
    return undefined
  }

  /* 系统例外表里已经是 `localhost` / `127.0.0.1`，这里再兜一层 `::1`。 */
  const bypass = [...new Set([...ALWAYS_BYPASS, ...exceptions(output)])]
  env.NO_PROXY = bypass.join(',')
  return env
}

/** 读一次系统代理；任何失败都返回 `undefined`，不抛。 */
export function readMacSystemProxy(): SystemProxyEnv | undefined {
  try {
    const output = execFileSync('scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return parseMacSystemProxy(output)
  } catch {
    return undefined
  }
}

const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'] as const

function hasExplicitProxy(env: NodeJS.ProcessEnv): boolean {
  return PROXY_VARS.some((key) => {
    const value = env[key] ?? env[key.toLowerCase()]
    return value !== undefined && value.trim() !== ''
  })
}

/**
 * 把系统代理写进 `env`（默认 `process.env`）。
 *
 * 幂等：显式设置过代理时直接跳过，所以重复调用、或在测试里调用都安全。
 */
export function applySystemProxyEnv(
  options: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    /** 测试注入；生产走 `readMacSystemProxy()` */
    detect?: () => SystemProxyEnv | undefined
  } = {},
): ApplyProxyResult {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform

  if (platform !== 'darwin') return { applied: false, reason: 'non-darwin', vars: [] }
  if (hasExplicitProxy(env)) return { applied: false, reason: 'already-set', vars: [] }

  const detected = (options.detect ?? readMacSystemProxy)()
  if (detected === undefined) return { applied: false, reason: 'no-proxy', vars: [] }

  const vars: string[] = []
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const) {
    const value = detected[key]
    if (value === undefined) continue
    env[key] = value
    vars.push(key)
  }

  const endpoint = detected.HTTPS_PROXY ?? detected.HTTP_PROXY ?? detected.ALL_PROXY
  return {
    applied: vars.length > 0,
    reason: vars.length > 0 ? 'applied' : 'no-proxy',
    vars,
    ...(endpoint === undefined ? {} : { endpoint }),
  }
}

/** 入口处用：成功时往 stderr 打一行，其余情况保持安静。 */
export function announceSystemProxy(
  options: Parameters<typeof applySystemProxyEnv>[0] & {
    write?: (line: string) => void
  } = {},
): ApplyProxyResult {
  const { write, ...applyOptions } = options
  const result = applySystemProxyEnv(applyOptions)
  if (result.applied) {
    const sink = write ?? ((line: string) => process.stderr.write(line))
    sink(`[proxy] 已注入系统代理 ${result.endpoint ?? ''}（${result.vars.join(', ')}）\n`)
  }
  return result
}
