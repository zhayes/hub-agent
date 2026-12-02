import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * macOS 系统信任库 → 可读的 PEM bundle，经 `SSL_CERT_FILE` 交给 Agent。
 *
 * 为什么要这么做：`sandbox-runtime` 的 macOS 沙箱里，基于 rustls 的 Agent
 * （实测 codex）读不到系统信任库。表现极具误导性——TCP 连得上代理、CONNECT
 * 也返回 200，但 TLS 握手在收到服务器证书后由客户端侧断开，报
 * `error sending request` / `is_connect=true`，看上去像网络问题。同一个
 * 沙箱里 curl（LibreSSL）却能正常访问，因为两者读信任库的路径不同。
 *
 * 这里在 daemon 启动时把**系统与根证书**导出成 PEM，指向 `SSL_CERT_FILE`：
 *   - 用 `security find-certificate` 而不是 `/etc/ssl/cert.pem`，
 *     这样企业额外安装到 System keychain 的根证书也在里面（实测 165 张 vs 128 张）；
 *   - 显式设置过 `SSL_CERT_FILE` / `SSL_CERT_DIR` 就完全不碰；
 *   - 全部 best-effort：导不出来就跳过，不拖住启动。
 */

const ROOT_KEYCHAIN = '/System/Library/Keychains/SystemRootCertificates.keychain'
const SYSTEM_KEYCHAIN = '/Library/Keychains/System.keychain'
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024
/** 缓存过期：根证书很少变，但企业新装 CA 时也不希望永远看不到。 */
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

export type ApplyCaReason = 'applied' | 'non-darwin' | 'already-set' | 'no-home' | 'export-failed'

export interface ApplyCaResult {
  applied: boolean
  reason: ApplyCaReason
  /** 写出的 bundle 路径。 */
  path?: string
  certificates?: number
  /** 复用上次导出的缓存（没有重新跑 `security`）。 */
  cached?: boolean
}

/** 读一次系统信任库，返回 PEM；失败/为空时返回 `undefined`。 */
export function readMacCaBundle(): string | undefined {
  try {
    const pem = execFileSync(
      'security',
      ['find-certificate', '-a', '-p', ROOT_KEYCHAIN, SYSTEM_KEYCHAIN],
      {
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: MAX_BUNDLE_BYTES,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    return pem.includes('-----BEGIN CERTIFICATE-----') ? pem : undefined
  } catch {
    return undefined
  }
}

function countCertificates(pem: string): number {
  return pem.split('-----BEGIN CERTIFICATE-----').length - 1
}

function freshBundle(path: string, now: number, ttlMs: number): string | undefined {
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size === 0) return undefined
    if (now - stat.mtimeMs > ttlMs) return undefined
    const pem = readFileSync(path, 'utf8')
    return pem.includes('-----BEGIN CERTIFICATE-----') ? pem : undefined
  } catch {
    return undefined
  }
}

/**
 * 导出 bundle 并写进 `env.SSL_CERT_FILE`（默认 `process.env`）。
 *
 * `home` 是 Bundle 落盘目录（Hub 运行目录）；没有它就不做——不往 `/tmp` 写凭据类文件。
 */
export function applyCaBundleEnv(
  options: {
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    home?: string | undefined
    /** 缓存有效期；给测试用的短 TTL / 0 表示每次都重新导出 */
    ttlMs?: number
    now?: number
    /** 测试注入；生产走 `readMacCaBundle()` */
    read?: () => string | undefined
  } = {},
): ApplyCaResult {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform

  if (platform !== 'darwin') return { applied: false, reason: 'non-darwin' }

  const explicitFile = env['SSL_CERT_FILE'] ?? env['ssl_cert_file']
  const explicitDir = env['SSL_CERT_DIR'] ?? env['ssl_cert_dir']
  if (
    (explicitFile !== undefined && explicitFile.trim() !== '') ||
    (explicitDir !== undefined && explicitDir.trim() !== '')
  ) {
    return { applied: false, reason: 'already-set' }
  }

  const home = options.home
  if (home === undefined || home.trim() === '') return { applied: false, reason: 'no-home' }

  const path = `${home}/ca-bundle.pem`

  /* 缓存新鲜就复用：不为一次 `ha status` 跑一遍 `security`。`ttlMs <= 0` 表示不用缓存。 */
  const ttlMs = options.ttlMs ?? CACHE_TTL_MS
  const cached = ttlMs > 0 ? freshBundle(path, options.now ?? Date.now(), ttlMs) : undefined
  if (cached !== undefined) {
    env['SSL_CERT_FILE'] = path
    return {
      applied: true,
      reason: 'applied',
      path,
      certificates: countCertificates(cached),
      cached: true,
    }
  }

  const pem = (options.read ?? readMacCaBundle)()
  if (pem === undefined) return { applied: false, reason: 'export-failed' }

  try {
    mkdirSync(dirname(path), { recursive: true })
    /* 公开证书，0644 即可。 */
    writeFileSync(path, pem, { encoding: 'utf8', mode: 0o644 })
  } catch {
    return { applied: false, reason: 'export-failed' }
  }

  env['SSL_CERT_FILE'] = path
  return {
    applied: true,
    reason: 'applied',
    path,
    certificates: countCertificates(pem),
    cached: false,
  }
}

/** 入口处用：成功时往 stderr 打一行，其余情况保持安静。 */
export function announceCaBundle(
  options: Parameters<typeof applyCaBundleEnv>[0] & {
    write?: (line: string) => void
  } = {},
): ApplyCaResult {
  const { write, ...applyOptions } = options
  const result = applyCaBundleEnv(applyOptions)
  if (result.applied) {
    const sink = write ?? ((line: string) => process.stderr.write(line))
    const note = result.cached === true ? '（缓存）' : ''
    sink(`[ca] 已使用系统根证书 ${result.certificates ?? 0} 张${note} → ${result.path ?? ''}\n`)
  }
  return result
}
