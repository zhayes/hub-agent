# 跨机工作区（C 方案）实施计划

- 状态：待开工（ADR 0040 已接受，按 P0–P4 落地）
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
| I6 | 出站网络默认拒绝（allowlist 仅 registry） | agent 手里有密钥 + 有网 = 可外传，这是主要威胁 |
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
- `network_mode='deny'` 时 agent 装不了依赖 —— 界面上要说清楚，别让人以为能跑。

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

- 发送：`SendMessage` 里带一个 raw part，`mediaType: 'application/gzip'`，`filename: 'workspace.tar.gz'`，`metadata: { kind: 'workspace' }`。
- 回传：`AgentEvent.artifactUpdate` 复用现有 artifact 通道（当前只用了 `$case: 'text'`，加一条 raw 分支即可）。
- 后续（P4）：超过阈值的快照改走 `$case: 'url'` + 一次性签名 URL，避免 base64 膨胀 33%。

### 3.4 快照格式

`workspace.tar.gz`，条目全部为相对路径，包含：

- tracked 文件（`git ls-files -z`）
- 工作区改动（内容已包含在文件本身里）
- 未跟踪文件（按策略包含，`secrets_mode='allow'` 时含 `.env*`）
- 文件 mode / symlink 目标；**不包含** `.git/`

排除（硬编码黑名单 + 仓库 `.gitignore`）：

```
.git/  node_modules/  .next/  dist/  build/  target/  .turbo/  .cache/
*.log  *.sqlite  *.db  .DS_Store
```

清单 JSON（随 tar 一起发，或作为 tar 里的 `MANIFEST.json`）：

```jsonc
{ "baseSha": "...", "platform": "darwin-arm64", "entries": [{ "path": "src/a.ts", "bytes": 123, "mode": "100644" }] }
```

---

## 4. 安全与完整性模型（五道闸，缺一不可）

| # | 闸 | 机制 | 落点 |
|---|---|---|---|
| 1 | **准入** | `workspace_mode` + `secrets_mode` + 平台匹配；不满足 → 拒绝任务，不降级 | `a2a-runner.ts` 入口 |
| 2 | **执行隔离** | `SandboxSpec`：`cwd`/`allowedWrite` = 快照目录；`networkMode` 来自入站设置；`denyRead` 收紧 | `a2a-runner.ts` → `runGoalWithBrain` |
| 3 | **出站** | `deny`（默认）或 `allowlist`（npm/pypi/crates）；`allowLocalBinding=false` | `sandbox/settings.ts` |
| 4 | **落地即删 + 脱敏** | 终态销毁目录并留证；回传前按明文指纹替换 | `a2a-runner.ts` + 新 `runtime/workspace/redact.ts` |
| 5 | **回传控噪** | 路径前缀白名单 + 硬黑名单；越界丢弃并记录（不是安全墙，但是“不被脏数据改坏仓库”的墙） | 新 `runtime/workspace/allowlist.ts` |

**读边界（需要决策）**：`sandbox/settings.ts:7` 写明"读是默认放行 + 显式 deny"，`DEFAULT_DENY_READ` 只挡 7 个凭据路径。快照任务建议二选一：

- **A（推荐，改动小）**：`denyRead` 追加整个 `~`，只留 `cwd` 可读；
- **B（更彻底）**：给 `settings.ts` 加 `allowRead` 通路（现在写死 `allowRead: []`），快照任务用白名单。

**已有一个顺手的默认**：`DEFAULT_DENY_WRITE = ['.env', '.env.*']` —— agent 能读 `.env`（跑得起来）但默认写不了（改不掉你的密钥）。快照任务保持这个默认。

---

## 5. 分阶段交付

每个阶段独立可合并、可回滚。**P0 不改任何传输**，先把"不该发生的"挡住。

### P0 · 准入闸门（0.5 天）

- 迁移 028 五个字段 + `storage/queries|write/a2a-remotes.ts` 读写。
- `a2a-runner.ts`：读 `workspace_mode` / `secrets_mode` / 平台，不满足 → `failed` 并给出明确原因。
- 设置页：四个开关（工作区模式、网络策略、敏感文件、体积上限）。
- 测试：`a2a-inbound` 单测 + 一条 e2e（拒绝路径）。
- 验收：`workspace_mode='repo'` 时行为与今天完全一致（回归全绿）。

### P1 · 快照往返 + 回传控噪 + 依赖缓存（3–4 天）

- `runtime/workspace/snapshot.ts`（A 侧）：采集 → tar.gz → sha256 → 写 artifact；返回 `WorkspaceSnapshot`（含 `manifest`）。
- `runtime/workspace/materialize.ts`（B 侧）：解包 → 防穿越（条目必须落在根内、拒绝 `..` 与绝对路径）→ `git init` + `commit` → 返回 `base commit`。
- `a2a-runner.ts`：`workspace_mode='snapshot'` 时用 materialize 的目录替代 `createWorktreeSession`；`sandbox` 规格按第 4 节设置。
- **产物控噪（ADR 0040 §2.6）**：`runtime/workspace/allowlist.ts`——回传前按**路径前缀白名单**（快照里的源码根 + 任务声明的可写范围）+ 硬黑名单（`node_modules/`、`dist/`、`build/`、`.turbo/`、缓存目录）过滤；越界改动丢弃并写入任务证据；锁文件仅在任务显式涉及依赖时放行。
- 产物：`git add -A && git diff --cached <base>`，`--binary` 保持二进制完整；超 `maxBytes` → `failed`。
- `remote-verify.applyAndVerify`：优先用 payload 里记录的 `baseSha` 做漂移检测（A 侧 HEAD 变了就失败，不硬 apply）。
- **远端依赖缓存（warm cache）**：`<hubDir>/cache/env/<lockfileSha>/`，命中则把 store 链回工作区（pnpm store / cargo / gradle），未命中才全量装；缓存目录不计入销毁范围（它不含源码与密钥），但要在设置页给出上限与清理入口。
- 测试：单测（采集/排除/防穿越/diff 含新增文件/白名单过滤）+ 集成（两个 daemon 本地对打）。
- 验收：
  1. 改一个文件 + 新增一个文件 → B 跑完 → A 侧 `git apply --check` 通过并落地，`git status` 只剩预期改动；
  2. 远端跑过 `pnpm install` + `pnpm build` 后，回传的 diff **不含** `node_modules/`、`dist/` 与未被声明的文件，且证据里能看到"已丢弃 N 项"；
  3. 第二次派发（同 lockfile）在远端命中 warm cache，安装阶段墙钟时间显著下降（记录到任务证据，不写死阈值）。

### P2 · 敏感文件（1–2 天，必须与 P1 同批上线才允许开启）

- `secrets_mode='allow'` 时才包含 `.env*` / `*.pem` / `id_*`；发送前返回清单（路径 + 大小 + 命中项），UI 需确认。
- `runtime/workspace/redact.ts`：发送时记录每个 secret 的 `sha256` + 明文（**仅内存**，不落库）；回传前对 diff/log/错误信息逐字替换为 `<redacted:ab12cd34>`。
- `a2a-runner.ts` 的 `finally`：销毁目录 + `statSync` 校验不存在 + 写 `workspace_destroyed_at`。
- 测试：含 `.env` 的任务 → 回传日志里搜不到明文；目录不存在；`secrets_mode='deny'` 时任务被拒。

### P3 · 网络与读边界（1 天）

- `network_mode` 真正落到 `SandboxSpec.networkMode/allowedDomains`；默认 `deny`。
- `denyRead` 追加 `~`（方案 A）；若选方案 B，给 `settings.ts` 加 `allowRead` 并把 `cwd` 放进去。
- 测试：请求外网被拒；读 `~/.ssh` 被拒。

### P4 · 观测与审计（1 天）

- 任务详情显示：发送清单摘要（N 文件 / M 敏感 / 体积）、平台与工具链、`baseSha`、销毁证据、自举日志（脱敏）。
- 失败原因分类进 `DecisionRecord`：`workspace_rejected` / `apply_conflict` / `bootstrap_failed` / `size_exceeded` / `timeout`。
- 大盘/日志脱敏复核。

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
