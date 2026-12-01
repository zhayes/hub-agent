/**
 * 本机默认接入的三个 agent。
 *
 * 为什么写死命令而不是只靠 scan：清库后要能一条命令重建环境。
 * `dsh` 的 `DSH_PERMISSION_MODE=danger-full-access` 原先是由迁移 015 打补丁加上去的，
 * 现在直接固化进种子——外层隔离仍由 HubAgent 的沙箱负责。
 *
 * 路径绑定的是本机安装位置；换机器后跑 `ha scan` / `ha adopt` 覆盖即可。
 */
import { newId } from '../shared/id'
import type { Db } from '../storage/db'

export interface SeedAgent {
  readonly name: string
  readonly catalogId: string
  readonly command: string
  /** Agent 自己的状态目录必须可写，否则 ACP 启动即退出。 */
  readonly allowedWrite: readonly string[]
}

const DSH_BIN =
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'
const DSH_APP = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const WORKBUDDY_APP = '/Applications/WorkBuddy.app/Contents/MacOS/Electron'
const WORKBUDDY_CLI =
  '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy'

export const SEED_AGENTS: readonly SeedAgent[] = [
  {
    name: 'workbuddy',
    catalogId: 'workbuddy',
    command: `ELECTRON_RUN_AS_NODE=1 "${WORKBUDDY_APP}" "${WORKBUDDY_CLI}" --acp`,
    allowedWrite: ['/Users/chad/.codebuddy'],
  },
  {
    name: 'dsh',
    catalogId: 'dsh',
    command:
      'DSH_PERMISSION_MODE=danger-full-access ELECTRON_RUN_AS_NODE=1 ' +
      `"${DSH_APP}" "${DSH_BIN}" --profile acp`,
    allowedWrite: ['/Users/chad/.dsh'],
  },
  {
    name: 'hermes',
    catalogId: 'hermes',
    command: 'hermes-acp',
    allowedWrite: ['/Users/chad/.hermes'],
  },
]

/**
 * 幂等种入：已存在同名 agent 则跳过。
 * @returns 新插入数量与种子总数。
 */
export function seedAgents(
  db: Db,
  now: string = new Date().toISOString(),
): { inserted: number; total: number } {
  // 种子对这三条是权威的：重复执行会把命令与可写目录纠正回来，
  // 用户在控制台改过的其它字段（状态/模型默认）不受影响。
  const insert = db.prepare(
    'INSERT INTO agents (id, name, command, status, network_mode, allowed_domains, allowed_write, created_at) ' +
      "VALUES (?, ?, ?, 'discovered', 'agent-managed', '[]', ?, ?) " +
      'ON CONFLICT(name) DO UPDATE SET ' +
      'command = excluded.command, allowed_write = excluded.allowed_write',
  )

  let inserted = 0
  db.transaction(() => {
    for (const agent of SEED_AGENTS) {
      inserted += insert.run(
        newId(),
        agent.name,
        agent.command,
        JSON.stringify(agent.allowedWrite),
        now,
      ).changes
    }
  })()

  return { inserted, total: SEED_AGENTS.length }
}
