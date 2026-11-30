import type { Migration } from './001-init'

/**
 * 迁移 029：出站对端的工作区模式（PLAN-CROSS-MACHINE-WORKSPACE P4）。
 *
 * 之前只有 `config.toml` 的 `[[a2a.remotePeers]]` 能声明 `workspace`，
 * 网页添加的对端（`a2a_remotes`）无法选择快照模式。这里补一列，让控制台可配。
 *
 * 默认 `repo`：存量对端行为不变（只发文本，对端用自己的仓库）。
 */
export const MIGRATION_029_REMOTE_WORKSPACE: Migration = {
  id: '029-remote-workspace',
  sql: `
ALTER TABLE a2a_remotes ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'repo'
  CHECK (workspace_mode IN ('repo','snapshot'));
`,
}
