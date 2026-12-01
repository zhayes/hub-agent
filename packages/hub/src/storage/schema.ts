/**
 * HubAgent 全量 schema（单版本，一次建全）。
 *
 * 设计取向（见 docs/REFACTOR-RUNS.md §4）：
 *   - 没有任务树：goal/task/subtask/execution/verification/approval 一律不存在；
 *   - `runs` 是「一次尝试」的不可改写事实，终态不回退，重试 = 新 run；
 *   - `jobs` 是批处理外壳，`plan_json` 归模型私有，runtime 不解析；
 *   - 任何「状态」都是线性的，没有图、没有投影、没有事件重放。
 *
 * 本地开发阶段不迁移历史数据：建库即建全表（`CREATE TABLE IF NOT EXISTS`）。
 */

export const SCHEMA_VERSION = '004-a2a'

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agents (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  command           TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'discovered',
  capabilities      TEXT,
  model_options     TEXT,
  model_provider    TEXT,
  model_id          TEXT,
  reasoning_effort  TEXT,
  network_mode      TEXT NOT NULL DEFAULT 'agent-managed',
  allowed_domains   TEXT,
  allowed_write     TEXT,
  catalog_id        TEXT,
  catalog_version   INTEGER,
  variant_id        TEXT,
  last_probe_at     TEXT,
  last_probe_error  TEXT,
  last_seen_at      TEXT,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  root_path      TEXT NOT NULL UNIQUE,
  vcs            TEXT NOT NULL,
  allowed_paths  TEXT NOT NULL,
  isolation      TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- 会话：交互会话 job_id 为 NULL；「转后台」= 挂上一个 job。
CREATE TABLE IF NOT EXISTS chat_threads (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  job_id           TEXT REFERENCES jobs(id),
  status           TEXT NOT NULL,
  worktree         TEXT,
  permission_mode  TEXT NOT NULL DEFAULT 'workspace-write',
  run_settings     TEXT,
  archived_at      TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

-- 批处理外壳：一段自然语言 + 预算。plan_json 是模型的私有 todo，runtime 不解析。
CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY,
  prompt          TEXT NOT NULL,
  project_id      TEXT NOT NULL REFERENCES projects(id),
  thread_id       TEXT NOT NULL REFERENCES chat_threads(id),
  plan_json       TEXT,
  status          TEXT NOT NULL,
  blocked_reason  TEXT,
  budget_json     TEXT NOT NULL,
  require_verify  INTEGER NOT NULL DEFAULT 1,
  deadline_at     TEXT,
  notify_json     TEXT,
  created_at      TEXT NOT NULL,
  started_at      TEXT,
  ended_at        TEXT,
  last_tick_at    TEXT,
  tick_owner      TEXT
);

-- 执行事实：一次派活 = 一行，终态不可回退。重试产生新 run。
-- executor_kind / peer_id / remote_* / event_cursor 为 A2A 预留，当前恒为 local / NULL。
CREATE TABLE IF NOT EXISTS runs (
  id                TEXT PRIMARY KEY,
  job_id            TEXT REFERENCES jobs(id),
  thread_id         TEXT NOT NULL REFERENCES chat_threads(id),
  step_seq          INTEGER NOT NULL,
  agent_id          TEXT NOT NULL REFERENCES agents(id),
  executor_kind     TEXT NOT NULL DEFAULT 'local',
  peer_id           TEXT,
  remote_task_id    TEXT,
  remote_context_id TEXT,
  remote_state      TEXT,
  -- 远端真正执行的 agent 名；本地 agents 表只有 peer:<id> 占位行（满足外键）。
  remote_agent      TEXT,
  event_cursor      TEXT,
  idempotency_key   TEXT NOT NULL UNIQUE,
  cwd               TEXT NOT NULL,
  branch            TEXT,
  base_ref          TEXT,
  session_id        TEXT,
  model_provider    TEXT,
  model_id          TEXT,
  reasoning_effort  TEXT,
  permission_mode   TEXT NOT NULL,
  status            TEXT NOT NULL,
  stop_reason       TEXT,
  error_code        TEXT,
  error_message     TEXT,
  error_retryable   INTEGER,
  result_text       TEXT,
  transcript_ref    TEXT,
  -- 批处理闸门用：本次 run 改动的文件（JSON 数组）与验收结论。
  changed_files     TEXT,
  verify_verdict    TEXT,
  verify_json       TEXT,
  -- 任务清单：这次 run 在做哪一项（对应 jobs.plan_json 里的 id）与它的人类可读标题。
  label             TEXT,
  plan_item         TEXT,
  started_at        TEXT NOT NULL,
  ended_at          TEXT
);

-- 会话消息：一行一段可渲染内容，边流边更新，finalized_at 为 NULL 表示还在流。
CREATE TABLE IF NOT EXISTS chat_messages (
  id            TEXT PRIMARY KEY,
  thread_id     TEXT NOT NULL REFERENCES chat_threads(id),
  run_id        TEXT REFERENCES runs(id),
  seq           INTEGER NOT NULL,
  turn_seq      INTEGER NOT NULL,
  role          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  content       TEXT NOT NULL,
  detail        TEXT,
  agent_name    TEXT,
  status        TEXT,
  finalized_at  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_leases (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id),
  run_id           TEXT NOT NULL,
  mode             TEXT NOT NULL,
  path             TEXT NOT NULL,
  branch           TEXT,
  base_ref         TEXT,
  holder_agent_id  TEXT NOT NULL,
  status           TEXT NOT NULL,
  acquired_at      TEXT NOT NULL,
  expires_at       TEXT,
  released_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_agents_status            ON agents(status);
CREATE INDEX IF NOT EXISTS idx_jobs_status_created      ON jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_threads_updated          ON chat_threads(updated_at DESC);

-- 入站 Peer 身份：只存 token 的 sha256；证书指纹单独一张表（一个 peer 可多张）。
CREATE TABLE IF NOT EXISTS a2a_peers (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  status       TEXT NOT NULL DEFAULT 'trusted',
  created_at   TEXT NOT NULL,
  revoked_at   TEXT,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS a2a_peer_certs (
  fingerprint TEXT PRIMARY KEY,
  peer_id     TEXT NOT NULL REFERENCES a2a_peers(id),
  created_at  TEXT NOT NULL
);

-- 出站目标（本机委托给谁）：token 只存密文（AES-256-GCM，AAD=行 id）。
CREATE TABLE IF NOT EXISTS a2a_connections (
  id               TEXT PRIMARY KEY,
  display_name     TEXT NOT NULL,
  url              TEXT NOT NULL,
  token_cipher     TEXT,
  trust_mode       TEXT NOT NULL DEFAULT 'system',
  trust_pem        TEXT,
  cert_fingerprint TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  card_json        TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  last_checked_at  TEXT,
  last_ok_at       TEXT,
  last_error       TEXT
);

-- A2A Task 投影（SDK TaskStore 的后端，对外视图）。
-- run_id 指向本机为它创建的 run（入站任务）；出站任务用 runs.remote_task_id 反查。
CREATE TABLE IF NOT EXISTS a2a_tasks (
  id         TEXT PRIMARY KEY,
  context_id TEXT,
  state      TEXT NOT NULL,
  task_json  TEXT NOT NULL,
  owner      TEXT,
  direction  TEXT NOT NULL DEFAULT 'inbound',
  peer_id    TEXT,
  run_id     TEXT REFERENCES runs(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_thread_seq      ON chat_messages(thread_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_thread_seq ON chat_messages(thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_runs_job_step            ON runs(job_id, step_seq);
CREATE INDEX IF NOT EXISTS idx_runs_status_started      ON runs(status, started_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_runs_thread_step    ON runs(thread_id, step_seq);
CREATE INDEX IF NOT EXISTS idx_leases_status            ON workspace_leases(status, acquired_at);
CREATE INDEX IF NOT EXISTS idx_leases_project_status    ON workspace_leases(project_id, status);
CREATE INDEX IF NOT EXISTS idx_leases_expires           ON workspace_leases(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_a2a_peers_status          ON a2a_peers(status, last_seen_at);
CREATE INDEX IF NOT EXISTS idx_a2a_peer_certs_peer       ON a2a_peer_certs(peer_id);
CREATE INDEX IF NOT EXISTS idx_a2a_connections_enabled   ON a2a_connections(enabled, updated_at);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_owner           ON a2a_tasks(owner, updated_at);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_context         ON a2a_tasks(context_id);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_run             ON a2a_tasks(run_id);

-- 同一 worktree 同时只允许 1 个写租约（承重墙：防两个 agent 共写一个目录）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_leases_active_write
  ON workspace_leases(path) WHERE released_at IS NULL AND mode = 'write';
`

/** 表名清单，供 init / 自检使用（顺序即创建顺序）。 */
export const TABLES = [
  'agents',
  'projects',
  'chat_threads',
  'jobs',
  'runs',
  'chat_messages',
  'workspace_leases',
  'a2a_peers',
  'a2a_peer_certs',
  'a2a_connections',
  'a2a_tasks',
] as const
