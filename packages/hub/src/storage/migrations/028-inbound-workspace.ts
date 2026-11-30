import type { Migration } from './001-init'

/**
 * 迁移 028：入站工作区的准入策略（PLAN-CROSS-MACHINE-WORKSPACE §3.1）。
 *
 * 纯加法，五个字段全部带默认值，**存量行为完全不变**：
 *   - `workspace_mode` 默认 `repo`：仍用接收方自己的仓库开 worktree；
 *   - `network_mode` 默认 `deny`：入站任务不主动出网（沙箱在 P3 才真正落实）；
 *   - `secrets_mode` 默认 `deny`：携带敏感文件的请求直接拒绝；
 *   - `max_workspace_bytes` 默认 64 MiB：快照体积上限（P1 才用到）。
 *
 * P0 只把这些值读进来做准入判断，不改传输。
 */
export const MIGRATION_028_INBOUND_WORKSPACE: Migration = {
  id: '028-inbound-workspace',
  sql: `
ALTER TABLE a2a_inbound_settings ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'repo'
  CHECK (workspace_mode IN ('repo','snapshot'));
ALTER TABLE a2a_inbound_settings ADD COLUMN network_mode TEXT NOT NULL DEFAULT 'deny'
  CHECK (network_mode IN ('deny','allowlist','agent-managed'));
ALTER TABLE a2a_inbound_settings ADD COLUMN allowed_domains_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE a2a_inbound_settings ADD COLUMN secrets_mode TEXT NOT NULL DEFAULT 'deny'
  CHECK (secrets_mode IN ('deny','allow'));
ALTER TABLE a2a_inbound_settings ADD COLUMN max_workspace_bytes INTEGER NOT NULL DEFAULT 67108864;
`,
}
