import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Command } from 'commander'
import { adoptAgent, loginAgent, verifyAgent } from '../../agent/adopt'
import { scanAgents } from '../../agent/discovery/scan'
import { probeAgent } from '../../agent/probe'
import { addAgent, findAgentByName, listAgents, removeAgent } from '../../agent/registry'
import { addJobBudget, createJob, getJob, listJobs, updateJob } from '../../jobs/store'
import type { JobRecord, JobStatus } from '../../jobs/types'
import { sandboxExecUsable } from '../../sandbox/probe'
import { createSrtProvider } from '../../sandbox/srt-driver'
import { seedAgents } from '../../seed/agents'
import { HubError } from '../../shared/errors'
import { dbPath, hubDir, lockPath } from '../../shared/paths'
import { openDatabase } from '../../storage/db'
import { migrate } from '../../storage/migrate'
import { createChatThread } from '../../storage/queries/chat'
import { ensureProject } from '../../workspace/project'
import { startHub } from '../http/server'
import { runDoctor } from './doctor'
import { CLI_EXIT, exitCodeFor } from './exit-codes'
import { formatReport, runMaintenance } from './maintenance'

/**
 * CLI 只做「解析参数 + 输出」，业务判断留在各层。
 *
 * runs-first 之后命令面收敛为：起服务（web）、建库（init）、自检（doctor /
 * maintenance）、本地 agent 管理（agent *）。任务编排全部走会话与 Pi 工具。
 */
export function createCli(version: string): Command {
  const program = new Command()
  program.name('ha').description('HubAgent — 本地优先的多 Agent 编排系统').version(version)

  program
    .command('doctor')
    .description('检查本机是否具备运行条件（Node / 目录 / 配置 / 沙箱 / 锁 / git）')
    .option('--json', '输出机器可读 JSON')
    .action(async (options: { json?: boolean }) => {
      const report = await runDoctor(version)
      if (options.json === true) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      } else {
        for (const check of report.checks) {
          process.stdout.write(`${check.ok ? '✓' : '✗'} ${check.name.padEnd(8)} ${check.detail}\n`)
        }
        process.stdout.write(report.ok ? '\n就绪。\n' : `\n阻塞：${report.blocking.join(', ')}\n`)
      }
      process.exitCode = report.ok ? 0 : CLI_EXIT.RUNTIME
    })

  program
    .command('web')
    .description('启动 daemon 并托管 Web 控制台，打印访问地址（Ctrl-C 停止）')
    .option('--port <port>', '监听端口；被占用时自动向后尝试', (value) =>
      Number.parseInt(value, 10),
    )
    .option('--check', '起服务后立即释放，用于自检')
    .option('--json', '输出机器可读 JSON')
    .action(async (options: { port?: number; json?: boolean; check?: boolean }) => {
      let handle: Awaited<ReturnType<typeof startHub>> | undefined
      try {
        handle = await startHub({
          version,
          ...(Number.isFinite(options.port) ? { port: options.port } : {}),
        })
        const payload = {
          ok: true,
          url: handle.url,
          port: handle.port,
          home: handle.home,
          tokenPath: handle.tokenPath,
          webBuilt: handle.webBuilt,
          webDist: handle.webDist,
          webBuiltAt: handle.webBuiltAt,
          recovery: handle.recovery,
        }
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify(payload)}\n`)
        } else {
          process.stdout.write('✓ HubAgent 已启动\n')
          process.stdout.write(`  控制台   ${handle.url}\n`)
          if (!handle.webBuilt) {
            process.stdout.write(`  前端资源 ${handle.webDist}（未构建：先跑 pnpm build:web）\n`)
          }
          process.stdout.write(`  运行目录 ${handle.home}\n`)
          const sandbox = sandboxExecUsable()
          if (!sandbox.ok) {
            process.stdout.write(
              `  ⚠ 沙箱不可用：${sandbox.detail ?? 'sandbox-exec 被拒绝'}；Agent 无法启动。请从系统终端运行。\n`,
            )
          }
          if (options.check !== true) process.stdout.write('  Ctrl-C 停止\n')
        }

        if (options.check === true) {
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
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ ok: true, stopped: true })}\n`)
        } else {
          process.stdout.write('✓ 已停止\n')
        }
      } catch (error) {
        await handle?.close().catch(() => undefined)
        writeCliError(error, options.json === true)
      }
    })

  program
    .command('init')
    .description('初始化 HUBAGENT_HOME 与数据库，并种入本机默认 agent（幂等）')
    .option('--json', '输出机器可读 JSON')
    .action((options: { json?: boolean }) => {
      try {
        const dir = hubDir()
        mkdirSync(dir, { recursive: true })
        const db = openDatabase(dbPath(dir))
        try {
          migrate(db)
          const seeded = seedAgents(db)
          const payload = { ok: true, hubDir: dir, dbPath: dbPath(dir), seeded }
          process.stdout.write(
            options.json === true
              ? `${JSON.stringify(payload, null, 2)}\n`
              : `✓ 初始化 ${dir}（种入 ${seeded.inserted}/${seeded.total} 个 agent）\n`,
          )
        } finally {
          db.close()
        }
      } catch (error) {
        writeCliError(error, options.json === true)
      }
    })

  program
    .command('config')
    .description('显示当前配置与路径')
    .option('--json', '输出机器可读 JSON')
    .action((options: { json?: boolean }) => {
      const dir = hubDir()
      const payload = {
        version,
        hubDir: dir,
        dbPath: dbPath(dir),
        lockPath: lockPath(dir),
        brainMode: process.env['HUBAGENT_BRAIN_MODE'] ?? 'pi',
        piAgentDir: process.env['HUBAGENT_PI_AGENT_DIR'] ?? '(pi default)',
      }
      if (options.json === true) {
        process.stdout.write(`${JSON.stringify({ ok: true, ...payload }, null, 2)}\n`)
      } else {
        for (const [key, value] of Object.entries(payload)) {
          process.stdout.write(`${key}: ${value}\n`)
        }
      }
    })

  program
    .command('logs')
    .description('列出 transcript / artifact 目录与文件数')
    .option('--json', '输出机器可读 JSON')
    .action((options: { json?: boolean }) => {
      const dir = hubDir()
      const payload = {
        transcripts: directoryStats(join(dir, 'transcripts')),
        artifacts: directoryStats(join(dir, 'artifacts')),
        worktrees: directoryStats(join(dir, 'worktrees')),
      }
      if (options.json === true) {
        process.stdout.write(`${JSON.stringify({ ok: true, ...payload }, null, 2)}\n`)
      } else {
        for (const [name, stats] of Object.entries(payload)) {
          process.stdout.write(`${name}: ${stats.files} files, ${stats.bytes} bytes\n`)
        }
      }
    })

  program
    .command('maintenance')
    .description('建全表并做数据库完整性自检（与 daemon 互斥）')
    .option('--json', '输出机器可读 JSON')
    .action(async (options: { json?: boolean }) => {
      try {
        const report = await runMaintenance()
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
        } else {
          process.stdout.write(formatReport(report))
        }
        process.exitCode = report.ok ? 0 : CLI_EXIT.RUNTIME
      } catch (error) {
        writeCliError(error, options.json === true)
      }
    })

  program
    .command('clean')
    .description('删除 N 天前的 transcript / artifact 文件（默认只打印计划）')
    .option('--days <days>', '保留最近多少天', (value) => Number.parseInt(value, 10), 14)
    .option('--force', '真正删除（默认 dry-run）')
    .option('--json', '输出机器可读 JSON')
    .action((options: { days?: number; force?: boolean; json?: boolean }) => {
      const dir = hubDir()
      const days = Number.isFinite(options.days) ? (options.days as number) : 14
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
      const candidates = [
        ...listOldFiles(join(dir, 'transcripts'), cutoff),
        ...listOldFiles(join(dir, 'artifacts'), cutoff),
      ]
      const removed: string[] = options.force === true ? [] : candidates
      if (options.force === true) {
        for (const file of candidates) {
          rmSync(file, { force: true })
          removed.push(file)
        }
      }
      const payload = { ok: true, dryRun: options.force !== true, days, files: removed }
      process.stdout.write(
        options.json === true
          ? `${JSON.stringify(payload, null, 2)}\n`
          : `${payload.dryRun ? '将删除' : '已删除'} ${removed.length} 个文件（>${days} 天）\n`,
      )
    })

  /* ---------- agent ---------- */

  const agent = program.command('agent').description('管理本地 coding agent')

  agent
    .command('add <name> <command>')
    .description('注册/更新一个 agent（命令里可用空格，建议加引号）')
    .option('--allowed-write <path...>', 'Agent 自己的状态目录（可重复）')
    .option('--network-mode <mode>', 'agent-managed | allowlist | deny')
    .option('--allow-domain <domain...>', 'allowlist 模式下的域名（可重复）')
    .option('--json', '输出机器可读 JSON')
    .action(
      (
        name: string,
        command: string,
        options: {
          allowedWrite?: string[]
          networkMode?: string
          allowDomain?: string[]
          json?: boolean
        },
      ) => {
        try {
          const db = openDatabase(dbPath(hubDir()))
          try {
            const record = addAgent(db, {
              name,
              command,
              ...(options.allowedWrite === undefined ? {} : { allowedWrite: options.allowedWrite }),
              ...(options.networkMode === undefined
                ? {}
                : { networkMode: options.networkMode as never }),
              ...(options.allowDomain === undefined ? {} : { allowedDomains: options.allowDomain }),
            })
            const payload = { ok: true, agent: record }
            process.stdout.write(
              options.json === true
                ? `${JSON.stringify(payload, null, 2)}\n`
                : `✓ 已注册 ${record.name}\n`,
            )
          } finally {
            db.close()
          }
        } catch (error) {
          writeCliError(error, options.json === true)
        }
      },
    )

  agent
    .command('list')
    .description('列出已注册的 agent')
    .option('--json', '输出机器可读 JSON')
    .action((options: { json?: boolean }) => {
      const db = openDatabase(dbPath(hubDir()))
      try {
        const agents = listAgents(db)
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ ok: true, agents }, null, 2)}\n`)
        } else {
          for (const item of agents) {
            process.stdout.write(
              `${item.name.padEnd(12)} ${item.status.padEnd(10)} ${item.command}\n`,
            )
          }
        }
      } finally {
        db.close()
      }
    })

  agent
    .command('scan')
    .description('扫描本机可接入的 agent（只读文件系统，不启动进程）')
    .option('--json', '输出机器可读 JSON')
    .action((options: { json?: boolean }) => {
      try {
        const db = openDatabase(dbPath(hubDir()))
        try {
          const scan = scanAgents(db)
          if (options.json === true) {
            process.stdout.write(`${JSON.stringify({ ok: true, ...scan }, null, 2)}\n`)
          } else {
            for (const entry of scan.agents) {
              const flag = entry.variants.some((variant) => variant.adoptable) ? '✓' : '·'
              process.stdout.write(`${flag} ${entry.name.padEnd(12)} ${entry.label}\n`)
            }
          }
        } finally {
          db.close()
        }
      } catch (error) {
        writeCliError(error, options.json === true)
      }
    })

  agent
    .command('adopt <catalogId>')
    .description('按内置目录接入一个 agent 并验证连接')
    .option('--variant <variantId>', '指定变体')
    .option('--json', '输出机器可读 JSON')
    .action(async (catalogId: string, options: { variant?: string; json?: boolean }) => {
      try {
        const dir = hubDir()
        const db = openDatabase(dbPath(dir))
        try {
          const provider = createSrtProvider()
          try {
            const result = await adoptAgent({
              db,
              provider,
              home: dir,
              catalogId,
              ...(options.variant === undefined ? {} : { variantId: options.variant }),
            })
            const payload = { ok: result.probe.ok, agent: result.agent, probe: result.probe }
            process.stdout.write(
              options.json === true
                ? `${JSON.stringify(payload, null, 2)}\n`
                : `${result.probe.ok ? '✓' : '✗'} ${result.agent.name}（${result.probe.status}）\n`,
            )
          } finally {
            await provider.dispose().catch(() => undefined)
          }
        } finally {
          db.close()
        }
      } catch (error) {
        writeCliError(error, options.json === true)
      }
    })

  agent
    .command('verify <name>')
    .description('验证连接（initialize + session/new，不发 prompt）')
    .option('--json', '输出机器可读 JSON')
    .action(async (name: string, options: { json?: boolean }) => {
      try {
        const dir = hubDir()
        const db = openDatabase(dbPath(dir))
        try {
          const provider = createSrtProvider()
          try {
            const result = await verifyAgent({ db, provider, home: dir, name })
            const payload = { ok: result.probe.ok, agent: result.agent, probe: result.probe }
            process.stdout.write(
              options.json === true
                ? `${JSON.stringify(payload, null, 2)}\n`
                : `${result.probe.ok ? '✓' : '✗'} ${result.agent.name}（${result.probe.status}）\n`,
            )
          } finally {
            await provider.dispose().catch(() => undefined)
          }
        } finally {
          db.close()
        }
      } catch (error) {
        writeCliError(error, options.json === true)
      }
    })

  agent
    .command('probe <name>')
    .description('探测 agent 并落库模型选项（可选 --switch 验证路由）')
    .option('--switch <provider/model>', '建会话后顺手切一次模型')
    .option('--json', '输出机器可读 JSON')
    .action(async (name: string, options: { switch?: string; json?: boolean }) => {
      try {
        const dir = hubDir()
        const db = openDatabase(dbPath(dir))
        try {
          const record = findAgentByName(db, name)
          if (record === undefined) {
            throw new HubError('NO_AGENT_AVAILABLE', `没有名为 ${name} 的 Agent`, { name })
          }
          const provider = createSrtProvider()
          try {
            const switchTo = parseSwitch(options.switch)
            const probe = await probeAgent({
              provider,
              agent: record,
              home: dir,
              ...(switchTo === undefined ? {} : { switchTo }),
            })
            const payload = { ok: probe.ok, status: probe.status, probe }
            process.stdout.write(
              options.json === true
                ? `${JSON.stringify(payload, null, 2)}\n`
                : `${probe.ok ? '✓' : '✗'} ${name}（${probe.status}，${probe.durationMs}ms）\n`,
            )
          } finally {
            await provider.dispose().catch(() => undefined)
          }
        } finally {
          db.close()
        }
      } catch (error) {
        writeCliError(error, options.json === true)
      }
    })

  agent
    .command('login <name> <methodId>')
    .description('触发一次登录流程（浏览器/设备码，不支持交互式终端）')
    .option('--json', '输出机器可读 JSON')
    .action(async (name: string, methodId: string, options: { json?: boolean }) => {
      try {
        const dir = hubDir()
        const db = openDatabase(dbPath(dir))
        try {
          const provider = createSrtProvider()
          try {
            const result = await loginAgent({ db, provider, home: dir, name, methodId })
            process.stdout.write(
              options.json === true
                ? `${JSON.stringify(result, null, 2)}\n`
                : `${result.ok ? '✓' : '✗'} 登录 ${name}（${methodId}）\n`,
            )
          } finally {
            await provider.dispose().catch(() => undefined)
          }
        } finally {
          db.close()
        }
      } catch (error) {
        writeCliError(error, options.json === true)
      }
    })

  agent
    .command('rm <name>')
    .description('移除注册（历史 run/transcript 保留）')
    .option('--json', '输出机器可读 JSON')
    .action((name: string, options: { json?: boolean }) => {
      const db = openDatabase(dbPath(hubDir()))
      try {
        const removed = removeAgent(db, name)
        process.stdout.write(
          options.json === true
            ? `${JSON.stringify({ ok: removed }, null, 2)}\n`
            : removed
              ? `✓ 已移除 ${name}\n`
              : `没有名为 ${name} 的 Agent\n`,
        )
      } finally {
        db.close()
      }
    })

  /* ---------- job（批处理） ---------- */

  const job = program.command('job').description('批处理 job（由 daemon 的 tick 推进）')

  job
    .command('new <prompt>')
    .description('把一个后台任务入队（需要一个已存在的 worktree）')
    .requiredOption('--worktree <path>', '工作目录（绝对路径）')
    .option('--max-runs <n>', '最大 run 数', (value) => Number.parseInt(value, 10), 30)
    .option(
      '--max-wall-clock <sec>',
      '墙钟预算（秒）',
      (value) => Number.parseInt(value, 10),
      28800,
    )
    .option('--require-verify', '完成前必须最近 run 验收通过')
    .option('--json', '输出机器可读 JSON')
    .action(
      (
        prompt: string,
        options: {
          worktree: string
          maxRuns?: number
          maxWallClock?: number
          requireVerify?: boolean
          json?: boolean
        },
      ) => {
        try {
          const db = openDatabase(dbPath(hubDir()))
          try {
            migrate(db)
            const thread = createChatThread(db, {
              title: prompt.slice(0, 72),
              worktree: options.worktree,
            })
            const project = ensureProject(db, options.worktree)
            const record = createJob(db, {
              prompt,
              projectId: project.id,
              threadId: thread.id,
              budget: {
                ...(options.maxRuns === undefined ? {} : { maxRuns: options.maxRuns }),
                ...(options.maxWallClock === undefined
                  ? {}
                  : { maxWallClockSec: options.maxWallClock }),
              },
              requireVerify: options.requireVerify === true,
            })
            printJob(record, options.json === true)
          } finally {
            db.close()
          }
        } catch (error) {
          writeCliError(error, options.json === true)
        }
      },
    )

  job
    .command('list')
    .description('列出 job')
    .option('--status <status>', '按状态过滤（逗号分隔）')
    .option('--json', '输出机器可读 JSON')
    .action((options: { status?: string; json?: boolean }) => {
      const db = openDatabase(dbPath(hubDir()))
      try {
        const jobs = listJobs(db, {
          ...(options.status === undefined
            ? {}
            : { status: options.status.split(',').filter((item) => item !== '') as JobStatus[] }),
        })
        if (options.json === true) {
          process.stdout.write(`${JSON.stringify({ ok: true, jobs }, null, 2)}\n`)
        } else {
          for (const item of jobs) {
            process.stdout.write(
              `${item.id}  ${item.status.padEnd(9)} ${item.blockedReason ?? ''} ${item.prompt.slice(0, 48)}\n`,
            )
          }
        }
      } finally {
        db.close()
      }
    })

  job
    .command('show <id>')
    .description('查看一个 job')
    .option('--json', '输出机器可读 JSON')
    .action((id: string, options: { json?: boolean }) => {
      const db = openDatabase(dbPath(hubDir()))
      try {
        const record = getJob(db, id)
        if (record === undefined) {
          process.stderr.write(`没有 id 为 ${id} 的 job\n`)
          process.exitCode = CLI_EXIT.USAGE
          return
        }
        printJob(record, options.json === true)
      } finally {
        db.close()
      }
    })

  for (const [action, status] of [
    ['pause', 'paused'],
    ['resume', 'queued'],
    ['cancel', 'canceled'],
  ] as const) {
    job
      .command(`${action} <id>`)
      .description(`${action} 一个 job`)
      .option('--json', '输出机器可读 JSON')
      .action((id: string, options: { json?: boolean }) => {
        const db = openDatabase(dbPath(hubDir()))
        try {
          const updated = updateJob(db, id, {
            status: status as JobStatus,
            ...(status === 'queued' ? { blockedReason: null } : {}),
          })
          if (updated === undefined) {
            process.stderr.write(`没有 id 为 ${id} 的 job\n`)
            process.exitCode = CLI_EXIT.USAGE
            return
          }
          printJob(updated, options.json === true)
        } finally {
          db.close()
        }
      })
  }

  job
    .command('budget <id>')
    .description('增加 job 预算（阻塞态会回到排队）')
    .option('--max-runs <n>', '追加 run 数', (value) => Number.parseInt(value, 10))
    .option('--max-wall-clock <sec>', '追加墙钟秒数', (value) => Number.parseInt(value, 10))
    .option('--json', '输出机器可读 JSON')
    .action((id: string, options: { maxRuns?: number; maxWallClock?: number; json?: boolean }) => {
      const db = openDatabase(dbPath(hubDir()))
      try {
        let updated = addJobBudget(db, id, {
          ...(options.maxRuns === undefined ? {} : { maxRuns: options.maxRuns }),
          ...(options.maxWallClock === undefined ? {} : { maxWallClockSec: options.maxWallClock }),
        })
        if (updated === undefined) {
          process.stderr.write(`没有 id 为 ${id} 的 job\n`)
          process.exitCode = CLI_EXIT.USAGE
          return
        }
        if (updated.status === 'blocked') {
          updated = updateJob(db, id, { status: 'queued', blockedReason: null })
        }
        if (updated !== undefined) printJob(updated, options.json === true)
      } finally {
        db.close()
      }
    })

  return program
}

function printJob(job: JobRecord, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, job }, null, 2)}\n`)
    return
  }
  process.stdout.write(
    `${job.id}  ${job.status}${job.blockedReason === undefined ? '' : ` (${job.blockedReason})`}\n`,
  )
  process.stdout.write(`  ${job.prompt}\n`)
  process.stdout.write(
    `  budget: maxRuns=${job.budget.maxRuns} maxWallClockSec=${job.budget.maxWallClockSec} maxParallel=${job.budget.maxParallel}\n`,
  )
}

function parseSwitch(value: string | undefined): { provider: string; model: string } | undefined {
  if (value === undefined || value === '') return undefined
  const [provider, model] = value.split('/')
  return provider === undefined || model === undefined ? undefined : { provider, model }
}

function directoryStats(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  for (const file of walkFiles(dir)) {
    files += 1
    try {
      bytes += statSync(file).size
    } catch {
      // 文件在扫描中被删：忽略
    }
  }
  return { files, bytes }
}

function walkFiles(dir: string): string[] {
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return []
  }
  const result: string[] = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) result.push(...walkFiles(full))
    else if (entry.isFile()) result.push(full)
  }
  return result
}

function listOldFiles(dir: string, cutoff: number): string[] {
  return walkFiles(dir).filter((file) => {
    try {
      return statSync(file).mtimeMs < cutoff
    } catch {
      return false
    }
  })
}

function writeCliError(error: unknown, json: boolean): void {
  if (error instanceof HubError) {
    if (json) {
      process.stdout.write(`${JSON.stringify(error.toJSON())}\n`)
    } else {
      process.stderr.write(`ha: ${error.code}: ${error.message}\n`)
    }
    process.exitCode = exitCodeFor(error)
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  if (json) {
    process.stdout.write(`${JSON.stringify({ code: 'UNEXPECTED', message })}\n`)
  } else {
    process.stderr.write(`ha: ${message}\n`)
  }
  process.exitCode = CLI_EXIT.RUNTIME
}
