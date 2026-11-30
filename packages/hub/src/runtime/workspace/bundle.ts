import { gunzipSync, gzipSync } from 'node:zlib'
import { HubError } from '../../shared/errors'

/**
 * 工作区快照的线格式（PLAN-CROSS-MACHINE-WORKSPACE §3.4）。
 *
 * 为什么不是 tar.gz：两端都是我们，tar 的兼容性没有价值，而**安全解包**的价值很高。
 * 这里用一个自描述的小容器，每条记录都带长度前缀，解析时不存在“猜分隔符”的路径：
 *
 * ```
 * "HUBWS1\n"
 * u32 manifestLen, manifestJson
 * 重复 { u32 pathLen, path, u32 mode, u32 contentLen, content }
 * 结束 { u32 0 }
 * ```
 *
 * 外层 gzip；`manifest` 也是容器的一部分，因此不占 A2A 消息 metadata。
 */

const MAGIC = Buffer.from('HUBWS1\n', 'utf8')
const MAX_FILE_COUNT = 20_000

export interface WorkspaceManifestFile {
  path: string
  bytes: number
  /** 0o644 或 0o755；不保留更多 mode 位。 */
  mode: number
}

export interface WorkspaceManifest {
  version: 1
  /** 发起方创建快照时的 HEAD；接收方只用于漂移提示，不与自己的 commit 匹配。 */
  baseSha: string
  platform: string
  createdAt: string
  files: WorkspaceManifestFile[]
  /** 采集时按策略跳过的路径（黑名单、符号链接、子模块）。 */
  skipped: string[]
}

export interface WorkspaceEntry {
  path: string
  content: Buffer
  mode: number
}

export interface WorkspaceBundle {
  manifest: WorkspaceManifest
  files: WorkspaceEntry[]
}

export interface EncodeInput {
  manifest: Omit<WorkspaceManifest, 'files'>
  files: readonly WorkspaceEntry[]
}

export function encodeWorkspaceBundle(input: EncodeInput): Buffer {
  const sorted = [...input.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const manifest: WorkspaceManifest = {
    ...input.manifest,
    files: sorted.map((file) => ({
      path: file.path,
      bytes: file.content.length,
      mode: file.mode,
    })),
  }
  const manifestJson = Buffer.from(JSON.stringify(manifest), 'utf8')

  const chunks: Buffer[] = [MAGIC, u32(manifestJson.length), manifestJson]
  for (const file of sorted) {
    const path = Buffer.from(file.path, 'utf8')
    chunks.push(u32(path.length), path, u32(file.mode), u32(file.content.length), file.content)
  }
  chunks.push(u32(0))
  return gzipSync(Buffer.concat(chunks))
}

export interface DecodeLimits {
  /** 解压后的字节上限（防压缩炸弹）。 */
  maxBytes: number
  maxFiles?: number
}

export function decodeWorkspaceBundle(input: Buffer, limits: DecodeLimits): WorkspaceBundle {
  const maxFiles = limits.maxFiles ?? MAX_FILE_COUNT
  let raw: Buffer
  try {
    raw = gunzipSync(input, { maxOutputLength: limits.maxBytes })
  } catch (error) {
    throw new HubError('WORKSPACE_INVALID', '工作区快照解压失败（可能损坏或超过上限）', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
  if (raw.length > limits.maxBytes) {
    throw new HubError('WORKSPACE_TOO_LARGE', '工作区快照超过接收方上限')
  }
  if (raw.length < MAGIC.length || !raw.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new HubError('WORKSPACE_INVALID', '工作区快照头不正确')
  }

  let offset = MAGIC.length
  const manifestLen = readU32(raw, offset)
  offset += 4
  const manifest = readManifest(raw, offset, manifestLen)
  offset += manifestLen

  const files: WorkspaceEntry[] = []
  const seen = new Set<string>()
  let total = 0
  for (;;) {
    const pathLen = readU32(raw, offset)
    offset += 4
    if (pathLen === 0) break
    if (files.length >= maxFiles) {
      throw new HubError('WORKSPACE_TOO_LARGE', `工作区文件数超过上限 ${maxFiles}`)
    }
    const path = readBytes(raw, offset, pathLen).toString('utf8')
    offset += pathLen
    assertSafeRelativePath(path)
    if (seen.has(path)) {
      throw new HubError('WORKSPACE_INVALID', `工作区快照包含重复路径：${path}`)
    }
    const mode = readU32(raw, offset)
    offset += 4
    const contentLen = readU32(raw, offset)
    offset += 4
    total += contentLen
    if (total > limits.maxBytes) {
      throw new HubError('WORKSPACE_TOO_LARGE', '工作区快照内容超过上限')
    }
    const content = readBytes(raw, offset, contentLen)
    offset += contentLen
    files.push({ path, content, mode: mode === 0o755 ? 0o755 : 0o644 })
    seen.add(path)
  }
  if (offset !== raw.length) {
    throw new HubError('WORKSPACE_INVALID', '工作区快照尾部有多余字节')
  }
  return { manifest, files }
}

/** 解包前逐条校验；绝对路径、`..`、反斜杠、盘符与空段一律拒绝。 */
export function assertSafeRelativePath(path: string): void {
  if (path === '' || path.length > 1024) {
    throw new HubError('WORKSPACE_INVALID', `工作区路径为空或过长：${path.slice(0, 80)}`)
  }
  if (path.includes('\0') || path.includes('\\')) {
    throw new HubError('WORKSPACE_INVALID', `工作区路径包含非法字符：${path}`)
  }
  if (path.startsWith('/') || /^[a-zA-Z]:/.test(path)) {
    throw new HubError('WORKSPACE_INVALID', `工作区路径不能是绝对路径：${path}`)
  }
  const segments = path.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new HubError('WORKSPACE_INVALID', `工作区路径不能包含 . / .. / 空段：${path}`)
  }
}

function readManifest(buffer: Buffer, offset: number, length: number): WorkspaceManifest {
  const json = readBytes(buffer, offset, length).toString('utf8')
  const parsed: unknown = JSON.parse(json)
  if (typeof parsed !== 'object' || parsed === null) {
    throw new HubError('WORKSPACE_INVALID', '工作区快照缺少 manifest')
  }
  const record = parsed as Record<string, unknown>
  if (record['version'] !== 1) {
    throw new HubError('WORKSPACE_INVALID', `不支持的工作区快照版本：${String(record['version'])}`)
  }
  return {
    version: 1,
    baseSha: typeof record['baseSha'] === 'string' ? record['baseSha'] : '',
    platform: typeof record['platform'] === 'string' ? record['platform'] : '',
    createdAt: typeof record['createdAt'] === 'string' ? record['createdAt'] : '',
    files: Array.isArray(record['files'])
      ? record['files'].flatMap((item): WorkspaceManifestFile[] => {
          if (typeof item !== 'object' || item === null) return []
          const file = item as Record<string, unknown>
          if (typeof file['path'] !== 'string') return []
          return [
            {
              path: file['path'],
              bytes: typeof file['bytes'] === 'number' ? file['bytes'] : 0,
              mode: file['mode'] === 0o755 ? 0o755 : 0o644,
            },
          ]
        })
      : [],
    skipped: Array.isArray(record['skipped'])
      ? record['skipped'].filter((item): item is string => typeof item === 'string')
      : [],
  }
}

function u32(value: number): Buffer {
  const buffer = Buffer.allocUnsafe(4)
  buffer.writeUInt32BE(value)
  return buffer
}

function readU32(buffer: Buffer, offset: number): number {
  if (offset + 4 > buffer.length) {
    throw new HubError('WORKSPACE_INVALID', '工作区快照被截断')
  }
  return buffer.readUInt32BE(offset)
}

function readBytes(buffer: Buffer, offset: number, length: number): Buffer {
  if (offset + length > buffer.length) {
    throw new HubError('WORKSPACE_INVALID', '工作区快照被截断')
  }
  return buffer.subarray(offset, offset + length)
}
