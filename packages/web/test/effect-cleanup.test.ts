import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseSync } from '@swc/core'
import { describe, expect, it } from 'vitest'

/**
 * Solid 2 纪律：`createEffect(compute, effect)` 的清理函数是**返回的**，不是 `onCleanup`。
 *
 * 在 effect 回调里调 `onCleanup` 在 Solid 2 里是空操作（dev 会报 CLEANUP_IN_FORBIDDEN_SCOPE）：
 * 定时器 / 监听器既不在下次运行前清，也不在组件销毁时清——每重跑一次就多一份，
 * 表现为 `GET /api/v1/chat/threads` 这类请求越滚越多（一次真实事故：44 秒 2878 次）。
 *
 * 这条守卫把「effect 回调里出现 onCleanup」判为错误。组件作用域的 onCleanup 仍然合法。
 */

const WEB_SRC = join(process.cwd(), 'packages/web/src')
/** 这些 API 的第二个参数是 effect / 一次性回调，清理只能靠 return。 */
const EFFECT_CALLS = new Set([
  'createEffect',
  'createRenderEffect',
  'createTrackedEffect',
  'onSettled',
])

function walk(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) files.push(...walk(path))
    else if (path.endsWith('.ts') || path.endsWith('.tsx')) files.push(path)
  }
  return files
}

interface Node {
  type?: string
  span?: { start: number }
  [key: string]: unknown
}

const isNode = (value: unknown): value is Node =>
  value !== null && typeof value === 'object' && typeof (value as Node).type === 'string'

/** 深度遍历 AST（`arguments` 里是 `ExprOrSpread`，没有 `type`，也要往下走）。 */
function eachNode(root: unknown, visit: (node: Node) => void): void {
  if (Array.isArray(root)) {
    for (const item of root) eachNode(item, visit)
    return
  }
  if (root === null || typeof root !== 'object') return
  const record = root as Record<string, unknown>
  if (typeof record['type'] === 'string') visit(record as Node)
  for (const [key, value] of Object.entries(record)) {
    if (key === 'span') continue
    eachNode(value, visit)
  }
}

const calleeName = (node: Node): string | undefined => {
  if (node.type !== 'CallExpression') return undefined
  const callee = node['callee']
  if (!isNode(callee) || callee.type !== 'Identifier') return undefined
  /* SWC 的 TS AST 用 `value` 存标识符名（不是 `name`）。 */
  const name = callee['value'] ?? callee['name']
  return typeof name === 'string' ? name : undefined
}

/** 一次性回调里是否出现了 onCleanup(...)。 */
function hasOnCleanup(root: unknown): boolean {
  let found = false
  eachNode(root, (node) => {
    if (calleeName(node) === 'onCleanup') found = true
  })
  return found
}

/** BytePos → 1 基行号（中文注释是多字节，必须按字节数）。 */
function lineAt(bytes: Buffer, position: number): number {
  let line = 1
  for (let index = 0; index < Math.min(position, bytes.length); index += 1) {
    if (bytes[index] === 10) line += 1
  }
  return line
}

/** 扫描一份源码，返回违规描述。 */
function scan(source: string, name = 'file.tsx'): string[] {
  const ast = parseSync(source, {
    syntax: 'typescript',
    tsx: name.endsWith('.tsx'),
    comments: false,
  })
  const bytes = Buffer.from(source)
  const offenders: string[] = []
  eachNode(ast, (node) => {
    const callee = calleeName(node)
    if (callee === undefined || !EFFECT_CALLS.has(callee)) return
    const args = node['arguments']
    if (!Array.isArray(args)) return
    const callback = args[1]
    if (callback === undefined || !hasOnCleanup(callback)) return
    const start = isNode(callback) ? (callback.span?.start ?? 0) : 0
    offenders.push(
      `第 ${lineAt(bytes, node.span?.start ?? start)} 行：${callee} 回调用 onCleanup（应返回清理函数）`,
    )
  })
  return offenders
}

describe('Solid effect 清理函数', () => {
  it('守卫本身能抓到错误写法', () => {
    const bad = `
      createEffect(
        () => active(),
        (on) => {
          if (!on) return
          const timer = setInterval(tick, 1000)
          onCleanup(() => clearInterval(timer))
        },
      )
    `
    expect(scan(bad)).toHaveLength(1)
  })

  it('返回清理函数与组件作用域的 onCleanup 都不算违规', () => {
    const good = `
      createEffect(
        () => active(),
        (on) => {
          if (!on) return
          const timer = setInterval(tick, 1000)
          return () => clearInterval(timer)
        },
      )
      onCleanup(() => cleanup())
      onSettled(() => {
        void load()
        return () => stop()
      })
    `
    expect(scan(good)).toEqual([])
  })

  it('src 下没有在 effect 回调里用 onCleanup 的地方', () => {
    const offenders = walk(WEB_SRC).flatMap((file) =>
      scan(readFileSync(file, 'utf8'), file).map((item) => `${relative(WEB_SRC, file)} ${item}`),
    )
    expect(offenders).toEqual([])
  })
})
