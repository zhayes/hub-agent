import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  decryptSecret,
  encryptSecret,
  loadOrCreateSecretKey,
  newPeerToken,
} from '../../src/shared/secret-box'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function keyPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-secret-'))
  dirs.push(dir)
  return join(dir, 'a2a-secret.key')
}

describe('本地令牌加密', () => {
  it('能加密再解密，且不同行（AAD）不能互解', () => {
    const path = keyPath()
    const cipher = encryptSecret('token-a', 'row-1', { keyPath: path })
    expect(cipher.startsWith('v1.')).toBe(true)
    expect(cipher).not.toContain('token-a')
    expect(decryptSecret(cipher, 'row-1', { keyPath: path })).toBe('token-a')

    /* 把密文搬到别的行：AAD 不匹配，必须失败而不是“解出别人的令牌”。 */
    expect(() => decryptSecret(cipher, 'row-2', { keyPath: path })).toThrow(/无法解密/)
  })

  it('密文被篡改时拒绝解密', () => {
    const path = keyPath()
    const cipher = encryptSecret('secret', 'row-1', { keyPath: path })
    const parts = cipher.split('.')
    parts[3] = `${parts[3] ?? ''}AA`
    expect(() => decryptSecret(parts.join('.'), 'row-1', { keyPath: path })).toThrow(/无法解密/)
  })

  it('key 只生成一次，并以 0600 落盘', () => {
    const path = keyPath()
    const first = loadOrCreateSecretKey({ keyPath: path })
    const second = loadOrCreateSecretKey({ keyPath: path })
    expect(second.equals(first)).toBe(true)
    expect(first.byteLength).toBe(32)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('key 丢失时旧密文无法解密（不静默降级）', () => {
    const path = keyPath()
    const cipher = encryptSecret('secret', 'row-1', { keyPath: path })
    rmSync(path)
    /* 会新建一把 key——但旧密文解不开，这正是要的行为。 */
    expect(() => decryptSecret(cipher, 'row-1', { keyPath: path })).toThrow(/无法解密/)
  })

  it('生成的 Peer 令牌足够长且不可预测（不是 ULID）', () => {
    const a = newPeerToken()
    const b = newPeerToken()
    expect(a).not.toBe(b)
    expect(a.length).toBeGreaterThanOrEqual(43)
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})
