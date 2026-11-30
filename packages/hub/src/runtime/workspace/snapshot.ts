import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HubError } from '../../shared/errors'
import { isDeniedPath } from './allowlist'
import {
  assertSafeRelativePath,
  encodeWorkspaceBundle,
  type WorkspaceEntry,
  type WorkspaceManifest,
} from './bundle'
import { type GitRunner, revParse } from './git'
import { isSecretPath } from './secret-path'

/**
 * 发起方采集工作区快照（PLAN-CROSS-MACHINE-WORKSPACE §2 第 1–2 步）。
 *
 * 采什么：
 *   - tracked 文件（`git ls-files --cached`，内容就是工作区当前内容）；
 *   - 未跟踪但未被 `.gitignore` 排除的文件（`--others --exclude-standard`）。
 * 不采什么：`.git/`、依赖/构建产物/缓存（硬黑名单）、符号链接、子模块。
 *
 * 字节不进数据库：调用方拿到 Bundle 后写 artifact，payload 里只放引用与摘要。
 */

/** 采集的硬上限：防止把一个超大仓库读进内存（接收方还有自己的上限）。 */
export const DEFAULT_COLLECT_MAX_BYTES = 512 * 1024 * 1024

export interface CollectWorkspaceInput {
  git: GitRunner
  worktree: string
  /** 解压后内容的上限；超出即失败，不截断。 */
  maxBytes?: number
  platform?: string
  now?: Date
}

export interface CollectedWorkspace {
  bundle: Buffer
  manifest: WorkspaceManifest
  /** 压缩后字节数（发送时声明给对端做准入判断）。 */
  bytes: number
  sha256: string
  /** 快照里是否含明显的密钥文件（`.env` / `*.pem` / `id_*` 一类）。 */
  secrets: boolean
  /** 命中的密钥文件相对路径（不含内容）。 */
  secretFiles: string[]
}

export async function collectWorkspace(input: CollectWorkspaceInput): Promise<CollectedWorkspace> {
  const baseSha = await revParse(input.git, input.worktree, 'HEAD')
  if (baseSha === undefined) {
    throw new HubError('WORKSPACE_INVALID', '无法读取仓库 HEAD，不能生成工作区快照', {
      worktree: input.worktree,
    })
  }

  const listed = await input.git.run(
    ['-C', input.worktree, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    input.worktree,
  )
  if (!listed.ok) {
    throw new HubError('WORKSPACE_INVALID', '无法列出工作区文件', {
      stderr: listed.stderr.slice(0, 1000),
    })
  }

  const maxBytes = input.maxBytes ?? DEFAULT_COLLECT_MAX_BYTES
  const files: WorkspaceEntry[] = []
  const skipped: string[] = []
  let total = 0

  const paths = listed.stdout
    .split('\0')
    .filter((path) => path !== '')
    .sort()

  for (const path of paths) {
    try {
      assertSafeRelativePath(path)
    } catch {
      skipped.push(path)
      continue
    }
    if (isDeniedPath(path)) {
      skipped.push(path)
      continue
    }
    const absolute = join(input.worktree, ...path.split('/'))
    let stats: ReturnType<typeof lstatSync>
    try {
      stats = lstatSync(absolute)
    } catch {
      /* 列目录与读取之间被删：跳过，不让一次竞态毁掉整次派发。 */
      skipped.push(path)
      continue
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      skipped.push(path)
      continue
    }
    total += stats.size
    if (total > maxBytes) {
      throw new HubError('WORKSPACE_TOO_LARGE', `工作区超过采集上限 ${maxBytes} 字节`, {
        maxBytes,
      })
    }
    const content = readFileSync(absolute)
    files.push({
      path,
      content,
      mode: (stats.mode & 0o111) === 0 ? 0o644 : 0o755,
    })
  }

  const manifest: WorkspaceManifest = {
    version: 1,
    baseSha,
    platform: input.platform ?? `${process.platform}-${process.arch}`,
    createdAt: (input.now ?? new Date()).toISOString(),
    files: files.map((file) => ({
      path: file.path,
      bytes: file.content.length,
      mode: file.mode,
    })),
    skipped,
  }

  const bundle = encodeWorkspaceBundle({
    manifest: {
      version: 1,
      baseSha: manifest.baseSha,
      platform: manifest.platform,
      createdAt: manifest.createdAt,
      skipped: manifest.skipped,
    },
    files,
  })

  const secretFiles = paths.filter(isSecretPath)

  return {
    bundle,
    manifest,
    bytes: bundle.length,
    sha256: createHash('sha256').update(bundle).digest('hex'),
    secrets: secretFiles.length > 0,
    secretFiles,
  }
}
