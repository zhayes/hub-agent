import { describe, expect, it } from 'vitest'
import {
  decodeWorkspaceBundle,
  encodeWorkspaceBundle,
  type WorkspaceEntry,
} from '../../src/runtime/workspace/bundle'

const manifest = {
  version: 1 as const,
  baseSha: 'a'.repeat(40),
  platform: 'darwin-arm64',
  createdAt: '2026-12-01T00:00:00.000Z',
  skipped: ['node_modules/'],
}

function entry(path: string, content: string, mode = 0o644): WorkspaceEntry {
  return { path, content: Buffer.from(content, 'utf8'), mode }
}

describe('工作区快照容器', () => {
  it('编码/解码保留路径、内容（含二进制）与可执行位', () => {
    const bundle = encodeWorkspaceBundle({
      manifest,
      files: [entry('src/a.ts', 'export const a = 1\n'), entry('run.sh', '#!/bin/sh\n', 0o755)],
    })
    const decoded = decodeWorkspaceBundle(bundle, { maxBytes: 1024 * 1024 })
    expect(decoded.manifest.baseSha).toBe(manifest.baseSha)
    expect(decoded.manifest.platform).toBe(manifest.platform)
    expect(decoded.manifest.skipped).toEqual(manifest.skipped)
    expect(decoded.files.map((file) => file.path)).toEqual(['run.sh', 'src/a.ts'])
    expect(decoded.files[1]?.content.toString('utf8')).toBe('export const a = 1\n')
  })

  it('二进制内容逐字节保留', () => {
    const bytes = Buffer.from([0, 1, 2, 255, 254, 0, 10])
    const bundle = encodeWorkspaceBundle({
      manifest,
      files: [{ path: 'img.bin', content: bytes, mode: 0o644 }],
    })
    const decoded = decodeWorkspaceBundle(bundle, { maxBytes: 1024 })
    expect(decoded.files[0]?.content.equals(bytes)).toBe(true)
  })

  it.each(['../escape', '/abs/path', 'C:/win', 'a\\b', 'a//b', './x', 'a/./b'])(
    '拒绝不安全路径：%s',
    (path) => {
      const bundle = encodeWorkspaceBundle({ manifest, files: [entry(path, 'x')] })
      expect(() => decodeWorkspaceBundle(bundle, { maxBytes: 1024 })).toThrow(/工作区/)
    },
  )

  it('拒绝重复路径', () => {
    const bundle = encodeWorkspaceBundle({
      manifest,
      files: [entry('a.ts', '1'), entry('a.ts', '2')],
    })
    expect(() => decodeWorkspaceBundle(bundle, { maxBytes: 1024 })).toThrow(/重复路径/)
  })

  it('被截断或不是本格式时报错，而不是返回半个结果', () => {
    const bundle = encodeWorkspaceBundle({ manifest, files: [entry('a.ts', 'hello')] })
    expect(() =>
      decodeWorkspaceBundle(bundle.subarray(0, bundle.length - 4), { maxBytes: 1024 }),
    ).toThrow(/工作区/)
    expect(() => decodeWorkspaceBundle(Buffer.from('not a bundle'), { maxBytes: 1024 })).toThrow(
      /工作区/,
    )
  })

  it('解压后超过上限即失败', () => {
    const big = 'x'.repeat(4096)
    const bundle = encodeWorkspaceBundle({ manifest, files: [entry('a.txt', big)] })
    expect(() => decodeWorkspaceBundle(bundle, { maxBytes: 1024 })).toThrow(/工作区/)
  })
})
