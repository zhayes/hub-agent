import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 回传内容的脱敏（PLAN-CROSS-MACHINE-WORKSPACE §4 闸 4 / P2）。
 *
 * 秘密的**明文只在内存里出现**：接收方从快照文件里抽出候选值，用来把回传的
 * diff / 摘要 / 错误信息里的同样字节替换成 `<redacted:sha8>`。不落库、不回传明文。
 *
 * 为什么用“值替换”而不是“过滤文件”：agent 的输出（它 cat 了 `.env`、报错里带了
 * token）才是泄露主渠道；只挡文件挡不住这些。
 */

export interface RedactionEntry {
  value: string
  token: string
}

export interface RedactResult {
  text: string
  hits: number
}

export interface Redactor {
  redact(text: string): RedactResult
  /** 只给测试/证据用：命中的值数量，不含明文。 */
  readonly size: number
}

const EMPTY: Redactor = { redact: (text) => ({ text, hits: 0 }), size: 0 }

/** 太短的值不脱敏：会把正常的单词/版本号也打码，噪音大于收益。 */
const MIN_SECRET_LENGTH = 6

export interface BuildRedactorInput {
  root: string
  /** 快照里的密钥文件相对路径（来自 manifest）。 */
  secretPaths: readonly string[]
}

export function buildRedactor(input: BuildRedactorInput): Redactor {
  const entries = collectEntries(input)
  if (entries.length === 0) return EMPTY

  return {
    size: entries.length,
    redact(text: string): RedactResult {
      let result = text
      let hits = 0
      for (const entry of entries) {
        const parts = result.split(entry.value)
        if (parts.length <= 1) continue
        hits += parts.length - 1
        result = parts.join(entry.token)
      }
      return { text: result, hits }
    },
  }
}

/** 从 `<file>.env` 的赋值行与密钥文件的内容行里抽候选值。 */
function collectEntries(input: BuildRedactorInput): RedactionEntry[] {
  const values = new Map<string, string>()
  for (const path of input.secretPaths) {
    let content: string
    try {
      content = readFileSync(join(input.root, ...path.split('/')), 'utf8')
    } catch {
      continue
    }
    const basename = path.slice(path.lastIndexOf('/') + 1)
    if (basename === '.env' || basename.startsWith('.env.')) {
      for (const [key, value] of envPairs(content)) {
        if (looksSecretValue(key, value)) add(values, value)
      }
    } else {
      for (const value of keyValues(content)) add(values, value)
    }
  }

  /* 长的先替换：避免短值先把长值切碎，导致长值漏网。 */
  return [...values.entries()]
    .map(([value, token]) => ({ value, token }))
    .sort((a, b) => b.value.length - a.value.length)
}

/**
 * 什么值值得脱敏：够长，或变量名本身就像凭据。
 * 不能只看长度——`.env` 里的 `NODE_ENV=production` 也会 ≥10 字符，把它打码会把
 * 回传 diff 里的正常单词一起换掉。
 */
function looksSecretValue(key: string, value: string): boolean {
  if (stripQuotes(value.trim()).length >= 12) return true
  return /KEY|TOKEN|SECRET|PASS|CRED|AUTH|PRIVATE|DSN|CERT/i.test(key)
}

function add(values: Map<string, string>, value: string): void {
  const trimmed = stripQuotes(value.trim())
  if (trimmed.length < MIN_SECRET_LENGTH) return
  if (values.has(trimmed)) return
  values.set(
    trimmed,
    `<redacted:${createHash('sha256').update(trimmed).digest('hex').slice(0, 8)}>`,
  )
}

function envPairs(content: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  for (const line of content.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) pairs.push([match[1], match[2]])
  }
  return pairs
}

function keyValues(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 16 && !line.startsWith('-----'))
}

function stripQuotes(value: string): string {
  return value.replace(/^['"]|['"]$/g, '')
}
