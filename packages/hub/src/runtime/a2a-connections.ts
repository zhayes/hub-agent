import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { connectRemoteAgent } from '../adapters/a2a/client'
import { isTaskNotFound } from '../adapters/a2a/errors'
import { type A2aProbeResult, normalizeAddress, probeAgent } from '../adapters/a2a/probe'
import type { RemotePeerSummary } from '../brain/types'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import { decryptSecret, encryptSecret } from '../shared/secret-box'
import type { Db } from '../storage/db'
import {
  type A2aRemoteRow,
  DEFAULT_MAX_WORKSPACE_BYTES,
  getInboundSettings,
  getRemote,
  type InboundNetworkMode,
  type InboundSecretsMode,
  type InboundSettings,
  type InboundWorkspaceMode,
  listRemotes,
} from '../storage/queries/a2a-remotes'
import {
  deleteRemote,
  insertRemote,
  recordRemoteHealth,
  saveInboundSettings,
  type UpdateRemoteInput,
  updateRemote,
} from '../storage/write/a2a-remotes'
import { findAgentByName } from './agent-registry'
import type { PeerEndpoint, ResolvePeerEndpoint } from './remote-dispatch'
import { loadRemotePeers, type RemotePeerConfig, type RemotePeerRegistry } from './remote-endpoints'

/**
 * 跨机连接的读写与注册表（PLAN-A2A-CONNECTIONS §4.4–§4.6）。
 *
 * 与 020/021 的关系：这里管**出站**（我去委托谁）；入站身份仍在 `a2a_peers`。
 * 三条底线：
 * 1. 令牌只以密文入库，GET 永不回显；
 * 2. 证书不自动信任，指纹必须由人确认后固定；
 * 3. 注册表每次读库，新增对端立即出现在 Brain 快照里。
 */

export type A2aRemoteStatus =
  | 'unknown'
  | 'ok'
  | 'auth_required'
  | 'untrusted'
  | 'version'
  | 'unreachable'
  | 'disabled'

export interface A2aRemoteView {
  id: string
  displayName: string
  url: string
  source: 'ui' | 'config'
  enabled: boolean
  workspaceMode: 'repo' | 'snapshot'
  trustMode: 'system' | 'pinned'
  certFingerprint: string
  status: A2aRemoteStatus
  lastCheckedAt?: string
  lastOkAt?: string
  /** 失败时的稳定错误码（界面按码出文案）。 */
  lastError?: string
  /** 对端自报的名字/版本；来自探测时保存的卡片。 */
  cardName?: string
  cardVersion?: string
}

export interface AddRemoteInput {
  displayName?: string
  address: string
  token: string
  /** 出站工作区模式（ADR 0040）：新增时就能选，不用先建再改。缺省 `repo`。 */
  workspaceMode?: 'repo' | 'snapshot'
  /**
   * 用户核对并确认的证书指纹。只在证书不受系统信任时**必须**提供；
   * 服务端会重探一次比对，不一致返回 `A2A_CERT_CHANGED`。
   */
  fingerprint?: string
}

export interface RemoteRegistry {
  list(): A2aRemoteView[]
  get(id: string): A2aRemoteView | undefined
  /** Brain 可见的对端（只含 enabled 且凭据可用）。 */
  peers(): RemotePeerSummary[]
  resolvePeer: ResolvePeerEndpoint
}

export interface CreateRemoteRegistryOptions {
  db: Db
  /** config.toml 的 `[[a2a.remotePeers]]`（兼容旧路径，支持客户端证书）。 */
  configEntries?: readonly RemotePeerConfig[]
  keyPath?: string
}

function statusOf(row: A2aRemoteRow): A2aRemoteStatus {
  if (!row.enabled) return 'disabled'
  if (row.lastError !== undefined) {
    if (row.lastError === 'A2A_AUTH_FAILED') return 'auth_required'
    if (row.lastError === 'A2A_TLS_UNTRUSTED' || row.lastError === 'A2A_CERT_CHANGED') {
      return 'untrusted'
    }
    if (row.lastError === 'A2A_VERSION_UNSUPPORTED') return 'version'
    return 'unreachable'
  }
  return row.lastOkAt === undefined ? 'unknown' : 'ok'
}

function cardFields(row: A2aRemoteRow): { cardName?: string; cardVersion?: string } {
  if (row.cardJson === undefined) return {}
  try {
    const parsed = JSON.parse(row.cardJson) as { name?: unknown; version?: unknown }
    return {
      ...(typeof parsed.name === 'string' && parsed.name !== '' ? { cardName: parsed.name } : {}),
      ...(typeof parsed.version === 'string' && parsed.version !== ''
        ? { cardVersion: parsed.version }
        : {}),
    }
  } catch {
    return {}
  }
}

function toView(row: A2aRemoteRow): A2aRemoteView {
  return {
    id: row.id,
    displayName: row.displayName,
    url: row.url,
    source: row.source,
    enabled: row.enabled,
    workspaceMode: row.workspaceMode,
    trustMode: row.trustMode,
    certFingerprint: row.certFingerprint,
    status: statusOf(row),
    ...(row.lastCheckedAt === undefined ? {} : { lastCheckedAt: row.lastCheckedAt }),
    ...(row.lastOkAt === undefined ? {} : { lastOkAt: row.lastOkAt }),
    ...(row.lastError === undefined ? {} : { lastError: row.lastError }),
    ...cardFields(row),
  }
}

/** 把一行变成可连接端点：解密令牌、按信任模式给固定证书。 */
export function endpointOf(row: A2aRemoteRow, keyPath?: string): PeerEndpoint | undefined {
  if (!row.enabled) return undefined
  let token: string | undefined
  if (row.tokenCipher !== undefined) {
    try {
      token = decryptSecret(row.tokenCipher, row.id, keyPath === undefined ? {} : { keyPath })
    } catch {
      /* key 丢失/密文损坏：这一行视为不可用，不静默降级成无令牌请求。 */
      return undefined
    }
  }
  const pinned =
    row.trustMode === 'pinned' && row.trustPem !== undefined
      ? { chainPem: row.trustPem, fingerprint: row.certFingerprint }
      : undefined
  if (token === undefined && pinned === undefined) return undefined
  return {
    url: row.url,
    ...(token === undefined ? {} : { token }),
    ...(pinned === undefined ? {} : { pinned }),
    ...(row.workspaceMode === 'snapshot' ? { workspace: 'snapshot' as const } : {}),
  }
}

/**
 * 出站注册表：数据库优先，config 只补数据库里没有的 id。
 *
 * 之所以不把 config 导入库：config 里的条目可能带客户端证书（DB 表达不了），
 * 合并在读侧做，就不会出现“导入后丢了 mTLS”的静默降级。
 */
export function createRemoteRegistry(options: CreateRemoteRegistryOptions): RemoteRegistry {
  const configRegistry: RemotePeerRegistry | undefined =
    options.configEntries === undefined || options.configEntries.length === 0
      ? undefined
      : loadRemotePeers(options.configEntries)
  const dbRows = (): A2aRemoteRow[] => listRemotes(options.db)
  const configOnly = (): RemotePeerSummary[] =>
    configRegistry === undefined
      ? []
      : configRegistry.peers.filter((peer) => !dbRows().some((row) => row.id === peer.id))

  return {
    list: () => {
      const rows = dbRows().map(toView)
      const configViews = (options.configEntries ?? [])
        .filter((entry) => !rows.some((row) => row.id === entry.id))
        .map(
          (entry): A2aRemoteView => ({
            id: entry.id,
            displayName: entry.displayName,
            url: entry.url,
            source: 'config',
            enabled: true,
            workspaceMode: entry.workspace ?? 'repo',
            trustMode: entry.tls === undefined ? 'system' : 'pinned',
            certFingerprint: '',
            status: 'unknown',
          }),
        )
      return [...rows, ...configViews]
    },
    get: (id) => {
      const row = getRemote(options.db, id)
      if (row !== undefined) return toView(row)
      return undefined
    },
    peers: () => {
      const fromDb = dbRows().flatMap((row): RemotePeerSummary[] => {
        if (endpointOf(row, options.keyPath) === undefined) return []
        return [{ id: row.id, displayName: row.displayName }]
      })
      const merged = [...fromDb]
      for (const peer of configOnly()) {
        if (!merged.some((item) => item.id === peer.id)) merged.push(peer)
      }
      return merged
    },
    resolvePeer: (id) => {
      const row = getRemote(options.db, id)
      /* 数据库为准：网页配置的工作区模式就在这里；config 只补库里没有的对端。 */
      if (row !== undefined) return endpointOf(row, options.keyPath)
      return configRegistry?.resolvePeer(id)
    },
  }
}

/** 探测：只读动作，不落库；界面在添加弹框里即时展示。 */
export async function probeRemote(address: string): Promise<A2aProbeResult> {
  return probeAgent(address)
}

/**
 * 添加一个出站对端：再探一次 → 比对指纹 → 加密令牌 → 入库。
 *
 * **重新探测**是必须的：用户看到指纹与提交之间若发生换证，这里必须拒绝，
 * 否则“我核对过的指纹”与真正连上的证书可以不是同一张。
 */
export async function addRemote(
  db: Db,
  input: AddRemoteInput,
  options: { keyPath?: string } = {},
): Promise<A2aRemoteView> {
  const token = input.token.trim()
  if (token === '') {
    throw new HubError('CONFIG_INVALID', '请填写对方机器生成的访问令牌')
  }
  const target = normalizeAddress(input.address)
  const existing = listRemotes(db).find((row) => row.url === target.url)
  if (existing !== undefined) {
    throw new HubError('CONFIG_INVALID', `这个地址已经添加过了：${existing.displayName}`, {
      id: existing.id,
    })
  }

  const probe = await probeRemote(input.address)
  if (!probe.ok || probe.tls === undefined) {
    throw new HubError(
      probe.error?.code ?? 'A2A_UNREACHABLE',
      probe.error?.message ?? '对端地址必须使用 https',
    )
  }
  const fingerprint = probe.tls.fingerprint
  const submitted = normalizeFingerprint(input.fingerprint)
  if (submitted !== undefined && submitted !== fingerprint) {
    throw new HubError('A2A_CERT_CHANGED', '证书指纹与检查结果不一致，请重新检查', {
      expected: fingerprint,
      received: submitted,
    })
  }
  if (!probe.tls.systemTrusted && submitted === undefined) {
    throw new HubError('A2A_TLS_UNTRUSTED', '本机不信任该证书，请核对指纹后再添加', {
      fingerprint,
    })
  }

  const id = newId()
  const displayName =
    input.displayName?.trim() !== undefined && input.displayName.trim() !== ''
      ? input.displayName.trim()
      : probe.card?.name !== undefined && probe.card.name !== ''
        ? probe.card.name
        : target.host

  insertRemote(db, {
    id,
    displayName,
    url: target.url,
    tokenCipher: encryptSecret(
      token,
      id,
      options.keyPath === undefined ? {} : { keyPath: options.keyPath },
    ),
    trustMode: probe.tls.systemTrusted ? 'system' : 'pinned',
    ...(probe.tls.systemTrusted || probe.tls.chainPem === undefined
      ? {}
      : { trustPem: probe.tls.chainPem }),
    certFingerprint: fingerprint,
    source: 'ui',
    ...(input.workspaceMode === undefined ? {} : { workspaceMode: input.workspaceMode }),
    ...(probe.card === undefined
      ? {}
      : { cardJson: JSON.stringify({ name: probe.card.name, version: probe.card.version }) }),
  })
  recordRemoteHealth(db, { id, ok: true })

  const row = getRemote(db, id)
  if (row === undefined) throw new HubError('DB_UNAVAILABLE', '对端写入后读不到')
  return toView(row)
}

export function patchRemote(
  db: Db,
  id: string,
  patch: { displayName?: string; enabled?: boolean; workspaceMode?: 'repo' | 'snapshot' },
): A2aRemoteView {
  const existing = getRemote(db, id)
  if (existing === undefined) throw new HubError('NOT_FOUND', '连接不存在', { id })
  if (existing.source === 'config') {
    throw new HubError('CONFIG_INVALID', '这条连接来自配置文件，请改 config.toml')
  }
  const update: UpdateRemoteInput = {}
  if (patch.displayName !== undefined) {
    const name = patch.displayName.trim()
    if (name === '') throw new HubError('CONFIG_INVALID', '名称不能为空')
    update.displayName = name
  }
  if (patch.enabled !== undefined) update.enabled = patch.enabled
  if (patch.workspaceMode !== undefined) update.workspaceMode = patch.workspaceMode
  updateRemote(db, id, update)
  const row = getRemote(db, id)
  if (row === undefined) throw new HubError('DB_UNAVAILABLE', '对端更新后读不到')
  return toView(row)
}

export function removeRemote(db: Db, id: string): void {
  const existing = getRemote(db, id)
  if (existing === undefined) throw new HubError('NOT_FOUND', '连接不存在', { id })
  if (existing.source === 'config') {
    throw new HubError('CONFIG_INVALID', '这条连接来自配置文件，请从 config.toml 删除')
  }
  deleteRemote(db, id)
}

export interface CheckRemoteResult {
  ok: boolean
  status: A2aRemoteStatus
  error?: { code: string; message: string }
  durationMs: number
}

/**
 * 检查已保存的对端：令牌 + 固定证书能否真的完成一次调用。
 *
 * 用一个随机任务 id 调 `GetTask`：拿 `TaskNotFound` 就证明“连上了且通过了鉴权”,
 * 不需要在对端造任何真实任务。
 */
export async function checkRemote(
  db: Db,
  id: string,
  options: { keyPath?: string; resolvePeer?: ResolvePeerEndpoint } = {},
): Promise<CheckRemoteResult> {
  const row = getRemote(db, id)
  /* config 来源的对端不在库里（读侧合并），用注册表解析器兼容。 */
  if (row === undefined && options.resolvePeer === undefined) {
    throw new HubError('NOT_FOUND', '连接不存在', { id })
  }
  const endpoint = row === undefined ? options.resolvePeer?.(id) : endpointOf(row, options.keyPath)
  if (endpoint === undefined) {
    const code =
      row !== undefined && row.tokenCipher === undefined
        ? 'A2A_AUTH_FAILED'
        : 'A2A_TOKEN_UNREADABLE'
    if (row !== undefined) recordRemoteHealth(db, { id, ok: false, error: code })
    return {
      ok: false,
      status: code === 'A2A_AUTH_FAILED' ? 'auth_required' : 'unreachable',
      error: { code, message: '令牌无法读取，请重新添加该连接' },
      durationMs: 0,
    }
  }

  const startedAt = Date.now()
  try {
    const client = await connectRemoteAgent(endpoint)
    await client.get(`probe-${newId()}`)
    /* 没抛错说明对端接受了一个未知任务 id，也算通过鉴权。 */
    if (row !== undefined) recordRemoteHealth(db, { id, ok: true })
    return { ok: true, status: 'ok', durationMs: Date.now() - startedAt }
  } catch (error) {
    if (isTaskNotFound(error)) {
      if (row !== undefined) recordRemoteHealth(db, { id, ok: true })
      return { ok: true, status: 'ok', durationMs: Date.now() - startedAt }
    }
    const code = classifyCheckError(error)
    if (row !== undefined) recordRemoteHealth(db, { id, ok: false, error: code })
    return {
      ok: false,
      status: row === undefined ? 'unreachable' : statusOf({ ...row, lastError: code }),
      error: { code, message: error instanceof Error ? error.message : String(error) },
      durationMs: Date.now() - startedAt,
    }
  }
}

function classifyCheckError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && code.startsWith('A2A_')) return code
  if (/\b401\b|\b403\b|unauthorized|forbidden|invalid.*token/i.test(message)) {
    return 'A2A_AUTH_FAILED'
  }
  if (/certificate|self.signed|CERT_|TLS/i.test(message)) return 'A2A_TLS_UNTRUSTED'
  return 'A2A_UNREACHABLE'
}

/** 入站接收设置的校验（Agent / 仓库 / 验收命令 / 工作区准入）。 */
export interface InboundSettingsInput {
  agentName?: string
  repoRoot?: string
  commands?: readonly string[]
  workspaceMode?: InboundWorkspaceMode
  networkMode?: InboundNetworkMode
  allowedDomains?: readonly string[]
  secretsMode?: InboundSecretsMode
  maxWorkspaceBytes?: number
}

export interface ValidatedInboundSettings {
  agentName?: string
  repoRoot?: string
  commands: string[]
  workspaceMode: InboundWorkspaceMode
  networkMode: InboundNetworkMode
  allowedDomains: string[]
  secretsMode: InboundSecretsMode
  maxWorkspaceBytes: number
}

export function validateInboundSettings(
  db: Db,
  input: InboundSettingsInput,
  current?: InboundSettings,
): ValidatedInboundSettings {
  const agentName = input.agentName?.trim()
  if (agentName !== undefined && agentName !== '') {
    if (findAgentByName(db, agentName) === undefined) {
      throw new HubError('CONFIG_INVALID', `没有名为 ${agentName} 的 Agent`, { agentName })
    }
  }
  const repoRoot = input.repoRoot?.trim()
  if (repoRoot !== undefined && repoRoot !== '') {
    if (!isAbsolute(repoRoot)) {
      throw new HubError('WORKSPACE_NOT_CONFIGURED', '仓库目录必须是绝对路径', { repoRoot })
    }
    if (!existsSync(join(repoRoot, '.git'))) {
      throw new HubError('WORKSPACE_NOT_CONFIGURED', '这个目录不是 git 仓库', { repoRoot })
    }
    if (!statSync(repoRoot).isDirectory()) {
      throw new HubError('WORKSPACE_NOT_CONFIGURED', '仓库目录不是一个文件夹', { repoRoot })
    }
  }
  const commands = (input.commands ?? []).map((command) => command.trim()).filter((c) => c !== '')
  const workspaceMode = input.workspaceMode ?? current?.workspaceMode ?? 'repo'
  if (workspaceMode !== 'repo' && workspaceMode !== 'snapshot') {
    throw new HubError('CONFIG_INVALID', `未知的工作区模式：${String(workspaceMode)}`)
  }
  const networkMode = input.networkMode ?? current?.networkMode ?? 'deny'
  if (networkMode !== 'deny' && networkMode !== 'allowlist' && networkMode !== 'agent-managed') {
    throw new HubError('CONFIG_INVALID', `未知的网络策略：${String(networkMode)}`)
  }
  /* 只有 allowlist 用得上域名白名单；其他模式保留旧值会让配置看起来有歧义。 */
  const allowedDomains =
    networkMode === 'allowlist'
      ? normalizeDomains(input.allowedDomains ?? current?.allowedDomains ?? [])
      : []
  const secretsMode = input.secretsMode ?? current?.secretsMode ?? 'deny'
  if (secretsMode !== 'deny' && secretsMode !== 'allow') {
    throw new HubError('CONFIG_INVALID', `未知的敏感文件策略：${String(secretsMode)}`)
  }
  const maxWorkspaceBytes =
    input.maxWorkspaceBytes ?? current?.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES
  if (!Number.isInteger(maxWorkspaceBytes) || maxWorkspaceBytes <= 0) {
    throw new HubError('CONFIG_INVALID', '工作区上限必须是正整数（字节）', { maxWorkspaceBytes })
  }
  return {
    ...(agentName === undefined || agentName === '' ? {} : { agentName }),
    ...(repoRoot === undefined || repoRoot === '' ? {} : { repoRoot }),
    commands,
    workspaceMode,
    networkMode,
    allowedDomains,
    secretsMode,
    maxWorkspaceBytes,
  }
}

/** 校验并落库（HTTP 层只调 runtime，不直接写 storage——R5）。 */
export function saveInboundSettingsChecked(
  db: Db,
  input: InboundSettingsInput,
): ValidatedInboundSettings {
  const validated = validateInboundSettings(db, input, getInboundSettings(db))
  saveInboundSettings(db, {
    ...(validated.agentName === undefined ? {} : { agentName: validated.agentName }),
    ...(validated.repoRoot === undefined ? {} : { repoRoot: validated.repoRoot }),
    commands: validated.commands,
    workspaceMode: validated.workspaceMode,
    networkMode: validated.networkMode,
    allowedDomains: validated.allowedDomains,
    secretsMode: validated.secretsMode,
    maxWorkspaceBytes: validated.maxWorkspaceBytes,
  })
  return validated
}

function normalizeDomains(domains: readonly string[]): string[] {
  const normalized = domains
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain !== '')
  return [...new Set(normalized)]
}

function normalizeFingerprint(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const normalized = value.replace(/[\s:]/g, '').toLowerCase()
  return normalized === '' ? undefined : normalized
}
