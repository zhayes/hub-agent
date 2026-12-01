/**
 * 出站目标（本机把 run 委托给谁）。
 *
 * 三条约定（沿用 ADR 0026）：
 *   - token 只存密文（AES-256-GCM，AAD=行 id），库里读不到明文；
 *   - 证书信任只存「信任模式 + 指纹 + 链 PEM」，不存私钥；
 *   - `id` 就是 `agent_start(executor:'peer:<id>')` 里的那段字符串。
 */
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import { decryptSecret, encryptSecret, type SecretBoxOptions } from '../shared/secret-box'
import type { Db } from '../storage/db'

export interface A2aConnection {
  id: string
  displayName: string
  url: string
  enabled: boolean
  trustMode: 'system' | 'pinned'
  trustPem?: string
  certFingerprint?: string
  /** 是否配了 token（不返回明文）。 */
  hasToken: boolean
  cardJson?: string
  createdAt: string
  updatedAt: string
  lastCheckedAt?: string
  lastOkAt?: string
  lastError?: string
}

interface ConnectionRow {
  id: string
  display_name: string
  url: string
  token_cipher: string | null
  trust_mode: string
  trust_pem: string | null
  cert_fingerprint: string | null
  enabled: number
  card_json: string | null
  created_at: string
  updated_at: string
  last_checked_at: string | null
  last_ok_at: string | null
  last_error: string | null
}

function toConnection(row: ConnectionRow): A2aConnection {
  return {
    id: row.id,
    displayName: row.display_name,
    url: row.url,
    enabled: row.enabled === 1,
    trustMode: row.trust_mode === 'pinned' ? 'pinned' : 'system',
    ...(row.trust_pem === null ? {} : { trustPem: row.trust_pem }),
    ...(row.cert_fingerprint === null ? {} : { certFingerprint: row.cert_fingerprint }),
    hasToken: row.token_cipher !== null,
    ...(row.card_json === null ? {} : { cardJson: row.card_json }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_checked_at === null ? {} : { lastCheckedAt: row.last_checked_at }),
    ...(row.last_ok_at === null ? {} : { lastOkAt: row.last_ok_at }),
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
  }
}

export function listConnections(db: Db): A2aConnection[] {
  const rows = db
    .prepare('SELECT * FROM a2a_connections ORDER BY created_at ASC, id ASC')
    .all() as ConnectionRow[]
  return rows.map(toConnection)
}

export function getConnection(db: Db, id: string): A2aConnection | undefined {
  const row = db.prepare('SELECT * FROM a2a_connections WHERE id = ?').get(id) as
    | ConnectionRow
    | undefined
  return row === undefined ? undefined : toConnection(row)
}

/** 内部用：连出站时要解出 token。 */
export function connectionToken(
  db: Db,
  id: string,
  options?: SecretBoxOptions,
): string | undefined {
  const row = db.prepare('SELECT token_cipher FROM a2a_connections WHERE id = ?').get(id) as
    | { token_cipher: string | null }
    | undefined
  if (row === undefined || row.token_cipher === null) return undefined
  return decryptSecret(row.token_cipher, id, options)
}

export interface AddConnectionInput {
  displayName: string
  url: string
  token?: string
  trustMode?: 'system' | 'pinned'
  trustPem?: string
  certFingerprint?: string
  enabled?: boolean
}

function assertUrl(url: string): string {
  if (!/^https?:\/\//.test(url)) {
    throw new HubError('CONFIG_INVALID', 'url 必须以 http(s):// 开头', { url })
  }
  return url
}

export function addConnection(
  db: Db,
  input: AddConnectionInput,
  options?: SecretBoxOptions,
): A2aConnection {
  const id = newId()
  const now = new Date().toISOString()
  const tokenCipher =
    input.token === undefined || input.token === '' ? null : encryptSecret(input.token, id, options)
  db.prepare(
    `INSERT INTO a2a_connections (
       id, display_name, url, token_cipher, trust_mode, trust_pem, cert_fingerprint,
       enabled, card_json, created_at, updated_at
     ) VALUES (
       @id, @displayName, @url, @tokenCipher, @trustMode, @trustPem, @certFingerprint,
       @enabled, NULL, @now, @now
     )`,
  ).run({
    id,
    displayName: input.displayName.trim(),
    url: assertUrl(input.url.trim()),
    tokenCipher,
    trustMode: input.trustMode === 'pinned' ? 'pinned' : 'system',
    trustPem: input.trustPem ?? null,
    certFingerprint: input.certFingerprint ?? null,
    enabled: input.enabled === false ? 0 : 1,
    now,
  })
  return requireConnection(db, id)
}

export interface PatchConnectionInput {
  displayName?: string
  url?: string
  token?: string
  enabled?: boolean
  trustMode?: 'system' | 'pinned'
  trustPem?: string
  certFingerprint?: string
}

export function patchConnection(
  db: Db,
  id: string,
  input: PatchConnectionInput,
  options?: SecretBoxOptions,
): A2aConnection {
  const current = requireConnection(db, id)
  const now = new Date().toISOString()
  const tokenCipher =
    input.token === undefined
      ? undefined
      : input.token === ''
        ? null
        : encryptSecret(input.token, id, options)

  db.prepare(
    `UPDATE a2a_connections SET
       display_name = ?, url = ?, token_cipher = ?, enabled = ?,
       trust_mode = ?, trust_pem = ?, cert_fingerprint = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    input.displayName?.trim() ?? current.displayName,
    input.url === undefined ? current.url : assertUrl(input.url.trim()),
    tokenCipher === undefined ? (current.hasToken ? readCipher(db, id) : null) : tokenCipher,
    input.enabled === undefined ? (current.enabled ? 1 : 0) : input.enabled ? 1 : 0,
    input.trustMode === undefined ? current.trustMode : input.trustMode,
    input.trustPem === undefined ? (current.trustPem ?? null) : input.trustPem,
    input.certFingerprint === undefined ? (current.certFingerprint ?? null) : input.certFingerprint,
    now,
    id,
  )
  return requireConnection(db, id)
}

export function removeConnection(db: Db, id: string): boolean {
  return db.prepare('DELETE FROM a2a_connections WHERE id = ?').run(id).changes > 0
}

/** 记录一次探测/通信结果。 */
export function markConnectionChecked(
  db: Db,
  id: string,
  result: { ok: boolean; error?: string; cardJson?: string },
): void {
  const now = new Date().toISOString()
  db.prepare(
    `UPDATE a2a_connections SET
       last_checked_at = ?, last_ok_at = ?, last_error = ?, card_json = COALESCE(?, card_json)
     WHERE id = ?`,
  ).run(
    now,
    result.ok ? now : null,
    result.ok ? null : (result.error ?? 'unknown'),
    result.cardJson ?? null,
    id,
  )
}

function readCipher(db: Db, id: string): string | null {
  const row = db.prepare('SELECT token_cipher FROM a2a_connections WHERE id = ?').get(id) as
    | { token_cipher: string | null }
    | undefined
  return row?.token_cipher ?? null
}

function requireConnection(db: Db, id: string): A2aConnection {
  const connection = getConnection(db, id)
  if (connection === undefined) {
    throw new HubError('NOT_FOUND', `连接不存在：${id}`, { id })
  }
  return connection
}
