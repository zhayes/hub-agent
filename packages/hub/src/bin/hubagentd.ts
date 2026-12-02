#!/usr/bin/env node
import { announceCaBundle } from '../agent/host/ca-bundle'
import { announceSystemProxy } from '../agent/host/system-proxy'
import { startHub } from '../interfaces/http/server'
import { hubDir } from '../shared/paths'

/**
 * 兼容入口：`hubagentd` 等价于 `ha web`。
 *
 *   hubagentd           前台常驻（Ctrl-C / SIGTERM 退出并释放锁）
 *   hubagentd --check   起服务后立即释放，用于自检
 */
const args = new Set(process.argv.slice(2))
const checkOnly = args.has('--check')
const version = process.env['HUBAGENT_VERSION'] ?? '0.0.0-m0'

/* daemon 才是常驻起 Agent 的进程：入口处准备好子进程的外部环境，全部继承。 */
announceSystemProxy()
announceCaBundle({ home: hubDir() })

async function main(): Promise<void> {
  const handle = await startHub({ version })

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      pid: process.pid,
      hubDir: handle.home,
      lock: handle.lockPath,
      port: handle.port,
      url: handle.url,
      tokenPath: handle.tokenPath,
      webBuilt: handle.webBuilt,
      webDist: handle.webDist,
      webBuiltAt: handle.webBuiltAt,
      recovery: handle.recovery,
    })}\n`,
  )

  if (checkOnly) {
    await handle.close()
    return
  }

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      resolve()
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })

  await handle.close()
  process.stdout.write(`${JSON.stringify({ ok: true, stopped: true })}\n`)
}

main().catch((error: unknown) => {
  const payload =
    typeof error === 'object' && error !== null && 'code' in error
      ? ((error as { toJSON?: () => unknown }).toJSON?.() ?? { message: String(error) })
      : { message: String(error) }
  process.stderr.write(`${JSON.stringify(payload)}\n`)
  process.exitCode = 1
})
