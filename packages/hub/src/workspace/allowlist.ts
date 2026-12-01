import type { WorkspaceManifest } from './bundle'

/**
 * 回传 diff 的控噪（ADR 0040 §2.6，PLAN-CROSS-MACHINE-WORKSPACE §4 闸 5）。
 *
 * 远端跑的是**完整工具链**，所以它一定会产生环境噪声：装依赖、构建产物、
 * codemod 动整仓、格式化器改几千个文件。这些不能原样回到发起方。
 *
 * 两道规则叠加：
 *   1. 硬黑名单：依赖目录、构建产物、缓存、数据库/日志文件——**永远**不回传；
 *   2. 路径前缀白名单：只有快照里已有目录（含其子目录）下的改动才回传。
 *
 * 越界改动不是“静默丢掉”，而是记进 `dropped`，由调用方写进任务证据。
 */

/** 目录名命中即拒绝（任意层级）。 */
const DENY_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'target',
  'out',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  'coverage',
  '.nyc_output',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.gradle',
  '.idea',
  '.vscode',
])

const DENY_BASENAMES: ReadonlySet<string> = new Set(['.DS_Store'])

const DENY_EXTENSIONS: readonly string[] = ['.log', '.sqlite', '.sqlite3', '.db']

/** 锁文件属于“合法但需要解释”的改动：只有任务显式涉及依赖时才回传。 */
const LOCKFILES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'npm-shrinkwrap.json',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
])

export interface DiffFilterRules {
  /** 允许的目录集合；路径的任一祖先命中即放行（`'.'` 表示仓库根）。 */
  allowedDirs: ReadonlySet<string>
  /** 任务显式涉及依赖时才为 true。 */
  allowLockfiles?: boolean
}

export interface PatchFilterResult {
  patch: string
  kept: string[]
  dropped: string[]
}

interface PatchSection {
  path?: string
  lines: string[]
}

/**
 * 按 `diff --git` 边界切分补丁并逐文件过滤。
 *
 * git 的每个文件 diff 段是自包含的（含 `diff --git` / `index` / `---` / `+++` / hunks，
 * 二进制补丁也是），所以按边界整段丢弃不会破坏剩余补丁。
 */
export function filterPatch(patch: string, rules: DiffFilterRules): PatchFilterResult {
  if (patch.trim() === '') return { patch: '', kept: [], dropped: [] }

  const sections = splitSections(patch)
  const kept: string[] = []
  const dropped: string[] = []
  const keptSections: string[] = []

  for (const section of sections) {
    if (section.path === undefined) {
      /* 前导内容（不该出现）：保留，避免悄悄丢掉未知格式。 */
      keptSections.push(section.lines.join('\n'))
      continue
    }
    if (isAllowed(section.path, rules)) {
      kept.push(section.path)
      keptSections.push(section.lines.join('\n'))
    } else {
      dropped.push(section.path)
    }
  }

  /* 一个文件都没留下：返回空补丁，而不是一段没有内容的头部。 */
  if (kept.length === 0) return { patch: '', kept, dropped }
  return { patch: keptSections.join('\n'), kept, dropped }
}

/**
 * 从快照文件列表派生允许目录：
 * 每个文件的所有祖先目录都进白名单，因此“已有源码根下的新文件/新子目录”也能回传。
 */
export function allowedDirsOf(manifest: WorkspaceManifest): Set<string> {
  const dirs = new Set<string>()
  for (const file of manifest.files) {
    let cursor = dirnameOf(file.path)
    if (cursor === '.') {
      /* 只有快照里本来就有根目录文件时，根目录才算已存在的源码根。 */
      dirs.add('.')
      continue
    }
    while (cursor !== '.' && cursor !== '') {
      dirs.add(cursor)
      const index = cursor.lastIndexOf('/')
      cursor = index === -1 ? '.' : cursor.slice(0, index)
    }
  }
  return dirs
}

function isAllowed(path: string, rules: DiffFilterRules): boolean {
  if (isDeniedPath(path)) return false
  const basename = path.slice(path.lastIndexOf('/') + 1)
  if (LOCKFILES.has(basename) && rules.allowLockfiles !== true) return false

  const dir = dirnameOf(path)
  /* 根目录文件（无 `/`）：只在快照本来就有根目录文件时放行。 */
  if (dir === '.') return rules.allowedDirs.has('.')

  /* 已有目录下可以新建文件/子目录；'.' 不代表任何具体目录，不在此处放行。 */
  let cursor = dir
  while (cursor !== '.' && cursor !== '') {
    if (rules.allowedDirs.has(cursor)) return true
    const index = cursor.lastIndexOf('/')
    cursor = index === -1 ? '.' : cursor.slice(0, index)
  }
  return false
}

/** 采集与回传共用同一套硬黑名单：快照里不会有依赖/构建产物，回传也不会带回来。 */
export function isDeniedPath(path: string): boolean {
  const segments = path.split('/')
  if (segments.some((segment) => DENY_DIR_SEGMENTS.has(segment))) return true
  const basename = segments[segments.length - 1] ?? ''
  if (DENY_BASENAMES.has(basename)) return true
  return DENY_EXTENSIONS.some((extension) => basename.endsWith(extension))
}

function dirnameOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? '.' : path.slice(0, index)
}

function splitSections(patch: string): PatchSection[] {
  const sections: PatchSection[] = []
  let current: PatchSection = { lines: [] }
  for (const line of patch.split('\n')) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (match !== null) {
      if (current.lines.length > 0) sections.push(current)
      current = { ...(match[2] === undefined ? {} : { path: match[2] }), lines: [line] }
    } else {
      current.lines.push(line)
    }
  }
  if (current.lines.length > 0) sections.push(current)
  return sections
}
