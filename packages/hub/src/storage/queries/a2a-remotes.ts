import type { Db } from '../db'

/**
 * 跨机连接的读模型（PLAN-A2A-CONNECTIONS §4.2）。
 *
 * 只读；`interfaces/http` 只能通过这里读，写操作一律走 runtime（R5）。
 * `token_cipher` 原样返回给 runtime 解密，**不向上层暴露明文**。
 */
export interface A2aRemoteRow {
  id: string
  displayName: string
  url: string
  tokenCipher?: string
  trustMode: 'system' | 'pinned'
  trustPem?: string
  certFingerprint: string
  source: 'ui' | 'config'
  enabled: boolean
  /** 发起方对该对端使用的工作区模式（ADR 0040）。 */
  workspaceMode: 'repo' | 'snapshot'
  cardJson?: string
  createdAt: string
  updatedAt: string
  lastCheckedAt?: string
  lastOkAt?: string
  lastError?: string
}

interface RemoteRow {
  id: string
  display_name: string
  url: string
  token_cipher: string | null
  trust_mode: string
  trust_pem: string | null
  cert_fingerprint: string
  source: string
  enabled: number
  workspace_mode: string
  card_json: string | null
  created_at: string
  updated_at: string
  last_checked_at: string | null
  last_ok_at: string | null
  last_error: string | null
}

function toRemote(row: RemoteRow): A2aRemoteRow {
  return {
    id: row.id,
    displayName: row.display_name,
    url: row.url,
    ...(row.token_cipher === null ? {} : { tokenCipher: row.token_cipher }),
    trustMode: row.trust_mode === 'pinned' ? 'pinned' : 'system',
    ...(row.trust_pem === null ? {} : { trustPem: row.trust_pem }),
    certFingerprint: row.cert_fingerprint,
    source: row.source === 'config' ? 'config' : 'ui',
    enabled: row.enabled === 1,
    workspaceMode: row.workspace_mode === 'snapshot' ? 'snapshot' : 'repo',
    ...(row.card_json === null ? {} : { cardJson: row.card_json }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_checked_at === null ? {} : { lastCheckedAt: row.last_checked_at }),
    ...(row.last_ok_at === null ? {} : { lastOkAt: row.last_ok_at }),
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
  }
}

export function listRemotes(db: Db): A2aRemoteRow[] {
  const rows = db
    .prepare('SELECT * FROM a2a_remotes ORDER BY created_at ASC, id ASC')
    .all() as RemoteRow[]
  return rows.map(toRemote)
}

export function getRemote(db: Db, id: string): A2aRemoteRow | undefined {
  const row = db.prepare('SELECT * FROM a2a_remotes WHERE id = ?').get(id) as RemoteRow | undefined
  return row === undefined ? undefined : toRemote(row)
}

export type InboundWorkspaceMode = 'repo' | 'snapshot'
export type InboundNetworkMode = 'deny' | 'allowlist' | 'agent-managed'
export type InboundSecretsMode = 'deny' | 'allow'

export interface InboundSettings {
  agentName?: string
  repoRoot?: string
  /** 额外验收命令；空表示只做默认 diffScope。 */
  commands: string[]
  workspaceMode: InboundWorkspaceMode
  networkMode: InboundNetworkMode
  /** 仅 `networkMode='allowlist'` 时有意义。 */
  allowedDomains: string[]
  secretsMode: InboundSecretsMode
  maxWorkspaceBytes: number
}

/** 64 MiB：与迁移 028 的默认值一致。 */
export const DEFAULT_MAX_WORKSPACE_BYTES = 64 * 1024 * 1024

/** 准入策略的解析结果；没有设置行时用默认值，绝不让 undefined 漏进运行时。 */
export interface InboundPolicy {
  workspaceMode: InboundWorkspaceMode
  networkMode: InboundNetworkMode
  allowedDomains: string[]
  secretsMode: InboundSecretsMode
  maxWorkspaceBytes: number
}

export const DEFAULT_INBOUND_POLICY: InboundPolicy = {
  workspaceMode: 'repo',
  networkMode: 'deny',
  allowedDomains: [],
  secretsMode: 'deny',
  maxWorkspaceBytes: DEFAULT_MAX_WORKSPACE_BYTES,
}

interface InboundRow {
  agent_name: string | null
  repo_root: string | null
  checks_json: string
  workspace_mode: string
  network_mode: string
  allowed_domains_json: string
  secrets_mode: string
  max_workspace_bytes: number
}

export function getInboundSettings(db: Db): InboundSettings | undefined {
  const row = db.prepare('SELECT * FROM a2a_inbound_settings WHERE id = ?').get('default') as
    | InboundRow
    | undefined
  if (row === undefined) return undefined
  return {
    ...(row.agent_name === null ? {} : { agentName: row.agent_name }),
    ...(row.repo_root === null ? {} : { repoRoot: row.repo_root }),
    commands: parseStringList(row.checks_json),
    workspaceMode: row.workspace_mode === 'snapshot' ? 'snapshot' : 'repo',
    networkMode:
      row.network_mode === 'allowlist' || row.network_mode === 'agent-managed'
        ? row.network_mode
        : 'deny',
    allowedDomains: parseStringList(row.allowed_domains_json),
    secretsMode: row.secrets_mode === 'allow' ? 'allow' : 'deny',
    maxWorkspaceBytes:
      Number.isInteger(row.max_workspace_bytes) && row.max_workspace_bytes > 0
        ? row.max_workspace_bytes
        : DEFAULT_MAX_WORKSPACE_BYTES,
  }
}

/** 把设置行收敛成准入策略；缺行即全默认（repo / deny / deny / 64 MiB）。 */
export function inboundPolicyOf(settings: InboundSettings | undefined): InboundPolicy {
  if (settings === undefined) return DEFAULT_INBOUND_POLICY
  return {
    workspaceMode: settings.workspaceMode,
    networkMode: settings.networkMode,
    allowedDomains: settings.allowedDomains,
    secretsMode: settings.secretsMode,
    maxWorkspaceBytes: settings.maxWorkspaceBytes,
  }
}

/** 校验失败的行退到空数组，不让一条脏数据挡住入站（与 026 的 run_settings 同策略）。 */
function parseStringList(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : []
  } catch {
    return []
  }
}

/** 监听开关的持久值；没有行时返回 undefined（调用方回落配置）。 */
export function getListenerEnabled(db: Db): boolean | undefined {
  const row = db.prepare('SELECT enabled FROM a2a_listener_settings WHERE id = ?').get('default') as
    | { enabled: number }
    | undefined
  return row === undefined ? undefined : row.enabled === 1
}
