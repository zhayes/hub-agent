import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildRedactor } from '../../src/runtime/workspace/redact'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hubagent-redact-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(path: string, content: string): void {
  const absolute = join(root, ...path.split('/'))
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, content, 'utf8')
}

describe('回传脱敏', () => {
  it('.env 的值会从 diff/摘要/错误里被替换成固定占位符', () => {
    write('.env', 'API_KEY=sk-live-abcdef123456\nQUOTED="postgres://u:p@db/x"\nSHORT=x\n')
    const redactor = buildRedactor({ root, secretPaths: ['.env'] })
    const text = '错误：token sk-live-abcdef123456 和 postgres://u:p@db/x 泄露'
    const result = redactor.redact(text)
    expect(result.text).not.toContain('sk-live-abcdef123456')
    expect(result.text).not.toContain('postgres://u:p@db/x')
    expect(result.text).toContain('<redacted:')
    expect(result.hits).toBe(2)
  })

  it('同一密钥重复出现按实际次数计数', () => {
    write('.env', 'TOKEN=repeat-me-please\n')
    const redactor = buildRedactor({ root, secretPaths: ['.env'] })
    const result = redactor.redact('repeat-me-please / repeat-me-please')
    expect(result.text.match(/<redacted:[0-9a-f]{8}>/g)).toHaveLength(2)
    expect(result.hits).toBe(2)
  })

  it('密钥文件的内容行会被脱敏；太短的值不处理', () => {
    write(
      'keys/id_rsa',
      '-----BEGIN KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END KEY-----\n',
    )
    write('.env', 'TINY=abc\n')
    const redactor = buildRedactor({ root, secretPaths: ['keys/id_rsa', '.env'] })
    const result = redactor.redact('MIIEowIBAAKCAQEA1234567890abcdef')
    expect(result.text).toMatch(/^<redacted:[0-9a-f]{8}>$/)
    expect(redactor.redact('abc').text).toBe('abc')
  })

  it('不像凭据的普通值不会被误伤（例如 NODE_ENV=production）', () => {
    write('.env', 'NODE_ENV=production\nLOG_LEVEL=info\nAPI_KEY=sk-live-abcdef123456\n')
    const redactor = buildRedactor({ root, secretPaths: ['.env'] })
    const result = redactor.redact('environment is production, key sk-live-abcdef123456')
    expect(result.text).toContain('production')
    expect(result.text).not.toContain('sk-live-abcdef123456')
    expect(result.hits).toBe(1)
  })

  it('没有密钥文件时是空操作', () => {
    const redactor = buildRedactor({ root, secretPaths: [] })
    expect(redactor.size).toBe(0)
    expect(redactor.redact('nothing secret here')).toEqual({
      text: 'nothing secret here',
      hits: 0,
    })
  })

  it('文件不存在时跳过，不抛错', () => {
    const redactor = buildRedactor({ root, secretPaths: ['.env'] })
    expect(redactor.size).toBe(0)
  })
})
