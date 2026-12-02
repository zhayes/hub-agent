import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { announceCaBundle, applyCaBundleEnv } from '../../src/agent/host/ca-bundle'

const PEM = `-----BEGIN CERTIFICATE-----
AAA
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
BBB
-----END CERTIFICATE-----
`

const dirs: string[] = []

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-ca-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('CA bundle：沙箱里 rustls 读不到系统信任库时的兜底', () => {
  it('导出并写入 SSL_CERT_FILE', () => {
    const home = tempHome()
    const env: NodeJS.ProcessEnv = {}
    const result = applyCaBundleEnv({
      env,
      platform: 'darwin',
      home,
      read: () => PEM,
    })

    expect(result.applied).toBe(true)
    expect(result.reason).toBe('applied')
    expect(result.certificates).toBe(2)
    expect(result.path).toBe(join(home, 'ca-bundle.pem'))
    expect(env['SSL_CERT_FILE']).toBe(join(home, 'ca-bundle.pem'))
    expect(readFileSync(join(home, 'ca-bundle.pem'), 'utf8')).toBe(PEM)
  })

  it('显式设置过就不碰（企业自建 CA 走自己的配置）', () => {
    const home = tempHome()
    const env: NodeJS.ProcessEnv = { SSL_CERT_FILE: '/etc/my-ca.pem' }
    let read = false
    const result = applyCaBundleEnv({
      env,
      platform: 'darwin',
      home,
      read: () => {
        read = true
        return PEM
      },
    })

    expect(result).toEqual({ applied: false, reason: 'already-set' })
    expect(env['SSL_CERT_FILE']).toBe('/etc/my-ca.pem')
    expect(read).toBe(false)
  })

  it('SSL_CERT_DIR 也算显式设置', () => {
    const env: NodeJS.ProcessEnv = { SSL_CERT_DIR: '/etc/ssl/certs' }
    expect(applyCaBundleEnv({ env, platform: 'darwin', home: tempHome() }).reason).toBe(
      'already-set',
    )
  })

  it('没有 Hub 目录时不下手（不往 /tmp 写）', () => {
    const env: NodeJS.ProcessEnv = {}
    expect(applyCaBundleEnv({ env, platform: 'darwin', read: () => PEM }).reason).toBe('no-home')
    expect(env['SSL_CERT_FILE']).toBeUndefined()
  })

  it('导出失败就静默跳过', () => {
    const env: NodeJS.ProcessEnv = {}
    expect(
      applyCaBundleEnv({ env, platform: 'darwin', home: tempHome(), read: () => undefined }).reason,
    ).toBe('export-failed')
    expect(env['SSL_CERT_FILE']).toBeUndefined()
  })

  it('非 macOS 直接跳过', () => {
    const env: NodeJS.ProcessEnv = {}
    expect(applyCaBundleEnv({ env, platform: 'linux', home: tempHome() }).reason).toBe('non-darwin')
    expect(env['SSL_CERT_FILE']).toBeUndefined()
  })

  it('缓存新鲜就复用，不再跑 security', () => {
    const home = tempHome()
    const first = applyCaBundleEnv({ env: {}, platform: 'darwin', home, read: () => PEM })
    expect(first.cached).toBe(false)

    let exported = false
    const env: NodeJS.ProcessEnv = {}
    const second = applyCaBundleEnv({
      env,
      platform: 'darwin',
      home,
      read: () => {
        exported = true
        return PEM
      },
    })

    expect(second).toMatchObject({ applied: true, cached: true, certificates: 2 })
    expect(exported).toBe(false)
    expect(env['SSL_CERT_FILE']).toBe(join(home, 'ca-bundle.pem'))
  })

  it('缓存过期会重新导出（新装的 CA 能生效）', () => {
    const home = tempHome()
    applyCaBundleEnv({ env: {}, platform: 'darwin', home, read: () => PEM })

    const env: NodeJS.ProcessEnv = {}
    const result = applyCaBundleEnv({
      env,
      platform: 'darwin',
      home,
      ttlMs: 0,
      read: () => `${PEM}-----BEGIN CERTIFICATE-----\nCCC\n-----END CERTIFICATE-----\n`,
    })

    expect(result.cached).toBe(false)
    expect(result.certificates).toBe(3)
  })

  it('入口日志只在真的导出时打一行', () => {
    const lines: string[] = []
    announceCaBundle({
      env: {},
      platform: 'darwin',
      home: tempHome(),
      read: () => PEM,
      write: (line) => lines.push(line),
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('已使用系统根证书 2 张')

    const quiet: string[] = []
    announceCaBundle({
      env: {},
      platform: 'darwin',
      home: tempHome(),
      read: () => undefined,
      write: (line) => quiet.push(line),
    })
    expect(quiet).toEqual([])
  })
})
