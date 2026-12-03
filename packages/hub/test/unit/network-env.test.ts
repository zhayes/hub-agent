import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentNetworkOverrides, prepareAgentNetwork } from '../../src/agent/host/network-env'
import { parseMacSystemProxy, type SystemProxyEnv } from '../../src/agent/host/system-proxy'

const REAL = `<dictionary> {
  HTTPEnable : 1
  HTTPPort : 10809
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 10809
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
}
`

const PEM = `-----BEGIN CERTIFICATE-----
AAA
-----END CERTIFICATE-----
`

const dirs: string[] = []

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-netenv-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function proxyOf(): SystemProxyEnv | undefined {
  return parseMacSystemProxy(REAL)
}

describe('准备 Agent 外部环境', () => {
  it('代理与根证书都就绪时，日志说清每一项', () => {
    const env: NodeJS.ProcessEnv = {}
    const lines: string[] = []
    const result = prepareAgentNetwork(tempHome(), {
      env,
      platform: 'darwin',
      detectProxy: proxyOf,
      readCa: () => PEM,
      write: (line) => lines.push(line),
    })

    expect(result.proxy.applied).toBe(true)
    expect(result.ca.applied).toBe(true)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('系统代理 http://127.0.0.1:10809')
    expect(lines[1]).toContain('根证书 1 张')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:10809')
    expect(env.SSL_CERT_FILE).toBeTruthy()
  })

  /* 上一轮排查就栽在这里：只有一项生效，日志却什么都不说。 */
  it('检测失败时也要说，而不是静默', () => {
    const lines: string[] = []
    const result = prepareAgentNetwork(tempHome(), {
      env: {},
      platform: 'darwin',
      detectProxy: () => undefined,
      readCa: () => undefined,
      write: (line) => lines.push(line),
    })

    expect(result.proxy.applied).toBe(false)
    expect(result.ca.applied).toBe(false)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('未注入系统代理')
    expect(lines[1]).toContain('未注入根证书')
  })

  it('非 macOS 不打任何日志', () => {
    const lines: string[] = []
    prepareAgentNetwork(tempHome(), {
      env: {},
      platform: 'linux',
      write: (line) => lines.push(line),
    })
    expect(lines).toEqual([])
  })
})

describe('派生前补齐并显式下发', () => {
  it('只返回实际存在的键', () => {
    const env: NodeJS.ProcessEnv = {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      SSL_CERT_FILE: '/x/ca.pem',
      UNRELATED: 'nope',
    }
    const overrides = agentNetworkOverrides(undefined, { env, platform: 'darwin', now: 1 })
    expect(overrides).toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      SSL_CERT_FILE: '/x/ca.pem',
    })
  })

  it('启动时没拿到代理的，派生时补上（这正是上一轮漏掉的那一半）', () => {
    const env: NodeJS.ProcessEnv = {}
    const overrides = agentNetworkOverrides(tempHome(), {
      env,
      platform: 'darwin',
      /* 拨到节流窗口之外：模块级时间戳可能已被前面的用例占过。 */
      now: Date.now() + 60_000,
      detectProxy: proxyOf,
      readCa: () => PEM,
    })

    expect(overrides.HTTPS_PROXY).toBe('http://127.0.0.1:10809')
    expect(overrides.ALL_PROXY).toBeUndefined()
    expect(overrides.SSL_CERT_FILE).toBeTruthy()
  })

  it('失败后 30s 内不反复问系统', () => {
    const base = Date.now() + 300_000
    let asked = 0
    const detect = (): SystemProxyEnv | undefined => {
      asked += 1
      return undefined
    }

    agentNetworkOverrides(undefined, {
      env: {},
      platform: 'darwin',
      now: base,
      detectProxy: detect,
    })
    expect(asked).toBe(1)

    agentNetworkOverrides(undefined, {
      env: {},
      platform: 'darwin',
      now: base + 5_000,
      detectProxy: detect,
    })
    expect(asked).toBe(1)

    /* 越过节流窗口就会再试一次。 */
    agentNetworkOverrides(undefined, {
      env: {},
      platform: 'darwin',
      now: base + 31_000,
      detectProxy: detect,
    })
    expect(asked).toBe(2)
  })
})
