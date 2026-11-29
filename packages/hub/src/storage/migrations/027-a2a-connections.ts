import type { Migration } from './001-init'

/**
 * 迁移 027：跨机连接（PLAN-A2A-CONNECTIONS §4.3）。
 *
 * 与 020/021 的分工：
 * - `a2a_peers` 仍是**入站身份**；这里只给它加 `last_seen_at`；
 * - `a2a_remotes` 是**出站对端**，把此前只在 config 里的 `remotePeers` 搬进库，
 *   于是网页可以新增、Brain 也能立刻看到。
 *
 * 令牌只存密文（`token_cipher`，AES-256-GCM，AAD=行 id）；证书信任只存
 * 系统是否信任 + 指纹 + 链条 PEM，**不存私钥**。
 *
 * `a2a_inbound_settings` / `a2a_listener_settings` 都是**单行**（id='default'）：
 * 它们描述“这台机器怎么接待别人”，不是多值配置。
 */
export const MIGRATION_027_A2A_CONNECTIONS: Migration = {
  id: '027-a2a-connections',
  sql: `
CREATE TABLE IF NOT EXISTS a2a_remotes (
  id               TEXT PRIMARY KEY,
  display_name     TEXT NOT NULL,
  url              TEXT NOT NULL,
  token_cipher     TEXT,
  trust_mode       TEXT NOT NULL CHECK (trust_mode IN ('system','pinned')),
  trust_pem        TEXT,
  cert_fingerprint TEXT NOT NULL,
  source           TEXT NOT NULL DEFAULT 'ui' CHECK (source IN ('ui','config')),
  enabled          INTEGER NOT NULL DEFAULT 1,
  card_json        TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  last_checked_at  TEXT,
  last_ok_at       TEXT,
  last_error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_a2a_remotes_enabled
  ON a2a_remotes (enabled, updated_at);

CREATE TABLE IF NOT EXISTS a2a_inbound_settings (
  id          TEXT PRIMARY KEY CHECK (id = 'default'),
  agent_name  TEXT,
  repo_root   TEXT,
  checks_json TEXT NOT NULL DEFAULT '[]',
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS a2a_listener_settings (
  id         TEXT PRIMARY KEY CHECK (id = 'default'),
  enabled    INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

ALTER TABLE a2a_peers ADD COLUMN last_seen_at TEXT;
ALTER TABLE remote_task_refs ADD COLUMN deadline_at TEXT;
ALTER TABLE workspace_leases ADD COLUMN task_id TEXT;
CREATE INDEX IF NOT EXISTS idx_leases_task ON workspace_leases (task_id);
CREATE INDEX IF NOT EXISTS idx_remote_refs_deadline ON remote_task_refs (closed_at, deadline_at);
`,
}
