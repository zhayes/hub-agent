#!/usr/bin/env node
import { announceCaBundle } from '../agent/host/ca-bundle'
import { announceSystemProxy } from '../agent/host/system-proxy'
import { createCli } from '../interfaces/cli/cli'
import { hubDir } from '../shared/paths'

/*
 * CLI 里多个命令会起 Agent（adopt/verify/probe/run/web）：入口处统一准备好
 * 子进程需要的外部环境——系统代理（环境变量）与系统根证书（PEM bundle）。
 */
announceSystemProxy()
announceCaBundle({ home: hubDir() })

const version = process.env['HUBAGENT_VERSION'] ?? '0.0.0-m0'

createCli(version)
  .parseAsync(process.argv)
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`ha: ${message}\n`)
    process.exitCode = 1
  })
