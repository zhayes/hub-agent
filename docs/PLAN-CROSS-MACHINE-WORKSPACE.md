# 跨机工作区（C 方案）实施计划

- 状态：P0–P4 核心已落地（2026-12-02）。未做：warm cache、读边界（`allowRead` 白名单）
- 日期：2026-12-01
- 决策：`docs/adr/0040-cross-machine-workspace.md`（工作区随请求走、对端无凭据、以沙箱为隔离、跑完即删）
- 关联：ADR 0029（Web 是唯一人类入口）、ADR 0035（入站：每任务一个 worktree）、ADR 0038（拆掉验收门禁）

---

## 1. 目标与不变量

**目标**：A 端把工作区发给 B 端，B 端的 agent 在 **B 端自己的 sandbox** 里编辑，产物以 diff 回传并干净落到 A 的 worktree。对端**不需要**仓库、不需要 git 凭据、不需要构建镜像。

**不变量（违反即视为实现错误）**

| # | 不变量 | 理由 |
|---|---|---|
| I1 | 工作区字节**不进 dispatch payload / SQLite**，只存 artifact 引用 | 派发意图会落库并被反复对账，塞 MB 级字节会拖垮库 |
| I2 | B 端拿不到 A 的仓库凭据、origin 地址、git 历史 | 这是本方案相对"给对端仓库权限"的唯一硬优势 |
| I3 | 所有 agent 执行都在 B 的 `SandboxProvider` 里，`cwd` = 快照目录 | 不新增隔离层；现有 srt 就是边界 |
| I4 | 任务终态后**销毁**快照目录，只留 diff 与脱敏日志 | 含 `.env` 的任务不能把文件树留在对端磁盘 |
| I5 | 回传的 diff 超限即**失败**，不截断 | 截断后的半截补丁 apply 出来是错的 |
| I6 | 入站 agent 的出网由**它自己的配置**决定；HubAgent 不加 allowlist/deny | HubAgent 的 provider 只服务自己的 Brain；被调度的 agent 各有各的 provider，配置了什么就是信任什么，HubAgent 不读取也不该限制 |
| I7 | 只保证"diff 能干净落地"，不保证环境等价、不做验收判定 | 承接 ADR 0038 |

**非目标（本期明确不做）**

- 不造镜像 / 不做容器 / 不做 Nix。
- 不保证跨 OS 结果等价（跨 OS 时 diff 可能带平台相关产物，靠 §2.6 的路径白名单挡）。
- 不做多租户隔离（srt 是用户态 seatbelt 一类，不是内核级；对端是"你自己的机器"）。
- 不支持子模块、LFS、超大二进制（v1 直接拒绝并报错）。
- 不做"远程实时改我本地文件"。原因不是技术难度，而是代价：把读写与命令拉回客户端等于**阁割 agent 自身的工具架构**，并且算力仍在本机（ADR 0040 §2.0 / §3）。

---

## 2. 两端职责

```
A 端（发起方）                                    B 端（接收方）
──────────────────────────────────────────────────────────────────────────
1. 采集工作区 → tar.gz + 清单 + sha256           4. 校验 sha256 / 尺寸 / 平台
2. 敏感项按 secrets 策略过滤 + 记录明文指纹        5. 解到 <hubDir>/incoming/<taskId>（防穿越）
3. 通过 A2A raw part 发送 + 记录 baseSha         6. git init + commit 快照 → base commit
                                                 7. 在 sandbox 里跑 agent（自举环境）
                                                 8. git add -A && git diff --cached base → diff
                                                 9. 脱敏日志 + 销毁目录（记录证据）
10. git apply --check → apply（已有反向幂等）      ←── 回传 diff + 清单摘要 + 自举日志
11. 漂移检测（baseSha / 工作区指纹）→ 冲突即失败
```

**关键设计点：diff 的基线是 B 侧自己 commit 出来的快照**。所以：

- 不需要给 B 发 `.git`（省体积、不泄露 origin 与历史）；
- 新增文件天然出现在 `git diff --cached base` 里（不需要 `-N` 技巧）；
- A 侧的最终判据仍然是 `git apply --check`（自己的 worktree 能不能吃下这个补丁）；
- `baseSha` 只用于**漂移检测**，不用于匹配 B 的 commit。

---

## 3. 数据与协议

### 3.1 迁移 028：入站设置

```sql
ALTER TABLE a2a_inbound_settings ADD COLUMN workspace_mode   TEXT NOT NULL DEFAULT 'repo'
  CHECK (workspace_mode IN ('repo','snapshot'));
ALTER TABLE a2a_inbound_settings ADD COLUMN network_mode     TEXT NOT NULL DEFAULT 'deny'
  CHECK (network_mode IN ('deny','allowlist','agent-managed'));
ALTER TABLE a2a_inbound_settings ADD COLUMN allowed_domains_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE a2a_inbound_settings ADD COLUMN secrets_mode     TEXT NOT NULL DEFAULT 'deny'
  CHECK (secrets_mode IN ('deny','allow'));
ALTER TABLE a2a_inbound_settings ADD COLUMN max_workspace_bytes INTEGER NOT NULL DEFAULT 67108864;
```

语义：

- `workspace_mode='snapshot'` 才接受快照任务；`'repo'` 保持现有行为（用 `repo_root` 开 worktree）。**默认 `repo`，存量行为不变。**
- `secrets_mode='deny'` 时，携带敏感文件的请求直接拒绝（不是剔除）。
- `network_mode` / `allowed_domains_json`：**保留列，但 v1 不作用于入站 agent**。原因见 §5 的 P3 决策：执行 agent 的模型端点在它自己的配置里，HubAgent 无法可靠枚举，强加白名单会让任务休挂。

### 3.2 dispatch payload

```ts
// runtime/brain-run.ts：remote-a2a 的 payload
payload: {
  peerId,
  workspace: {
    ref: 'ws_<ulid>',            // artifact 引用，不是字节
    sha256: '<hex>',
    bytes: 1234567,
    files: 132,                  // 清单里的文件数
    secrets: 'none' | 'included',
    env: { platform: 'darwin-arm64', node: '>=22.19.0', packageManager: 'pnpm@10.0.0' },
  },
  baseSha: '<A 的 HEAD>',
  ...(options.checks === undefined ? {} : { checks: options.checks }),  // 显式检查才带
}
```

`verificationSpecOf()` 改名/扩展为 `workspaceSpecOf()`：能读新旧两种 payload（旧：`verification.worktree`；新：`workspace`），保证对账在升级后仍能跑。

### 3.3 传输

A2A `Part` 支持 `{ $case: 'raw', value: Buffer }`（JSON 里 base64），**二进制原生**，不需要另造协议。

- 发送：`SendMessage` 里带一个 raw part，`mediaType: 'application/gzip'`，`filename: 'workspace.wsb.gz'`，`part.metadata.kind = 'workspace'`；消息 `metadata.workspace` 声明 `mode/secrets/platform/bytes/sha256/files/ref`。
- 回传：`AgentEvent.artifactUpdate` 复用现有 artifact 通道（text part），内容是过滤后的 **git binary patch**（ASCII）。
- 后续（P4）：超过阈值的快照改走 `$case: 'url'` + 一次性签名 URL，避免 base64 膨胀 33%。

**实现偏差（以此为准）**：快照容器不是 `tar.gz`，而是自描述的 gzip 容器（见 §3.4）。两端都是我们，tar 的兼容性没有价值，而**长度前缀 + 严格路径校验**的解包更安全，也避免新增 `tar` 依赖。

### 3.4 快照格式

`workspace.wsb.gz` = gzip( 自描述容器 )，条目全部为相对路径：

```text
"HUBWS1\n"
u32 manifestLen, manifestJson
重复 { u32 pathLen, path, u32 mode, u32 contentLen, content }
结束 { u32 0 }
```

采集内容：

- tracked 文件（`git ls-files --cached`）
- 未跟踪但未被 `.gitignore` 排除的文件（`--others --exclude-standard`）
- 文件 mode（只保留可执行位）；**不包含** `.git/`、符号链接、子模块

排除（硬编码黑名单 + 仓库 `.gitignore`）：

```
node_modules/  dist/  build/  target/  .next/  .turbo/  .cache/  coverage/
.venv/  __pycache__/  *.log  *.sqlite  *.db  .DS_Store  ...
```

manifest 随容器一起走（不占消息 metadata）：

```jsonc
{ "version": 1, "baseSha": "...", "platform": "darwin-arm64", "createdAt": "...",
  "files": [{ "path": "src/a.ts", "bytes": 123, "mode": 420 }], "skipped": ["node_modules/"] }
```

---

## 4. 安全与完整性模型（五道闸，缺一不可）

| # | 闸 | 机制 | 落点 |
|---|---|---|---|
| 1 | **准入** | `workspace_mode` + `secrets_mode` + 体积上限；不满足 → 拒绝任务，不降级（平台只记录，见下） | `a2a-runner.ts` 入口 |
| 2 | **执行隔离** | `SandboxSpec`：`cwd`/`allowedWrite` = 快照目录；`networkMode` 来自入站设置；`denyRead` 收紧 | `a2a-runner.ts` → `runGoalWithBrain` |
| 3 | **出站** | 不额外限制（agent-managed）；agent 的模型端点在它自己的配置里，HubAgent 无法可靠枚举 | `acp-run` 默认 |
| 4 | **落地即删 + 脱敏** | 终态销毁目录并留证；回传前按明文指纹替换 | `a2a-runner.ts` + 新 `runtime/workspace/redact.ts` |
| 5 | **回传控噪** | 路径前缀白名单 + 硬黑名单；越界丢弃并记录（不是安全墙，但是“不被脏数据改坏仓库”的墙） | 新 `runtime/workspace/allowlist.ts` |

**读边界（需要决策）**：`sandbox/settings.ts:7` 写明"读是默认放行 + 显式 deny"，`DEFAULT_DENY_READ` 只挡 7 个凭据路径。快照任务建议二选一：

- **A（推荐，改动小）**：`denyRead` 追加整个 `~`，只留 `cwd` 可读；
- **B（更彻底）**：给 `settings.ts` 加 `allowRead` 通路（现在写死 `allowRead: []`），快照任务用白名单。

**已有一个顺手的默认**：`DEFAULT_DENY_WRITE = ['.env', '.env.*']` —— agent 能读 `.env`（跑得起来）但默认写不了（改不掉你的密钥）。快照任务保持这个默认。

---

## 5. 分阶段交付

每个阶段独立可合并、可回滚。**P0 不改任何传输**，先把"不该发生的"挡住。

### P0 · 准入闸门（已完成 2026-12-01）

- 迁移 `028-inbound-workspace` 五个字段 + `storage/queries|write/a2a-remotes.ts` 读写。
- `runtime/a2a-workspace-admission.ts`（纯函数）：`workspace_mode` / `secrets_mode` / 体积上限三道判定，返回稳定错误码。
- `runtime/a2a-runner.ts`：在**选 Agent、建 worktree 之前**准入；不满足 → `failed` 并给出明确原因。
- `runtime/a2a-executor.ts`：从消息 `metadata.workspace` 读请求声明；未声明即旧的 `repo` 请求。
- 设置页：五个控件（工作区模式、网络策略、允许域名、敏感文件、体积上限）。
- 测试：`a2a-workspace-admission` 单测 + `a2a-inbound` 闸门用例 + 连接设置 e2e。
- 验收：`workspace_mode='repo'` 时行为与今天完全一致（回归全绿）。

**平台的决定（与早期草稿不一致，以此为准）**：P0 **不**按平台拒绝请求。ADR 0040 §2.4/§4 允许跨 OS，跨平台产物噪声由 P1 的回传路径白名单收敛；`platform` 只随请求记录，用于展示与排障。

**P0 的边界**：P0 阶段快照的采集/物化/往返尚未实现，`snapshot` 请求会以 `WORKSPACE_SNAPSHOT_UNSUPPORTED` 明确失败且**不会静默退回仓库模式**（该错误码已在 P1 移除，见下）。

### P1 · 快照往返 + 回传控噪（核心已完成 2026-12-02；warm cache 未做）

已落地：

- `runtime/workspace/bundle.ts`：自描述 gzip 容器 + 严格路径校验（拒 `..` / 绝对路径 / 反斜杠 / 重复路径 / 截断 / 超限）。
- `runtime/workspace/snapshot.ts`（A 侧）：`git ls-files --cached --others --exclude-standard` → 读文件 → 编码 → `sha256`；跳过黑名单、符号链、子模块，并粗判是否含密钥文件。
- `runtime/workspace/materialize.ts`（B 侧）：解包（先校验后落盘）→ `git init` + `add` + `commit` → **base commit**；`collectWorkspaceDiff`（`--binary --no-renames`）与 `destroyWorkspace`。
- `runtime/workspace/allowlist.ts`：按 `diff --git` 分段过滤；硬黑名单（依赖/构建/缓存/日志/DB）+ 已有源码根白名单；锁文件需显式放行；越界项计入证据文案。
- `a2a-runner.ts`：`snapshot` 模式物化 → 在快照目录里跑 → 自己生成过滤后的 diff → **finally 销毁目录**；仓库模式一行未变。
- `a2a-executor.ts`：从消息 raw part（`metadata.kind='workspace'`）取快照字节传给 runner。
- `remote-dispatch.ts`：对端声明 `workspace='snapshot'` 时采集并发送 raw part；baseSha 写入 `<hubDir>/outbox/<hash>.json`（只存元数据，字节不进库）。
- `remote-verify.ts`：apply 前用 outbox 的 `baseSha` 做漂移检测，HEAD 变了就 `apply_conflict`，不硬写。
- 测试：`workspace-bundle` / `workspace-allowlist` / `workspace-roundtrip`（真 git：采集 → 物化 → diff → 过滤 → 销毁）。

**A 侧触发方式（P1 范围）**：在 `config.toml` 的 `[[a2a.remotePeers]]` 上声明 `workspace = "snapshot"`（缺省 `repo`）。网页对端仍默认 `repo`；控制台开关留到 P4（数据库行暂不存该字段）。

**未做：远端依赖 warm cache**。ACP 进程目前没有 env 透传通道，要做对（pnpm store / cargo / gradle 指向持久目录）需要先给 AgentHost/ACP 加受控 env 透传；本轮不为了一个缓存去改沙箱边界。因此 P1 验收第 3 条（同 lockfile 第二次命中缓存）尚未满足。

**P1 边界**：`secrets_mode` 仍默认 `deny`；快照里含 `.env`/`*.pem`/`id_*` 时会以 `secrets:'included'` 发送，默认被对端拒绝。脱敏与发送前清单属 P2。

### P2 · 敏感文件（已被 P4 取代：不再做敏感闸门）

> 产品决定（ADR 0040 §6）：连接即信任，**不再按敏感字段拦截**。`secrets_mode` / `secrets` 从准入、配置与控制台移除；`SECRETS_REJECTED` 不再使用。回传脉敏仅作为被动安全网保留。下列内容为历史记录。

已落地：

- `runtime/workspace/secret-path.ts`：密钥文件的唯一口径（`.env*` / `*.pem` / `*.key` / `id_*` / `.npmrc` / `.netrc` …），采集、准入、脱敏共用。
- `runtime/workspace/redact.ts`：接收方从快照里抽出候选值（`.env` 赋值行 + 密钥文件内容行），把回传的 **diff / 摘要 / 错误** 逐字替换为 `<redacted:sha8>`；明文**只在内存**，不落库。
- **双侧闸门**：发起方 `remotePeers[].secrets='allow'`（默认 `deny`）**且** 接收方 `secrets_mode='allow'` 才允许携带密钥；任一侧不放行即 `SECRETS_REJECTED`，不发出、不降级。
- `a2a-runner.ts` 的 `finally`：销毁目录（`destroyWorkspace` 内含存在性校验）+ 在摘要与 artifact metadata 写 `workspaceDestroyed` / `已脱敏 N 处` / `已丢弃 N 项`，**销毁失败会如实标明**。
- 发起方 outbox 记录 `secretFiles`（只存路径，不存值）。
- 测试：`workspace-redact`（`.env`/密钥文件/重复计数/太短不处理）与含密钥拒绝路径。

**未做：发送前交互式确认**。计划要求“发送前返回清单，UI 需确认”；当前是**双侧显式开关 + 清单入 outbox/任务证据**的自动化闸门，没有“人点一下才发”的阻断。这需要一个暂停派发并等审批的流程（dispatch 的 `waiting_approval` 态），留到 P4 与控制台开关一起做。

**未做：`workspace_destroyed_at` 落库**。目前以摘要 + artifact metadata 的形式随任务结果传递，A 侧可在任务结果里看到；专门的持久字段留到 P4 的观测表。

### P3 · 网络与读边界（已按产品决定调整）

**网络（不额外限制）**：入站 agent 进程保持 `agent-managed`，HubAgent 不套 `allowlist`/`deny`。

- 理由：HubAgent 设置里的 provider **只服务它自己的 Pi Brain**，与它调度的 agent 无关。被调度的 agent 各有各的 provider 配置（如 dsh 的 `~/.dsh`），**配置了什么就等于它信任什么**；HubAgent 不读取、不推断、也不限制。
- 因此：接收设置里不再展示“网络策略 / 允许域名”两个控件（避免“能配但不生效”）；DB 保留 `network_mode` / `allowed_domains_json` 列，以备将来需要时重新评估。
- 安全边界改由三件事承担：**密钥双侧闸门**（P2）+ **回传脱敏**（P2）+ **终态销毁**（P1/P2）。
- 代价：agent 手里有密钥且被允许携带时，仍可向它自己的模型/服务外传——这是“信任已配置的 provider、不加额外限制”的直接代价，已写进 ADR。

**读边界（未做）**：原计划的 `denyRead` 追加 `~` 同样会误伤 agent 自己的配置目录（dsh 需要读 `~/.dsh` 才能启动），因此不能直接套。真要做需要 `SandboxSpec.allowRead` 白名单，并把 agent 的状态目录显式放行；本轮不做。

### P4 · 观测、控制台开关与发送前确认（已完成 2026-12-02）

已落地：

- **出站工作区模式开关**：迁移 029 给 `a2a_remotes` 加 `workspace_mode`（默认 `repo`）；控制台每个对端可编辑（`EditRemoteDialog`），新建时也能直接选（`AddConnectionDialog`，`POST /a2a/remotes` 接受 `workspaceMode`）；数据库为准，config 只补库里没有的对端。
- **发送前确认（所有远程派发）**：迁移 030 给 `dispatch_queue` 加 `approval_id`；未确认时意图进入 `waiting_approval` 并生成 `remote.send` 审批；调度 tick 先把已决意图放回 `pending`；批准后发送、拒绝则失败。测试/受控环境可用 `approval: 'skip'` 绕过。
- **任务详情观测**：`ExecutionEvidence.workspace` 落发送/回传/销毁摘要（文件数、体积、平台、`baseSha`、密钥文件列表、丢弃/脱敏计数、是否销毁、失败原因）；任务详情在每次尝试下展示。
- **失败原因分类（2026-12-02 补齐）**：三层分工——
  - `Execution.failureCategory`（五值，PRD §11.4）：远端 `failed → agent`、`rejected/unknown → protocol`、本地验收未过 → `verification`。通过 `execution.status` 事件的可选字段写入，不新增事件类型、不需要迁移。
  - `Execution.evidence.workspace.failureCode`（跨机工作区细分类）：`apply_conflict` / `timeout` / `remote_failed` 等；失败终态也会写证据，不再是“只有 status 没有原因”。
  - 决策点 payload 同名字段：`remote_task_terminal` / `remote_timeout` / `remote_task_lost` 都带 `failureCode` + `failureCategory`，并携带远端 `status.message` 原文（截断 500 字）作为 `failureDetail`。
- 测试：`remote-approval`（暂停/批准/拒绝/重放）、workspace 系列、控制台 e2e；`remote-execution` 新增“证据合并”与“失败归因 + 远端原文回传”两条。

**未做：自举日志展示**。B 侧 agent 自己装依赖/起环境的日志目前不单独回传，只有失败时 `status.message` 里的结论会到 A（即上面那条 `failureDetail`）。要做完整“自举日志”需要另立 artifact 通道并脱敏，成本高于本期收益。

**未做：warm cache**。ACP 侧没有受控 env 透传通道（`npm_config_store_dir` / `CARGO_HOME` / `GRADLE_USER_HOME` 等），按 lockfile 哈希缓存依赖目录需要在 AgentHost/ACP 上开口子，不属于“不动沙箱边界以外”的范围。本期由 agent 自建环境承担。

**未做：读边界收紧**。`denyRead ~` 会误伤 agent 自己的配置目录，需先给 `SandboxSpec` 加 `allowRead` 白名单（与 P3 说明一致）。

---

## 6. 失败矩阵

| 情况 | 行为 |
|---|---|
| A 的 HEAD/工作区在任务期间变化 | `apply` 前检测指纹 → `failed`，A 侧不动，提示重派 |
| B 装不上依赖（网络/工具链） | `failed` + 自举日志（脱敏）；不产出 diff |
| diff 超上限 | `failed`（I5），不截断 |
| 快照校验和不对 / 含非法路径 | `failed`，不落盘（解包前校验） |
| B 端没开 `snapshot` 模式 | 拒绝任务，A 侧提示"对端只接受仓库模式" |
| 对端超时/断连 | 复用现有 `reconcileRemoteTasks` + deadline；不重发 |
| 任务成功但 A 侧 apply 冲突 | `failed`，保留现场（**不**回滚 worktree） |

---

## 7. 测试计划

| 层 | 覆盖 |
|---|---|
| 单测 | snapshot 采集/排除/敏感识别；materialize 防穿越（`../`、绝对路径、symlink 逃逸）；diff 含新增与二进制；redact；销毁 |
| 集成 | 两个 daemon 本地对打：公开文件、含 `.env`、冲突、超限、断连 |
| e2e | 设置页四个开关；发送确认清单；成功后 diff 落地；失败原因可见 |
| 回归 | 现有 `a2a-*` 必须全绿（`workspace_mode='repo'` 路径不变） |

---

## 8. 风险登记

| 风险 | 影响 | 缓解 |
|---|---|---|
| `.env` 落到对端磁盘 | 高 | 即删 + 磁盘加密；`secrets_mode` 默认 deny；出站拒绝 |
| 对端 root 可见容器/磁盘 | 高 | 文档明确"这是你自己的机器"；不承诺对宿主保密 |
| 环境由 agent 自建 → 结果不可比 | 中 | ADR 写明只保证"diff 能落地"；需要可比性时另做 env 配方 |
| lockfile churn（对端 pnpm 版本不同） | 中 | 容器/peer 用 corepack 按 `packageManager` 钉版本 |
| **远端工具噪声污染回传**（构建产物、codemod、格式化整仓） | **高** | §2.6 的路径前缀白名单 + 硬黑名单；越界丢弃并记录；锁文件需显式放行 |
| **重复派发每次都重建环境** | 中 | 对端 warm cache（按 lockfile 哈希），首次慢、之后增量 |
| base64 膨胀 33% | 低 | P4 换签名 URL |
| 大仓库太慢 | 中 | 体积上限 + 后续"只发子目录"选项 |

---

## 9. 完成定义（DoD）

1. `workspace_mode='repo'` 全回归绿；`'snapshot'` 端到端可用。
2. 含 `.env` 的往返：日志/diff 无明文、目录已销毁、有销毁证据。
3. **回传控噪生效**：远端跑过 `install` + `build` 后，diff 不含构建产物/依赖目录/未声明路径，且越界项在证据里可见。
4. **warm cache 生效**：同 lockfile 的第二次派发命中缓存，安装墙钟明显下降（记入证据，不写死阈值）。
5. 五类失败都有明确原因码，且都不产出"看起来成功"的状态。
6. 文档：ADR 0040 + PRD（跨机一节）+ ARCHITECTURE（入站执行的工作区来源）+ 设置页文案。
