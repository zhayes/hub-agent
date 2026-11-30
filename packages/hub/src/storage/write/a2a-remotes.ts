import type { Db } from '../db'
import {
  DEFAULT_MAX_WORKSPACE_BYTES,
  type InboundNetworkMode,
  type InboundSecretsMode,
  type InboundWorkspaceMode,
} from '../queries/a2a-remotes'

/**
 * 跨机连接的写模型（PLAN-A2A-CONNECTIONS §4.2 / R5）。
 *
 * 只有 runtime 调这里；`interfaces/http` 只读 `storage/queries/a2a-remotes`。
 * 写入不回传明文令牌——密文由 runtime 生成后交进来。
 */
export interface InsertRemoteInput {
  id: string
  displayName: string
  url: string
  tokenCipher?: string
  trustMode: 'system' | 'pinned'
  trustPem?: string
  certFingerprint: string
  source: 'ui' | 'config'
  workspaceMode?: 'repo' | 'snapshot'
  cardJson?: string
}

export function insertRemote(db: Db, input: InsertRemoteInput): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO a2a_remotes (
       id, display_name, url, token_cipher, trust_mode, trust_pem, cert_fingerprint,
       source, enabled, workspace_mode, card_json, created_at, updated_at
     ) VALUES (
       @id, @displayName, @url, @tokenCipher, @trustMode, @trustPem, @certFingerprint,
       @source, 1, @workspaceMode, @cardJson, @now, @now
     )`,
  ).run({
    id: input.id,
    displayName: input.displayName,
    url: input.url,
    tokenCipher: input.tokenCipher ?? null,
    trustMode: input.trustMode,
    trustPem: input.trustPem ?? null,
    certFingerprint: input.certFingerprint,
    source: input.source,
    workspaceMode: input.workspaceMode ?? 'repo',
    cardJson: input.cardJson ?? null,
    now,
  })
}

export interface UpdateRemoteInput {
  displayName?: string
  enabled?: boolean
  workspaceMode?: 'repo' | 'snapshot'
  /** 重新信任后写入的新指纹/链条/模式。 */
  certFingerprint?: string
  trustMode?: 'system' | 'pinned'
  trustPem?: string | null
  tokenCipher?: string
  cardJson?: string
}

export function updateRemote(db: Db, id: string, patch: UpdateRemoteInput): boolean {
  const sets: string[] = []
  const values: Record<string, unknown> = { id, now: new Date().toISOString() }
  const put = (column: string, key: string, value: unknown): void => {
    sets.push(`${column} = @${key}`)
    values[key] = value
  }
  if (patch.displayName !== undefined) put('display_name', 'displayName', patch.displayName)
  if (patch.enabled !== undefined) put('enabled', 'enabled', patch.enabled ? 1 : 0)
  if (patch.workspaceMode !== undefined) put('workspace_mode', 'workspaceMode', patch.workspaceMode)
  if (patch.certFingerprint !== undefined)
    put('cert_fingerprint', 'certFingerprint', patch.certFingerprint)
  if (patch.trustMode !== undefined) put('trust_mode', 'trustMode', patch.trustMode)
  if (patch.trustPem !== undefined) put('trust_pem', 'trustPem', patch.trustPem)
  if (patch.tokenCipher !== undefined) put('token_cipher', 'tokenCipher', patch.tokenCipher)
  if (patch.cardJson !== undefined) put('card_json', 'cardJson', patch.cardJson)
  if (sets.length === 0) return false

  const info = db
    .prepare(`UPDATE a2a_remotes SET ${sets.join(', ')}, updated_at = @now WHERE id = @id`)
    .run(values)
  return info.changes > 0
}

export function deleteRemote(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM a2a_remotes WHERE id = ?').run(id).changes > 0
}

/** 记录一次检查结果：成功/失败都写，界面据此显示“上次成功时间”。 */
export function recordRemoteHealth(
  db: Db,
  input: { id: string; ok: boolean; error?: string; now?: Date },
): void {
  const at = (input.now ?? new Date()).toISOString()
  db.prepare(
    `UPDATE a2a_remotes
     SET last_checked_at = @at,
         last_ok_at = CASE WHEN @ok = 1 THEN @at ELSE last_ok_at END,
         last_error = @error
     WHERE id = @id`,
  ).run({ at, ok: input.ok ? 1 : 0, error: input.error ?? null, id: input.id })
}

export interface SaveInboundSettingsInput {
  agentName?: string
  repoRoot?: string
  commands: readonly string[]
  workspaceMode?: InboundWorkspaceMode
  networkMode?: InboundNetworkMode
  allowedDomains?: readonly string[]
  secretsMode?: InboundSecretsMode
  maxWorkspaceBytes?: number
}

export function saveInboundSettings(db: Db, input: SaveInboundSettingsInput): void {
  db.prepare(
    `INSERT INTO a2a_inbound_settings (
       id, agent_name, repo_root, checks_json, workspace_mode, network_mode,
       allowed_domains_json, secrets_mode, max_workspace_bytes, updated_at
     ) VALUES (
       'default', @agentName, @repoRoot, @checksJson, @workspaceMode, @networkMode,
       @allowedDomainsJson, @secretsMode, @maxWorkspaceBytes, @now
     )
     ON CONFLICT(id) DO UPDATE SET
       agent_name = excluded.agent_name,
       repo_root = excluded.repo_root,
       checks_json = excluded.checks_json,
       workspace_mode = excluded.workspace_mode,
       network_mode = excluded.network_mode,
       allowed_domains_json = excluded.allowed_domains_json,
       secrets_mode = excluded.secrets_mode,
       max_workspace_bytes = excluded.max_workspace_bytes,
       updated_at = excluded.updated_at`,
  ).run({
    agentName: input.agentName ?? null,
    repoRoot: input.repoRoot ?? null,
    checksJson: JSON.stringify([...input.commands]),
    workspaceMode: input.workspaceMode ?? 'repo',
    networkMode: input.networkMode ?? 'deny',
    allowedDomainsJson: JSON.stringify([...(input.allowedDomains ?? [])]),
    secretsMode: input.secretsMode ?? 'deny',
    maxWorkspaceBytes: input.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES,
    now: new Date().toISOString(),
  })
}

export function saveListenerEnabled(db: Db, enabled: boolean): void {
  db.prepare(
    `INSERT INTO a2a_listener_settings (id, enabled, updated_at)
     VALUES ('default', @enabled, @now)
     ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
  ).run({ enabled: enabled ? 1 : 0, now: new Date().toISOString() })
}

/** 配置来源的对端在配置文件里已经删掉了：同步删除对应行（只动 source='config'）。 */
export function deleteConfigRemotesExcept(db: Db, keepIds: readonly string[]): number {
  if (keepIds.length === 0) {
    return db.prepare("DELETE FROM a2a_remotes WHERE source = 'config'").run().changes
  }
  const placeholders = keepIds.map(() => '?').join(', ')
  return db
    .prepare(`DELETE FROM a2a_remotes WHERE source = 'config' AND id NOT IN (${placeholders})`)
    .run(...keepIds).changes
}
