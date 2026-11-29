import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeAddress, probeAgent } from '../../src/adapters/a2a/probe'

const servers: Server[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

function card(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: 'hub-b',
    version: '1.2.3',
    supportedInterfaces: [
      { url: 'http://127.0.0.1/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    capabilities: { streaming: true },
    skills: [],
    ...overrides,
  })
}

async function serve(body: string, status = 200): Promise<number> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(body)
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return (server.address() as AddressInfo).port
}

describe('地址规范化', () => {
  it('缺省端口 7789，并只保留 origin', () => {
    expect(normalizeAddress('192.168.1.20')).toEqual({
      url: 'https://192.168.1.20:7789',
      host: '192.168.1.20',
      port: 7789,
      secure: true,
    })
    expect(normalizeAddress('https://mac.local:9000/a2a').url).toBe('https://mac.local:9000')
  })

  it('非回环地址用明文 http 时拒绝（ADR 0026）', () => {
    expect(() => normalizeAddress('http://192.168.1.20:7789')).toThrow(/必须用 https/)
  })

  it('回环允许明文 http', () => {
    expect(normalizeAddress('http://127.0.0.1:7789').secure).toBe(false)
  })

  it('拒绝凭据、查询参数与非法协议', () => {
    expect(() => normalizeAddress('https://user:pass@host')).toThrow(/用户名或密码/)
    expect(() => normalizeAddress('https://host:7789/?x=1')).toThrow(/查询参数/)
    expect(() => normalizeAddress('file:///etc/passwd')).toThrow(/只支持 http/)
  })
})

describe('单地址探测', () => {
  it('能读到卡片与协议能力', async () => {
    const port = await serve(card())
    const result = await probeAgent(`http://127.0.0.1:${port}`, { timeoutMs: 2_000 })
    expect(result.ok).toBe(true)
    expect(result.card?.name).toBe('hub-b')
    expect(result.card?.streaming).toBe(true)
    expect(result.card?.protocolVersion).toBe('1.0')
  })

  it('没有声明 A2A 1.0 时判为版本不支持', async () => {
    const port = await serve(
      card({
        supportedInterfaces: [
          { url: 'http://x/a2a', protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
        ],
      }),
    )
    const result = await probeAgent(`http://127.0.0.1:${port}`, { timeoutMs: 2_000 })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('A2A_VERSION_UNSUPPORTED')
  })

  it('端口没人听时判为不可达', async () => {
    const result = await probeAgent('http://127.0.0.1:1', { timeoutMs: 1_000 })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('A2A_UNREACHABLE')
  })

  it('重定向不跟随', async () => {
    const port = await serve('', 302)
    const result = await probeAgent(`http://127.0.0.1:${port}`, { timeoutMs: 2_000 })
    expect(result.ok).toBe(false)
  })
})
