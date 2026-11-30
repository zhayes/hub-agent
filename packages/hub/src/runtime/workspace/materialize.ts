import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { AgentHost } from '../../agent-host/agent-host'
import type { SandboxProvider } from '../../sandbox/types'
import { HubError } from '../../shared/errors'
import { hubDir } from '../../shared/paths'
import { decodeWorkspaceBundle, type WorkspaceManifest } from './bundle'
import { createAgentHostGitRunner, type GitRunner, revParse } from './git'

/**
 * 接收方把快照物化成可执行的工作区（PLAN-CROSS-MACHINE-WORKSPACE §2 第 4–6 步）。
 *
 * 三步，顺序不能换：
 *   1. 解包（先校验体积与路径，**在落盘之前**；非法条目直接失败，不写半棵树）；
 *   2. 写文件到 `<hubDir>/incoming/<taskId>`（每个路径都必须落在根内）；
 *   3. `git init` + `git add -A` + commit，得到 **base commit**。
 *
 * 基线是接收方自己 commit 出来的，所以回传 diff 不需要 A 的 `.git`，
 * 新增文件也天然出现在 `git diff --cached base` 里。
 */

export interface MaterializeInput {
  bundle: Buffer
  /** 必须是 `<hubDir>/incoming/` 下的新目录。 */
  destDir: string
  /** 解压后字节上限（来自入站设置）。 */
  maxBytes: number
  /** 生产路径：提供 provider 后由本模块建 AgentHost + git runner。 */
  provider?: SandboxProvider
  /** 测试注入：给了就不再建 AgentHost（调用方自备已隔离的 runner）。 */
  git?: GitRunner
}

export interface MaterializedWorkspace {
  root: string
  /** A 声明的 HEAD，只用于漂移提示。 */
  senderBaseSha: string
  manifest: WorkspaceManifest
  fileCount: number
  /** 接收方自己 commit 出来的基线。 */
  baseCommit: string
  git: GitRunner
  /** 只有由本模块创建时才有；调用方负责 dispose。 */
  host?: AgentHost
}

export async function materializeWorkspace(
  input: MaterializeInput,
): Promise<MaterializedWorkspace> {
  assertIncomingDir(input.destDir)
  if (existsSync(input.destDir) && readdirSync(input.destDir).length > 0) {
    throw new HubError('WORKSPACE_INVALID', `快照目录不是空的：${input.destDir}`)
  }

  /* 先校验、后落盘：非法条目不能留下半棵树。 */
  const decoded = decodeWorkspaceBundle(input.bundle, { maxBytes: input.maxBytes })
  const root = resolve(input.destDir)
  mkdirSync(root, { recursive: true })

  let host: AgentHost | undefined
  try {
    for (const file of decoded.files) {
      const absolute = resolve(root, ...file.path.split('/'))
      if (!absolute.startsWith(`${root}${sep}`)) {
        throw new HubError('WORKSPACE_INVALID', `工作区条目逃出根目录：${file.path}`)
      }
      mkdirSync(dirname(absolute), { recursive: true })
      writeFileSync(absolute, file.content)
      chmodSync(absolute, file.mode)
    }

    let git: GitRunner
    if (input.git === undefined) {
      host = buildHost(input.provider)
      git = createAgentHostGitRunner(host, { allowedWrite: [root] })
    } else {
      git = input.git
    }

    await mustGit(git, root, ['init', '-q'])
    await mustGit(git, root, ['-c', 'core.autocrlf=false', 'add', '-A'])
    await mustGit(git, root, [
      '-c',
      'user.name=HubAgent',
      '-c',
      'user.email=hubagent@local',
      'commit',
      '-q',
      '--no-gpg-sign',
      '-m',
      'hubagent workspace snapshot',
    ])

    const baseCommit = await revParse(git, root, 'HEAD')
    if (baseCommit === undefined) {
      throw new HubError('WORKSPACE_INVALID', '快照初始化后读不到 base commit')
    }

    return {
      root,
      senderBaseSha: decoded.manifest.baseSha,
      manifest: decoded.manifest,
      fileCount: decoded.files.length,
      baseCommit,
      git,
      ...(host === undefined ? {} : { host }),
    }
  } catch (error) {
    /* 物化失败不能把半棵树留在对端磁盘（I4）。 */
    await host?.dispose().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

function buildHost(provider: SandboxProvider | undefined): AgentHost {
  if (provider === undefined) {
    throw new HubError('SANDBOX_UNAVAILABLE', '物化工作区需要沙箱（fail-closed）')
  }
  return new AgentHost({ provider })
}

export interface CollectDiffInput {
  git: GitRunner
  root: string
  baseCommit: string
  maxBytes: number
}

export interface CollectedDiff {
  patch: string
  /** 相对 base commit 的全部改动文件（未过滤）。 */
  files: string[]
}

/**
 * 产物 diff：相对接收方自己的 base commit，带 `--binary`（二进制也完整）。
 *
 * `--no-renames` 是刻意的：把改名拆成删+增，每个文件一段，回传控噪按段过滤时才不会
 * 出现“改名的另一半被丢掉”的半个补丁。
 */
export async function collectWorkspaceDiff(input: CollectDiffInput): Promise<CollectedDiff> {
  await mustGit(input.git, input.root, ['-c', 'core.autocrlf=false', 'add', '-A'])
  const diff = await input.git.run(
    [
      '-C',
      input.root,
      'diff',
      '--cached',
      '--binary',
      '--no-color',
      '--no-ext-diff',
      '--no-renames',
      input.baseCommit,
    ],
    input.root,
  )
  if (!diff.ok) {
    throw new HubError('WORKSPACE_INVALID', '无法生成工作区 diff', {
      stderr: diff.stderr.slice(0, 1000),
    })
  }
  const bytes = Buffer.byteLength(diff.stdout, 'utf8')
  if (bytes > input.maxBytes) {
    throw new HubError('WORKSPACE_TOO_LARGE', `工作区 diff 超过上限 ${input.maxBytes} 字节`)
  }

  const names = await input.git.run(
    ['-C', input.root, 'diff', '--cached', '--name-only', '-z', input.baseCommit],
    input.root,
  )
  const files = names.ok ? names.stdout.split('\0').filter((name) => name !== '') : []
  return { patch: diff.stdout, files }
}

/**
 * 任务终态销毁快照目录并留证（ADR 0040 §2.3；P1 先对**所有**快照任务执行，
 * 因为含密钥的任务必须在 P2 之前就不留文件树在对端磁盘）。
 */
export function destroyWorkspace(root: string): { destroyedAt: string } | undefined {
  assertIncomingDir(root)
  const resolved = resolve(root)
  if (!existsSync(resolved)) return undefined
  rmSync(resolved, { recursive: true, force: true })
  if (existsSync(resolved)) {
    throw new HubError('WORKSPACE_INVALID', `快照目录销毁后仍存在：${resolved}`)
  }
  return { destroyedAt: new Date().toISOString() }
}

function assertIncomingDir(path: string): void {
  const base = resolve(hubDir(), 'incoming')
  const target = resolve(path)
  if (!target.startsWith(`${base}${sep}`)) {
    throw new HubError('WORKSPACE_INVALID', `快照目录必须位于 ${base} 之下：${target}`)
  }
}

async function mustGit(git: GitRunner, cwd: string, args: readonly string[]): Promise<void> {
  const result = await git.run(['-C', cwd, ...args], cwd)
  if (!result.ok) {
    throw new HubError('WORKSPACE_INVALID', `git ${args[0] ?? ''} 失败`, {
      stderr: result.stderr.slice(0, 1000),
    })
  }
}
