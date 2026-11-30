import { describe, expect, it } from 'vitest'
import { allowedDirsOf, filterPatch, isDeniedPath } from '../../src/runtime/workspace/allowlist'
import type { WorkspaceManifest } from '../../src/runtime/workspace/bundle'

function manifest(paths: readonly string[]): WorkspaceManifest {
  return {
    version: 1,
    baseSha: 'a'.repeat(40),
    platform: 'darwin-arm64',
    createdAt: '2026-12-01T00:00:00.000Z',
    files: paths.map((path) => ({ path, bytes: 1, mode: 0o644 })),
    skipped: [],
  }
}

function section(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '',
  ].join('\n')
}

describe('回传 diff 控噪', () => {
  it('允许目录覆盖已有源码根及其新子目录', () => {
    const dirs = allowedDirsOf(manifest(['src/a.ts', 'src/util/b.ts', 'README.md']))
    expect(dirs.has('src')).toBe(true)
    expect(dirs.has('src/util')).toBe(true)
    expect(dirs.has('.')).toBe(true)
  })

  it('丢弃依赖/构建产物/缓存/快照外目录与未声明的锁文件', () => {
    const patch = [
      section('src/a.ts'),
      section('src/new/d.ts'),
      section('package.json'),
      section('pnpm-lock.yaml'),
      section('node_modules/dep/index.js'),
      section('dist/app.js'),
      section('other/c.ts'),
    ].join('\n')

    const result = filterPatch(patch, {
      allowedDirs: allowedDirsOf(manifest(['package.json', 'src/a.ts'])),
    })
    expect(result.kept).toEqual(['src/a.ts', 'src/new/d.ts', 'package.json'])
    expect(result.dropped).toContain('pnpm-lock.yaml')
    expect(result.dropped).toContain('node_modules/dep/index.js')
    expect(result.dropped).toContain('dist/app.js')
    expect(result.dropped).toContain('other/c.ts')
  })

  it('任务显式涉及依赖时才放行锁文件', () => {
    const patch = section('pnpm-lock.yaml')
    const rules = { allowedDirs: allowedDirsOf(manifest(['package.json', 'pnpm-lock.yaml'])) }
    expect(filterPatch(patch, rules).kept).toEqual([])
    expect(filterPatch(patch, { ...rules, allowLockfiles: true }).kept).toEqual(['pnpm-lock.yaml'])
  })

  it('硬黑名单与路径位置无关（任意层级都拒）', () => {
    expect(isDeniedPath('a/b/node_modules/x.js')).toBe(true)
    expect(isDeniedPath('coverage/report.html')).toBe(true)
    expect(isDeniedPath('src/app.ts')).toBe(false)
    expect(isDeniedPath('src/app.log')).toBe(true)
  })

  it('一个文件都没留下时返回空补丁', () => {
    const result = filterPatch(section('dist/app.js'), {
      allowedDirs: allowedDirsOf(manifest(['src/a.ts'])),
    })
    expect(result.patch).toBe('')
  })
})
