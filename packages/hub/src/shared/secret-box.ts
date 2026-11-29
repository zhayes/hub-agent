import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HubError, isErrnoWithCode } from './errors'
import { hubDir } from './paths'

/**
 * 本地令牌加密（PLAN-A2A-CONNECTIONS §4.4）。
 *
 * 出站对端的 Peer token 是**可以冒充本机去调别人**的凭据，不能明文躺在 SQLite 里：
 * 库里只放密文，密钥单独放在 `~/.hubagent/a2a-secret.key`（0600）。
 *
 * 三个刻意的取舍：
 * 1. **AAD = 行 id**：密文被复制到另一行也解不开，防止“把 A 机的令牌搬到 B 机”；
 * 2. **key 丢失就报错**：绝不静默降级成明文或空 token，界面要求“重新添加”；
 * 3. **原子创建 key**：`wx` 打开，避免两个进程各生成一份，后写的把先写的冲掉。
 */

const KEY_BYTES = 32
const ALGORITHM = 'aes-256-gcm'
const VERSION = 'v1'

export const DEFAULT_SECRET_KEY_FILE = 'a2a-secret.key'

export interface SecretBoxOptions {
  /** 覆盖 key 文件路径（测试与隔离实例）；缺省 `~/.hubagent/a2a-secret.key`。 */
  keyPath?: string
}

function keyPathOf(options: SecretBoxOptions | undefined): string {
  return options?.keyPath ?? join(hubDir(), DEFAULT_SECRET_KEY_FILE)
}

/** 读取 key；缺失即原子创建（0600）。文件存在但长度不对视为损坏。 */
export function loadOrCreateSecretKey(options?: SecretBoxOptions): Buffer {
  const path = keyPathOf(options)
  const existing = readKey(path)
  if (existing !== undefined) return existing

  const key = randomBytes(KEY_BYTES)
  mkdirSync(dirname(path), { recursive: true })
  try {
    const fd = openSync(path, 'wx', 0o600)
    try {
      writeSync(fd, key)
    } finally {
      closeSync(fd)
    }
    return key
  } catch (error) {
    /* 并发创建：另一个进程刚刚写好，读它的。 */
    if (isErrnoWithCode(error, 'EEXIST')) {
      const raced = readKey(path)
      if (raced !== undefined) return raced
    }
    throw error
  }
}

function readKey(path: string): Buffer | undefined {
  let raw: Buffer
  try {
    raw = readFileSync(path)
  } catch (error) {
    if (isErrnoWithCode(error, 'ENOENT')) return undefined
    throw error
  }
  if (raw.byteLength !== KEY_BYTES) {
    throw new HubError('A2A_TOKEN_UNREADABLE', `本地密钥文件长度不对：${path}`, {
      path,
      length: raw.byteLength,
    })
  }
  return raw
}

/** 加密为 `v1.<nonce>.<tag>.<ciphertext>`（各段 base64url）。 */
export function encryptSecret(plain: string, aad: string, options?: SecretBoxOptions): string {
  const key = loadOrCreateSecretKey(options)
  const nonce = randomBytes(12)
  const cipher = createCipheriv(ALGORITHM, key, nonce)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [
    VERSION,
    nonce.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.')
}

/** 解密；key 丢失/密文损坏/被搬到别的行 → `A2A_TOKEN_UNREADABLE`，绝不回落明文。 */
export function decryptSecret(cipherText: string, aad: string, options?: SecretBoxOptions): string {
  const parts = cipherText.split('.')
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new HubError('A2A_TOKEN_UNREADABLE', '令牌密文格式无法识别')
  }
  const [, noncePart, tagPart, dataPart] = parts as [string, string, string, string]
  const key = loadOrCreateSecretKey(options)
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(noncePart, 'base64url'))
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'))
    return Buffer.concat([
      decipher.update(Buffer.from(dataPart, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    throw new HubError('A2A_TOKEN_UNREADABLE', '令牌无法解密：本地密钥可能已丢失或被替换', {
      hint: '重新添加该连接',
    })
  }
}

/** 生成一次性的 Peer 令牌：256 位随机，base64url，不可预测（ULID 不行）。 */
export function newPeerToken(): string {
  return randomBytes(32).toString('base64url')
}
