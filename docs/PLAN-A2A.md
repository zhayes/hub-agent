# HubAgent 跨机器 A2A 编排架构与实施计划

**状态：** 规划基线  
**范围：** 本地多 Agent 与不同机器上的 HubAgent / A2A Agent 混合编排  
**产品约束：** PRD 是产品边界唯一口径；本计划细化 A2A、远程任务与 Relay 的落地步骤。

## 1. 目标与非目标

### 1.1 必须交付

- HubAgent 同时提供 A2A Client 与 Server。
- Brain 统一规划本地 ACP 和远程 A2A 子任务；Runtime 统一负责状态、预算、幂等、恢复、验收与交付。
- 不同 HubAgent 能在可达网络上互相委托任务；一方可将本地 Agent 提供给对端，双方组成混合团队。
- 远程断连、daemon 重启、重复请求、取消、等待人工输入等情况有明确且可恢复的语义。
- 远程结果不能自行证明成功：发起方持有远程执行状态，并对交付物执行本地可执行验收。
- 无公网入口的节点通过 Relay 的出站连接建立可路由的 A2A 通信。

### 1.2 明确不做

- 不把对端完整内部计划、私有任务图、Agent 私有目录或凭证暴露给远端。
- 不允许远程 Agent 默认二次委托；是否可再委托由本地策略显式授权并受深度/预算上限约束。
- 不把 Relay 做成第二套任务协议或任务状态数据库；A2A 是唯一远程任务语义。
- 不因引入 Restate/Hatchet 而替换现有 Domain、Runtime 或 SQLite 事件模型。持久化运行时只有在故障注入证明现有机制无法满足目标后才另行评估 ADR。

## 2. 当前项目基线

截至本计划编写时，仓库已有：

- `Goal / Task / Subtask / Execution / Approval / VerificationRun / DelegationContract` 领域模型、合法状态迁移与不变量。
- SQLite WAL、事件追加、同事务投影更新、按事件重建和 `decision_queue`。
- `OrchestratorBrain` 与 Pi Brain，Runtime 动作校验、DecisionRecord、预算与幂等键。
- ACP 执行闭环；`AgentHost → SandboxProvider` 强制隔离；确定性验收、证据、审批、worktree、并行和恢复扫描。
- HTTP/CLI、同源 Web Console、SSE 与事件查询。
- A2A/Relay 目录和文档设计，但尚无可用于跨机器编排的 A2A Client/Server 运行链路。

因此，这不是另起一套多 Agent 框架的项目。A2A 应成为 `adapters` 的远程协议实现，接入现有 Runtime 和契约；本地 ACP 和远程 A2A 最终汇入同一套任务状态、决策、证据和恢复机制。

> **开工前置（不得跳过）：** A0 之前先完成 §5.1 / §5.1.1 的 claim 租约、outbox 原子性，并定下 `await_any` 语义。A2A 会让“远端已完成、我方未落结果”成为常态；没有可靠的派发/恢复语义时，跨机编排会把现有恢复缺口放大成丢任务。阶段表见 §7，但顺序以本节为准。

## 3. 目标架构

### 3.1 谁负责什么

先看这张简图：A 负责决定“派给谁”和“结果是否合格”；B 负责在自己的机器上安排和执行；网络只负责把请求和结果送到对方。

```mermaid
flowchart LR
  USER[用户]
  subgraph A[机器 A · 发起任务]
    BRAIN_A[Brain<br/>规划与选择 Agent]
    RUN_A[Runtime<br/>预算、状态、恢复]
    LOCAL_A[本地 Agent<br/>ACP]
    A2A_A[A2A Client]
    CHECK_A[本地验收<br/>决定任务是否完成]
  end
  NET[网络<br/>直连 HTTPS<br/>或经 Relay 转发]
  subgraph B[机器 B · 接收委托]
    A2A_B[A2A Server<br/>认证与权限检查]
    RUN_B[Runtime<br/>创建并管理本地任务]
    AGENT_B[本地 Agent<br/>ACP + 沙箱]
  end

  USER --> BRAIN_A --> RUN_A
  RUN_A -->|派给本机| LOCAL_A
  RUN_A -->|派给远程机器| A2A_A --> NET --> A2A_B --> RUN_B --> AGENT_B
  RUN_B -->|状态与结果| A2A_B --> NET --> A2A_A --> CHECK_A
  LOCAL_A -->|本机执行结果| CHECK_A
```

机器 A 和机器 B 各自用 SQLite 保存自己的任务状态。Relay 只帮助网络不可直连时转发 A2A 通信，不保存任务真相；状态和最终结论仍由两端 Runtime 管理。

### 3.2 一次远程委托怎样往返

```mermaid
sequenceDiagram
  autonumber
  actor U as 用户
  participant A as 机器 A Runtime
  participant C as A2A Client
  participant N as 直连网络或 Relay
  participant S as 机器 B A2A Server
  participant B as 机器 B Runtime
  participant W as 机器 B 本地 Agent

  U->>A: 提交目标
  A->>A: 规划并创建本地 Subtask / Execution
  A->>C: 发送授权后的任务契约和幂等键
  C->>N: A2A 请求
  N->>S: 转发请求
  S->>S: 验证身份、权限和预算
  S->>B: 接受后创建本地任务
  B-->>S: 返回远端 Task ID
  S-->>N: 返回已接受和 Task ID
  N-->>C: 返回已接受和 Task ID
  C->>N: 订阅任务更新（SSE）
  N->>S: 订阅
  B->>W: 在本地沙箱中执行
  W-->>B: 执行状态和产物
  B-->>S: 持久化任务更新
  S-->>N: 推送状态 / Artifact 更新
  N-->>C: 转发更新
  C->>A: 更新本地远程 Execution
  A->>A: 下载并检查产物，执行本地验收
  A-->>U: 展示验收结果；通过后才标记完成
```

图中 Relay 是“直连网络”的替代传输路径，A2A Client/Server 和两端 Runtime 不变。断线后，A 用已保存的远端 Task ID 重新查询或订阅；不因连接断开就重发一个新任务。

### 3.3 所有权边界

| 责任 | 所有者 | 约束 |
|---|---|---|
| 用户目标、内部计划、策略与最终完成判定 | 发起方 Runtime | 不把内部 DAG 透传为 A2A 任务 |
| 远程协议消息、版本、SSE、错误映射 | `adapters/a2a` | 只做协议转换，不决定任务是否成功 |
| 远程可公开能力与 Agent Card | 接收方 A2A Server | 仅暴露明确配置的能力，不枚举本机全部 Agent |
| 远程请求身份与授权 | 接收方 Trust/Policy | 未认证、未授权、超预算请求拒绝进入 Runtime |
| 接收方本地计划、ACP Agent 选择与沙箱执行 | 接收方 Runtime | 远程调用和本地 CLI 任务共用状态机与隔离执行路径 |
| 最终验收 | 发起方 Runtime | 必需检查在本地证据与下载产物上运行；远端 `completed` 不是本地成功 |
| NAT/内网穿透与连接路由 | Relay | 只转发授权的 A2A 流量，不成为任务真相源 |

## 4. 统一任务模型与跨机器语义

### 4.1 远程委托仍是本地 Subtask

发起方为远程工作创建普通 `Subtask` 和 `Execution`，并记录一条远程委托关联：

```text
local Goal / Task / Subtask / Execution
  └─ remote execution reference
       ├─ peerId + peerCard fingerprint
       ├─ A2A contextId + remoteTaskId
       ├─ request/idempotency key
       ├─ selected capability + contract digest
       ├─ last observed remote state / event cursor
       └─ artifact manifest + verification result
```

不得把 `remoteTaskId` 当成本地 Execution ID。远端可以自行建内部 Goal/Task/Execution；它们只通过 A2A Task、状态事件和 Artifact 对外呈现。

#### 4.1.1 持久化模型（A0 定契约，迁移随 A2 落地）

A0 只冻结字段、主键与不变量；建表迁移与 A2 的实现同一个 PR，避免先建一张没人读写的表。

**`peers`（对端身份与授权）**

> **实现口径（2026-11-27）：** 表名 `a2a_peers`（迁移 020 + 023）。当前已实现 `id` / `display_name` / `token_hash` / `cert_fingerprint` / `status` / `created_at` / `revoked_at`。`token_hash` 存 token 的 sha256（配对引导用），`cert_fingerprint` 存客户端证书 DER 的 sha256（mTLS 身份）。下表其余字段（`card_fingerprint` / `capabilities` / `budget` / `trusted_at`）是尚未实现的目标字段，**不要当成已有列读写**。

| 字段 | 说明 |
|---|---|
| `id` (PK) | 本地生成的 peerId，不用对端自报的名字 |
| `display_name` | 便于人读，可重复 |
| `token_hash` | 配对码派生 token 的 sha256；mTLS 模式下不参与身份判定 |
| `cert_fingerprint` | 客户端证书 DER 的 sha256；绑定后是该 peer 的传输层身份（mTLS） |
| `card_fingerprint` | 「待实现」Agent Card 签名摘要，变更即重新校验 |
| `status` | `pending` / `trusted` / `revoked` |
| `capabilities` | 「待实现」允许调用哪些能力（白名单，JSON） |
| `budget` | 「待实现」预算/并发/速率上限（JSON） |
| `created_at` / `trusted_at` / `revoked_at` | 审计用（`trusted_at` 待实现） |

不变量：`status=revoked` 的 peer 不得新建任务（在创建任务之前拒绝）；撤销不依赖对端配合。

**`remote_task_refs`（远端任务关联与对账）**

| 字段 | 说明 |
|---|---|
| `id` (PK) | — |
| `local_execution_id` | **UNIQUE**：一 Execution 一远端任务 |
| `peer_id` | 指向 `peers` |
| `idempotency_key` | **UNIQUE**：重放命中的唯一依据 |
| `remote_task_id` | 远端生成；在同 peer 内唯一 |
| `context_id` | A2A 会话上下文，续聊/补输入用 |
| `observed_state` | 最近一次看到的 `TaskState`（不代替本地状态机） |
| `event_cursor` | SSE 重订阅/对账游标 |
| `message_id` | 首次请求的 `Message.messageId`（协议级去重抓手） |
| `created_at` / `last_seen_at` | — |

不变量（与 PRD §7.6.4 一一对应）：`local_execution_id` 唯一；`idempotency_key` 唯一；
`observed_state` 只能从远端读取更新，不得由本地“推断”写入。

**`remote_artifacts`（交付物 manifest）**

| 字段 | 说明 |
|---|---|
| `id` (PK) | — |
| `remote_task_ref_id` | 指向 `remote_task_refs` |
| `artifact_id` | 远端 `artifactId`；同 ref 内唯一 |
| `form` | `patch` / `commit` / `bundle` / `analysis` |
| `base_ref` / `base_commit` / `lock_digest` | 基线与环境可比性 |
| `sha256` / `size` / `media_type` | 完整性 |
| `signer_peer_id` | 产出方身份 |
| `local_path` | 下载后的本地位置（不入库内容，只存引用） |
| `verified_at` / `verdict` | 本地验收结论（不采信远端自述） |

不变量：`verified_at` 为空时，不得把对应 Execution 置 succeeded。

### 4.2 只发送最小 Delegation Contract

从现有 `DelegationContract` 派生远程请求，只携带：

- 目标、必要输入材料/引用、输出格式、验收要求。
- 预算和截止时间、允许的二次委托规则。
- 需要公开给对端的上下文；敏感路径和密钥默认剔除。
- 双方协商后的能力标识和协议版本。

不发送本地绝对路径、原始环境变量、provider 凭证、完整对话、未授权文件内容或内部完整计划。Artifact 下载后按不可信输入处理，限制大小、数量、MIME 类型和解包路径，禁止路径穿越。

### 4.3 A2A 状态映射

不能只按名称一一映射；A2A Task 状态、输入等待、身份验证等待和本地状态机需要按当前规范做显式转换。计划实现时先固定支持的 A2A 版本与 binding，并用官方规范建立映射表和兼容性测试。原则如下：

| 远端信号 | 发起方 Runtime 语义 |
|---|---|
| 已接受/排队/执行中 | 本地 Execution 保持 active；记录远端可观测状态 |
| 远端等待输入 | 本地转 `waiting_input`，创建可路由到该远程 Execution 的 clarification |
| 远端要求授权 | 本地转审批等待态；Task 用 `waiting_approval`、Execution 用 `waiting_permission`，A0 定表时必须写死到底落在哪个实体；只展示经过净化的授权请求，不自动转发秘密 |
| 远端成功 | 进入 `verifying`；下载/校验 Artifact 后本地验收 |
| 远端失败 | 记录稳定 `failureCategory` 与协议错误；先核查副作用再走升级策略 |
| 远端取消 | 只有远端确认终态后本地才收敛 canceled；超时/断线不等于取消成功 |
| 连接中断/未知 | 标记远端状态暂不可知；订阅恢复或查询对账，不盲目重发任务 |

最终字段名称与枚举以锁定的 A2A 版本为准（见 §4.4）。

**现状澄清（避免误传）：** PRD 目前**没有** A2A 状态映射表——§7.2 只列了 A2A Server 的 9 项能力，§7.4 只有文字流程。因此 A0 的交付是**新建**映射表并配兼容性测试，不是“复核已有表格”。映射还必须落到具体实体：Task/Subtask 用 `waiting_approval`，Execution 用 `waiting_permission`（见 `domain/status.ts`），远程的 `input-required`、`auth-required` 各自对应哪一层要先定，不能两个语义合用同一个状态。

### 4.4 协议硬约束（编码前必须遵守）

以下条款来自 A2A 1.0.0 规范，直接决定客户端与中继的实现形态，不遵守会在联调阶段返工：

- **锁定版本与 binding**：只支持 `protocolVersion: "1.0"` + `JSONRPC` binding；遇到不支持的版本返回 `VersionNotSupportedError`，不做版本嗅探或静默降级。
- **必须显式发送版本头**：规范规定空 `A2A-Version` 头按 **0.3** 处理，所以客户端每个请求都要带 `A2A-Version: 1.0`。
- **SendMessage 默认阻塞**：`SendMessageConfiguration.returnImmediately` 缺省为 `false`，会等到终态或 `INPUT_REQUIRED`/`AUTH_REQUIRED` 才返回。做异步委托必须显式传 `returnImmediately: true`，再用 `SubscribeToTask` 或 `GetTask` 跟进。
- **流式是可选能力**：`capabilities.streaming: false` 时 `SendStreamingMessage` / `SubscribeToTask` 返回 `UnsupportedOperationError`，因此客户端必须同时实现 `GetTask` 轮询兜底。
- **幂等只能靠协议抓手**：规范只保证 `GetTask` / `CancelTask` 幂等，`SendMessage` 仅为“**MAY** 用 `messageId` 去重”。因此 `Message.messageId` 是一级幂等键，业务幂等键放 contract metadata，两者都要落库。
- **interrupted 不是 terminal**：`INPUT_REQUIRED` / `AUTH_REQUIRED` 是可续状态，答复必须作为**同一 `taskId`/`contextId` 的后续 Message** 发回，而不是新建任务。
- **1.0 相对 0.3 是破坏性升级**：`kind` 判别符已移除（改为以字段名判别），AgentCard 改为 `supportedInterfaces`、`capabilities.extendedAgentCard`；不能沿用 0.3 的字段知识。

### 4.5 远程交付物与本地验收

“B 在自己机器上改代码、A 下载 Artifact 后本地验收”对游戏动作够用，对代码任务**不成立**：A 无法仅凭一个产物判断它能否落到自己的基线上。因此远程执行状态与远程交付物必须分开建模，交付物至少记录：

- 两端项目身份与基线：仓库标识、`baseRef` / 基线 commit、依赖锁文件摘要；
- 交付形式：`patch` / `commit` / `bundle` / 只读分析结论，四者验收方式不同；
- 可应用性：patch 能否在 A 的指定基线干净应用（`git apply --check`），冲突时如何升级到人工；
- 完整性：内容 hash、大小、MIME、签发者与来源 `peerId`；
- 验收对象：A 验证的是“应用后的产物”还是“B 提供的可重放证据”——两者都要写进 contract，默认前者。

游戏测试只需要结构化的 action result，代码任务需要 patch/commit；二者不能混成同一种“结果”。

## 5. 可靠性：先补现有 Runtime，再决定是否增加 Restate

### 5.1 本地先完成可恢复通知

本地第一阶段采用现有 SQLite，而不是先引入另一个调度数据库：

1. Runtime 事务内写入领域事件、投影和待处理决策/通知记录。
2. 事务提交后通过进程内唤醒器通知 Brain Loop；进程内通知只是加速器，不是事实来源。
3. daemon 启动和周期性恢复扫描从 SQLite 找出未消费/过期 claim 的工作，安全地重新派发。
4. Brain 按 `dedupeKey + stateVersion` 读取新快照；处理成功后完成决策点。
5. SSE/CLI 是观察端，不承担可靠消息投递职责。

必须补齐的路径包括：`await_any` 现在只读取快照并立即返回；Subtask/Execution 更新后需要明确触发决策点；已 `claimed` 但进程崩溃的 DecisionPoint 必须能租约过期后重新 claim。所有重试都要以幂等键和状态版本防止重复副作用。

**实施状态（2026-11-26）：** 分两步，已做的一半与未做的一半必须分清。

已实现（迁移 `016-decision-claim-lease`，测试 `test/unit/decision-lease.test.ts`）：

- 每次 claim 生成 `claim_token`，并累计 `attempts`；
- `completeDecisionPoint` / `renewDecisionClaim` 都必须匹配 `id + claimToken + status = 'claimed'`，租约过期被回收后旧执行者无法改写新 claim；
- `claimed_at` 用注入的时钟写入，租约可测；
- 回收拆成独立的 `reclaimExpiredDecisionPoints`（可限定 `goalId`），只由恢复扫描调用，**不再在 `claimDecisionPoint` 里隐式回收**；
- `attempts` 到上限后判 `failed`，不再无限重领；
- Brain 回合在 `explain` 前续租，续租失败即丢弃本轮动作；
- **outbox**：`scanRecovery` 的“置 unknown”与“建恢复决策点”在同一事务内提交；崩在中间整体回滚，下次启动重来。可能做 I/O 的租约检查放在事务外。（`test/unit/recovery.test.ts` 用 SQLite 触发器注入崩溃点验证）

未实现（下一步）：

- **调度循环**：回收后只是变回 `pending`，目前没有常驻调度者在 daemon 存活期间重领（回收只在启动扫描发生）。这不等于自动恢复执行。
- **Dispatcher**：`runGoalWithBrain` 仍是单栈阻塞循环，不是可恢复的通用调度器。骨架（持久化意图 + 带 fencing 的执行队列）已落地并测试，但**尚未接线**，原因与待定事项见 §5.4。

历史备注：曾有一版“180 秒租约”因为缺 fencing token、在任意 claim 里全库回收、并因 `claimed_at` 用系统时间导致单测失败而被撤回；本次重做已逐条覆盖这三个问题。

### 5.1.1 claim 必须改成带 fencing token 的租约

A1 门禁会逐条验的实现要点（全部已落地，⑦ 由 ADR 0027 裁定）：

1. ✅ 每次 claim 生成唯一 `claimToken`，并记录 `attempts` 计数。
2. ✅ 续租（heartbeat）、完成、失败都必须匹配 `id + claimToken + status = 'claimed'`；不匹配时静默丢弃并留痕，不得改写别人的 claim。
3. ✅ `claimed_at` 由注入的时钟写入（可测）；租约 180s 大于 `step` 的 90s 超时；`step` 与 `explain` 都受 `budget.timeoutMs` 约束，前后各续租一次。
4. ✅ 过期回收只由恢复扫描执行，可限定 `goalId`；不在业务路径上隐式回收。
5. ✅ 回收与 `attempts` 耗尽都会写一条 `DecisionRecord`（`retry` / `abort`），事后可回答“这个决策点为什么被重跑/放弃”；`ha doctor` 额外把队列积压与失败数报成可见的一行。
6. ✅ `attempts` 到 `DEFAULT_MAX_CLAIM_ATTEMPTS` 即判 `failed`，不再重领。
7. ✅ 已由 **ADR 0027** 裁定：Brain 回合不阻塞，`await_any` 只读快照；PRD §10.1 / §13.5.3 已同步修订，无用参数 `timeoutMs` 已从工具 schema 删除。
8. ✅ 结果落库与下一决策点同一事务，由 Runtime 驱动下一回合（`drainDispatches` 已实现，见 §5.4）。

### 5.2 远程可靠性策略

- 先持久化本地委托意图，再发 A2A 请求；保存本地幂等键与远端 Task 关联。
- 网络超时后先用已知 remoteTaskId 查询/订阅；只有确认远端未接收时才重试创建。
- 若请求可能已到达但 remoteTaskId 未返回，发送端需要以协议支持的消息/业务幂等标识对账；没有远端幂等保证时进入 `unknown` 和人工/策略恢复，不做“未知即重试”。
- 远端状态事件与本地 `seq` 分开保存；用 A2A Task ID 和事件游标恢复 SSE 订阅，断线后通过任务查询补齐状态。
- Worker 心跳/网络活性不能被解释为任务成功或失败；租约、超时、取消、业务终态分别建模。

### 5.3 Restate 决策门

Restate 是候选的 durable execution 层，不是 A2A Adapter，也不自带操作系统沙箱。第一版 A2A 不要求接入它。只有满足以下证据再写 ADR 决定是否集成：

- SQLite 决策队列、恢复扫描、幂等和对账无法满足跨机器验收指标；
- 故障注入复现了会丢失任务或不可控重复副作用的缺口；
- 已证明把远端调用包入 durable step 后，外部操作的幂等边界仍成立；
- 单机安装/升级、数据备份和跨机器拓扑的运维成本可接受。

任何持久化执行系统都无法单方面保证远端 Agent 的外部副作用“绝对只执行一次”。远端 A2A Server/业务操作仍需幂等键、去重记录或可查询对账结果。

### 5.4 Dispatcher 骨架（C3）

目标：把「派给谁、派什么」先落库，再执行。这样进程崩在派发途中时，库里留有可对账的记录，而不是只剩下一个再也回不来的内存调用栈。

**落地点**：`runtime/dispatch/{types,queue,runner,acp-executor}.ts`；表 `dispatch_queue`（迁移 `017`）；测试 `test/unit/dispatch.test.ts`、`test/unit/idempotency.test.ts`。

意图字段：`goal_id` / `task_id` / `subtask_id` / `target`（`local-acp` | `remote-a2a`）/ `agent_id` / `objective` / `idempotency_key`（UNIQUE，由 Runtime 派生）/ `status` / `attempts` / claim 三件套。

语义：

1. **先落库再执行**：`enqueueDispatch` 是 `INSERT OR IGNORE`，同一 `idempotency_key` 只有一行，`created=false` 表示早就派过。
2. **claim 带 fencing**：与决策点同构（`claim_token` + `attempts` + 封顶）。过期回收只由恢复扫描/调度器执行：`scanRecovery` 启动时同时回收决策点与派发意图的过期 claim（`RecoveryReport.reclaimedDispatches`）。
3. **收尾与下一决策点同事务**：`drainDispatches` 在 executor 返回后用**一个事务**完成「意图 done/failed」+「写下一决策点」，避免“执行完了却没人继续决策”的半状态。
4. **执行本身不在事务里**：executor 是异步 I/O（ACP 会话、未来的 A2A 调用），事务里不能等它。因此“执行结果”与“意图收尾”之间不是原子的，靠**对账**收敛：意图仍为 claimed/pending 时，先查该 `idempotency_key` 对应的已有执行，再决定重跑还是补收尾。
5. **租约时长不同**：决策点 180s（Brain 回合），派发 30min（ACP 执行以分钟计）。超过租约的长任务必须续租，否则会被判为持有者已死。
6. **执行器先对账**（`acp-executor.ts`）：同一 `idempotencyKey` 已有执行时**绝不重跑**——终态就按已有结果收尾，在途就返回 `requeue` 把意图退回 `pending`（runner 收到 `requeue` 时会结束本轮，避免立刻重领同一条）。

**接线前必须定的三件事（第 1、2 项已由 ADR 0027 裁定，第 3 项待定）：**

- ✅ **Execution ID 派生**：ADR 0027 D4 定为“由 `idempotencyKey` 确定性派生 + 重放命中已有 intent 不重复执行”，且**已实现并已接线**：`deriveExecutionId` + `createAcpDispatchExecutor`（先查契约、终态对账、在途退回），`runGoalWithBrain` 的单条派发已经走 `enqueueDispatch → drainDispatches`。
- ✅ **Brain 回合是否阻塞**：ADR 0027 D1/D2 定为不阻塞；入口允许过渡态同步等待（D5），A1 退出前必须改成“派发即返回”。
- ⏳ **远程 target 的 executor 形态**：`remote-a2a` 现在只有类型占位；接远程时需要 `RemoteTaskRef` + 交付物 manifest（§4.5）才能定义 `ok`。

**接线现状（2026-11-26）**

- `runGoalWithBrain` 的单条派发已走 Dispatcher：`enqueueDispatch` → `drainDispatches(intentId)` → `createAcpDispatchExecutor`；意图先落库再执行，终态后收尾为 `done`/`failed`，`decisionFor` 产出与循环一致的 `goal:<goalId>:dispatch:<n>` 键。
- 意图携带**可独立执行的规格**（迁移 `018` 的 `payload`：worktree / checks / 网络策略…），所以从库里捞起也能跑：`runtime/scheduler/local-executor.ts`。
- **daemon 常驻调度**已接：`startHub` 启动后异步补一轮，之后每 5s 跑 `runSchedulerTick`（先回收过期 claim，再消费派发意图）；单次失败只记不抛。
- **崩溃矩阵已覆盖**（`test/unit/crash-matrix.test.ts`）：崩在 claim 前 / claim 后执行前 / 执行中 / 写结果后收尾前四个点，均不重复执行、不丢任务、不永久 claimed。进程级 `kill -9` 仍走 `test/manual/kill9-test.ts` 手工验证。
- **仍是过渡态**（ADR 0027 D5）：入口回合在派发后**同步等待** drain 结束，而不是“派发即返回”。这条边界是**显式且有测试守的**：`runSchedulerTick` 只把 pending 决策点报成 `pendingDecisionGoals`，绝不代办；没有 Brain 回合就不会有人推进它们（`test/unit/scheduler.test.ts`）。
- **并行入口已迁移**：`runParallelAgents` 现在也为每个子任务写意图（带 worktree 租约固定的 `executionId`）并走同一条 drain，不再是绕过队列的第二条路径（`test/unit/parallel.test.ts`）。
- **决策点仍靠 Brain**：tick 只把“有 pending 决策点但没可派发意图”的 Goal 报成 `pendingDecisionGoals`，不代为决策。真正的“决策点驱动下一回合”还需要把 Brain 循环做成可恢复状态机。
- 远程 target（`remote-a2a`）只有类型占位，需要 `RemoteTaskRef` + 交付物 manifest（§4.5）才能定义 `ok`；接线时不要把它当成 `local-acp` 的同类。

## 6. 安全、信任与暴露面

- 现有本地 HTTP API 继续只监听 loopback；A2A Server 作为独立受控监听面，默认关闭，显式启用后要求 TLS/受信反向代理或 Relay，不复用本地 token。

> **与现行规则冲突，需先立 ADR。** AGENTS.md 写死“本地服务只监听回环地址”。在 ADR 批准前，A2A Server 不得监听非回环地址；ADR 需同时定下：独立端口/独立进程/反向代理三选一、TLS 终止点、Peer 身份机制（配对密钥 / mTLS / access token）、撤销与轮换的存放位置、Relay 可见的元数据范围。

**现状（ADR 0026 已于 2026-11-27 补变更）：** 监听面已能自己终止 TLS；`host` 非回环且未配置 `tls` 时**拒绝启动**；`requireClientCert: true` 时身份来自客户端证书指纹（mTLS），且**不接受 token 降级**；撤销以本地 `a2a_peers.status` 为准。证书签发/轮换流程与 Relay 的 TLS 终止点仍属 A4。
- Agent Card 只公开管理员允许的能力、输入/输出模式、协议版本与可达端点；Agent Card 本身不代表授权。
- Peer 身份、授权策略、撤销、密钥轮换和审计记录属于 A2A 接入门禁。未知 peer 默认拒绝；首次配对需要可验证的用户操作。
- 每个入站请求限大小、并发、速率、任务时长、模型预算、Artifact 总量与二次委托深度；超限失败关闭。
- 远程任务必须经接收方 `SandboxProvider`；拒绝执行不能降级成普通子进程。
- A2A 请求/响应、DecisionRecord 与审计事件要脱敏；不记录 bearer token、API key 或完整敏感 Artifact。
- HTTPS 直连优先；无公网入口时由双方主动连接 Relay。Relay 的身份认证、端到端信封加密、路由授权和重放保护单独验收。
- **传输层有两个 web 框架是故意的**：A2A 端口跑 SDK 自带的 Express transport（ADR 0028），主服务仍是 Hono。两者端口、鉴权、进程边界都独立；不要把 A2A 路由并进 `interfaces/http`，也不要把本地 token 带过去。

## 7. 分阶段实施与验收门禁

| 阶段 | 交付 | 必须通过的门禁 |
|---|---|---|
| A0 · 规范与契约对齐 | 锁定 A2A 1.0 + JSONRPC；**PRD §7.6/§7.7 已写入**状态与错误映射、对账不变量、交付物语义；**§4.1.1 已冻结** Peer / RemoteTaskRef / 交付物字段与不变量 | 规范版本明确；映射穷尽到具体实体；拒绝未声明能力/版本；安全审查通过 |
| A1 · Runtime 唤醒与恢复 | 裁决并实现 `await_any` 语义；状态迁移与待派发意图**同事务**（outbox）；DecisionPoint 带 `claimToken` 的租约、续租、重启恢复、去重与 `attempts` 封顶；事件触发决策 | kill daemon 于 claim、dispatch、执行中、结果写入前后，以及“写 unknown 与建决策点之间”；无永久 claimed、无静默丢任务、旧持有者无法改写新 claim、重复动作可检测 |
| A2 · 直连 A2A Server（协议完整、产品收窄） | 官方 SDK 作协议层（ADR 0028）：Agent Card、`SendMessage`/`GetTask`/`ListTasks`/`CancelTask`、`SubscribeToTask`（SSE）+ 重订阅、`INPUT_REQUIRED`/`AUTH_REQUIRED` 续聊；SQLite `TaskStore` + `AgentExecutor`；Peer token 鉴权（mTLS 推到 A4，见 ADR 0026 变更节） | 两个本地 HubAgent 通过 SDK Server/Client 互委托；重启后查询状态一致；未经认证/授权的任务零副作用；不支持版本/能力时返回 SDK 规范错误 |
| A3 · A2A Client 与 Runtime 调度 | 远端目录/peer 绑定、能力选择、委托、流订阅/断线续接、结果对账、本地验收与重规划 | 本地 ACP + 远程 A2A 混合 Plan；断网/超时/重复请求/取消/远端失败均按策略收敛 |
| A4 · Relay 跨 NAT | 出站连接注册、peer 路由、加密信封、心跳/重连/限流；Relay 只转发 A2A 语义 | 双方均无公网入站端口仍可委托；Relay 重启/断线恢复；未授权 peer 无法路由或读取消息 |
| A5 · 真实混合团队基线 | 多机 ACP Agent 与 A2A Agent 的回归套件、故障矩阵、成本/延迟/成功率报告 | 单机、LAN/VPN 直连、NAT+Relay 三种拓扑通过；所有成功来自本地验收证据 |

### A2 范围：协议完整、产品收窄

“最小”只能指**产品范围**，不能指协议实现。协议必须完整（否则不可互操作），收窄的是部署形态与可选能力。

| 必须做 | 明确不做（后续阶段） |
|---|---|
| Agent Card（`.well-known/agent-card.json`）+ 签名校验 | Relay 跨 NAT 穿透（A4） |
| `SendMessage` / `GetTask` / `ListTasks` / `CancelTask` | Push notification callback（需单独安全评审） |
| `SubscribeToTask`（SSE）+ 断线重订阅 | gRPC / HTTP+JSON binding |
| `INPUT_REQUIRED` / `AUTH_REQUIRED` 续聊 | mTLS（**已提前到 A4 之前完成**，见 ADR 0026 变更节与本文 §A4 前置） |
| 状态 → 本地实体映射（PRD §7.6.2） | Extended Agent Card |
| 按 peer 的 token 鉴权与本地撤销 | 二次委托（默认禁止，需显式授权） |

### A2 进度（2026-11-26）

已落地（有测试）：

- 迁移 `020`：`a2a_peers`（token 只存 sha256）+ `a2a_tasks`（Task 投影）。
- `adapters/a2a/mapping.ts`：本地 Task 状态 ↔ `TaskState`（PRD §7.6.2），含终态/中断态判定。
- `adapters/a2a/card.ts`：Agent Card，只声明 1.0 + JSONRPC（不声明 0.3）。
- `adapters/a2a/task-store.ts`：SQLite `TaskStore`，按 `resolveUserScope` 做 owner 隔离、同 ID 覆盖、分页。
- `runtime/a2a-executor.ts`：`AgentExecutor`，首帧 `task` → `WORKING` → 终态/`INPUT_REQUIRED`；取消复用 runner 回的 `contextId`。
- ADR 0028 追加变更节：**改用 `JsonRpcTransportHandler` 挂 Hono，不引入 express**。

未落地（下一步）：

- 双 daemon 真实互委托（A2 门禁的最后一环，需要进程级启动 + HTTPS）。
- `interfaces/a2a` 接入 `startHub` 的独立端口与生命周期。
- 出站 Client（A3）。

### A2 进度补充（2026-11-26，第三轮）

**A2 服务端已完成并接进 daemon**（有测试）：

- `interfaces/a2a/server.ts`：独立监听器（默认 `127.0.0.1`，默认端口 7789），端口 0 时回填真实 URL 到 Agent Card；启动时幂等注册配置里的 Peer。
- `startHub` 新增 `a2a?: { enabled, port?, host?, publicUrl?, peers? }`：**默认关闭**，开启失败则整个 daemon 启动失败（不静默降级）；`HubHandle.a2a` 暴露实际地址，`close` 先关 A2A 再关库。
- `runtime/a2a-runner.ts`：brain/agent 改为**运行时惰性解析**，缺配置时任务 FAILED，不拖垮 daemon（fail-closed 针对鉴权/授权，不是“没配模型就拒绝启动”）。
- `test/unit/a2a-daemon.test.ts`：真实 HTTP 验证——默认关闭、独立端口、卡片回填、未认证 401 且零任务、缺版本头 `-32009`、认证后受理并落库、**重启同 home 后 GetTask 仍可查到**。

**A2 仍未完成的一项**：真正的“两个 daemon 互委托”——需要出站 Client（A3），目前 A2 侧只证明“别人能委托我”。

### A3 进度（2026-11-26）

已落地：`adapters/a2a/client.ts`（`connectRemoteAgent`）——SDK `ClientFactory` 拉卡片 + `clientConfig.polling` 非阻塞发送 + 注入 fetch 带 Peer token；`A2aServerOptions.runner` 可注入（嵌入/测试用）。

验证：`test/unit/a2a-client.test.ts` 用**真实 HTTP** 跑通 SDK 客户端 → 我们自己的 SDK 服务端：拉卡片、非阻塞发送、轮询到终态、`INPUT_REQUIRED` 可读、错 token 失败、取消终态任务被拒。这是第一次两端都是 A2A 协议的互操作验证。

已落地（出站提交与关联，2026-11-26）：

- 迁移 `021-remote-task-refs`：`remote_task_refs` 表，`idempotency_key` UNIQUE（重放不可能发第二次委托）、`(peer_id, remote_task_id)` UNIQUE（一个远端任务只对应一条关联）、`local_execution_id` UNIQUE 且可空（提交阶段可空，建 Execution 后回填）。
- `runtime/remote-task.ts`：关联与对账仓储——`rememberRemoteTask` / `findRemoteTaskByIdempotencyKey` / `observeRemoteTask` / `attachLocalExecution` / `listRemoteTasksNeedingPoll`。`observed_state` 只由远端读取写入；撞不同幂等键的同一远端任务抛 `EVENT_REJECTED`，不静默合并。
- `runtime/remote-dispatch.ts`：`target='remote-a2a'` 的执行器，语义为**只提交**——发送一次 `SendMessage`、落 `remote_task_refs` 后收尾；**重放不重发**；**不发下一决策点**（等对账看到远端终态再产生）；发送抛错按“未知不重试”标失败。`messageId` 由幂等键确定性派生（A2A 协议级去重抓手）。
- `adapters/a2a/mapping.ts`：`fromTaskState` 把 SDK `TaskState` 映射成 PRD §7.6.1 的小写观测值；`domain/status.ts` 新增 `REMOTE_OBSERVED_STATES` 与 `isTerminalRemoteState`，不把 SDK 枚举泄漏进 Domain/Runtime。

验证：`test/unit/remote-dispatch.test.ts`（12 条）——记录/重放/唯一冲突、观测与游标、回填 Execution、待对账过滤，以及发送一次、重放不重发、缺 peer 失败关闭、发送抛错不落关联、载荷缺 `peerId` 判失败。

已落地（断线对账，2026-11-26）：

- 迁移 `022-remote-task-closed-at`：`remote_task_refs.closed_at`，用于“停止对账”的显式关单（终态、`TaskNotFound`、本地放弃）。关单**不代表成功**。
- `runtime/remote-reconcile.ts`：`reconcileRemoteTasks` 每轮 `GetTask` 读一次 → 写回 `observed_state`/`event_cursor` → 终态时同一事务内关单并产出一条决策点（`remote:<refId>:terminal`）；`TaskNotFound` 关单为 `unknown` 并产出 `remote:<refId>:lost`（交人工）；传输错误只记 `failed`，不改状态、不关单、**绝不重发**。
- `runtime/scheduler/tick.ts`：`runSchedulerTick` 新增可选 `reconcile`，仅在配置了出站 peer 解析器后才跑对账（未配置时 daemon 行为不变），结果落在 `report.reconciled`。
- `adapters/a2a/errors.ts`：`isTaskNotFound`，把 SDK 错误类型判定收在适配层。

验证：`test/unit/remote-reconcile.test.ts`（6 条）——运行中只刷观测、终态一次决策且之后不再轮询、`TaskNotFound` 关单、传输错误不关单、缺 peer 不发请求、`staleAfterMs` 内不重复打对端。

已落地（双向互委托，2026-11-26）：

- `test/unit/a2a-bidirectional.test.ts`：两个独立运行时（各自 SQLite + 真实 `startA2aServer` 入站面 + Peer token）通过真实 HTTP/JSON-RPC **互相委托**：A→B 与 B→A 各自“落派发意图 → 提交 → 对账到终态 → 各产出一条决策点”；并验证「同一幂等键重放不会第二次委托」「重复对账不重复产出决策点」。

未落地：交付物**应用**与基于应用的命令验收（`git apply` + `runVerification` 跑在宿主 worktree），以及 `remote_artifacts.verified_at` 的真实填写。目前远端 `COMPLETED` 默认判 `manual_required`（见下节），不会自动成功。

**交付物 manifest（`remote_artifacts`）尚未建表**：§4.1.1 冻结了字段，但按“建表随实现同一个 PR”的约定，它属于远程交付物阶段（A3 验收/交付），不在本次提交范围；当前 `remote_task_refs` 只记录执行状态关联，不代表已能接收代码交付物。

### A4 前置：mTLS 已落地（2026-11-27）

ADR 0026 要求“启用 Relay 之前必须补上 mTLS”。这一步已完成，Relay（A4）本体仍未开工。

已落地（有测试，`test/unit/a2a-mtls.test.ts`）：

- 迁移 `023-a2a-peer-cert`：`a2a_peers.cert_fingerprint`（DER 的 sha256，部分唯一索引），不存证书/私钥。
- `interfaces/a2a/server.ts`：`tls?: { key, cert, ca?, requireClientCert? }`；用 `node:https` 终止 TLS；**非回环监听未配 TLS 拒绝启动**；`requireClientCert` 缺 `ca` 拒绝启动；卡片 URL 切 `https://`。
- `interfaces/a2a/routes.ts`：从 TLS socket 取客户端证书算指纹；`requireCertificate` 时**只认证书**，忽略 `Authorization`（防降级）。
- `runtime/a2a-peers.ts`：`bindPeerCertificate` / `verifyPeerCertificate`，撤销立即生效。
- `adapters/a2a/fingerprint.ts`：指纹口径统一（小写无冒号 hex），入站出站共用。
- `adapters/a2a/mtls.ts` + `client.ts`：出站 mTLS——基于 `node:https` 的 fetch 携带客户端证书，卡片拉取与 JSON-RPC 走同一通道（不引 undici）。
- 测试覆盖：非回环无 TLS 拒启、缺 ca 拒启、已绑证书完成委托、同 CA 未注册证书 401 且零任务、撤销立即失效、不受信 CA 握手即拒、**token 不能降级绕过证书要求**。

测试证书在 `packages/hub/test/fixtures/a2a-tls/`（`regenerate.sh` 可重建；仅测试用，随仓库公开）。

仍未做：证书签发/轮换/到期的用户流程、Relay 的 TLS 终止点与信封加密（A4 本体）、按 peer 的能力/预算/速率限制。

### Brain 选远程目标（2026-11-27）

契约改动（PRD §13.5.2.1）：`delegate` 新增可选 `peerId`，与 `agentId` 互斥。

- `brain/types.ts`：`RemotePeerSummary` + `BrainInput.peers` + `DelegateRequest.peerId`。
- `brain/snapshot.ts` / `brain-loop.ts`：快照按需携带 `peers`（未配置时整个字段不出现）。
- `brain/validate.ts`：未知 peerId 直接拒（**不退回本地 Agent**）；`agentId`+`peerId` 同时给也拒。
- `runtime/brain-run.ts`：新增 `remote?: { peers, resolvePeer, connect? }`；`delegate.peerId` 走 `enqueueDispatch(target='remote-a2a')` → `drainDispatches`（复用 `createRemoteDispatchExecutor`），**只提交即结束回合**（`stopReason='waiting_remote'`）；已提交的子任务不再当作待派发；本轮动作全被校验拒时**不**回退到“自动派发所有 ready”（否则等于静默把远程降级成本地）。
- `brain/pi/prompt.ts`：系统提示写明 `peerId?` 与互斥规则。

验证：`test/unit/brain-remote.test.ts`（6 条）——已知/未知 peerId、无 peers 时一律拒、二选一互斥、端到端只提交一次且落意图+关联、回合 `waiting_remote`、未配置 remote 时拒绝且不产生任何派发。

仍未做：远端结果落成本地 Execution（`local_execution_id` 回填 + PRD §7.6.1 状态映射）、交付物 manifest 与本地验收（§7.7）。

### 远端结果落成本地 Execution（2026-11-27）

补上 A3 的最后一段：远端“完成”不再只是一个观测值，而是落成可验收的本地执行记录。

- 迁移 `024`：`remote_task_refs` 补 `task_id`/`subtask_id`（对账时自愈式建 Execution）；新建 `remote_artifacts` manifest 表（只存元数据，不存内容）。
- `runtime/remote-execution.ts`：
  - `ensureRemoteExecution`：用 `deriveExecutionId(idempotencyKey)` 确定性派生，幂等且自愈（崩在“已提交远端、未建 Execution”之间也能补）；子任务走 `ready → assigned → running`。`agentId = remote:<peerId>`，表明它不是本机进程。
  - `mapRemoteStateToExecution`：PRD §7.6.1 出站列；**`completed` 不映射成 succeeded**（返回 running，必须过本地验收）。
  - `settleRemoteExecution`：写交付物 manifest → 跑（可注入的）本地验收 → 写 `verification_runs` + 证据 → 收敛 Execution/Subtask/Task 状态。
- **fail-closed 默认**：不传验收器 → `manual_required` → Execution `waiting_input`，子任务与 Task 同步 `waiting_input`；绝不把远端自述当本地成功。`pass` 必须带至少一条通过的检查（Domain 会拒绝空 pass，这里先降级不报错）。
- `runtime/remote-reconcile.ts`：终态对账在**同一事务**内完成“观测 + 交付物 + 验收 + 关单 + 决策点”；单条脏数据只记 `failed`，不卡死整轮。

验证：`test/unit/remote-execution.test.ts`（5 条）——状态映射表、无验收器时 `manual_required` + `waiting_input`、带检查的 `pass` → `succeeded` + 证据、空检查的 `pass` 被降级、运行中不产生验收。

仍差：交付物**应用**与基于应用的命令验收（已由下一节补上）；`manual_required` 的人工接受入口也已由再下一节补上。

### 远端交付物的应用与验收（2026-11-27，接上一节）

- **B 侧产出交付物**：`InboundOutcome.completed` 可带 `artifacts`；`createA2aExecutor` 在**终态之前**发布 `artifactUpdate`（TaskStore 按 `artifactId` 合并）。`createInboundTaskRunner` 从本地执行证据里取 diff：**完整 diff** 才作为 `patch` 交付；`diffTruncated` 时**不发**（不可应用的产物不得算成功）。
- **A 侧应用 + 验收**：`runtime/remote-verify.ts` 的 `applyAndVerify` —— 写 patch → `git apply --reverse --check` 识别已应用（幂等）→ `git apply --check` 不通过则 `rejected`（基线不一致，判 fail）→ 应用 → 在本地 worktree 跑确定性检查。所有命令经 `AgentHost`（因此经 `SandboxProvider`）。
- **持久化验收规格**：brain-run 把 `verification: { worktree, checks, network* }` 写进远程派发 payload，所以重启后也能重建验收上下文；`createRemoteVerifier` 用 `findDispatchByIdempotencyKey` 取回它。
- **对账集成**：`reconcileRemoteTasks` 新增 `verify?` 钩子。因为验收有 I/O，顺序是「观测落库 → **事务外**验收 → 一个事务内 写验收+关单+决策点」；崩在中间时关联仍是打开的，下轮重做（验收幂等）。

验证：`test/unit/remote-verify.test.ts`（7 条，真实 git 仓库）——干净应用→pass、应用后不通过→fail、重复应用→`already-applied`、基线不一致→`rejected`+fail、无 patch 无检查→`manual_required`、规格解析；`test/unit/remote-execution.test.ts` 新增 1 条验证 `verify` 钩子贯通（钩子收到交付物、pass → Execution succeeded）。

### 生产接线：配置驱动的 A2A（2026-11-27）

之前只有测试能注入出站对端；现在 `startHub` 会读 `config.toml`，所以 `ha web` / `hubagentd` 真的能跑跨机器委托。

```toml
[a2a]
enabled = true            # 默认 false；开启后才监听
port = 7789               # 0 = 系统分配
host = "0.0.0.0"         # 非回环必须配 [a2a.tls]

[a2a.tls]                 # 只给文件路径，不内联 PEM
keyFile  = "/etc/hub/server.key"
certFile = "/etc/hub/server.crt"
caFile   = "/etc/hub/ca.crt"      # 配了才校验证书链
requireClientCert = true          # true = mTLS，身份来自客户端证书

[[a2a.peers]]             # 入站身份：别人调我时出示的
    displayName = "peer-a"
token = "inbound-token"
certFingerprint = "aabb…"  # 可选，mTLS 模式用

[[a2a.remotePeers]]       # 出站目标：Brain 可以委托给谁
id = "peer-b"             # Brain 在 delegate.peerId 里用这个
url = "https://b.example:7789/a2a"
token = "outbound-token"  # 或给 [a2a.remotePeers.tls]（certFile/keyFile/caFile/serverName）
```

接线行为：

- **入站**：`options.a2a` 显式传入时优先（测试/嵌入），否则用配置；`enabled=false` 就完全不监听。
- **出站**：`remotePeers` → `loadRemotePeers`，token 与证书**只在配置里**、只在执行时使用，不进数据库、不进派发 payload；证书文件**启动时一次性读取**，缺失即启动失败。
- **Brain 看得到对端**：`peers`（仅 id / 名字 / 能力）经 `createChatService` 送进 `runGoalWithBrain`，所以控制台对话里 Brain 能选 `peerId`。
- **对账 + 验收**：`runSchedulerTick` 带上 `reconcile: { resolvePeer, verify }`；验收器用 `AgentHost`（因此经 `SandboxProvider`）应用 patch 并跑本地检查。
- **fail-fast**：remotePeer 既无 token 也无证书、`id` 重复、证书文件缺失 → daemon 拒绝启动。

验证：`test/unit/config-a2a.test.ts`（3）、`test/unit/remote-endpoints.test.ts`（5）、`test/unit/hub-a2a-config.test.ts`（3：配置启用入站面并拉到卡片、非法出站配置拒启、只配出站不会把入站面带起来）。

仍未做：CLI 没有 `ha a2a peer add` 之类的配对/发证命令（现在靠手写配置 + `regenerate` 风格的外部证书）；Web 控制台也还没有“接受/拒绝”按钮（API 已就绪，见下一节）。

### 人工验收：waiting_input → 收敛 → Brain 继续（2026-11-27）

远端结果或确定性检查无法自动判定时，执行停在 `waiting_input`。现在这条状态有出口了。

- `runtime/acceptance.ts`：
  - `acceptExecution` / `rejectExecution`：只接受 `waiting_input` 的执行（其余状态直接拒，不把运行中的执行判成功）。
  - 先写一条 `decidedBy='human'` 的 `verification.recorded`（接受 = `llmReview` 检查通过 + `verdict=pass`；拒绝 = `verdict=fail`），保证“验收真相”有人可查。
  - 状态收敛按状态机走：`waiting_input → running → succeeded|failed`；拒绝时 Task/Subtask 一起收敛为 `failed`，交回 Brain 重规划。
  - 接受后 Task 回 `running` 并**产生下一个决策点**（`human:<executionId>:accept`），否则 Brain 永远不会被唤醒。
  - `succeeded` 必须有证据：执行没有远端证据时，以“人工作出的依据”充当证据；已有 `a2a:<peer>/<task>` 证据则保留不覆盖。
- `settleRemoteExecution` 判 `manual_required` 时创建一条 `kind='decide'` 的澄清，选项固定为 `accept` / `reject`，并绑定 `executionId`；所以人能看到“为什么需要我”，也知道该回答什么。
- 入口：`POST /api/v1/executions/:id/accept`（可选 `note`）与 `POST /api/v1/executions/:id/reject`（可选 `reason`），鉴权与其它本地 API 一致。
- **澄清答案也生效**：`answerClarification` 在记录答案后调用 `applyClarificationAnswer`——只有当「绑定 `executionId` + 选项恰好含 `accept`/`reject` + 执行真在 `waiting_input`」三条同时成立时，才把它当作验收闸门并收敛状态；普通 `decide` 问题（哪怕选项里有 accept）不会被误伤。所以控制台/聊天里直接回答 `accept` / `reject` 就能推进任务，不需要另一套按钮。

验证：`test/unit/acceptance.test.ts`（8）——接受后的验收记录/三态收敛/决策点、拒绝的失败收敛、重复接受被拒、不存在或非等待态被拒；**澄清答案路径**：`accept` → 收敛 + 决策点、`reject` → 三态失败、普通选项只记录不动作、执行不在 `waiting_input` 时回答 `accept` 也不收敛。`test/unit/remote-execution.test.ts` 追加断言：`manual_required` 会留下 options 为 `['accept','reject']` 且绑定 executionId 的澄清。

仍未做：Web 控制台的接受/拒绝按钮（API 与澄清答案都已就绪）；CLI 子命令。

### A5 核心验收场景

1. A 本机 Brain 规划并行任务：一个本地 ACP，一个远程 HubAgent；结果汇合后由 A 本地验收。
2. B 将一个受限能力公开给 A；A 委托后 B 仍在自己的 sandbox/worktree 执行，不向 A 暴露内部子任务图。
3. A、B 互为受信 peer，双方各自的本地 Agent 能参与同一任务团队；所有跨边界委托都有独立预算、幂等键和审计链。
4. 在请求到达前、远端已接收但响应丢失、远端执行中、远端已完成但本地未落结果、SSE 断线、Relay 重启等时点注入故障，验证恢复行为。
5. 远端返回 `completed` 但 Artifact 缺失、格式错误或本地检查失败时，本地不得标记任务成功。
6. 权限撤销、超预算、超时、取消竞态、远端请求二次委托和恶意 Artifact 均有拒绝或人工升级路径。

## 8. 代码落点建议

保持现有单包分层，不新增平行的 orchestration package：

```text
packages/hub/src/
  adapters/a2a/               # 只做协议：编解码、映射、客户端；不得 import runtime
    client.ts                 # Agent Card / JSON-RPC / SSE / query / cancel
    protocol.ts               # 请求/响应/错误编解码，不知道 Runtime 存在
    mapping.ts                # A2A ↔ Domain 状态、错误、Artifact 映射
    peer-auth.ts              # peer 身份与请求认证适配
  interfaces/a2a/             # 入站组合根：挂路由、鉴权、把协议调用转成应用服务调用
    routes.ts
  runtime/
    remote-dispatch.ts        # Subtask/Execution -> 远端调用意图（复用 delegation_contracts 幂等）
    remote-task.ts            # RemoteTaskRef 生命周期、对账、恢复、交付物 manifest
    a2a-task-service.ts       # 实现 A2aTaskService 端口：接收 / 查询 / 取消远程任务
    decision-wakeup.ts        # Durable queue + 进程内唤醒加速器
    recovery/                 # 扩展现有扫描，不另建恢复状态机
  storage/
    migrations/               # peers、remote task refs、event cursor、claim lease
    queries/                  # peer/remote task 只读查询
    write/                    # 事务内状态与关联写入
```

依赖方向必须是**端口注入**，不能让 adapter 反向依赖 Runtime（R4 会直接 CI 失败）：

```text
interfaces/a2a（组合根）→ 创建 adapter 的编解码器
                      → 注入 runtime 实现的 A2aTaskService
                      → adapter 只依赖自己声明的端口类型
```

`adapters/a2a` 负责 JSON-RPC / SSE / 协议映射；“接收远程任务、查询状态、取消任务”由 Runtime 的应用服务实现。`interfaces/http` 继续做本机认证后的入口与查询，不直接写 Storage。

## 9. 文档与决策待办

- [x] A0：PRD §7.6（状态映射 / 错误映射 / 对账不变量 / 版本与能力校验）与 §7.7（交付物与本地验收）已写入；持久化模型冻结在 §4.1.1（建表随 A2 落地）。
- [ ] A0 余项：兼容性测试（验 `TASK_STATE_* → 本地实体` 的穷尽性）跟随 A2 的首个真实实现一起写，不先写空测试。
- [x] 立 ADR：A2A 暴露面与 Peer 身份（ADR 0026）；Brain 回合语义与 outbox/租约（ADR 0027）。
- [ ] 确认 `reply` 是否进入 PRD §13.5 的正式元工具契约：实现与提示词已有它，PRD §13.5 的 8 个工具里没有。
- [ ] 为远程 peer、委托二次分发、Artifact 安全建立 ADR。
- [ ] 已同步 `docs/ARCHITECTURE.md`、`docs/PLAN.md`、`docs/README.md` 一次（2026-11-26，标注了实现缺口）；此后每次实现变化同 PR 更新，避免文档再次声称尚不存在的能力。

### A2A 剩余待办（按优先级，2026-11-27 盘点）

控制台连接管理（列表 / 添加 / 监听 / 接收设置）与入站执行修正已单独成文：[PLAN-A2A-CONNECTIONS.md](PLAN-A2A-CONNECTIONS.md)。下表 P1 的「Web 接受/拒绝按钮」落在该计划的 P3；CLI `peer add` 仍是本表 P1。

已完成的主链路（不在下表）：mTLS 前置、Brain 选远程目标、远端结果→本地 Execution、交付物 manifest + 应用/验收、配置驱动 daemon、人工验收（HTTP + 澄清答案）。

| 优先级 | 待办 | 现状 / 为什么现在是这个状态 | 完成判据 |
|---|---|---|---|
| P1 | Web 控制台「接受/拒绝」按钮 | 后端已就绪：`POST /api/v1/executions/:id/accept\|reject`，且在澄清上回答 `accept`/`reject` 也会收敛。只差 UI | 控制台能看到 `waiting_input` 的执行并一键收敛，走的是同一条 API |
| P1 | CLI `ha a2a peer add`（配对/发证） | 现在靠手写 `config.toml` + 外部证书（`test/fixtures/a2a-tls/regenerate.sh` 是参考，不是产品路径） | 一条命令生成 token/证书、写入配置并打印对端需要的信息 |
| P2 | 文件型/外链 Artifact 下载 | **按决定暂缓**。现在只支持内联文本 patch；大 patch 必须下载，需要大小/数量/MIME 上限、解包路径穿越防护、hash 校验 | 能下载并校验，超限 fail-closed，恶意 Artifact 有拒绝路径 |
| P2 | A0 余项：状态映射兼容性测试 | 映射已实现（`adapters/a2a/mapping.ts` + `runtime/remote-execution.ts`），但还没有穷尽性用例锁死 `TASK_STATE_* → 本地实体` | 任一 SDK 状态新增/改名时测试会失败 |
| P3 | PRD §13.5 是否收录 `reply` | 实现与提示词已有 `reply`，PRD 的 8 个元工具里没有它 | PRD 与实现二者一致（收编或删除） |
| P3 | ADR：远程 peer / 二次委托 / Artifact 安全 | 二次委托默认禁止且无显式授权入口；Artifact 安全目前只有“内联文本 + 不采信自述” | 三个议题各有 ADR，且与实现不冲突 |
| P3 | A4 Relay 本体 | mTLS 前置已完成（ADR 0026 变更节）；Relay 的路由、信封加密、重放保护未开始 | PLAN-A2A §7 的 A4 门禁全绿 |

**已知测试基线（不是本次引入的问题，不要当回归去“修”）**：

- `packages/web/test/i18n.test.ts` 恒红（中文字体子集缺字），改动前即如此。
- `agent-host` / `hub-server`（端口顺延）/ `brain-run`（重试换人）在**并行满载**时偶发失败，单独跑均通过——属于时序敏感，不是逻辑错误。

## 参考

- [A2A Protocol v1.0 Specification](https://a2a-protocol.org/latest/specification/)：实施时以锁定的正式版本为准，不能混用旧版字段/状态表。
- [A2A Task Update Delivery](https://a2a-protocol.org/latest/specification/#35-task-update-delivery-mechanisms)：轮询、流式订阅和 push notification 是不同交付机制；HubAgent 当前产品边界优先采用请求查询与 SSE，push callback 需单独做安全评审。
- [产品边界与验收](PRD.md)
- [当前技术分层与安全约束](ARCHITECTURE.md)
