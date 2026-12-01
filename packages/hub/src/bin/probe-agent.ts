#!/usr/bin/env node
/**
 * 探测一个已注册 agent 并落库（Step 2 验收用）。
 *
 * 与 daemon 走同一条代码路径：SandboxProvider + AcpClient + session/new，
 * 额外把广播出来的 configOptions 写进 `agents.model_options`。
 *
 *   pnpm tsx packages/hub/src/bin/probe-agent.ts dsh
 */
import { probeAgent } from '../agent/probe'
import { findAgentByName, markAgentSeen, setAgentModelOptions } from '../agent/registry'
import { createSrtProvider } from '../sandbox/srt-driver'
import { dbPath, hubDir } from '../shared/paths'
import { openDatabase } from '../storage/db'

const name = process.argv[2] ?? 'dsh'
const switchArg = process.argv[3]
const switchTo =
  switchArg === undefined
    ? undefined
    : (() => {
        const [provider, model] = switchArg.split('/')
        return provider === undefined || model === undefined ? undefined : { provider, model }
      })()
const dir = hubDir()
const db = openDatabase(dbPath(dir))

try {
  const agent = findAgentByName(db, name)
  if (agent === undefined) {
    process.stderr.write(`没有名为 ${name} 的 agent\n`)
    process.exit(1)
  }

  const provider = createSrtProvider()
  const probe = await probeAgent({
    provider,
    agent,
    home: dir,
    ...(switchTo === undefined ? {} : { switchTo }),
  })

  if (probe.modelOptions !== undefined) {
    setAgentModelOptions(db, agent.id, probe.modelOptions)
  }
  markAgentSeen(db, agent.id, {
    status: probe.ok ? 'online' : 'offline',
    ...(probe.capabilities === undefined ? {} : { capabilities: probe.capabilities }),
  })

  const models = (probe.modelOptions ?? []).find((option) => option.id === 'model')
  const effort = (probe.modelOptions ?? []).find((option) => option.id === 'reasoning_effort')

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: probe.ok,
        status: probe.status,
        durationMs: probe.durationMs,
        ...(probe.error === undefined ? {} : { error: probe.error }),
        model: models === undefined ? null : models,
        reasoningEffort: effort === undefined ? null : effort,
        switched:
          probe.switchedOptions === undefined
            ? null
            : (probe.switchedOptions.find((o) => o.id === 'model')?.currentValue ?? null),
      },
      null,
      2,
    )}\n`,
  )
} finally {
  db.close()
}
