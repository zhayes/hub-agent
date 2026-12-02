import { describe, expect, it } from 'vitest'
import {
  announceSystemProxy,
  applySystemProxyEnv,
  parseMacSystemProxy,
} from '../../src/agent/host/system-proxy'

/* 真实抓取：`scutil --proxy`（xray，HTTP/HTTPS 10809 + SOCKS 10808）。 */
const REAL = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : 10.0.0.0/8
    3 : 172.16.0.0/12
    4 : 100.64.0.0/10
    5 : 17.0.0.0/8
    6 : localhost
    7 : *.local
    8 : 169.254.0.0/16
    9 : 224.0.0.0/4
    10 : 240.0.0.0/4
  }
  HTTPEnable : 1
  HTTPPort : 10809
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 10809
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 10808
  SOCKSProxy : 127.0.0.1
}
`

describe('macOS 系统代理解析', () => {
  it('真实输出：三个协议 + 绕过表', () => {
    const env = parseMacSystemProxy(REAL)
    expect(env?.HTTP_PROXY).toBe('http://127.0.0.1:10809')
    expect(env?.HTTPS_PROXY).toBe('http://127.0.0.1:10809')
    expect(env?.ALL_PROXY).toBe('socks5://127.0.0.1:10808')

    const bypass = env?.NO_PROXY?.split(',') ?? []
    /* 回环必须绕过，否则 Agent 访问本地服务会被代理吞掉。 */
    expect(bypass).toContain('localhost')
    expect(bypass).toContain('127.0.0.1')
    expect(bypass).toContain('::1')
    /* 系统例外表原样带过去（局域网、*.local 等）。 */
    expect(bypass).toContain('192.168.0.0/16')
    expect(bypass).toContain('*.local')
    /* 去重：系统表里本来就有 127.0.0.1 / localhost。 */
    expect(bypass.filter((item) => item === '127.0.0.1')).toHaveLength(1)
  })

  it('只开 HTTPS 时只注入 HTTPS_PROXY', () => {
    const env = parseMacSystemProxy(`<dictionary> {
  HTTPSEnable : 1
  HTTPSPort : 3128
  HTTPSProxy : proxy.corp
  HTTPEnable : 0
  SOCKSEnable : 0
}
`)
    expect(env).toEqual({
      HTTPS_PROXY: 'http://proxy.corp:3128',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    })
  })

  it('只配 PAC / 全关：没有可注入的代理', () => {
    expect(
      parseMacSystemProxy(`<dictionary> {
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://wpad/wpad.dat
}
`),
    ).toBeUndefined()
    expect(parseMacSystemProxy('<dictionary> {\n}\n')).toBeUndefined()
    expect(parseMacSystemProxy('')).toBeUndefined()
  })
})

describe('注入流程', () => {
  it('写入 env，且不改系统配置', () => {
    const env: NodeJS.ProcessEnv = {}
    const result = applySystemProxyEnv({
      env,
      platform: 'darwin',
      detect: () => parseMacSystemProxy(REAL),
    })

    expect(result.applied).toBe(true)
    expect(result.reason).toBe('applied')
    expect(result.vars).toEqual(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
    expect(result.endpoint).toBe('http://127.0.0.1:10809')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:10809')
  })

  it('显式设置过代理就不碰（用户优先级最高）', () => {
    const env: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://corp:8080' }
    let detected = false
    const result = applySystemProxyEnv({
      env,
      platform: 'darwin',
      detect: () => {
        detected = true
        return parseMacSystemProxy(REAL)
      },
    })

    expect(result).toEqual({ applied: false, reason: 'already-set', vars: [] })
    expect(env.HTTPS_PROXY).toBe('http://corp:8080')
    expect(env.HTTP_PROXY).toBeUndefined()
    expect(detected).toBe(false)
  })

  it('小写变量也算显式设置', () => {
    const env: NodeJS.ProcessEnv = { http_proxy: 'http://corp:8080' }
    expect(applySystemProxyEnv({ env, platform: 'darwin', detect: () => undefined }).reason).toBe(
      'already-set',
    )
  })

  it('非 macOS 直接跳过', () => {
    const env: NodeJS.ProcessEnv = {}
    const result = applySystemProxyEnv({ env, platform: 'linux', detect: () => undefined })
    expect(result).toEqual({ applied: false, reason: 'non-darwin', vars: [] })
    expect(env.HTTPS_PROXY).toBeUndefined()
  })

  it('读不到系统代理时静默跳过', () => {
    const env: NodeJS.ProcessEnv = {}
    const result = applySystemProxyEnv({ env, platform: 'darwin', detect: () => undefined })
    expect(result).toEqual({ applied: false, reason: 'no-proxy', vars: [] })
    expect(env.HTTPS_PROXY).toBeUndefined()
  })

  it('入口日志只在真的注入时打一行', () => {
    const lines: string[] = []
    const env: NodeJS.ProcessEnv = {}
    announceSystemProxy({
      env,
      platform: 'darwin',
      detect: () => parseMacSystemProxy(REAL),
      write: (line) => lines.push(line),
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('已注入系统代理 http://127.0.0.1:10809')

    const quiet: string[] = []
    announceSystemProxy({
      env: {},
      platform: 'darwin',
      detect: () => undefined,
      write: (line) => quiet.push(line),
    })
    expect(quiet).toEqual([])
  })
})
