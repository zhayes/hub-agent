import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createRemoteRegistry,
  endpointOf,
  patchRemote,
  removeRemote,
  saveInboundSettingsChecked,
  validateInboundSettings,
} from '../../src/runtime/a2a-connections'
import { encryptSecret } from '../../src/shared/secret-box'
import { type Db, openDatabase } from '../../src/storage/db'
import { migrate } from '../../src/storage/migrate'
import { getInboundSettings, getRemote, listRemotes } from '../../src/storage/queries/a2a-remotes'
import { deleteRemote, insertRemote } from '../../src/storage/write/a2a-remotes'

const dbs: Db[] = []
const dirs: string[] = []

afterEach(() => {
  while (dbs.length > 0) dbs.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function workspace(): { db: Db; keyPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'hubagent-remotes-'))
  dirs.push(dir)
  const db = openDatabase(':memory:')
  migrate(db)
  dbs.push(db)
  return { db, keyPath: join(dir, 'a2a-secret.key') }
}

function seedRemote(
  db: Db,
  keyPath: string,
  overrides: {
    id?: string
    enabled?: boolean
    source?: 'ui' | 'config'
    trustMode?: 'system' | 'pinned'
  } = {},
): string {
  const id = overrides.id ?? 'peer-b'
  insertRemote(db, {
    id,
    displayName: 'Studio Mac',
    url: 'https://192.168.1.20:7789',
    tokenCipher: encryptSecret('token-b', id, { keyPath }),
    trustMode: overrides.trustMode ?? 'pinned',
    ...(overrides.trustMode === 'system'
      ? {}
      : { trustPem: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----' }),
    certFingerprint: 'aabbcc',
    source: overrides.source ?? 'ui',
  })
  if (overrides.enabled === false) {
    db.prepare('UPDATE a2a_remotes SET enabled = 0 WHERE id = ?').run(id)
  }
  return id
}

describe('出站对端注册表', () => {
  it('解密令牌并给出固定证书；列表不回显令牌', () => {
    const { db, keyPath } = workspace()
    seedRemote(db, keyPath)
    const registry = createRemoteRegistry({ db, keyPath })

    const peers = registry.peers()
    expect(peers).toEqual([{ id: 'peer-b', displayName: 'Studio Mac' }])

    const endpoint = registry.resolvePeer('peer-b')
    expect(endpoint?.url).toBe('https://192.168.1.20:7789')
    expect(endpoint?.token).toBe('token-b')
    expect(endpoint?.pinned?.fingerprint).toBe('aabbcc')

    /* 列表类型里根本没有 token 字段。 */
    expect(JSON.stringify(registry.list())).not.toContain('token-b')
  })

  it('停用的对端不进入 Brain 快照，也不能解析', () => {
    const { db, keyPath } = workspace()
    seedRemote(db, keyPath, { enabled: false })
    const registry = createRemoteRegistry({ db, keyPath })
    expect(registry.peers()).toEqual([])
    expect(registry.resolvePeer('peer-b')).toBeUndefined()
    expect(registry.list()[0]?.status).toBe('disabled')
  })

  it('key 丢失的对端视为不可用，而不是退化成无令牌请求', () => {
    const { db, keyPath } = workspace()
    seedRemote(db, keyPath)
    rmSync(keyPath)
    const registry = createRemoteRegistry({ db, keyPath })
    expect(registry.peers()).toEqual([])
  })

  it('系统信任模式不带固定证书', () => {
    const { db, keyPath } = workspace()
    const id = seedRemote(db, keyPath, { trustMode: 'system' })
    const row = getRemote(db, id)
    expect(row === undefined ? undefined : endpointOf(row, keyPath)?.pinned).toBeUndefined()
  })
})

describe('对端写操作', () => {
  it('改名与启停；配置来源的行不可改删', () => {
    const { db, keyPath } = workspace()
    seedRemote(db, keyPath)
    const renamed = patchRemote(db, 'peer-b', { displayName: 'Office iMac', enabled: false })
    expect(renamed.displayName).toBe('Office iMac')
    expect(renamed.enabled).toBe(false)

    seedRemote(db, keyPath, { id: 'from-config', source: 'config' })
    expect(() => patchRemote(db, 'from-config', { displayName: 'x' })).toThrow(/配置文件/)
    expect(() => removeRemote(db, 'from-config')).toThrow(/配置文件/)

    removeRemote(db, 'peer-b')
    expect(listRemotes(db).some((row) => row.id === 'peer-b')).toBe(false)
    deleteRemote(db, 'nothing')
  })
})

describe('接收设置校验', () => {
  it('仓库必须是绝对路径且是 git 仓库', () => {
    const { db } = workspace()
    expect(() => validateInboundSettings(db, { repoRoot: 'relative/path' })).toThrow(/绝对路径/)

    const plain = mkdtempSync(join(tmpdir(), 'hubagent-plain-'))
    dirs.push(plain)
    expect(() => validateInboundSettings(db, { repoRoot: plain })).toThrow(/不是 git 仓库/)

    execFileSync('git', ['init', '-q'], { cwd: plain })
    writeFileSync(join(plain, 'README.md'), '# repo\n')
    const valid = validateInboundSettings(db, { repoRoot: plain, commands: [' pnpm test ', ''] })
    expect(valid.repoRoot).toBe(plain)
    expect(valid.commands).toEqual(['pnpm test'])
  })

  it('指定不存在的 Agent 直接报错', () => {
    const { db } = workspace()
    expect(() => validateInboundSettings(db, { agentName: 'ghost' })).toThrow(/没有名为 ghost/)
  })

  it('准入策略：默认值补齐、域名只在白名单模式保留、部分更新不重置其他字段', () => {
    const { db } = workspace()
    saveInboundSettingsChecked(db, { commands: [] })
    const defaults = getInboundSettings(db)
    expect(defaults?.workspaceMode).toBe('repo')
    expect(defaults?.networkMode).toBe('deny')
    expect(defaults?.secretsMode).toBe('deny')
    expect(defaults?.maxWorkspaceBytes).toBe(64 * 1024 * 1024)

    saveInboundSettingsChecked(db, {
      commands: [],
      workspaceMode: 'snapshot',
      networkMode: 'allowlist',
      allowedDomains: [' Registry.NPMJS.org ', 'registry.npmjs.org', ''],
      secretsMode: 'allow',
      maxWorkspaceBytes: 1048576,
    })
    expect(getInboundSettings(db)?.allowedDomains).toEqual(['registry.npmjs.org'])

    saveInboundSettingsChecked(db, { commands: [], networkMode: 'deny' })
    const after = getInboundSettings(db)
    expect(after?.allowedDomains).toEqual([])
    expect(after?.workspaceMode).toBe('snapshot')
    expect(after?.secretsMode).toBe('allow')
    expect(after?.maxWorkspaceBytes).toBe(1048576)
  })

  it('工作区上限必须为正整数', () => {
    const { db } = workspace()
    expect(() => validateInboundSettings(db, { maxWorkspaceBytes: 0 })).toThrow(/正整数/)
    expect(() => validateInboundSettings(db, { maxWorkspaceBytes: 1.5 })).toThrow(/正整数/)
  })
})
