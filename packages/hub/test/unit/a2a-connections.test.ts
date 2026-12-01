import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  addConnection,
  connectionToken,
  getConnection,
  listConnections,
  patchConnection,
  removeConnection,
} from '../../src/a2a/connections'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'

let db: Db | undefined
const dirs: string[] = []

function open(): Db {
  const opened = openDatabase(':memory:')
  migrate(opened)
  return opened
}

function keyPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-a2a-conn-'))
  dirs.push(dir)
  return join(dir, 'a2a-secret.key')
}

afterEach(() => {
  db?.close()
  db = undefined
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('A2A 出站连接', () => {
  it('token 只存密文，能解回；列表不回显明文', () => {
    db = open()
    const path = keyPath()
    const connection = addConnection(
      db,
      { displayName: 'B', url: 'http://127.0.0.1:7789', token: 'secret-token' },
      { keyPath: path },
    )
    expect(connection.hasToken).toBe(true)
    expect(JSON.stringify(listConnections(db))).not.toContain('secret-token')
    expect(connectionToken(db, connection.id, { keyPath: path })).toBe('secret-token')
  })

  it('拒绝非 http(s) 地址', () => {
    db = open()
    const d = db
    expect(() => addConnection(d, { displayName: 'B', url: 'ftp://x' })).toThrow(/http/)
  })

  it('补丁：改显示名保留 token；置空字符串清空 token', () => {
    db = open()
    const path = keyPath()
    const connection = addConnection(
      db,
      { displayName: 'B', url: 'http://127.0.0.1:7789', token: 'tok' },
      { keyPath: path },
    )
    const renamed = patchConnection(db, connection.id, { displayName: 'Bee' }, { keyPath: path })
    expect(renamed.displayName).toBe('Bee')
    expect(renamed.hasToken).toBe(true)
    expect(connectionToken(db, connection.id, { keyPath: path })).toBe('tok')

    const cleared = patchConnection(db, connection.id, { token: '' }, { keyPath: path })
    expect(cleared.hasToken).toBe(false)
    expect(connectionToken(db, connection.id, { keyPath: path })).toBeUndefined()
  })

  it('删除后读不到', () => {
    db = open()
    const connection = addConnection(db, { displayName: 'B', url: 'http://127.0.0.1:7789' })
    expect(removeConnection(db, connection.id)).toBe(true)
    expect(getConnection(db, connection.id)).toBeUndefined()
  })
})
