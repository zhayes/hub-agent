import { afterEach, describe, expect, it } from 'vitest'
import {
  bearerOf,
  bindPeerCertificate,
  ensurePeer,
  listPeers,
  registerPeer,
  revokePeer,
  verifyPeerCertificate,
  verifyPeerToken,
} from '../../src/a2a/peers'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

let db: Db | undefined

function open(): Db {
  const opened = openDatabase(':memory:')
  migrate(opened)
  return opened
}

afterEach(() => {
  db?.close()
  db = undefined
})

describe('A2A 入站 peer', () => {
  it('token 只存哈希，校验通过返回 peerId；撤销后立即失效', () => {
    db = open()
    const { peer, token } = registerPeer(db, { displayName: 'A' })
    expect(verifyPeerToken(db, token)).toBe(peer.id)

    const stored = db.prepare('SELECT token_hash FROM a2a_peers WHERE id = ?').get(peer.id) as {
      token_hash: string
    }
    expect(stored.token_hash).not.toBe(token)

    expect(revokePeer(db, peer.id)).toBe(true)
    expect(verifyPeerToken(db, token)).toBeUndefined()
  })

  it('ensurePeer 幂等：同一 token 不产生第二个身份', () => {
    db = open()
    const id1 = ensurePeer(db, { displayName: 'A', token: 'tok-1' })
    const id2 = ensurePeer(db, { displayName: 'A', token: 'tok-1' })
    expect(id2).toBe(id1)
    expect(listPeers(db)).toHaveLength(1)
  })

  it('证书指纹可多张绑定；已占用时拒绝改绑', () => {
    db = open()
    const a = registerPeer(db, { displayName: 'A' })
    const b = registerPeer(db, { displayName: 'B' })

    expect(bindPeerCertificate(db, a.peer.id, 'AA:BB'.replace(/:/g, ''))).toBe(true)
    expect(verifyPeerCertificate(db, 'aabb')).toBe(a.peer.id)
    const d = db
    expect(() => bindPeerCertificate(d, b.peer.id, 'aabb')).toThrow(/已绑定/)

    /* 同一 peer 重复绑同一指纹是幂等的。 */
    expect(bindPeerCertificate(db, a.peer.id, 'AABB')).toBe(false)
  })

  it('bearerOf 只认 Bearer 头', () => {
    expect(bearerOf('Bearer abc')).toBe('abc')
    expect(bearerOf('Basic abc')).toBeUndefined()
    expect(bearerOf(undefined)).toBeUndefined()
  })
})
