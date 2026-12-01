/**
 * 入站 Peer 身份：谁可以调用本机 A2A。
 *
 * 与旧版的差别：
 *   - 证书指纹从 `a2a_peers.cert_fingerprint` 搬到 `a2a_peer_certs`（一个 peer 可多张）；
 *   - 只存 token 的 sha256；撤销本地立即生效，不依赖对端配合（ADR 0026）。
 *
 * fail-closed：未注册任何 peer 时，入站一律拒绝。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import { newPeerToken } from '../shared/secret-box'
import type { Db } from '../storage/db'
import { normalizeFingerprint } from './fingerprint'

export interface Peer {
  id: string
  displayName: string
  status: 'trusted' | 'revoked'
  createdAt: string
  revokedAt?: string
  /** 绑定的客户端证书指纹（DER 的 sha256 hex）；token 模式可空。 */
  certFingerprints: string[]
  /** 最近一次成功鉴权的时间。 */
  lastSeenAt?: string
}

interface PeerRow {
  id: string
  display_name: string
  token_hash: string
  status: string
  created_at: string
  revoked_at: string | null
  last_seen_at: string | null
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function certsOf(db: Db, peerId: string): string[] {
  const rows = db
    .prepare('SELECT fingerprint FROM a2a_peer_certs WHERE peer_id = ? ORDER BY created_at ASC')
    .all(peerId) as Array<{ fingerprint: string }>
  return rows.map((row) => row.fingerprint)
}

function toPeer(db: Db, row: PeerRow): Peer {
  return {
    id: row.id,
    displayName: row.display_name,
    status: row.status === 'revoked' ? 'revoked' : 'trusted',
    createdAt: row.created_at,
    ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at }),
    certFingerprints: certsOf(db, row.id),
    ...(row.last_seen_at === null ? {} : { lastSeenAt: row.last_seen_at }),
  }
}

/**
 * 注册一个入站 Peer。明文 token 只在返回值里出现一次，调用方负责交给对端。
 */
export function registerPeer(
  db: Db,
  input: { displayName: string; token?: string; certFingerprint?: string },
): { peer: Peer; token: string } {
  const token = input.token ?? newPeerToken()
  const id = newId()
  const createdAt = new Date().toISOString()
  db.prepare(
    `INSERT INTO a2a_peers (id, display_name, token_hash, status, created_at)
     VALUES (@id, @displayName, @tokenHash, 'trusted', @createdAt)`,
  ).run({ id, displayName: input.displayName, tokenHash: hashToken(token), createdAt })

  const fingerprint = normalizeFingerprint(input.certFingerprint)
  if (fingerprint !== null) bindPeerCertificate(db, id, fingerprint)

  const row = db.prepare('SELECT * FROM a2a_peers WHERE id = ?').get(id) as PeerRow
  return { peer: toPeer(db, row), token }
}

/** 启动时幂等注册（同一 token 已存在则不报错，便于配置驱动重启）。 */
export function ensurePeer(
  db: Db,
  input: { displayName: string; token: string; certFingerprint?: string },
): string {
  const existing = db
    .prepare('SELECT id FROM a2a_peers WHERE token_hash = ?')
    .get(hashToken(input.token)) as { id: string } | undefined
  if (existing !== undefined) {
    if (input.certFingerprint !== undefined) {
      bindPeerCertificate(db, existing.id, input.certFingerprint)
    }
    return existing.id
  }
  return registerPeer(db, {
    displayName: input.displayName,
    token: input.token,
    ...(input.certFingerprint === undefined ? {} : { certFingerprint: input.certFingerprint }),
  }).peer.id
}

/**
 * 把证书指纹绑到 peer。同一指纹幂等；已被别的 peer 占用则拒绝（不静默改绑）。
 */
export function bindPeerCertificate(db: Db, peerId: string, fingerprint: string): boolean {
  const normalized = normalizeFingerprint(fingerprint)
  if (normalized === null) {
    throw new HubError('CONFIG_INVALID', '证书指纹不能为空', { peerId })
  }
  const existing = db
    .prepare('SELECT peer_id FROM a2a_peer_certs WHERE fingerprint = ?')
    .get(normalized) as { peer_id: string } | undefined
  if (existing !== undefined) {
    if (existing.peer_id === peerId) return false
    throw new HubError('EVENT_REJECTED', '该证书指纹已绑定到别的 peer，拒绝静默改绑', { peerId })
  }
  db.prepare('INSERT INTO a2a_peer_certs (fingerprint, peer_id, created_at) VALUES (?, ?, ?)').run(
    normalized,
    peerId,
    new Date().toISOString(),
  )
  return true
}

/** 用客户端证书指纹识别 peer；撤销立即生效。 */
export function verifyPeerCertificate(db: Db, fingerprint: string): string | undefined {
  const normalized = normalizeFingerprint(fingerprint)
  if (normalized === null) return undefined
  const row = db
    .prepare(
      `SELECT p.id AS id, p.status AS status
       FROM a2a_peer_certs c JOIN a2a_peers p ON p.id = c.peer_id
       WHERE c.fingerprint = ?`,
    )
    .get(normalized) as { id: string; status: string } | undefined
  if (row === undefined || row.status !== 'trusted') return undefined
  return row.id
}

/** 本地撤销：立即生效，不依赖对端配合。 */
export function revokePeer(db: Db, peerId: string): boolean {
  const info = db
    .prepare(
      `UPDATE a2a_peers SET status = 'revoked', revoked_at = ?
       WHERE id = ? AND status = 'trusted'`,
    )
    .run(new Date().toISOString(), peerId)
  return info.changes > 0
}

/**
 * 校验入站 token（定长比较，避免时序侧信道）。
 * @returns peerId 或 undefined（未知/已撤销）
 */
export function verifyPeerToken(db: Db, token: string): string | undefined {
  if (token === '') return undefined
  const row = db
    .prepare('SELECT id, token_hash, status FROM a2a_peers WHERE token_hash = ?')
    .get(hashToken(token)) as { id: string; token_hash: string; status: string } | undefined
  if (row === undefined || row.status !== 'trusted') return undefined

  const expected = Buffer.from(row.token_hash, 'utf8')
  const actual = Buffer.from(hashToken(token), 'utf8')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined
  return row.id
}

export function listPeers(db: Db): Peer[] {
  const rows = db.prepare('SELECT * FROM a2a_peers ORDER BY created_at ASC').all() as PeerRow[]
  return rows.map((row) => toPeer(db, row))
}

/** 记录一次成功鉴权；界面据此显示「最近请求」。 */
export function touchPeer(db: Db, peerId: string, now: Date = new Date()): void {
  db.prepare('UPDATE a2a_peers SET last_seen_at = ? WHERE id = ?').run(now.toISOString(), peerId)
}

/** 从 `Authorization` 头取 Bearer token。 */
export function bearerOf(authorization: string | undefined): string | undefined {
  if (authorization === undefined) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  return match?.[1]?.trim() ?? undefined
}
