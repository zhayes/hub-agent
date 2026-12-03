# REFACTOR-RUNS：从「任务状态机」到「runs + tools」

> 状态：已定稿，可执行
> 适用范围：HubAgent 本地主干（A2A 暂摘，第 6 步重写）
> 前提：本地开发阶段，**不迁移历史数据**，旧库直接删除

---

## 0. 这份文档怎么用

- 每一步开头都有「验收」，**验收不过不进下一步**。
- 每一步末尾都有「不碰」，越界会破坏分步收益。
- 第 1 步结束时 `pnpm typecheck` 是**红的**，这是预期：报错清单就是第 2/3 步的工作量清单。
- 唯一回滚点是 `git tag pre-runs-first`。

---

## 1. 背景与判断

### 1.1 问题

1. 单个 agent 运行失败 → 整个任务判死，外部无感知（`Insufficient Balance` 只显示在会话里）。
2. 任务域状态机（goal→task→subtask→execution→verification→approval）把「一次尝试」和「一份工作」混成同一对象，导致：
   - 重试不能换模型（改了 execution 的状态就对不上历史）；
   - 失败要先建 Task 才能报错，于是「已有任务记录 = 可能有副作用 = 不自动重试」。
3. 编排器 Pi 已经原生 tool call，但工具只记录 intent、不干活，多一层间接。

### 1.2 结论

**执行底座（durable）+ 可替换决策者（Pi）。**

- 底座：`runs` / `jobs` / `workspace_leases` / transcript / 进程监管 / 沙箱。
- 决策者：Pi。交互模式由人驱动，批处理模式由 tick 驱动，**同一套工具、同一份数据**。

### 1.2.1 三层各管什么（读代码前先记住这张表）

| 层 | 由谁推动 | 落在哪 | 一句话 |
| --- | --- | --- | --- |
| **job** | 人（「转后台」）或 Pi 自己（`run_in_background`） | `jobs` 表 | 「多久让 Pi 想一次」——**无人值守的容器，不是执行者** |
| **Pi 回合** | tick 每 5s 一次，或用户发一条消息 | `chat_messages` | 「派谁去干」——Pi 没有文件/命令工具，只做调度 |
| **run** | Pi 调 `agent_start` | `runs` 表 | 「脏活」——沙箱里真跑，终态不可改写，重试 = 新 run |

约束：同一条会话同一时刻只能跑一个 Pi 回合（交互与 tick 互斥，tick 见到正在跑的会话就让路）。

### 1.3 不做的事

- 不做 token 预算（只按 runs / 墙钟 / 并发）。
- 不做任务树、不做 projection、不做事件重放、不做 approval 实体。
- 不做「任务详情页」。
- 不兼容旧数据、不写迁移脚本。

---

## 2. 决策记录（已定稿，实施时不再讨论）

| 项 | 定稿 |
| --- | --- |
| 架构 | 执行底座 + 可替换决策者 |
| 任务状态机 | 删除；`runs` 线性，终态不可回退，重试 = 新 run |
| 计划 | `jobs.plan_json`，Pi 用 `update_plan` 申报；runtime 不解释语义，只解析给 UI 画进度清单 |
| 模式 | 交互与批处理共用一个 thread；「转后台」= thread 加 `job_id` |
| 批处理入口 | 一段自然语言，Pi 自行拆解 |
| 续跑 | 复用上个 run 的 `session_id`，按能力降级 `session/resume`（不重放）→ `session/load`（重放历史，只当上下文）→ 新 session；`StartRunResult.restored` 记录 resume / load / new，UI 在 new 时标注「上下文已重置」 |
| 预算 | `maxRuns=30` / `maxWallClockSec=28800` / `maxParallel=5`；**无 token 预算** |
| 软阈值 | 80%（24 runs）只通知不打断 |
| 重试链 | 同 agent 2 次 → 换模型 2 次 → 换 agent 1 次 → `blocked` |
| 空转闸 | 连续 3 个 run 无 diff 且同 error_code → `blocked('no_progress')` |
| 单 run 超时 | 60 min |
| 通知 | 控制台 badge + Web Notification（IM 只留接口） |
| 消息存储 | 方案 B：一行一段、边流边更新、`finalized_at` |
| A2A | 主干先摘出，第 6 步按 `runs.executor` 重写；**对外协议不变** |

---

## 3. 目标架构

### 3.1 模块

```
packages/hub/src/
  agent/    进程与协议：agent-host、adapters/acp、registry、probe、discovery
  runs/     执行事实：ledger、store、transcript、git 证据
  tools/    Pi 原生工具（唯一副作用入口）
  policy/   权限档位、沙箱档位、并发、预算
  chat/     会话与消息、SSE 流
  jobs/     批处理：queue、tick、policy、reaper、notify
  a2a/      第 6 步
  storage/  schema、db、queries（chat/agents/runs/jobs）
  shared/   errors、id、lock、paths、config
```

依赖方向（由 `.dependency-cruiser.cjs` 强制）：

```
tools → runs → (agent, policy, storage)
chat  → tools
jobs  → tools/chat
a2a   → runs
```

禁止：`runs` 不得 import `tools`；`storage` 不得 import `runs`；`tools` 不得直接 import `storage`。

### 3.2 核心对象

| 对象 | 含义 | 生命周期 |
| --- | --- | --- |
| `thread` | 一段对话 | 长期存在；可被 job 接管 |
| `job` | 一段自然语言 + 预算 | `queued→running→(blocked)→done/canceled` |
| `run` | **一次** agent 尝试 | `starting→running→succeeded/failed/canceled/interrupted`，终态不可回退 |

关键：**run 是事实，不可改写；重试产生新 run。**

### 3.3 工具契约

| 工具 | 入参 | 返回 |
| --- | --- | --- |
| `agent_list` | — | `[{id,name,status,models?}]` |
| `agent_models` | `agent` | `{providers:[{id,name,models:[{id,name,value}]}], efforts[]}` |
| `agent_start` | `agent, prompt, cwd?, model?, effort?, mode?, sessionId?, planItem?` | `{runId, sessionId, branch, worktree, restored}` |
| `agent_status` | `runId` | `{status, startedAt, lastEventAt}` |
| `agent_wait` | `runId, timeoutMs?` | `{ok, status, result?, error?}` |
| `agent_send` | `runId, text` | `{ok}` |
| `agent_cancel` | `runId, reason?` | `{ok}` |
| `agent_set_model` | `runId, provider, model, effort?` | `{ok}` |
| `agent_transcript` | `runId, offset, limit` | 分页文本 |
| `git_diff` | `runId` | `{files, diffstat, patch?}` |
| `verify_run` | `runId, checks` | `{verdict, details}` |
| `update_plan` | `items: [{id?, title}]` | `{items}`（写入 `jobs.plan_json`，仅后台任务可用；**派活前必调**） |
| `run_in_background` | `objective?, maxRuns?` | `{jobId, status, note}`（自己判断活得长时转后台） |
| `ask_user` | `question, options?` | `{answer}` |

约定：

- `agent_start` 立即返回句柄，**不阻塞**；完成通知由 `agent_wait` 或事件流交付。
- 所有工具遇到业务失败返回 `{ok:false, error:{...}}`，**不抛裸异常**。
- `model` 参数用 `{provider, model}`；`value` 一律回传 `agent_models` 给的原文（不透明串，自己拼会失败）。
- **续用还是新开由 Brain 决定**：`chat/turn.ts` 把本 thread 最近的会话（`agent`、`sessionId`、`status`、`errorCode`、`label`、结果摘要）写进 user prompt，Pi 按「明确回指才续用，否则新开」的规则决定传不传 `sessionId`。
- **工具层兜底**：传了 `sessionId` 必须属于本 thread、同一 agent、同一 `cwd`，且对应 run 不在运行中；否则返回 `invalid_params` / `prompt_inflight`（可重试）。`agent_start` 返回的 `restored`（`resume` / `load` / `new`）只作反馈，不作为下次判断依据。

### 3.4 错误契约

```json
{"ok":false,"error":{
  "code":"provider_quota","provider":"deepseek-official","model":"deepseek-v4-flash",
  "retryable":true,"hint":"该 provider 额度耗尽，可换 model/provider 后重试","requestId":"<id>"}}
```

| code | retryable | 判定依据 | Pi 的动作 |
| --- | --- | --- | --- |
| `provider_quota` | ✅ | `turn failed: ... insufficient balance / quota / 402` | 换 provider → 换模型 |
| `provider_rate_limit` | ✅ | `429 / rate limit / too many requests` | 退避重试 |
| `provider_auth` | ❌ | `401/403 / auth / sign in required` | `ask_user` |
| `provider_unreachable` | ✅ | `can't reach / connection timed out / workspace routing discovery / ENOTFOUND、ECONNREFUSED` | 先修出网/代理，再重试 |
| `model_not_found` | ✅ | `model not found / no adapter / not supported when using` | 换模型 |
| `agent_offline` | ✅ | 进程启动失败 / probe 失败 | 换 agent |
| `agent_crash` | ✅ | 非 0 退出 / stdout 超限 | 换 agent（可抬额度一次） |
| `sandbox_denied` | ⚠️ | `operation not permitted` | `ask_user` 审批 |
| `timeout` | ✅ | 单 run 超 60 min | 换模型 / 重派 |
| `session_gone` | ✅ | resume 失败 | 新 session + 重放 brief，标注上下文重置 |
| `prompt_inflight` | ❌ | 并发冲突 | 等待后重试 |
| `invalid_params` | ❌ | 参数非法 | 修正参数 |

实现位置：`agent/errors.ts`，输入是 JSON-RPC error 或 `turn failed: ...` 字符串，输出上表结构。

**Agent 自报失败**（`classifyAgentSelfReport`）：有些 Agent 不报 ACP 错误，而是把失败写成正文、
仍以 `end_turn` 结束（实测 codex：“Codex can't reach chatgpt.com … (workspace routing discovery timed out)”）。
这类结果会被降级成 `failed` 并保留原文，避免 run 记成 `succeeded` 却什么都没有。判定宁漏不误：
仅限 `end_turn`、文本 ≤ 600 字、不含代码块、且**开头 240 字内**命中强信号；它从不因 Agent 自称成功而放行验收。

### 3.5 生命周期

```mermaid
flowchart TD
    A[job: queued] --> B[tick claim]
    B --> C["Pi: thread + plan_json + runs"]
    C --> D{还要派活?}
    D -->|是| E[agent_start → run]
    E --> F{run 结果}
    F -->|成功| C
    F -->|可重试| G["换模型/换 agent → 新 run"] --> C
    F -->|需要人| H["blocked + 通知（释放并发槽）"]
    D -->|否| I{require_verify?}
    I -->|通过| J["done + 通知"]
    I -->|未过| C
```

恢复规则：

1. 启动时 `runs.status IN ('starting','running')` → `interrupted`（终态）。
2. `jobs.status='running'` → 保留，下次 tick 继续。
3. Pi 靠 `chat_messages` + `jobs.plan_json` + `runs` 摘要恢复，不依赖进程内存。
4. 恢复失败 → `blocked('needs_human')`，不静默。

---

## 4. 数据模型（主干 7 张 + Step 6 的 A2A 4 张）

```sql
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  command TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'discovered',
  capabilities TEXT,
  model_options TEXT,
  model_provider TEXT,
  model_id TEXT,
  reasoning_effort TEXT,
  network_mode TEXT NOT NULL DEFAULT 'agent-managed',
  allowed_domains TEXT,
  allowed_write TEXT,
  catalog_id TEXT,
  catalog_version INTEGER,
  variant_id TEXT,
  last_probe_at TEXT,
  last_probe_error TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  vcs TEXT NOT NULL,
  allowed_paths TEXT NOT NULL,
  isolation TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE chat_threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  job_id TEXT REFERENCES jobs(id),
  status TEXT NOT NULL,
  worktree TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'workspace-write',
  run_settings TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES chat_threads(id),
  run_id TEXT REFERENCES runs(id),
  seq INTEGER NOT NULL,
  turn_seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  detail TEXT,
  agent_name TEXT,
  status TEXT,
  finalized_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  job_id TEXT REFERENCES jobs(id),
  thread_id TEXT NOT NULL REFERENCES chat_threads(id),
  step_seq INTEGER NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  executor_kind TEXT NOT NULL DEFAULT 'local',
  peer_id TEXT,
  remote_task_id TEXT,
  remote_context_id TEXT,
  remote_state TEXT,
  event_cursor TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  cwd TEXT NOT NULL,
  branch TEXT,
  base_ref TEXT,
  session_id TEXT,
  model_provider TEXT,
  model_id TEXT,
  reasoning_effort TEXT,
  permission_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  stop_reason TEXT,
  error_code TEXT,
  error_message TEXT,
  error_retryable INTEGER,
  result_text TEXT,
  transcript_ref TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  prompt TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES chat_threads(id),
  plan_json TEXT,
  status TEXT NOT NULL,
  blocked_reason TEXT,
  budget_json TEXT NOT NULL,
  require_verify INTEGER NOT NULL DEFAULT 1,
  deadline_at TEXT,
  notify_json TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  last_tick_at TEXT,
  tick_owner TEXT
);

CREATE TABLE workspace_leases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  mode TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT,
  base_ref TEXT,
  holder_agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  released_at TEXT
);
```

索引：

```sql
CREATE INDEX idx_agents_status           ON agents(status);
CREATE INDEX idx_jobs_status_created     ON jobs(status, created_at);
CREATE INDEX idx_threads_updated         ON chat_threads(updated_at DESC);
CREATE UNIQUE INDEX uq_messages_thread_seq ON chat_messages(thread_id, seq);
CREATE INDEX idx_messages_thread_seq     ON chat_messages(thread_id, seq);
CREATE INDEX idx_runs_job_step           ON runs(job_id, step_seq);
CREATE INDEX idx_runs_status_started     ON runs(status, started_at);
CREATE UNIQUE INDEX uq_runs_thread_step  ON runs(thread_id, step_seq);
CREATE INDEX idx_leases_status           ON workspace_leases(status, acquired_at);
CREATE UNIQUE INDEX uq_leases_active_write
  ON workspace_leases(path) WHERE released_at IS NULL AND mode = 'write';
```

不变量：

> A2A 的四张表（`a2a_peers` / `a2a_peer_certs` / `a2a_connections` / `a2a_tasks`）在 Step 6 追加，见该步；`runs` 同时新增 `remote_agent`。

1. `run` 终态不可回退；重试 = 新 run。
2. 没有 `parent_run` / `depends_on`；并行 = Pi 同一轮多次 `agent_start`。
3. `jobs.plan_json` 只用于展示：runtime 不据此调度，状态由绑定到该项的 `run` 推导（`runs.plan_item`）。
4. `runs.idempotency_key` 唯一 → 重启重放不重复副作用。
5. 同一 worktree 同时最多 1 个写租约。
6. `require_verify=1` 时，最近 run 必须 verify pass 才能 `done`。
7. 连续 3 run 无 diff 且同 error_code → `blocked('no_progress')`。

---

## 5. 实施计划

### Step 1：清场 + 新基线

**目标**：删掉旧世界，建出新库；不写业务逻辑。

**数据清理**

```sh
rm -rf ~/.hubagent/{state.db,state.db-shm,state.db-wal,worktrees,transcripts,artifacts,probe}
# 保留 ~/.hubagent/pi-agent、~/.hubagent/token
```

**删除（按目录）**

| 组 | 路径 |
| --- | --- |
| 领域 | `domain/*`（7 个） |
| 迁移 | `storage/migrations/*`（30 个） |
| 存储 | `storage/rebuild.ts`、`storage/write/{events,projections,a2a-remotes}.ts`、`storage/queries/{state,tasks,evidence,execution-resume,events,a2a-remotes}.ts` |
| 编排 | `runtime/{brain-run,brain-loop,acceptance,approval,decision-queue,decision-record,resume-execution,task-files,clarify,labels,acp-run,acp-retry}.ts`、`runtime/recovery/*`、`runtime/scheduler/*`、`runtime/dispatch/*`、`runtime/selection/select.ts`、`runtime/workspace/{deliver,finalize,parallel}.ts`、`bench/*` |
| A2A | `runtime/a2a-*.ts`、`runtime/remote-*.ts`、`adapters/a2a/*`、`interfaces/a2a/*`、`interfaces/http/a2a.ts` |
| 前端 | `features/tasks/*`、`features/approvals/*`、`features/inbox/DecisionBody.tsx`、`features/connections/*`、`routes/{TasksRoute,ApprovalsRoute}.tsx`、`components/ui/ApprovalCard.tsx` |
| 测试 | `test/unit/{a2a-*,remote-*,brain-remote,config-a2a,hub-a2a-config,state-machine,schema,invariants,storage,acceptance*,approval,brain-run,brain,meta-tools,scheduler,dispatch,recovery,parallel,resume-execution,task-files,verification,diff-scope,merge,side-effect,no-progress,escalation,decision-lease,idempotency,domain-fixtures}`、`test/fixtures/a2a-tls/*`、`test/manual/{real-brain-smoke,kill9-test,kill9-child}.ts`、`tests/e2e/{task-detail,connections}.spec.ts` |
| 文档 | `PLAN.md`、`PLAN-A2A*.md`、`PLAN-CHAT-*.md`、`PLAN-AGENT-*.md`、`PLAN-CONSOLE-INTERACTION.md`、`PLAN-CROSS-MACHINE-WORKSPACE.md`、`BRAIN-PI.md`、`UI-P0-REPORT.md`、`WEB-CONSOLE-PLAN.md`、`REAL-HARNESS-BENCH.md` |

**保留 ADR 目录**，另加 `docs/adr/0041-runs-first-architecture.md`（记录这次转向的原因）。

**新增**

| 文件 | 内容 |
| --- | --- |
| `storage/schema.ts` | 上面 7 表 DDL + 索引 |
| `storage/migrate.ts` | 改写为「幂等建全表」 |
| `seed/agents.ts` | `workbuddy` / `dsh` / `hermes` 三条（dsh 命令带 `DSH_PERMISSION_MODE=danger-full-access`） |
| `policy/permission-mode.ts` | 从 `domain/status.ts` 搬 `PermissionMode` / `PERMISSION_MODES` |

**改**

- `storage/queries/chat.ts`：去掉 `goal_id` / `task_id`
- `interfaces/http/app.ts`：删 `/tasks*`、`/approvals`、`/executions/*`、`/clarifications/*`
- `interfaces/cli/cli.ts`：删 `task/events/evidence/retry/answer/clean/decisions/approval/rebuild-projections`
- `shared/config.ts`：删 `a2a` 段
- `interfaces/http/server.ts`：删 a2a listener/registry 装配
- `package.json`：`verify` 暂时摘掉 `arch`

**验收**

```sh
ha init --json
sqlite3 ~/.hubagent/state.db ".tables"        # 恰好 7 张
sqlite3 ~/.hubagent/state.db "select name,status from agents"   # 3 条
pnpm typecheck                                 # 允许红
```

**不碰**：`agent-host`、`adapters/acp`、`sandbox`、`workspace/lease` 的行为。

---

### Step 2：承重墙移植 + runs 落地

**目标**：把执行能力搬到新目录，`runs` 可写可读。

**2a 目录重排（单独一个 commit，只有路径变化）**

```
agent-host/*        → agent/host/*
adapters/acp/*      → agent/acp/*
agent-registry.ts   → agent/registry.ts
agent-probe.ts      → agent/probe.ts
agent-discovery/*   → agent/discovery/*
agent-adopt.ts      → agent/adopt.ts
runtime/chat/*      → chat/*
runtime/model-config/* → brain/model-config/*
sandbox/*           → sandbox/*（不动）
runtime/workspace/{lease,materialize,bundle,session,project,git,allowlist,redact,secret-path,types} → workspace/*
runtime/verify/runner.ts → verify/runner.ts
```

**2b 新增**

| 文件 | 内容 |
| --- | --- |
| `runs/types.ts` | `RunStatus` / `RunRecord` / `RunError` |
| `runs/ledger.ts` | `createRun` / `finishRun` / `markInterrupted`（唯一写入口） |
| `runs/store.ts` | 查询：按 job / thread / status |
| `runs/transcript.ts` | append 事件、分页读取 |
| `agent/errors.ts` | `turn failed:` / JSON-RPC → 错误码映射 |

**2c 改 ACP 客户端**

- `agent/acp/client.ts`：
  - `newSession` 返回并保留 `configOptions`
  - 新增 `setConfigOption(configId, value)`
  - 新增 `resumeSession(sessionId, cwd)`
  - `session/close` 保持能力检测
- `agent/probe.ts`：把 `configOptions` 写入 `agents.model_options`

**验收**

- `agent_probe` 打通 dsh，`agents.model_options` 有 3 个模型 + 4 档 effort
- 单测：`runs-ledger`（终态不可回退、幂等键冲突）、`errors`（12 个错误码映射）、`acp-client`（setConfigOption / resume）

**不碰**：Pi、HTTP、UI。

---

### Step 3：工具 + Pi 换脑 → 交互可用

**目标**：一个会话里能派活、能看到结果、能失败后换模型续跑。

**新增 `tools/`（每工具一个文件）**

`agent-list.ts`、`agent-models.ts`、`agent-start.ts`、`agent-status.ts`、`agent-wait.ts`、`agent-send.ts`、`agent-cancel.ts`、`agent-set-model.ts`、`agent-transcript.ts`、`git-diff.ts`、`verify-run.ts`、`ask-user.ts`、`index.ts`（注册表）

**重写 brain**

| 文件 | 改动 |
| --- | --- |
| `brain/pi/prompt.ts` | 系统提示：工具清单 + 失败应对（换模型/换 agent/问人）+ 「不要自述完成」 |
| `brain/pi/meta-tools.ts` | 换成真工具，删除 `revise_plan / delegate_task / await_any / cancel_task / accept / reject` |
| `brain/pi/pi-brain.ts` | 只负责「跑一轮 + 流式回传」，不含编排 |
| `brain/types.ts` | 去掉 `BrainAction` / `SubtaskView` 等任务类型 |
| `brain/create-brain.ts` | 简化 |
| 删除 | `brain/snapshot.ts`、`brain/validate.ts`、`brain/scripted-brain.ts` |

**chat 拆分**（`chat-service.ts` 1079 行 → 3 个文件）

| 文件 | 职责 |
| --- | --- |
| `chat/threads.ts` | 创建/列表/归档/标题 |
| `chat/run.ts` | 一轮对话：落用户消息 → 跑 Pi → 工具 → 落消息 |
| `chat/stream.ts` | SSE：`message.delta` / `tool.update` / `run.update` / `turn.end` |

**消息写入规则**（方案 B）

1. 文本 delta：首 delta 插行并分配 `seq`，后续累加 `content`，`finalized_at` 保持 null。
2. 文本块/轮结束：`finalized_at=now()`。
3. 工具：插 `kind='tool'`、`status='running'`；`tool_call_update` 就地更新；结束时写 `detail` + `status` + `finalized_at`。
4. `seq` 由每 thread 单写者分配（唯一索引兜底）。
5. 启动扫描 `finalized_at IS NULL` → 文本补时间戳、工具置 `error` + `interrupted`。
6. 重连：客户端带 `sinceSeq` 拉增量。

**HTTP 新增**

- `POST /api/v1/chat/threads/:id/messages`（已有，改内部）
- `GET /api/v1/runs/:id`
- `GET /api/v1/runs/:id/transcript?offset=&limit=`
- `GET /api/v1/agents/:name/models`

**UI**

- `features/chat/ChatView.tsx`：渲染工具卡（状态的 running/ok/error）、失败卡片带「换模型重试」按钮
- 新增 `features/chat/ToolCard.tsx`、`features/chat/RunBadge.tsx`

**验收（e2e）**

1. 派活成功：一条 `runs` 记录 + 工具卡 ok
2. **模拟 `Insufficient Balance` → 自动换模型 → 第二个 run 成功**，UI 显示「第 1 次失败(额度) → 已换模型」
3. 取消：`stopReason=cancelled`，run 落 `canceled`
4. resume：杀掉 agent 进程后 `agent_start` 命中 `session_gone` → 走 resume 成功

**不碰**：jobs / tick / A2A。

#### Step 3 进展（已落地）

- **tools/**：12 个工具 + `registry.ts`（装配，非 barrel）：`agent-start/status/wait/send/cancel/set-model/models/list/transcript`、`git-diff`、`verify-run`、`ask-user`；另有 `fold.ts`（ACP 事件 → 工具卡/思考/输出）、`model-options.ts`（解析 `model_options` 的不透明 `value`）。
- **执行器**：新增 `agent/executor.ts`（`RunExecutor`）。`start()` 立即返回 runId，prompt 后台跑；终态写 `runs` + transcript；`wait/cancel/cancelThread/setModel`。所有失败经 `agent/errors.ts` 归一为结构化 `RunError`。
- **brain**：`brain/types.ts` 改为 `run(input, sink)`；`pi/pi-brain.ts` 直接带工具跑一轮；`pi/prompt.ts` 写「工具清单 + 失败应对（换模型/换 agent/问人）+ 不自证完成」；删除 `meta-tools.ts`、`result-text.ts`、`create-brain` 里的 scripted 分支。
- **chat**：`chat-service.ts` 拆为 `threads.ts`（会话本体）/ `run.ts`（`ChatService`：一轮对话）/ `stream.ts`（SSE）；消息按方案 B（`seq` 单写者分配、`finalized_at`、`status`）。`storage/queries/chat.ts` 按新 schema 重写，并加 `sweepUnfinalizedMessages` 启动收敛。删除 `event-sink.ts` / `agent-outputs.ts` / `history-results.ts`。
- **HTTP**：新增 `GET /api/v1/runs/:id`、`GET /api/v1/runs/:id/transcript`、`GET /api/v1/agents/:name/models`、`POST /api/v1/chat/threads/:id/answers`（回答 `ask_user`）；删除 tasks/approvals/clarifications/executions/events/a2a 路由。旧控制台仍拉 `/tasks`、`/approvals`，先返回空集合过渡（Step 5 删除）。
- **server/CLI**：`server.ts` 去掉 a2a / 调度器 / 恢复扫描，启动只做「残留 run → interrupted」「未定稿消息收敛」；`cli.ts` 收敛为 `web/init/doctor/config/logs/maintenance/clean/agent *`。
- **架构守护**：`.dependency-cruiser.cjs` 按新分层重写（R2/R5/R6/R8/R9 + runs/storage/tools/chat 反向依赖）。

**与计划的偏差**：
1. `storage/queries/chat.ts` 的 `listChatMessages` 额外接受 `before`（时间戳）游标，兼容旧前端的「加载更早」；新代码用 `beforeSeq`。
2. 旧控制台里 tasks/approvals/connections/任务详情暂时置空或占位（Step 5 重做 run 视图），以保持 `pnpm typecheck` 绿；聊天主路径（发消息 / SSE / 工具卡 / ask_user）已接新模型。
3. `registry.recordAgentProbe` 修复了一个既有 bug：SQL 引用 `@modelOptions` 但未绑定。

**验收（自动化）**：`pnpm typecheck` / `pnpm lint`（0 error）/ `pnpm arch` / `pnpm test:unit`（386 passed）全绿；新增/重写 `chat`、`pi-brain`、`model-options`、`http`、`maintenance`、`agent-presence*` 单测。

**待手工 e2e**（DoD §Step 3）：派活 → 额度不足 → 换模型续跑 → 成功；取消；resume。需要真实 dsh 与耗尽额度的 provider，留待联调。

---

### Step 4：批处理 → 无人值守可用

**新增 `jobs/`**

| 文件 | 职责 |
| --- | --- |
| `jobs/store.ts` | CRUD + `claim` / `release` |
| `jobs/tick.ts` | 每 5s：claim → 跑一个 Pi 轮次（≤10 min 切片）→ 释放 |
| `jobs/policy.ts` | 预算 / 重试链 / 空转闸 / verify 闸 |
| `jobs/reaper.ts` | 启动恢复：`runs` 置 interrupted，`jobs` 可续 |
| `jobs/notify.ts` | 发 SSE 事件；前端用 Web Notification + title 计数 |

**关键实现点**

- `claim`：`UPDATE jobs SET tick_owner=?, last_tick_at=? WHERE id=? AND (tick_owner IS NULL OR last_tick_at < ?)`，防双 daemon。
- 每 tick 只跑**一轮**，会话里 Pi 说「还要继续」就留到下一 tick，避免单 tick 无限长。
- 预算：`COUNT(runs WHERE job_id=?)` 与 `now-started_at` 检查在 `agent_start` 内执行（工具层，不是提示词层）。
- 清单闸门：后台任务未 `update_plan` 时 `agent_start` 返回 `plan_required`（可重试）；`planItem` 不在清单里返回 `invalid_params` 并给出可用 id。
- 让路：`isThreadBusy` 为真（交互回合在跑）时 tick 跳过该 job，下一轮再来。
- `require_verify=1`：`job_done` 前检查最近 run 的 verify。
- 空转：比较最近 3 个 run 的 `changedFiles` 与 `error_code`。
- 越界（装依赖/出网/HOME 外写）→ `blocked('needs_human')`，不是 failed。

**UI**

- 没有独立的「后台任务」页/菜单：job 就是会话的属性。**job 只在用户确认计划后才创建**，之后输入框上方固定一条可折叠的任务条（状态、清单、绿勾/转圈/灰点、用时）。
- 入口只有一条：**Pi 自主**。`run_in_background` 让模型自己判断「还得跑很久」就转后台；必须携带 3–8 项拆解计划。工具先把计划作为一张「等待你处理」卡片落到会话里并阻塞，用户点「同意」才建 job（清单预置）、任务条此时才出现；点「拒绝」则不建 job、计划取消。没有手动按钮，也没有独立页面。
- 任务条只读：暂停/加预算/重试都不暴露；`blocked` 时用户在该会话里说一句话即恢复（服务端在 `POST /chat/threads/:id/messages` 里重新入队）。
- 对话过程区按 `runId` 聚成**可折叠 lane**：头部显示「<agent> 运行中 / 已完成 / 失败」（状态只由**该 lane 自己的消息**推导——`agent_start` 立即返回，run 可能晚于回合结束；回合状态同样看「还有没有步骤在跑」，不看最终正文有没有定稿）+ 步数，该 run 的思考 / 工具 / 输出缩进其下。**过程区与 lane 都默认收起**（运行中也不自动展开）：折叠头已经给出状态 / 步数 / 用时，要看细节再点。**编排者自己的思考/正文同样按卡切段**（`chat/turn.ts` 的 `seal`）：无 `runId` 的卡（派活/继续/提示/提问）落下时封口当前段，下一段新开一行，时间线读作「思考 → 派活 → 思考」；带 `runId` 的 agent 行不切段，避免 agent 的进度把正在流式的一段思考截断。折叠的 lane 在头部下方仍显示该次运行的**结果摘要**（最后一段输出，两行截断）。
- **回答澄清卡不产生回声消息**：`POST /chat/threads/:id/answers` 只把 `answer` 写回问题卡的 `detail`（`status: ok`），不再追加一条 `role:user` 的 text 消息，也不新开 turnSeq。下一轮上下文由 `conversationOfMessages` 从 `detail.answer` 还原成一条用户发言。
- **job 在跑就留住会话流**：后台 job 的回合每 tick 都会收尾（`runTurn` 写 `completed`），但 run 的思考/工具是在两次 tick 之间由 `execute` 写进消息表的。`createThreadStream` 的关流条件因此是「线程不是 active **且** `isJobRunningForThread` 为假」；前端在 `status: completed` 帧上也不主动关（除非本会话没有在跑的 job）。界面用 `working() = busy() || jobActive()` 表示「会话在忙」，输框/停止按钮据此切换，避免 tick 之间闪烁。
- **滚动是「跟底意图」而不是「新消息就贴底」**：只有视口贴底（阈值 24px）时内容增长才跟随；往上翻历史后不再被后台更新拽回底部。实现见 `features/chat/scroll-follow.ts`（rAF 合并 + scroll 事件采样）。
- **回合对象按需复用**：`turns()` 只在某回合的消息列表真的变了才重建该回合对象，避免每帧 SSE 让所有回合的子 memo（含 Markdown 解析）重跑；消息合并走尾部命中 + 二分插入，不再每帧整表排序。
- 侧栏会话行按 job 状态显示转圈（跑）或「需要你」点（`blocked`），优先于线程自己的 `active`。
- **会话摘要走事件流，不轮询**：`GET /api/v1/jobs/stream` 就是控制台的事件流（`snapshot` + `job` + `thread`）。`thread` 帧是会话摘要增量，服务端按 `chat_threads.updated_at` 的 `(updated_at, id)` 水位每 400ms 推一次（与 `chat/stream.ts` 推消息同一套做法，不依赖每个写库点发通知）；客户端 upsert 后按 `updatedAt` 重排，重连时用 `snapshot.threads` 重新对齐。所以「回合结束后侧栏还转圈」不会再有，也不再需要 `GET /chat/threads` 轮询。

**HTTP / CLI**

- `POST /api/v1/jobs`（自然语言 + 项目/会话 + 预算）
- `GET /api/v1/jobs`、`GET /api/v1/jobs/:id`
- `POST /api/v1/jobs/:id/{pause,resume,cancel,budget}`
- CLI：`ha job {new,list,show,pause,resume,cancel,budget}`

**验收**

1. 丢一句自然语言 → job 自动拆解并跑完，`done`
2. `kill -9` daemon 后重启 → job 继续，无重复副作用（幂等键生效）
3. 预算耗尽 → `blocked('budget_exhausted')` + 通知 + 可一键加预算
4. 连续 3 次无 diff → `blocked('no_progress')`
5. `maxParallel=5` 生效：6 个 job 同时提交，只并发 5

**不碰**：A2A。

#### Step 4 进展（已落地）

- **`jobs/`**：
  - `store.ts`：`createJob/getJob/listJobs/activeJobs/countRunningJobs` + `claimJob/releaseJob`（双层防重入；DB `tick_owner` + 过期窗口）+ `updateJob/addJobBudget`。
  - `policy.ts`：`evaluateBudget`（maxRuns / maxWallClock）、`detectNoProgress`（最近 3 个 run 无改动且同错误）、`completionGate`（最近 run 必须 succeeded；`require_verify=1` 时 verify=fail 拦下）、`listJobRunSummaries/renderRunSummary`（给无状态 Pi 的“上一轮进展”）。
  - `tick.ts`：`JobsRunner`。每 5s 领一批 job，**每 job 每 tick 只跑一轮**；进程内 `inFlight` + DB claim 双层并发保护；`maxParallel` 默认 5。
  - `reaper.ts`：启动调用 `markInterrupted` + `sweepUnfinalizedMessages` + 清 job 占位。
  - `notify.ts`：进程内 job 通知总线（`/api/v1/jobs/stream` 订阅；UI 徽标/通知留 Step 5）。
- **回合复用**：抽出 `chat/turn.ts`（`runTurn`），交互 `chat/run.ts` 与 `jobs/tick.ts` 共用同一套工具/消息写入；批处理模式 `ask_user` 不阻塞，直接置 `needsHuman → blocked`。
- **预算闸门在工具层**：`agent_start` 检查 `ToolContext.budget`（`maxRuns` / 墙钟），超额返回 `budget_exhausted`，不把预算写进提示词。
- **完成判定**：一轮结束若「没有新派活 + 没有在跑 run」→ 过闸门（`completionGate`）后 `done`；`0 run` 且 Pi 直接给出结论也视为完成。否则留待下一 tick（Pi 靠 `runs` 摘要重建上下文）。
- **HTTP**：`POST/GET /api/v1/jobs`、`GET /api/v1/jobs/:id`、`GET /api/v1/jobs/stream`（SSE）、`POST /api/v1/jobs/:id/{pause,resume,cancel,budget}`。
- **CLI**：`ha job new/list/show/pause/resume/cancel/budget`。
- **schema**：`SCHEMA_VERSION=002-jobs`；`runs` 增加 `changed_files` / `verify_verdict` / `verify_json`（仍为 7 张表）。`migrate` 增加幂等补列，旧 dev 库不会被 `IF NOT EXISTS` 卡住。
- **启动**：`startHub` 先 `recoverJobs`，再装配共享 `RunExecutor` + `brain` + `ChatService` + `JobsRunner`（`jobsIntervalMs=0` 可关）。

**与计划的偏差**：
1. 计划写“每 tick 一轮；Pi 说还要继续就留到下一 tick”，但未定义「完成」信号。实现采用「本轮未派活且无在跑 run → 过闸 done」的约定（无需新增 `job_done` 工具）。
2. `require_verify=1` 采用「最近 run 必须 succeeded；若跑过 `verify_run` 且结论为 fail 则拦下」的宽松口径（避免默认 job 因没跑验收而被永久 blocked）。
3. 验收结论落在 `runs.verify_verdict`（`verify_run` 工具写），而不是新增表——保持 7 表不变量。
4. `changed_files` 由执行器在 run 结束时写入，供空转闸统计。

**验收（自动化）**：`jobs.test.ts` 13 个用例（store / policy / tick / reaper），覆盖 `maxRuns`、墙钟、空转闸、`completionGate`、`maxParallel=5`（6 job 只起 5）、reaper 收敛。`pnpm typecheck / lint / arch / test:unit`（399 passed）全绿。

**待手工联调**（DoD §Step 4）：kill -9 后续跑、真实 provider 的自动拆解、通知授权（Web Notification）。需要真实 dsh。

---

### Step 5：UI 收尾

**新增**

- `features/jobs/{JobsView,JobRow,JobBudgetDialog}.tsx`
- `features/runs/{RunList,RunDetail(内联展开)}.tsx`
- `routes/JobsRoute.tsx`
- 侧栏：`会话 / 任务(Jobs) / Agent / 设置`
- `ChatView` 增「转后台」按钮（thread → job）

**删除**：`features/agents/office/*`（3D 舞台，依赖 dispatch 语义；如要保留需另立项）

**视觉**

- badge：`document.title` 前缀未读数
- 通知：`Notification` API，需用户授权；失败降级为 badge

**验收**

- `pnpm build:web` + `pnpm test:visual` 快照重生成
- 桌面 1280 与 1440 两档无溢出
- e2e：badge 计数、通知触发（stub Notification）。

#### Step 5 进展（已落地，后端配套）

- **对话页重写** `features/chat/ChatView.tsx`：渲染新消息模型 `text / thought / tool / notice / error / ask_user`；工具卡带 `status`（running/ok/error）与可展开的 command/output；失败行带「重试」（= `resume`）。删除了任务 lane 体系（`run-model.ts`）、`RunDock.tsx`、`shared/attention.ts` 与其测试。
- **任务条（取代 Jobs 页）**：会话里有 job 时，输入框上方固定一条可折叠清单（绿勾 / 转圈 / 灰点 / 用时）；转后台只由 Pi 决定（`run_in_background`），不再有手动按钮，也没有 `/jobs` 页面。后端新增 `GET /api/v1/jobs/:id/runs`（带 `agentName`）。
- **store** `app/store.tsx`：去掉 tasks/approvals/decisions/events 与 `/events/stream`，改为 `jobs` + `/api/v1/jobs/stream`（snapshot + job）；`jobBadge` 计 blocked，写 `document.title` 前缀；blocked 首次出现时发 Web Notification（需授权，拒绝则降级为 badge）。侧栏会话行按 job 状态显示转圈/需要你。
- **导航**：`AppLayout` 标题/命令面板、`Sidebar` 导航改为 会话 / 任务(Jobs) / Agent / 设置；侧栏 Jobs 行带 blocked 计数。
- **API**：`ChatMessage` 改为新 kind + `status/runId/seq/turnSeq/finalizedAt`；新增 `jobsApi` / `runsApi`；`chatApi.answer` 改走 `/answers`。
- **权限档中途可改**：输入框左侧的权限选择不再因 `busy()` 禁用（服务端 `ChatService.setPermissionMode` 本来就没有 idle 守卫）。`chat/turn.ts` 的 `ToolContext.permissionMode` 改成**按需读库**的属性，所以回合进行中改档位对**后续**工具调用立刻生效；已经跑起来的 agent 进程不受影响——沙箱档位在 spawn 时定死（见 ADR 0036）。
- **求助卡选项**：`ask_user` 的 options 不再用定高居中的小胶囊，改为整行、左对齐、可换行的按钮——选项经常是一整句中文，定高会溢出边框。
- **i18n**：新增 jobs/chat 文案（en + zh）；zh 文案遵守自带字体子集（`cjk-chars.txt`），未重新生成字体。

**与计划的偏差**：
1. `features/agents/office/*`（3D 舞台）当时**保留**未删，后来在 ADR 0042 中整体删除，`/agents` 改为 2D 传送带（`features/agents/stage/**`），数据只用 `GET /api/v1/agents/activity`。
2. `shared/api.ts` 里旧的 task/approval/delivery 方法与类型暂留（无调用方、指向已移除端点），属于待清理的死代码。
3. 旧 `/tasks`、`/approvals` 空集合兼容端点仍在（后端），Step 5 之后已无 UI 依赖，可在后续删除。

**验收（自动化）**：`pnpm typecheck / lint（0 error）/ arch / test:unit（362 passed）/ build:web` 全绿。视觉快照（`test:visual`）未重生成。

**待手工**：桌面 1280/1440 无溢出、badge 计数与通知授权、真实 e2e（派活 → 换模型 → 转后台 → job 跑完）。

---

### Step 6：A2A 重写

**目标**：跨机器派活 = `runs.executor='peer'`，与本地混排。

**新增**

| 文件 | 职责 |
| --- | --- |
| `runs/executor-peer.ts` | 出站：发 A2A、订阅事件、写回 run |
| `runs/executor-local.ts` | 把现有 ACP 执行路径收敛成一个 executor 接口 |
| `a2a/{card,client,server,peers,mtls,mapping,ingest}.ts` | 从 tag `pre-runs-first` 取回，去掉任务域依赖 |
| `a2a/state.ts` | A2A wire 状态 ↔ `runs.status` 映射（保留 `input-required ↔ blocked`） |

**改**

- `schema.ts` 增加 `a2a_peers`、`a2a_peer_certs`、`a2a_connections`、`a2a_tasks(run_id)`
- `tools/agent-start.ts`：`executor` 参数；`agent_start(executor:'peer:xxx')`
- `tools/agent-wait.ts`：远端完成靠事件 + 对账 tick
- `interfaces/http/server.ts`：重新装配 listener

**对账**

- 出站：`runs.remote_state` + `event_cursor`，tick 拉增量
- 入站：`a2a_tasks` → 建 `run(executor='local', origin=inbound)` → 执行 → 回推

**验收**

1. 本地 + 远程混排：一个 job 里两个 run 分属不同机器
2. 对端离线 → `agent_offline`（可重试），不是 failed
3. 入站任务在人不在时 `input-required` → 本机 `blocked` + 通知

---

#### Step 6 进展（已落地）

- **执行器分两层**：`runs/executor.ts` 定义 `RunExecutor` 接口 + `ExecutorRouter`（按 `agent_start.executor` 分派；`wait / cancel / set-model` 按库里那条 run 的 `executor_kind` 找回执行器）；原 ACP 执行器移到 `runs/executor-local.ts`（`LocalRunExecutor`，行为不变）。
- **远端执行器** `runs/executor-peer.ts`：`send` 成功后才落 run（`executor_kind='peer'`），后台轮询对账写 `remote_state`；`input-required / auth-required` 不算失败（run 保持 running，`needsHuman=true` + 通知）；对端不可达 → **不建 run**，返回 `agent_offline`（可重试）。
- **`a2a/`**：`card`、`client`（返回 wire 状态 + 末尾文本 + 交付物）、`mtls`、`fingerprint`、`peers`（入站身份，证书指纹落 `a2a_peer_certs`）、`connections`（出站目标，token 只存密文）、`transport`（按连接缓存客户端）、`task-store`（SDK TaskStore + `run_id` 回填 + 启动收敛）、`state`（wire ↔ runs 映射）、`ingest`（入站 task → 本地 run + SDK `AgentExecutor` 胶水）、`server`（独立端口 + Peer 鉴权 + mTLS fail-closed）、`runtime`（启停/状态）。
- **schema**：`SCHEMA_VERSION='004-a2a'`；新增 `a2a_peers` / `a2a_peer_certs` / `a2a_connections` / `a2a_tasks`（含 `run_id`）；`runs` 增加 `remote_agent`（远端 agent 名，本地只放 `peer:<id>` 占位 agent 行满足外键）。表数 7 → 11。
- **工具 / HTTP**：`agent_start` 增 `executor`（`'local'` / `'peer:<id>'`）；`agent_list` 带 `peers`；`agent_status` 带 `executor / remoteState / remoteAgent`；远端 run 的 `git_diff` / `verify_run` 明确拒绝（改动在对端）。HTTP 新增 `/api/v1/a2a/{status,listener/start,listener/stop,peers,connections}`；`startHub` 读 `config.toml` 的 `a2a` 段装配监听面，启动失败只记状态、不拖垮本地控制台。
- **配置**：`a2a` 增 `inboundRepoRoot` / `inboundAgent` / `inboundPermissionMode`。
- **修复既有 bug**：`createRun` 之前忽略调用方预生成的 `runId`，导致工具卡与 `runs.id` 不一致；`CreateRunInput.id` 现在生效。

**与计划的偏差**：

1. `a2a/` 额外拆出 `connections.ts`、`transport.ts`、`runtime.ts`、`task-store.ts`、`fingerprint.ts`；`mapping.ts` 并入 `state.ts`。**没有**恢复 snapshot 工作区、远程探测（probe）与入站设置表——入站目录/agent 走 `config.toml`。
2. 远端执行器位于 `runs/executor-peer.ts`，但只依赖注入的 `PeerTransport`，不 import `a2a/client`（否则 `runs → a2a` 与 `a2a → runs` 成环）。`runs` 只额外引用无依赖的 `a2a/state.ts`；架构规则 R15 明确放行它、禁止其它 a2a 模块（新增 R14/R16）。
3. 入站任务不再建 Goal/Task 状态机：`a2a_tasks` 只做 SDK 投影，本地真相是一条普通 `run`（挂自动创建的会话上）；「人不在 → input-required」按「本地 run 因 `provider_auth` / `sandbox_denied` 无法继续」上报，并在该会话落一条 `notice`（UI 的 blocked 徽标仍只统计 job）。
4. `a2a_peers` 的证书指纹改由 `a2a_peer_certs` 承载（一个 peer 可多张），不再用单列 + 部分唯一索引。
5. 出站连接令牌加密复用 `shared/secret-box.ts`（`~/.hubagent/a2a-secret.key`），与旧版同口径。

**验收（自动化）**：`pnpm verify`（typecheck / lint / arch / contrast / build:web / test:unit = 377 passed）全绿；`pnpm test:e2e` 12 passed；`pnpm test:visual`（axe）35 passed。新增单测：`a2a-state`、`a2a-peers`、`a2a-connections`、`a2a-task-recovery`、`a2a-http`、`runs-executor-peer`（成功 / 离线不落 run / input-required / 取消）、`runs-executor-router`。

**待手工联调**（DoD §Step 6）：两台机器互加 peer / connection 后跑「同一 job 两个 run 分属不同机器」；对端离线返回 `agent_offline`；对端要人时本机看到通知；真实 mTLS 证书链。

**收尾（本次）**：

- `pnpm verify` 恢复 `arch`（Step 1 曾暂时摘掉）。
- 集成测试：`test/integration/run-lifecycle.test.ts`（真 ACP mock agent + 假 provider，成功 / 取消 / 失败三类终态，含 transcript 与改动文件证据）与 `job-restart.test.ts`（文件库重开模拟崩溃恢复：run → interrupted、消息定稿、占位清空、可重新 claim；同一幂等键不产生第二条 run）。
- E2E 重写：`console.spec.ts` 对齐当前形态（历史 / 流式追加 / 输入框 / 设置 / 受阻任务标题计数）；新增 `job-dispatch.spec.ts`（任务条清单与进度）与 `model-fallback.spec.ts`（失败行 Retry = resume）。删除 `transcript-scroll` / `transcript-window`（它们断言的客户端窗口化与 `data-turn` 已随 ChatView 重写移除）；`run-settings` 删掉「验收通过 / 导出补丁」用例（功能已移除）。
- 历史分页：一次回看丢内容的原因是**按行截断**——一个回合常有一两百行（每个 agent 的思考/工具/输出各一行），`limit=200` 会把开头切掉，表现为「没有提问的回答」。现在 `getThread` 按**回合边界**分页（窗口切到回合中间时向前补齐该回合，`TURN_HEAD_PAGE=500` 分块回查），返回 `hasMore` + `oldestSeq`；前端「加载更早」用 `beforeSeq` 游标，插入后保持视口位置。回归用例：`packages/hub/test/unit/chat.test.ts`「分页不切断回合」。
- 视觉：`tests/visual/console.spec.ts` 改为当前页面（chat / settings / registry / agents），删除 tasks / approvals / connections；本地基线用 `VISUAL_SNAPSHOTS=1 pnpm test:visual:update` 重生成（基线不入库）。
- 文档：`ARCHITECTURE.md` 的模块树、§4.1 职责表、启动序列、§11.3 表清单、§11.4/§11.5 已按 runs-first 对齐。

**仍属手工**：真 provider 的「通宵 job」、跨机真机联调、macOS kill -9 + 真 daemon 的端到端。

---

## 6. 测试策略

| 层 | 保留 | 新增 |
| --- | --- | --- |
| 单测 | `agent-*`、`acp-*`、`sandbox`、`lease`、`lock`、`config`、`chat*`、`event-sink`、`workspace-*`、`git-evidence`、`model-config` | `runs-ledger`、`errors`、`tools/*`（每个工具一份契约测试）、`jobs-policy`、`jobs-tick`、`messages-stream` |
| 集成 | — | `run-lifecycle`（真 agent + 假 provider）、`job-restart`（kill -9 续跑） |
| E2E | `agents-page`、`run-settings`、`transcript-*` | `console`（重写）、`job-dispatch`、`model-fallback`、`handoff` |

铁律：**任何「终态」「幂等」「并发租约」相关逻辑必须有测试**，这三类出错会直接造成重复副作用。

---

## 7. 架构守护

`.dependency-cruiser.cjs` 重写（旧 R1–R8 作废）：

| 规则 | 内容 |
| --- | --- |
| R1 | `runs` 不得 import `tools` / `chat` / `jobs` |
| R2 | `tools` 不得直接 import `storage`（必须经 `runs` / `jobs`） |
| R3 | `chat` 不得 import `a2a` |
| R4 | `a2a` 只能依赖 `runs` 与自身 |
| R5 | `policy` 不得 import 任何上层 |
| R6 | 禁止 barrel 文件（沿用 `test/arch/no-barrel.test.ts`） |

`test/arch/fixtures/violation` 需按新规则重建。

---

## 8. 文档与 ADR

| 文件 | 处置 |
| --- | --- |
| `ARCHITECTURE.md` | 重写：删除任务状态机章节，增加 runs/tools/jobs |
| `PRD.md` | 重写：任务概念改为 job/run |
| `UI-SPEC.md` | 增补工具卡、badge、通知 |
| `docs/adr/0041-runs-first-architecture.md` | 新增：记录放弃任务状态机的原因与边界 |
| `adr/0007,0008,0010,0013,0014` | 保留原文，在文件头加 `> 已被 0041 取代` |

---

## 9. 风险与回滚

| 风险 | 应对 |
| --- | --- |
| 一次性大删导致长时间红色 | 接受；用 `pnpm typecheck` 错误清单驱动 |
| 旧库残留 | Step 1 直接删 `state.db`，无迁移 |
| A2A 能力空窗 | 代码在 tag `pre-runs-first`，第 6 步取回 |
| 重试重复副作用 | `runs.idempotency_key` + 单测强制 |
| 双 daemon 双跑 | `jobs.tick_owner` + `last_tick_at` 条件更新 |
| 工具越权 | 全部 fail-closed；越界 → `blocked` 而非 failed |

回滚：只有 `git checkout pre-runs-first`。**不做数据回滚**。

---

## 10. 总 DoD

1. `pnpm verify` 绿（typecheck / lint / build / unit / arch / contrast）。
2. `pnpm test:e2e` 覆盖：派活、换模型续跑、取消、job 重启续跑、转后台。
3. `rg "subtask|executionId|verdict|decision_record|dispatch_queue|a2a_" packages/hub/src` 仅剩第 6 步的 A2A 模块。
4. `~/.hubagent/state.db` 只有设计内的表。
5. 一次真实通宵 job：丢一句需求，第二天看到 diff + verify + 需要人工的点。

---

## 附录 A：旧文件 → 新模块

| 旧 | 新 |
| --- | --- |
| `agent-host/*` | `agent/host/*` |
| `adapters/acp/*` | `agent/acp/*` |
| `runtime/agent-registry.ts` | `agent/registry.ts` |
| `runtime/agent-probe.ts` | `agent/probe.ts` |
| `runtime/workspace/lease.ts` | `workspace/lease.ts` |
| `runtime/verify/runner.ts` | `verify/runner.ts` |
| `runtime/chat/*` | `chat/*` |
| `runtime/model-config/*` | `brain/model-config/*` |
| `storage/queries/chat.ts` | `storage/queries/chat.ts`（去任务列） |
| `domain/status.ts` 的 `PermissionMode` | `policy/permission-mode.ts` |
| `runtime/acp-run.ts` | 拆入 `runs/ledger.ts` + `tools/agent-start.ts` |
| `runtime/acp-retry.ts` | `jobs/policy.ts` + Pi 的失败应对 |
| `runtime/brain-run.ts` | 删除；由 `chat/run.ts` + `jobs/tick.ts` 取代 |
| `runtime/recovery/*` | `jobs/reaper.ts` + `runs/ledger.ts` |
| `storage/write/events.ts` | 删除；写 `runs` 行 |

## 附录 B：不做清单（防止实施时回流）

- ❌ `projection` / `projection_meta` / `rebuild`
- ❌ `tasks` / `subtasks` / `goals` / `executions` / `verifications` / `approvals` / `decision_*` / `dispatch_queue` / `delegation_contracts`
- ❌ `revise_plan` / `delegate_task` / `await_any`（intent 型工具）
- ❌ token 预算
- ❌ 任务详情页
- ❌ `started`/`verifying`/`accepting` 之类的中间态
