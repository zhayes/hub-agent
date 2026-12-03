import { isAbsolute } from 'node:path'
import type { SandboxNetworkMode } from '../sandbox/types'
import { HubError } from '../shared/errors'
import { newId } from '../shared/id'
import type { Db } from '../storage/db'
import { type AgentId, asAgentId } from './ids'

export interface AgentDefaultModel {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface AgentRecord {
  id: AgentId
  name: string
  command: string
  status: string
  /** 默认 agent-managed：Agent 自己负责模型/外部网络；文件边界仍由 HubAgent 强制 */
  networkMode: SandboxNetworkMode
  allowedDomains: string[]
  allowedWrite: string[]
  capabilities?: unknown
  /** probe 广播的模型/档位选项（模型下拉的数据源） */
  modelOptions?: unknown
  /** 派活时未显式指定模型就回落到它；没设过则用 agent 自己的默认模型 */
  defaultModel?: AgentDefaultModel
  createdAt: string
  lastSeenAt?: string
  /** 目录绑定：应用升级换了路径时，用它重新解析命令（ADR 0021） */
  catalogId?: string
  catalogVersion?: number
  variantId?: string
  lastProbeAt?: string
  lastProbeError?: string
}

interface AgentRow {
  id: string
  name: string
  command: string
  status: string
  network_mode: string
  allowed_domains: string | null
  allowed_write: string | null
  capabilities: string | null
  model_options: string | null
  model_provider: string | null
  model_id: string | null
  reasoning_effort: string | null
  created_at: string
  last_seen_at: string | null
  catalog_id: string | null
  catalog_version: number | null
  variant_id: string | null
  last_probe_at: string | null
  last_probe_error: string | null
}

function parseStrings(value: string | null): string[] {
  if (value === null) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : []
  } catch {
    return []
  }
}

function toRecord(row: AgentRow): AgentRecord {
  let capabilities: unknown
  if (row.capabilities !== null) {
    try {
      capabilities = JSON.parse(row.capabilities)
    } catch {
      capabilities = undefined
    }
  }
  let modelOptions: unknown
  if (row.model_options !== null) {
    try {
      modelOptions = JSON.parse(row.model_options)
    } catch {
      modelOptions = undefined
    }
  }
  return {
    id: asAgentId(row.id),
    name: row.name,
    command: row.command,
    status: row.status,
    networkMode: (row.network_mode as SandboxNetworkMode | undefined) ?? 'agent-managed',
    allowedDomains: parseStrings(row.allowed_domains),
    allowedWrite: parseStrings(row.allowed_write),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(modelOptions === undefined ? {} : { modelOptions }),
    ...(row.model_provider === null || row.model_id === null
      ? {}
      : {
          defaultModel: {
            provider: row.model_provider,
            model: row.model_id,
            ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort }),
          },
        }),
    createdAt: row.created_at,
    ...(row.last_seen_at === null ? {} : { lastSeenAt: row.last_seen_at }),
    ...(row.catalog_id === null ? {} : { catalogId: row.catalog_id }),
    ...(row.catalog_version === null ? {} : { catalogVersion: row.catalog_version }),
    ...(row.variant_id === null ? {} : { variantId: row.variant_id }),
    ...(row.last_probe_at === null ? {} : { lastProbeAt: row.last_probe_at }),
    ...(row.last_probe_error === null ? {} : { lastProbeError: row.last_probe_error }),
  }
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export interface AddAgentInput {
  name: string
  command: string
  networkMode?: SandboxNetworkMode
  allowedDomains?: readonly string[]
  allowedWrite?: readonly string[]
}

function normalizeNetworkMode(input: AddAgentInput): SandboxNetworkMode {
  const mode =
    input.networkMode ?? ((input.allowedDomains?.length ?? 0) > 0 ? 'allowlist' : 'agent-managed')
  if (mode === 'agent-managed' && (input.allowedDomains?.length ?? 0) > 0) {
    throw new HubError(
      'CONFIG_INVALID',
      'networkMode=agent-managed 时不能声明 allowedDomains；需要白名单请用 allowlist',
    )
  }
  if (mode === 'deny' && (input.allowedDomains?.length ?? 0) > 0) {
    throw new HubError('CONFIG_INVALID', 'networkMode=deny 时不能声明 allowedDomains')
  }
  for (const path of input.allowedWrite ?? []) {
    if (!isAbsolute(path)) {
      throw new HubError('CONFIG_INVALID', `allowedWrite 必须是绝对路径：${path}`, { path })
    }
  }
  return mode
}

/** 同一 name 重复添加时更新 profile，不产生第二个 Agent。 */
export function addAgent(db: Db, input: AddAgentInput): AgentRecord {
  const name = input.name.trim()
  const command = input.command.trim()
  if (!NAME_PATTERN.test(name)) {
    throw new HubError('CONFIG_INVALID', `Agent 名称不合法：${input.name}`, { name: input.name })
  }
  if (command.length === 0) {
    throw new HubError('CONFIG_INVALID', 'Agent 启动命令不能为空', { name })
  }

  const networkMode = normalizeNetworkMode(input)
  const allowedDomains = [...new Set(input.allowedDomains ?? [])]
  const allowedWrite = [...new Set(input.allowedWrite ?? [])]
  const now = new Date().toISOString()

  db.prepare(
    `INSERT INTO agents (
       id, name, command, status, network_mode, allowed_domains, allowed_write,
       capabilities, created_at, last_seen_at
     ) VALUES (
       @id, @name, @command, 'discovered', @networkMode, @allowedDomains, @allowedWrite,
       NULL, @createdAt, NULL
     )
     ON CONFLICT(name) DO UPDATE SET
       command = excluded.command,
       status = 'discovered',
       network_mode = excluded.network_mode,
       allowed_domains = excluded.allowed_domains,
       allowed_write = excluded.allowed_write,
       capabilities = NULL,
       last_seen_at = NULL`,
  ).run({
    id: newId(),
    name,
    command,
    networkMode,
    allowedDomains: JSON.stringify(allowedDomains),
    allowedWrite: JSON.stringify(allowedWrite),
    createdAt: now,
  })

  const row = db.prepare('SELECT * FROM agents WHERE name = ?').get(name) as AgentRow | undefined
  if (row === undefined) {
    throw new HubError('DB_UNAVAILABLE', `Agent 写入后读不到：${name}`)
  }
  return toRecord(row)
}

export function listAgents(db: Db): AgentRecord[] {
  const rows = db
    .prepare('SELECT * FROM agents ORDER BY created_at ASC, id ASC')
    .all() as AgentRow[]
  return rows.map(toRecord)
}

/**
 * 解析要使用的 Agent。
 * - 指定 name：必须存在；
 * - 未指定：只有一个时直接用；多个时拒绝歧义；0 个报 NO_AGENT_AVAILABLE。
 */
export function resolveAgent(db: Db, name?: string): AgentRecord {
  if (name !== undefined) {
    const row = db.prepare('SELECT * FROM agents WHERE name = ?').get(name) as AgentRow | undefined
    if (row === undefined) {
      throw new HubError('NO_AGENT_AVAILABLE', `没有名为 ${name} 的 Agent`, { name })
    }
    return toRecord(row)
  }

  const agents = listAgents(db)
  const first = agents[0]
  if (first === undefined) {
    throw new HubError('NO_AGENT_AVAILABLE', '没有可进行 ACP 协议连接的 Agent')
  }
  if (agents.length > 1) {
    throw new HubError('NO_AGENT_AVAILABLE', '存在多个 Agent，请用 --agent 指定', {
      agents: agents.map((agent) => agent.name),
    })
  }
  return first
}

export function markAgentSeen(
  db: Db,
  id: AgentId,
  details: { capabilities?: unknown; status?: string; modelOptions?: unknown } = {},
): void {
  db.prepare(
    `UPDATE agents
     SET last_seen_at = @lastSeenAt,
         status = @status,
         capabilities = COALESCE(@capabilities, capabilities),
         model_options = COALESCE(@modelOptions, model_options)
     WHERE id = @id`,
  ).run({
    id,
    lastSeenAt: new Date().toISOString(),
    status: details.status ?? 'online',
    capabilities: details.capabilities === undefined ? null : JSON.stringify(details.capabilities),
    modelOptions: details.modelOptions === undefined ? null : JSON.stringify(details.modelOptions),
  })
}

/** 把注册行绑定到目录条目（接入时写一次）。 */
export function setAgentCatalog(
  db: Db,
  id: AgentId,
  binding: { catalogId: string; catalogVersion: number; variantId: string },
): void {
  db.prepare(
    `UPDATE agents
     SET catalog_id = @catalogId, catalog_version = @catalogVersion, variant_id = @variantId
     WHERE id = @id`,
  ).run({ id, ...binding })
}

/** 记录一次探测/验证结果；不改 catalog 绑定。 */
export function recordAgentProbe(
  db: Db,
  id: AgentId,
  result: {
    status: string
    at: string
    capabilities?: unknown
    error?: string
  },
): void {
  db.prepare(
    `UPDATE agents
     SET status = @status,
         last_probe_at = @at,
         last_probe_error = @error,
         last_seen_at = CASE WHEN @status = 'online' THEN @at ELSE last_seen_at END,
         capabilities = COALESCE(@capabilities, capabilities),
         model_options = COALESCE(@modelOptions, model_options)
     WHERE id = @id`,
  ).run({
    id,
    status: result.status,
    at: result.at,
    error: result.error ?? null,
    modelOptions: null,
    capabilities: result.capabilities === undefined ? null : JSON.stringify(result.capabilities),
  })
}

/** 刷新写授权（验证前按目录绑定重新解析，见 `agent/adopt.ts`）。 */
export function setAgentAllowedWrite(db: Db, id: AgentId, allowedWrite: readonly string[]): void {
  db.prepare('UPDATE agents SET allowed_write = @allowedWrite WHERE id = @id').run({
    id,
    allowedWrite: JSON.stringify([...allowedWrite]),
  })
}

/**
 * 远端 peer 的占位 agent 行：只为满足 `runs.agent_id` 外键，不参与本地派活。
 *
 * 名字固定 `peer:<connectionId>`，`status='remote'` 会被本地 Agent 列表过滤掉；
 * 真正的远端 agent 名存在 `runs.remote_agent`，不用它冒充本地 agent。
 */
export function ensurePeerAgent(db: Db, peerId: string): AgentRecord {
  const name = `peer:${peerId}`.slice(0, 120)
  const existing = db.prepare('SELECT * FROM agents WHERE name = ?').get(name) as
    | AgentRow
    | undefined
  if (existing !== undefined) return toRecord(existing)

  db.prepare(
    `INSERT INTO agents (
       id, name, command, status, network_mode, allowed_domains, allowed_write,
       capabilities, created_at, last_seen_at
     ) VALUES (@id, @name, '', 'remote', 'agent-managed', '[]', '[]', NULL, @now, NULL)
     ON CONFLICT(name) DO NOTHING`,
  ).run({ id: newId(), name, now: new Date().toISOString() })

  const row = db.prepare('SELECT * FROM agents WHERE name = ?').get(name) as AgentRow | undefined
  if (row === undefined) {
    throw new HubError('DB_UNAVAILABLE', `远端 peer 占位 agent 写入后读不到：${name}`)
  }
  return toRecord(row)
}

export function findAgentByName(db: Db, name: string): AgentRecord | undefined {
  const row = db.prepare('SELECT * FROM agents WHERE name = ?').get(name) as AgentRow | undefined
  return row === undefined ? undefined : toRecord(row)
}

export function findAgentById(db: Db, id: AgentId): AgentRecord | undefined {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRow | undefined
  return row === undefined ? undefined : toRecord(row)
}

/** 移除注册（历史 Execution 保留，agents 与 executions 无外键）。 */
export function removeAgent(db: Db, name: string): boolean {
  const result = db.prepare('DELETE FROM agents WHERE name = ?').run(name)
  return result.changes > 0
}

/** 停用/启用：只改 status，不删配置。 */
export function setAgentStatus(db: Db, name: string, status: string): AgentRecord | undefined {
  db.prepare('UPDATE agents SET status = ? WHERE name = ?').run(status, name)
  return findAgentByName(db, name)
}

/** 记录 probe 得到的可选模型列表（模型下拉的数据源）。 */
export function setAgentModelOptions(db: Db, id: AgentId, options: unknown): void {
  db.prepare('UPDATE agents SET model_options = @options WHERE id = @id').run({
    id,
    options: JSON.stringify(options),
  })
}

/**
 * 设置/清除该 Agent 的默认模型。
 *
 * 清除（`undefined`）后行为回到接入前：由 Agent 自己决定用什么模型。
 */
export function setAgentDefaultModel(
  db: Db,
  id: AgentId,
  model: AgentDefaultModel | undefined,
): void {
  db.prepare(
    `UPDATE agents
     SET model_provider = @provider, model_id = @model, reasoning_effort = @effort
     WHERE id = @id`,
  ).run({
    id,
    provider: model?.provider ?? null,
    model: model?.model ?? null,
    effort: model?.reasoningEffort ?? null,
  })
}

/** 读回 probe 落库的模型选项（未 probe 过时为 undefined）。 */
export function getAgentModelOptions(db: Db, id: AgentId): unknown {
  const row = db.prepare('SELECT model_options FROM agents WHERE id = ?').get(id) as
    | { model_options: string | null }
    | undefined
  if (row === undefined || row.model_options === null) return undefined
  try {
    return JSON.parse(row.model_options)
  } catch {
    return undefined
  }
}
