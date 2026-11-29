import { request as httpRequest } from 'node:http'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import type { DetailedPeerCertificate } from 'node:tls'
import type { ErrorCode } from '../../shared/errors'
import { HubError } from '../../shared/errors'
import { fingerprintOfCertificate } from './fingerprint'

/**
 * 单地址探测（PLAN-A2A-CONNECTIONS §4.6）。
 *
 * **不执行任何任务**，只做两件事：确认“有没有一台 HubAgent 在听”和“它的证书指纹是什么”。
 * 刻意不做网段扫描：探测是显式、单地址、有超时的用户动作，SSRF 面收敛到 http(s)。
 *
 * 两次 TLS：
 * 1. 先按系统信任校验证书；
 * 2. 失败再取证书链与指纹（`systemTrusted=false`），交给用户确认后固定。
 */

export const DEFAULT_A2A_PORT = 7789
const PROBE_TIMEOUT_MS = 5_000
const MAX_CARD_BYTES = 64 * 1024

export interface NormalizedAddress {
  /** origin，例如 `https://192.168.1.20:7789` */
  url: string
  host: string
  port: number
  secure: boolean
}

export interface A2aProbeTls {
  /** 系统 CA 是否信任该证书。 */
  systemTrusted: boolean
  /** 叶子证书 DER 的 sha256（小写 hex，无冒号）。 */
  fingerprint: string
  subject: string
  issuer: string
  /** 证书到期时间（ISO）；解析不到时不出现。 */
  validTo?: string
  /** 证书链 PEM（叶子在前）；`system` 模式不落库。 */
  chainPem?: string
}

export interface A2aProbeCard {
  name: string
  description?: string
  version?: string
  streaming: boolean
  protocolVersion: string
  protocolBinding: string
  skillCount: number
}

export interface A2aProbeResult {
  ok: boolean
  address: string
  url: string
  tls?: A2aProbeTls
  card?: A2aProbeCard
  error?: { code: ErrorCode; message: string }
}

/**
 * 规范化用户输入的地址。
 *
 * - `host[:port]` 或 `https://host[:port][/path]`；缺省端口 7789；
 * - 只保留 origin（A2A 卡片固定在 `/.well-known/agent-card.json`）；
 * - 拒绝用户名/密码、query、hash；只允许 http(s)；
 * - 明文 http 只允许回环，其余必须 https（ADR 0026）。
 */
export function normalizeAddress(input: string): NormalizedAddress {
  const trimmed = input.trim()
  if (trimmed === '') {
    throw new HubError('CONFIG_INVALID', '请填写对端地址')
  }
  let parsed: URL
  try {
    parsed = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`)
  } catch {
    throw new HubError('CONFIG_INVALID', `地址无法解析：${input}`, { input })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HubError('CONFIG_INVALID', '只支持 http(s) 地址', { input })
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new HubError('CONFIG_INVALID', '地址里不能带用户名或密码', { input })
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new HubError('CONFIG_INVALID', '地址里不能带查询参数或锚点', { input })
  }
  const secure = parsed.protocol === 'https:'
  if (!secure && !isLoopbackAddress(parsed.hostname)) {
    throw new HubError('A2A_TLS_REQUIRED', '非本机地址必须用 https://（ADR 0026）', { input })
  }
  const port = parsed.port === '' ? DEFAULT_A2A_PORT : Number(parsed.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new HubError('CONFIG_INVALID', `端口不合法：${parsed.port}`, { input })
  }
  const url = `${secure ? 'https' : 'http'}://${parsed.hostname}${
    port === (secure ? 443 : 80) ? '' : `:${port}`
  }`
  return { url, host: parsed.hostname, port, secure }
}

export function isLoopbackAddress(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[(.*)\]$/, '$1')
  if (normalized === 'localhost' || normalized === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)
}

export interface ProbeOptions {
  /** 覆盖超时（测试用）；默认 5s。 */
  timeoutMs?: number
}

/** 探测一个地址；失败也返回结构化结果，不抛（界面就地展示）。 */
export async function probeAgent(
  address: string,
  options: ProbeOptions = {},
): Promise<A2aProbeResult> {
  let target: NormalizedAddress
  try {
    target = normalizeAddress(address)
  } catch (error) {
    return {
      ok: false,
      address,
      url: address,
      error: {
        code: error instanceof HubError ? error.code : 'CONFIG_INVALID',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }

  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  const cardUrl = `${target.url}/.well-known/agent-card.json`

  /* 第一遍：按系统信任校验。 */
  let first = await fetchCard(cardUrl, target, { strict: true, timeoutMs })
  let tls = tlsInfoOf(first.certificate, true)
  if (first.error !== undefined && isCertificateError(first.error)) {
    /* 第二遍：不校验系统信任，只为拿到证书链与指纹。 */
    const second = await fetchCard(cardUrl, target, { strict: false, timeoutMs })
    tls = tlsInfoOf(second.certificate, false)
    first = second
  }

  if (first.error !== undefined) {
    return {
      ok: false,
      address,
      url: target.url,
      ...(tls === undefined ? {} : { tls }),
      error: { code: classify(first.error), message: describe(first.error) },
    }
  }

  const card = parseCard(first.body)
  if (card === undefined) {
    return {
      ok: false,
      address,
      url: target.url,
      ...(tls === undefined ? {} : { tls }),
      error: { code: 'A2A_VERSION_UNSUPPORTED', message: '对端没有声明 A2A 1.0 + JSONRPC' },
    }
  }
  return {
    ok: true,
    address,
    url: target.url,
    ...(tls === undefined ? {} : { tls }),
    card,
  }
}

interface CardAttempt {
  status?: number
  body?: string
  certificate?: DetailedPeerCertificate
  error?: NodeJS.ErrnoException & { message: string }
}

function fetchCard(
  cardUrl: string,
  target: NormalizedAddress,
  options: { strict: boolean; timeoutMs: number },
): Promise<CardAttempt> {
  return new Promise((resolve) => {
    const url = new URL(cardUrl)
    const requestOptions: RequestOptions = {
      hostname: url.hostname,
      port: target.port,
      path: url.pathname,
      method: 'GET',
      headers: { accept: 'application/json' },
      ...(options.strict ? {} : { rejectUnauthorized: false }),
    }
    const request = target.secure ? httpsRequest : httpRequest
    const req = request(requestOptions, (res) => {
      const certificate = certificateOf(res.socket)
      /* 不跟随重定向：把对端指到别处当成不可达，避免探测被用来做跳板。 */
      if (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400) {
        res.resume()
        resolve({
          status: res.statusCode,
          ...(certificate === undefined ? {} : { certificate }),
          error: Object.assign(new Error('对端返回了重定向'), { code: 'EREDIRECT' }),
        })
        return
      }
      let size = 0
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > MAX_CARD_BYTES) {
          res.destroy()
          resolve({
            status: res.statusCode,
            ...(certificate === undefined ? {} : { certificate }),
            error: Object.assign(new Error('对端响应过大'), { code: 'ETOOBIG' }),
          })
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
          ...(certificate === undefined ? {} : { certificate }),
        })
      })
      res.on('error', (error: NodeJS.ErrnoException) => {
        resolve({
          status: res.statusCode,
          ...(certificate === undefined ? {} : { certificate }),
          error,
        })
      })
    })
    req.setTimeout(options.timeoutMs, () => {
      req.destroy(Object.assign(new Error('连接超时'), { code: 'ETIMEDOUT' }))
    })
    req.on('error', (error: NodeJS.ErrnoException) => resolve({ error }))
    req.end()
  })
}

function certificateOf(socket: unknown): DetailedPeerCertificate | undefined {
  const getter = (socket as { getPeerCertificate?: (detailed?: boolean) => unknown } | null)
    ?.getPeerCertificate
  if (typeof getter !== 'function') return undefined
  const certificate = getter.call(socket, true)
  if (certificate === null || certificate === undefined) return undefined
  const raw = (certificate as { raw?: Buffer }).raw
  return raw === undefined || raw.length === 0
    ? undefined
    : (certificate as DetailedPeerCertificate)
}

function tlsInfoOf(
  certificate: DetailedPeerCertificate | undefined,
  systemTrusted: boolean,
): A2aProbeTls | undefined {
  if (certificate === undefined || certificate.raw === undefined) return undefined
  const chain = chainOf(certificate)
  const validTo = certificate.valid_to === undefined ? undefined : toIso(certificate.valid_to)
  return {
    systemTrusted,
    fingerprint: fingerprintOfCertificate(certificate.raw),
    subject: nameOf(certificate.subject?.CN),
    issuer: nameOf(certificate.issuer?.CN),
    ...(validTo === undefined ? {} : { validTo }),
    ...(chain.length === 0 ? {} : { chainPem: chain }),
  }
}

/** 沿 `issuerCertificate` 取整条链；用指纹去重，防止自签证书自己指自己时死循环。 */
function chainOf(certificate: DetailedPeerCertificate): string {
  const pems: string[] = []
  const seen = new Set<string>()
  let current: DetailedPeerCertificate | undefined = certificate
  while (current?.raw !== undefined && current.raw.length > 0) {
    const fingerprint = fingerprintOfCertificate(current.raw)
    if (seen.has(fingerprint)) break
    seen.add(fingerprint)
    pems.push(toPem(current.raw))
    current = current.issuerCertificate
  }
  return pems.join('\n')
}

function toPem(der: Buffer): string {
  const base64 = der.toString('base64').replace(/(.{64})/g, '$1\n')
  return `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----`
}

function toIso(value: string): string | undefined {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** Node 的 `subject.CN` 可能是 string[]（多值 RDN）。 */
function nameOf(value: string | string[] | undefined): string {
  if (value === undefined) return ''
  return Array.isArray(value) ? value.join(', ') : value
}

function isCertificateError(error: NodeJS.ErrnoException): boolean {
  const code = error.code ?? ''
  return (
    code.startsWith('ERR_TLS_CERT') ||
    code.startsWith('CERT_') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID'
  )
}

function classify(error: NodeJS.ErrnoException): ErrorCode {
  if (isCertificateError(error)) return 'A2A_TLS_UNTRUSTED'
  if (error.code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'A2A_TLS_UNTRUSTED'
  return 'A2A_UNREACHABLE'
}

function describe(error: NodeJS.ErrnoException): string {
  switch (error.code) {
    case 'ECONNREFUSED':
      return '连接被拒绝：对端没有在监听这个端口'
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return '找不到这个地址'
    case 'ETIMEDOUT':
      return '连接超时'
    case 'EREDIRECT':
      return error.message
    case 'ETOOBIG':
      return error.message
    default:
      return isCertificateError(error) ? '证书不受本机信任' : error.message
  }
}

/** 卡片必须声明 A2A 1.0 + JSONRPC（PRD §7.6.5）。 */
function parseCard(body: string | undefined): A2aProbeCard | undefined {
  if (body === undefined || body.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const interfaces = Array.isArray(record['supportedInterfaces'])
    ? (record['supportedInterfaces'] as unknown[])
    : []
  const supported = interfaces.find((item): item is Record<string, unknown> => {
    if (typeof item !== 'object' || item === null) return false
    const entry = item as Record<string, unknown>
    return entry['protocolVersion'] === '1.0' && entry['protocolBinding'] === 'JSONRPC'
  })
  if (supported === undefined) return undefined
  const capabilities = record['capabilities']
  const streaming =
    typeof capabilities === 'object' &&
    capabilities !== null &&
    (capabilities as Record<string, unknown>)['streaming'] === true
  return {
    name: typeof record['name'] === 'string' ? record['name'] : '',
    ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
    ...(typeof record['version'] === 'string' ? { version: record['version'] } : {}),
    streaming,
    protocolVersion: '1.0',
    protocolBinding: 'JSONRPC',
    skillCount: Array.isArray(record['skills']) ? record['skills'].length : 0,
  }
}
