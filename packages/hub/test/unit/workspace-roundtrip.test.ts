import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { allowedDirsOf, filterPatch } from '../../src/runtime/workspace/allowlist'
import { encodeWorkspaceBundle } from '../../src/runtime/workspace/bundle'
import type { GitRunner } from '../../src/runtime/workspace/git'
import {
  collectWorkspaceDiff,
  destroyWorkspace,
  materializeWorkspace,
} from '../../src/runtime/workspace/materialize'
import { collectWorkspace } from '../../src/runtime/workspace/snapshot'

const cleanup: string[] = []
const originalHome = process.env.HUBAGENT_HOME
let home = ''

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hubagent-ws-'))
  cleanup.push(home)
  process.env.HUBAGENT_HOME = home
})

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
  if (originalHome === undefined) delete process.env.HUBAGENT_HOME
  else process.env.HUBAGENT_HOME = originalHome
})

/** 测试用 git：直接 spawn，不经过沙箱（生产路径必须经 SandboxProvider）。 */
function runner(): GitRunner {
  return {
    async run(args, cwd) {
      const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
      return {
        ok: result.status === 0,
        code: result.status,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      }
    },
  }
}

async function must(git: GitRunner, repo: string, args: readonly string[]): Promise<void> {
  const result = await git.run(['-C', repo, ...args], repo)
  if (!result.ok) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
}

async function initRepo(git: GitRunner, dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  await must(git, dir, ['init', '-q'])
  await must(git, dir, ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'add', '-A'])
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path)
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, content, 'utf8')
}

describe('工作区快照往返（采集 → 物化 → diff）', () => {
  it('采集 tracked + 未跟踪未忽略文件，跳过依赖目录，并识别密钥文件', async () => {
    const git = runner()
    const repo = join(home, 'repo')
    mkdirSync(join(repo, 'src'), { recursive: true })
    write(repo, '.gitignore', 'node_modules/\n')
    write(repo, 'src/a.ts', 'export const a = 1\n')
    write(repo, 'README.md', '# demo\n')
    await initRepo(git, repo)
    await must(git, repo, [
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e',
      'commit',
      '-q',
      '-m',
      'init',
    ])

    write(repo, 'src/b.ts', 'export const b = 2\n')
    write(repo, 'node_modules/dep/index.js', 'noise\n')
    write(repo, 'secret.pem', 'PRIVATE\n')

    const collected = await collectWorkspace({ git, worktree: repo })
    const paths = collected.manifest.files.map((file) => file.path)
    expect(paths).toEqual(
      expect.arrayContaining(['.gitignore', 'README.md', 'src/a.ts', 'src/b.ts', 'secret.pem']),
    )
    expect(paths.some((path) => path.startsWith('node_modules/'))).toBe(false)
    expect(collected.secrets).toBe(true)
    expect(collected.secretFiles).toContain('secret.pem')
    expect(collected.manifest.baseSha).toMatch(/^[0-9a-f]{40}$/)
  })

  it('物化后能生成 diff；过滤掉依赖/构建目录，只回传源码', async () => {
    const git = runner()
    const bundle = encodeWorkspaceBundle({
      manifest: {
        version: 1,
        baseSha: 'b'.repeat(40),
        platform: 'darwin-arm64',
        createdAt: '2026-12-01T00:00:00.000Z',
        skipped: [],
      },
      files: [
        { path: 'src/a.ts', content: Buffer.from('export const a = 1\n'), mode: 0o644 },
        { path: 'run.sh', content: Buffer.from('#!/bin/sh\n'), mode: 0o755 },
      ],
    })

    const materialized = await materializeWorkspace({
      bundle,
      destDir: join(home, 'incoming', 't1'),
      maxBytes: 1024 * 1024,
      git,
    })
    expect(materialized.fileCount).toBe(2)
    expect(materialized.baseCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(statSync(join(materialized.root, 'run.sh')).mode & 0o111).not.toBe(0)
    expect(readFileSync(join(materialized.root, 'src/a.ts'), 'utf8')).toContain('export const a')

    write(materialized.root, 'src/a.ts', 'export const a = 42\n')
    write(materialized.root, 'src/new.ts', 'export const n = 3\n')
    write(materialized.root, 'node_modules/dep/index.js', 'noise\n')
    write(materialized.root, 'dist/app.js', 'built\n')

    const diff = await collectWorkspaceDiff({
      git,
      root: materialized.root,
      baseCommit: materialized.baseCommit,
      maxBytes: 1024 * 1024,
    })
    expect(diff.patch).toContain('src/a.ts')
    expect(diff.patch).toContain('src/new.ts')

    const filtered = filterPatch(diff.patch, { allowedDirs: allowedDirsOf(materialized.manifest) })
    expect(filtered.kept).toEqual(expect.arrayContaining(['src/a.ts', 'src/new.ts']))
    expect(filtered.dropped).toEqual(
      expect.arrayContaining(['node_modules/dep/index.js', 'dist/app.js']),
    )
    expect(filtered.patch).not.toContain('node_modules/')

    destroyWorkspace(materialized.root)
    expect(existsSync(materialized.root)).toBe(false)
  })

  it('非法路径在落盘前就失败，不会写出根目录之外的任何文件', async () => {
    const bundle = encodeWorkspaceBundle({
      manifest: {
        version: 1,
        baseSha: 'c'.repeat(40),
        platform: 'darwin-arm64',
        createdAt: '2026-12-01T00:00:00.000Z',
        skipped: [],
      },
      files: [{ path: '../escape.txt', content: Buffer.from('x'), mode: 0o644 }],
    })
    const destDir = join(home, 'incoming', 'bad')
    await expect(
      materializeWorkspace({ bundle, destDir, maxBytes: 1024, git: runner() }),
    ).rejects.toThrow(/工作区/)
    expect(existsSync(join(home, 'escape.txt'))).toBe(false)
    expect(existsSync(destDir)).toBe(false)
  })

  it('物化中途失败会清掉半棵树（含 git 初始化失败）', async () => {
    const bundle = encodeWorkspaceBundle({
      manifest: {
        version: 1,
        baseSha: 'e'.repeat(40),
        platform: 'darwin-arm64',
        createdAt: '2026-12-01T00:00:00.000Z',
        skipped: [],
      },
      files: [{ path: 'src/a.ts', content: Buffer.from('x'), mode: 0o644 }],
    })
    const failing: GitRunner = {
      async run() {
        return { ok: false, code: 1, stdout: '', stderr: 'boom' }
      },
    }
    const destDir = join(home, 'incoming', 'fail')
    await expect(
      materializeWorkspace({ bundle, destDir, maxBytes: 1024, git: failing }),
    ).rejects.toThrow(/git/)
    expect(existsSync(destDir)).toBe(false)
  })

  it('拒绝把快照物化到 incoming 之外', async () => {
    const bundle = encodeWorkspaceBundle({
      manifest: {
        version: 1,
        baseSha: 'd'.repeat(40),
        platform: 'darwin-arm64',
        createdAt: '2026-12-01T00:00:00.000Z',
        skipped: [],
      },
      files: [],
    })
    await expect(
      materializeWorkspace({
        bundle,
        destDir: join(home, 'elsewhere'),
        maxBytes: 1024,
        git: runner(),
      }),
    ).rejects.toThrow(/incoming/)
  })
})
