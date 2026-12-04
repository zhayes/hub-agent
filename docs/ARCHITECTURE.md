# HubAgent 系统架构设计

**文档版本：** V1.1
**对应 PRD：** V1.1（`docs/PRD.md`）
**文档定位：** 技术落地基线。与 PRD 冲突时，PRD 的版本边界、产品约束、安全底线优先；本文负责回答"怎么建"。
**目标读者：** 架构师、后端、前端、Agent 集成、测试、运维/发布

> **V1.0 → V1.1 变更**
>
> 1. HTTP 框架由 Fastify 改为 **Hono**。
> 2. 前端由 React 19 改为 **Solid 2.x + Vite**，并据其生态缺口重做前端方案（任务图自研）。
> 3. 仓库结构由 8 个包收敛为 **2 个包 + 目录分层 + 依赖规则**。
> 4. 新增 §2.4「AI 编写代码友好度」与 §8.7「Solid 纪律与陷阱」。
> 5. CLI 框架定为 **commander**。

---

## 0. 阅读指引

| 你想知道 | 看哪一节 |
|---|---|
| 整体长什么样、有几个进程 | §1 |
| 用什么语言/框架/库，为什么不选别的 | §2 |
| 代码怎么放 | §3 |
| 决策怎么和持久化对齐（重启不丢） | §4、§6.1、§6.4 |
| 前端怎么做 | §8 |
| 数据表怎么设计 | §11 |
| 安全怎么落地 | §12 |
| 怎么测、怎么发版 | §15、§16 |

本文所有设计都受三个不可谈判的约束支配：

1. **本地优先**：单机单用户，无外部依赖（不需要 Redis / 消息队列 / 云数据库）。
2. **结果可信**：判定必须来自可执行证据，不能采信 Agent 自述。
3. **大脑可替换**：Brain 是接口，不是产品。换 Brain 不得改写 Runtime 与数据模型。

---

## 1. 架构总览

### 1.1 设计目标

| 目标 | 架构上的承诺 |
|---|---|
| 常驻、可恢复 | 单进程 daemon + SQLite WAL + 事件投影；重启后从快照重建 |
| 长任务不阻塞 | 委派两阶段：`delegate_task` 立即返回，进度通过事件回流 |
| 多 Agent 并发安全 | 工作区租约（`WorkspaceLease`）+ 写入路径白名单 + 单写者 |
| 结果可验收 | 确定性验证在 Runtime 执行，证据落库，结论可回溯 |
| 执行有界 | 墙钟 + 回合护栏（动作数/超时），LLM 只在决策点参与；不做成本计量（ADR 0031） |
| 可解释 | 每个决策写 `DecisionRecord`，前端可查 |

### 1.2 分层视图

```mermaid
flowchart TB
  subgraph Client["客户端层"]
    CLI["CLI（终端主入口）"]
    WEB["Web Console（Solid SPA）"]
  end

  subgraph Daemon["hubagentd（单进程 Node）"]
    API["Hono HTTP + SSE / 本地鉴权"]
    BRAIN["Brain（Pi 运行时，可替换）"]
    RT["Runtime · 状态机 / 调度 / 事件 / 验证"]
    REG["Agent Registry · 能力 / 健康 / 负载"]
    DB[("SQLite WAL")]
  end

  subgraph Children["子进程（受管）"]
    A1["ACP Harness A · Claude Code"]
    A2["ACP Harness B · Codex / OpenCode"]
    CMD["验证与 Git 命令 · 隔离环境变量"]
  end

  CLI -->|"HTTP/SSE"| API
  WEB -->|"HTTP/SSE 同源"| API
  API --> RT
  RT --> BRAIN
  RT --> REG
  RT --> DB
  RT -->|"JSON-RPC over stdio"| A1
  RT -->|"JSON-RPC over stdio"| A2
  RT -->|"spawn + timeout"| CMD

  RELAY["Relay 客户端"] -.->|"V1.2 出站长连接"| RT
```

### 1.2.1 当前实现的组件与依赖

下图按当前代码实现绘制。实线表示 V1 当前调用或数据关系；虚线表示尚未进入 V1 本地闭环的扩展方向。

```mermaid
flowchart LR
  User[开发者]
  subgraph Clients[客户端]
    CLI[ha CLI]
    WEB[Web Console<br/>Solid SPA]
  end
  subgraph Daemon[hubagentd 单进程 · 127.0.0.1]
    HTTP[Hono HTTP<br/>Bearer 鉴权 · REST · SSE · 静态资源]
    CHAT[ChatService<br/>对话/运行入口]
    RT[Runtime<br/>Brain Loop · 状态迁移 · 调度/恢复]
    BRAIN[OrchestratorBrain<br/>Pi 默认 / Scripted 测试替身]
    ACP[ACP Adapter<br/>JSON-RPC stdio]
    HOST[AgentHost]
    SANDBOX[SandboxProvider<br/>srt · fail-closed]
    VERIFY[Verification Runner<br/>命令/文件/diff 检查]
    WS[Workspace<br/>lease · worktree · delivery]
    REG[Agent Registry<br/>发现/注册/按需探测]
  end
  subgraph Durable[本地持久化]
    DB[(SQLite WAL<br/>events + projections)]
    FS[(工作区 / worktrees<br/>transcripts / artifacts)]
  end
  subgraph Child[隔离子进程]
    AGENT[ACP Coding Agent]
    COMMAND[验证与 Git 命令]
  end

  User --> CLI
  User --> WEB
  CLI -->|本地 CLI/API| HTTP
  WEB -->|同源 REST + SSE| HTTP
  HTTP --> CHAT
  HTTP -->|只读查询/审批动作| RT
  CHAT --> RT
  RT -->|快照 → step/explain| BRAIN
  BRAIN -->|结构化 intent| RT
  RT -->|事件追加与查询| DB
  RT --> REG
  RT --> ACP
  ACP -->|spawn/session/prompt| HOST
  HOST --> SANDBOX
  SANDBOX -->|经策略包装后启动| AGENT
  RT --> VERIFY
  VERIFY --> HOST
  HOST --> SANDBOX
  SANDBOX -->|cwd 固定 worktree| COMMAND
  RT --> WS
  WS -->|Git 操作由 AgentHost 执行| HOST
  ACP -->|协议事件/结果| RT
  AGENT -->|stdout JSON-RPC| ACP
  RT -->|transcript 与证据引用| FS
  AGENT -->|改动文件| FS
  DB -->|查询投影| HTTP
  DB -.->|恢复扫描| RT
  RELAY[Relay / A2A<br/>后续版本] -.-> RT
```

### 1.2.2 用户目标到交付的主流程

```mermaid
flowchart TD
  U[用户提交目标<br/>CLI / Chat UI]
  AUTH[HTTP 统一鉴权<br/>仅回环监听]
  INPUT[校验输入与项目上下文]
  GOAL[创建 Goal 事件]
  POINT[Decision Queue<br/>去重入队并 claim]
  SNAP[从 SQLite 状态构建快照<br/>带 stateVersion / 护栏用量 / Agent 概况]
  BRAIN[Brain step<br/>Pi 默认，可替换]
  CHECK{Runtime 校验动作<br/>schema · 权限 · 引用 · 护栏 · 幂等}
  ACTION{Brain intent 类型}
  CLARIFY[持久化澄清/决策请求<br/>等待用户回答]
  REPLY[直接回复<br/>不创建 Task]
  PLAN[创建 Plan / Task / Subtask]
  SELECT[Agent 选择与能力/状态筛选]
  LEASE[申请 WorkspaceLease<br/>创建或复用 worktree]
  CONTRACT[构造 Delegation Contract<br/>允许路径 · 验收 · 墙钟上限 · idempotency key]
  START[AgentHost 请求 SandboxProvider<br/>沙箱缺失则拒绝启动]
  ACP[ACP initialize → session/new<br/>→ prompt]
  EVENTS[消费 ACP 事件<br/>更新进度/转写/运行状态]
  EVIDENCE[收集 git diff / transcript<br/>记录 Execution evidence]
  VERIFY[Runtime 验收<br/>检查命令经同一沙箱执行]
  VERDICT{验收结论}
  PASS[通过：收敛 Execution/Subtask<br/>执行交付策略与 Goal/Task 完成]
  FAIL[失败：副作用核验与归因<br/>重试 / 换 Agent / 重规划]
  HUMAN[审批或人工输入<br/>等待用户裁决/回答]
  STORE[(事件日志 + 投影<br/>SQLite)]
  VIEW[CLI / REST 查询结果<br/>Web 通过 SSE 收到失效通知]

  U --> AUTH --> INPUT --> GOAL --> POINT --> SNAP --> BRAIN --> CHECK
  CHECK -->|拒绝/过期/超护栏| STORE
  CHECK -->|通过| ACTION
  ACTION -->|request_human| CLARIFY --> STORE
  ACTION -->|reply / finish 无执行计划| REPLY --> STORE
  ACTION -->|revise_plan / delegate| PLAN --> SELECT --> LEASE --> CONTRACT --> START
  START -->|启动成功| ACP --> EVENTS --> EVIDENCE --> VERIFY --> VERDICT
  START -->|sandbox_denied / 启动失败| HUMAN
  VERDICT -->|pass| PASS --> STORE
  VERDICT -->|fail / unknown| FAIL --> POINT
  VERDICT -->|manual_required / sandbox_denied| HUMAN --> STORE
  STORE -->|事件/投影读模型| VIEW
  VIEW -.->|用户回答/审批后重新唤醒 Runtime| POINT
```

**边界说明：** Brain 只返回结构化 intent；Runtime 对 intent 校验并拥有状态变化、调度和恢复控制权。ACP Agent 与（显式要求的）验收命令均通过 `AgentHost → SandboxProvider` 启动；Agent 自述不构成交付证据。控制台不内置验收门禁（ADR 0038）：执行完成只看「Agent 自己收尾 + 采到证据」，判定交给人或复核 Agent。Web 的 SSE 用于进度与缓存失效通知，REST/SQLite 投影是读取状态的依据。

### 1.2.3 事件、投影与界面读取

```mermaid
flowchart LR
  CALLER[Runtime 写入点<br/>goal/task/execution/approval/verification]
  APPEND[appendEvent<br/>applyEvent + 不变量检查]
  TX[单事务写入]
  EVENTS[(events<br/>追加式事实记录)]
  PROJ[更新聚合投影<br/>last_applied_seq]
  READ[storage/queries<br/>tasks / evidence / agents / chat]
  HTTP[HTTP REST API]
  SSE[SSE 增量事件流]
  WEB[Solid Query 缓存与页面]
  CLI[CLI 输出]

  CALLER --> APPEND --> TX
  TX --> EVENTS
  TX --> PROJ
  EVENTS -->|恢复重放/按 seq 读取| READ
  PROJ --> READ --> HTTP
  EVENTS -->|sinceSeq| SSE --> WEB
  HTTP --> WEB
  HTTP --> CLI
```

`events` 是审计与恢复依据；投影服务常规查询。事件追加会先应用领域迁移、检查不变量，再在同一事务写事件并更新投影；拒绝的迁移不落库。

### 1.3 进程与部署形态

```text
hubagentd                     常驻守护进程（唯一写库者）
 ├── Hono HTTP/SSE server     :127.0.0.1:<port>
 ├── Runtime                   调度、状态机、事件、验证
 ├── Brain（Pi）               按决策点按需运行，不常驻轮询
 ├── SQLite                    单写者，WAL
 └── 子进程
      ├── ACP harness 进程      可被 kill，进程组统一回收
      └── 验证命令进程          有超时、有输出上限
```

**只有一个写数据库的进程。** 这不是"暂时简化"，而是刻意的架构决定：

- ACP 是 stdio JSON-RPC，天然要求父进程管理子进程生命周期；
- SQLite 单写者模型与"多进程写"冲突，强行拆服务只会引入锁竞争与一致性负担；
- 本地单用户场景不存在水平扩展需求。

**预留的演进缝：** `AgentHost` 是一个接口（`spawn/attach/kill/onEvent`）。当需要崩溃隔离或远程 Agent 宿主时，可把它拆成独立进程，通过 Unix Domain Socket 通信，**不需要改 Runtime 与数据模型**。

### 1.4 关键架构决策（ADR 摘要）

| # | 决策 | 结论 | 主要理由 | 放弃的方案 |
|---|---|---|---|---|
| D1 | 部署形态 | 单 daemon + 子进程 | 本地优先、SQLite 单写者、无运维 | 微服务、Electron 内嵌服务 |
| D2 | 状态存储 | SQLite + 投影表 | 零依赖、事务强、可备份 | Postgres、Redis、纯 Event Sourcing |
| D3 | Brain 调度 | 决策点 + 快照纯函数 | 重启/换模型/压缩上下文均无损 | 常驻事件循环、消息注入唤醒 |
| D4 | 委派 | 契约化 + 两阶段异步 | 不阻塞、可幂等、可验收 | 同步等待、纯 Prompt 交接 |
| D5 | 实时通道 | SSE（服务端→客户端） | 单向足够、自动重连、可 `sinceSeq` 续读 | UI 用 WebSocket、轮询 |
| D6 | 前端形态 | 同源静态 SPA | 无 CORS、无跨域 token 问题、单端口 | 独立前端服务、Next.js SSR |
| D7 | 验证位置 | Runtime 执行确定性检查 | 禁止自证、证据可落地 | 让 Brain 判断一切 |
| D8 | 代码索引 | V1 不做语义索引 | 编码 Agent 自己读仓库，Brain 只需 repo map | 自建向量索引 |
| D9 | 模型接入 | 经 Brain 适配层；优先 Pi provider | 可换模型/厂商 | 直接耦合某家 SDK |
| D10 | 沙箱 | V1 不做系统沙箱 | 多数 harness 依赖写缓存/依赖目录 | 容器化执行（后续可选） |
| D11 | HTTP 框架 | **Hono** | 心智简单、Web 标准、SSE 一等公民、类型推断好 | Fastify（插件封装有隐性作用域）、Express |
| D12 | 前端框架 | **Solid 2.x + Vite** | 细粒度响应式匹配 SSE 高频更新；无 VDOM、运行时小 | React 19（生态最全，但需额外绑定库） |
| D13 | 任务图渲染 | **自研 SVG + dagre + d3-zoom** | React Flow 无官方 Solid 绑定；图形需求简单 | 引入 React / 第三方流程图库 |
| D14 | 代码组织 | **单包 + 目录分层 + 依赖规则** | 降低跨包认知成本，边界由 CI 规则强制 | 8 包 monorepo |

---

## 2. 技术选型

### 2.1 后端

| 领域 | 候选 | 结论 | 理由 / 放弃原因 |
|---|---|---|---|
| 语言 | TypeScript / Go / Rust | **TypeScript (strict)** | ACP/A2A 生态与 harness 工具链都在 JS/TS；领域模型全是结构化 JSON；团队上手成本最低。Go/Rust 的启动与内存优势在本地单用户场景收益有限 |
| 运行时 | Node 22+ LTS / Bun / Deno | **Node 22+ LTS（ESM）** | 子进程、`node:sqlite`/native 模块、库兼容性最稳；Bun 可作为可选"更快的开发运行时"，但不作为发布基线（native 模块与 harness 兼容性风险） |
| HTTP 框架 | Hono / Fastify / Express | **Hono** | 心智模型是中间件数组 + Web 标准 `Request/Response`，无插件封装与装饰器魔法；`streamSSE()` 是一等公民，正好是主通道；路由与类型错误会直接报错。Fastify 的插件作用域与 type provider 泛型接线是 AI 生成代码"写得出来但报错难懂"的典型区域；Express 缺类型与校验 |
| 请求校验 | Zod / TypeBox / Ajv 手写 | **Zod（单一 schema 源）** | 同一份 schema 同时用于 HTTP 边界、Brain 结构化输出、事件 payload。性能在本地规模下不是瓶颈 |
| 数据库驱动 | better-sqlite3 / libsql / node:sqlite | **better-sqlite3** | 同步 API 简单、事务语义明确、WAL 支持好。`node:sqlite` 仍不稳定；libsql 引入网络形态，与本地优先无关 |
| ORM/查询 | Drizzle / Kysely / 手写 SQL | **better-sqlite3 + 手写 SQL**（Drizzle 推迟到 M6+ 的仓储层再评估） | 投影写入是固定 SQL，手写反而更短、更可审计；引入 ORM 会让"事件 → 投影"这条热路径多一层抽象。M2 已按此实现，与当时选型不一致处已在此修正 |
| 迁移 | Drizzle Kit / 自研 | **自研迁移（`src/storage/migrations/*` + `schema_migrations` 表）** | 迁移必须启动前前向兼容执行、失败即拒绝启动；只需"按 id 幂等应用 SQL"，不需要 schema 生成器 |
| 进程管理 | `node:child_process` / `execa` | **`node:child_process` + 薄封装** | 需要精确控制进程组、信号、stdio 分帧；`execa` 用于验证命令这类短命令 |
| 执行隔离 | `@anthropic-ai/sandbox-runtime` / 自研 bwrap 包装 / 容器 | **`@anthropic-ai/sandbox-runtime`（薄封装）** | 直接复用 macOS Seatbelt + Linux bubblewrap + 代理式网络白名单；自带违规归因（可进证据链）与 per-command 域名白名单。Apache-2.0，Node ≥ 22.12。目前 0.0.x beta，必须经 `SandboxProvider` 隔离以便替换 |
| JSON-RPC | 自研分帧 / 社区 SDK | **优先官方 ACP TS SDK；否则自研行分帧层** | ACP 是 stdio 上的 JSON-RPC，需自己处理背压、粘包、stderr 分离 |
| 校验/输出约束 | JSON Schema / 函数调用 | **JSON Schema + 解析后二次校验** | 模型输出的计划/动作必须过 schema 才能进 Runtime（PRD §6.1.3/§18.2） |
| 模型接入 | Pi provider / Vercel AI SDK / 各家 SDK | **Pi provider 优先，AI SDK 兜底** | 前者与本项目 Brain 运行时一致；后者在多厂商、成本统计、结构化输出上更成熟时切换 |
| 日志 | pino / winston | **pino** | 结构化、低开销、redact 支持好 |
| 配置 | TOML / YAML / JSON5 | **TOML（`~/.hubagent/config.toml`）** | 可读、有类型、注释友好；YAML 缩进坑多；JSON 不能注释 |
| 文件监听 | chokidar / fs.watch | **chokidar** | 跨平台一致性；fs.watch 在 macOS 上大目录事件不可靠 |
| 搜索 | ripgrep 子进程 / 自研 | **ripgrep 子进程** | 不在 V1 造索引；直接复用 rg 的速度与忽略规则 |
| 加密 | node:crypto / libsodium | **node:crypto（X25519 + AES-GCM）** | Relay 信封加密够用，避免额外 native 依赖 |
| 加密存储 | SQLCipher / 字段级 | **字段级脱敏 + OS Keychain 存密钥** | 整库加密带来迁移与工具链成本；密钥本身放系统钥匙串 |
| 打包 | tsc+tsup / esbuild / SEA | **tsup（库）+ Node SEA（可选单文件）** | 开发快、发布可用 SEA 或 npm 包；不引入 pkg 的维护风险 |

### 2.2 前端（Web Console）

| 领域 | 候选 | 结论 | 理由 / 放弃原因 |
|---|---|---|---|
| 框架 | Solid 2.x / React 19 / Vue / Svelte | **Solid 2.x** | 细粒度响应式 + 无 VDOM：SSE 高频进度更新（每秒数十至数百条）正是其擅长场景；内存与运行时开销小。代价是部分生态需自建，见 §8.7 |
| 构建 | Vite + `@solidjs/vite-plugin` / vite-plugin-solid | **Vite + Solid 2 工具链** | Solid 2 拆出了 `@solidjs/web` 与 `@solidjs/compiler`，Vite 插件包名随之变化（SDK 的 devDeps 用的是 `@solidjs/vite-plugin@3`）；需在 spike 中固定版本组合 |
| 路由 | @tanstack/solid-router / @solidjs/router | **@tanstack/solid-router** | 类型安全路由 + search params 校验；与 Query 同一套心智 |
| 服务端状态 | @tanstack/solid-query / 手写 | **@tanstack/solid-query** | 缓存、失效、分页、重试现成；SSE 只做失效通知，不当状态源 |
| 客户端状态 | `solid-js/store`（内置）/ Zustand / 自研 | **`createStore` + `createSignal`（内置）** | Solid 原语本身就是状态方案，零依赖；引入外部 store 会破坏细粒度追踪 |
| 样式 | Tailwind v4 / CSS Modules / styled | **Tailwind v4 + CSS 变量主题** | 与设计令牌打通，深色/浅色切换成本低 |
| 组件基座 | UI SDK（vercel-labs/ui）/ Kobalte / Ark UI / 完全自研 | **UI SDK 行为层（`@ui-sdk/solid`）+ 自研视觉层** | 把弹层/选择/输入/虚拟滚动抽象为 behavior，组件由行为组装；`peerDependencies` 直接要求 `solid-js ^2.0.0`，是当前少数原生适配 Solid 2 的 UI 层。Apache-2.0（ADR 0004） |
| UI 依赖白名单 | — | **`tailwindcss` + `@ui-sdk/core` + `@ui-sdk/solid` + `lucide-solid`** | 白名单外的新增需先写 ADR；不得引入整套设计系统 |
| 版本与封装策略 | 直接使用 / 门面封装 | **精确锁版本 + `components/ui` 门面** | SDK 处于 `0.1.0-beta`：`features/` 直接 import 会在 API 变更时全线返工 |
| 设计令牌 | Tailwind v4 `@theme` / CSS 变量 / JS 主题对象 | **Tailwind v4 `@theme` + CSS 变量** | 单一来源；深浅色只切变量。组件内禁止硬编码颜色/间距 |
| 图标 | lucide-solid / heroicons | **lucide-solid** | 官方 Solid 包，无框架耦合 |
| 任务图可视化 | React Flow / 自研 SVG / d3 | **自研 SVG + dagre（或 elkjs）+ d3-zoom** | React Flow 无官方 Solid 绑定。任务图只需 5~30 个带状态色节点、平移缩放、点击详情，自研约 300~500 行。缩放层可评估复用 `createViewport`（ADR 0004 spike 项 6） |
| 图表 | ECharts / Chart.js / 自研 | **ECharts（按需引入 + tree-shaking）** | 框架无关；Solid 生态没有 Recharts 等价物 |
| 表格 | @tanstack/solid-table / AG Grid | **@tanstack/solid-table** | 官方适配，轻、可组合，与 Query 配合好 |
| 表单 | @modular-forms/solid / 原生 signal + zod | **@modular-forms/solid + zod** | 避免 `react-hook-form`（仅 React）；schema 仍与后端共享 |
| Lint | Biome / ESLint + eslint-plugin-solid | **Biome（格式+通用）+ eslint-plugin-solid（仅响应式规则）** | Solid 的 props 解构会**静默破坏响应式**，`tsc` 抓不到，必须有专用规则拦截（§8.7） |
| 测试 | Vitest + @solidjs/testing-library / Playwright | **Vitest + @solidjs/testing-library + Playwright** | 组件层快，关键路径用真实浏览器 |
| 可访问性 | axe-core / 手测 | **Playwright + `@axe-core/playwright`** | 自研组件的最大风险在 a11y，用自动化兜底 |
| 视觉回归 | 手测 / Storybook / 自建 gallery | **自建 `/dev/ui` gallery + Playwright 截图比对** | Storybook 对 Solid 支持差；gallery 同时是组件契约的验收面 |
| i18n | @solid-primitives/i18n / i18next | **@solid-primitives/i18n** | 轻量、无框架耦合；zh-CN 默认，en 备用 |
| 桌面壳（后续） | Tauri / Electron | **Tauri（可选，不进 V1）** | 体积小、内存低；V1 先用浏览器 + 本地服务 |

### 2.3 工程与工具链

| 领域 | 结论 | 理由 |
|---|---|---|
| 包管理 | **pnpm workspaces** | 严格依赖隔离，monorepo 磁盘友好 |
| 任务编排 | **Turborepo（可选）** | 只在构建缓存收益明显时引入，不预设 |
| Lint/Format | **Biome**（格式+通用规则）+ **ESLint + `eslint-plugin-solid`**（仅响应式规则） | Solid 的静默失效只能靠专用规则拦截；两套各管一段，不重叠 |
| 测试 | **Vitest**（单元/集成）+ **Playwright**（E2E）+ **fast-check**（状态机属性测试） | 状态机与 reducer 的不变量最适合属性测试 |
| 类型检查 | `tsc --noEmit` 独立跑 | 构建工具不做类型检查，避免"构建过了但类型错" |
| 提交规范 | Conventional Commits + changesets | 版本与变更记录可自动生成 |
| CI | GitHub Actions（macOS + Ubuntu 矩阵） | 必须两端都跑：进程组、路径、文件锁行为不同 |
| 依赖边界 | **dependency-cruiser** | 用规则代替包拆分强制分层，CI 失败即阻断 |
| AI 协作约定 | 根目录 **`AGENTS.md`** | 把目录地图、依赖方向、禁令、验证命令写给 Coding Agent |

### 2.4 选型的第一性标准：AI 编写代码友好度

本项目代码会大量由 Coding Agent 生成，因此“是否好写、好读、错误是否显性”被当作一等标准。

| 标准 | 含义 | 对选型的影响 |
|---|---|---|
| 语料密度 | 模型见过多少正确用法 | 选 Hono 而非自研路由；选 commander 而非小众 CLI 框架 |
| 失败是否“吵” | 写错是立刻报错，还是静默出错 | 排除无官方绑定的流程图库；对 Solid 的 props 解构设强制规则 |
| 类型可验证性 | `tsc` 能否替你抓住错误 | Zod + 显式类型；禁 `any` 逃逸 |
| 心智半径 | 单个文件能否自洽理解 | 禁 barrel 文件、禁隐式 DI 容器、构造器显式传依赖 |
| 生态缺口 | 缺的组件是否核心界面 | 唯一缺口（任务图）用自研兑现，其余全选有官方 Solid 适配的库 |

**为什么性能没有排在第一：** 本地单用户的真实瓶颈是 `better-sqlite3` 同步调用、SSE payload、子进程 stdout 解析与 JSON 序列化，框架之间的吞吐差会被这些掩盖。性能应靠度量与针对性优化解决，而不是靠换框架。

---

## 3. 仓库结构

```text
hub-agent/
├─ AGENTS.md                       给 Coding Agent 的仓库地图与纪律
├─ docs/
│   ├─ PRD.md
│   ├─ ARCHITECTURE.md
│   ├─ REFACTOR-RUNS.md            runs-first 重构计划（当前口径）
│   └─ adr/                       决策记录
├─ packages/
│   ├─ hub/                        后端（单个 npm 包，内部按层分目录）
│   │   ├─ src/
│   │   │   ├─ agent/              进程与协议
│   │   │   │   ├─ host/           AgentHost 与子进程（唯一允许 child_process）
│   │   │   │   ├─ acp/            ACP 客户端/传输/事件/git 证据
│   │   │   │   ├─ discovery/      目录扫描与探测
│   │   │   │   └─ registry.ts / probe.ts / adopt.ts / errors.ts / ids.ts
│   │   │   ├─ runs/               执行事实
│   │   │   │   ├─ ledger.ts       runs 唯一写入口（终态不可回退）
│   │   │   │   ├─ store.ts / transcript.ts / slim-event.ts / types.ts
│   │   │   │   ├─ executor.ts     RunExecutor 接口 + ExecutorRouter
│   │   │   │   ├─ executor-local.ts  本地 ACP 实现
│   │   │   │   └─ executor-peer.ts   远端 A2A 实现（注入 PeerTransport）
│   │   │   ├─ tools/              Pi 原生工具（唯一副作用入口）
│   │   │   ├─ policy/             权限档与工具权限判定
│   │   │   ├─ chat/               会话与消息、一轮 Pi 回合、SSE
│   │   │   ├─ jobs/               批处理：store / tick / policy / reaper / notify
│   │   │   ├─ a2a/                A2A wire
│   │   │   │   ├─ card / client / mtls / fingerprint
│   │   │   │   ├─ peers / connections / transport
│   │   │   │   ├─ task-store / state / ingest
│   │   │   │   └─ server / runtime（监听面与生命周期）
│   │   │   ├─ brain/              决策层（orchestrator-brain.ts 唯一契约；pi/ 唯一 import Pi）
│   │   │   ├─ verify/             确定性验收执行
│   │   │   ├─ workspace/          租约、项目、worktree
│   │   │   ├─ sandbox/            SandboxProvider：srt 实现 + 依赖检测（fail-closed）
│   │   │   ├─ storage/            schema、迁移、查询（db / schema / migrate / queries）
│   │   │   ├─ interfaces/
│   │   │   │   ├─ http/           Hono 应用、SSE、鉴权、静态资源、A2A 管理面
│   │   │   │   └─ cli/            commander 命令
│   │   │   ├─ seed/               内置 agent 种子
│   │   │   ├─ shared/             错误码、id、锁、路径、配置、secret-box（叶子层）
│   │   │   └─ bin/                ha.ts、hubagentd.ts、hubagent.ts
│   │   └─ test/                   unit / integration / arch / fixtures
│   └─ web/
│       ├─ src/
│       │   ├─ routes/             Chat / Agents / Registry / Settings / NotFound
│       │   ├─ features/           chat / jobs / agents / registry / settings
│       │   ├─ components/ui/      设计系统门面（禁止 features 直连 SDK）
│       │   ├─ shared/             api 客户端、i18n、格式化
│       │   ├─ styles/             令牌与 Tailwind 入口
│       │   └─ dev/                组件画廊（仅 DEV）
│       └─ test/
└─ tests/e2e/                      Playwright
```

### 3.1 依赖方向（由 `dependency-cruiser` 强制）

```text
interfaces  →  runtime  →  domain
                  ↓          ↑
      brain / adapters / storage / agent-host
                  ↓
               shared（叶子）
```

规则（CI 检查，违规即失败）：

| # | 规则 | 理由 |
|---|---|---|
| R1 | `domain/**` 不得 import 任何其他层 | 领域模型必须可在任何环境求值 |
| R2 | `brain/**` 不得 import `storage/**`、`adapters/**` | Brain 只能看快照，不能直接读写库或起进程 |
| R3 | `runtime/**` 不得 import `brain/pi/**` | 只依赖 `brain/orchestrator-brain.ts` 接口 |
| R4 | `adapters/**` 不得 import `runtime/**` | 防止反向依赖；Runtime 调 Adapter 接口 |
| R5 | `interfaces/http` 只读时可用 `storage/queries`，不得 import `storage/write` | 读投影便宜，写必须走 Runtime |
| R6 | `shared/**` 不得 import 任何业务层 | 防止变成垃圾桶 |
| R7 | 禁止 barrel 文件（`index.ts` 转导出） | 减少 AI 的 import 歧义与循环依赖 |
| R8 | 只有 `agent-host/**` 与 `sandbox/**` 可 import `node:child_process` | 保证所有子进程都经过隔离层，无法旁路 |
| R9 | `agent-host/**` 不得 import `storage/**` | 拒绝启动的路径不能顺手写任务/执行记录；记录由 Runtime 在 spawn 成功后写 |

> **必须知道的一个失效模式：** dependency-cruiser 与 TypeScript 版本不匹配时会**静默空转**——输出 `0 modules, 0 dependencies cruised` 并返回 0，所有规则实际不生效。
> 现在用 `parser: 'swc'`（TypeScript 7 不被 depcruise 支持），并在 `test/arch/rules.test.ts` 中断言 cruised 模块数 > 0。
> 改解析器或升级 TS 时，先看这个数字。

**为什么只有 2 个包：** 包拆分的主要收益是构建隔离与发布独立，我们在本地单产品场景都不需要；而跨包 import 会让 Coding Agent 每次改动都要理解两套边界。边界靠规则强制，比靠目录墙更轻。

---

## 4. 运行时架构

### 4.1 模块职责与禁止事项

| 模块 | 负责 | 禁止 |
|---|---|---|
| `interfaces/http` · `interfaces/cli` | 鉴权、路由、SSE、参数校验、静态资源；CLI 命令 | 业务判断、直接写业务表 |
| `chat` | 会话与消息、一轮 Pi 回合、SSE | 直接起进程、直接改 run 终态 |
| `tools` | Pi 原生工具（唯一副作用入口） | 直接 import `storage`（经 `runs`/`jobs`） |
| `runs` | run 事实：ledger / store / transcript / 执行器路由 | import `tools`/`chat`/`jobs`/A2A 传输 |
| `jobs` | 批处理：queue、tick、policy、reaper、notify | 调用 LLM |
| `agent` | 进程与协议：host、acp、registry、probe、discovery | 业务决策、重试策略 |
| `a2a` | A2A wire：card/client/mtls/peers/task-store/server/ingest | import `tools`/`chat`/`jobs`/`brain` |
| `brain` | 产出结构化工具调用 | 直接改库、直接起进程、直接写文件 |
| `storage` | schema、迁移、查询 | import `runs`/`agent`/`tools` |
| `shared` | 错误码、id、锁、路径、配置、secret-box | import 任何业务层 |

### 4.2 启动序列

```text
1. 解析配置（CLI > env > 项目配置 > 用户配置 > 默认）
2. 获取单实例锁（~/.hubagent/hubagent.lock），失败则提示已在运行
3. 打开 SQLite，设置 WAL / busy_timeout / foreign_keys=ON
4. 执行迁移，失败即退出（不做半迁移运行）
5. 启动恢复（reaper）：`runs` 里的 `starting`/`running` → `interrupted`；未定稿消息收敛；清 job tick 占位（异常只记不阻塞启动）
6. 创建 SandboxProvider、执行器（local + peer）、Brain、ChatService、JobsRunner
7. 创建 Hono API（Bearer token；默认只监听 `127.0.0.1`）并托管可用的 Web 构建产物；按配置装配 A2A 监听面
8. 绑定端口（默认 7788，遇占用尝试后续端口），进入就绪
9. 启动批处理 tick（默认 5s；`jobsIntervalMs=0` 可关）：claim → 跑一轮 Pi → 释放；单次失败只记不抛
```

> **实现对齐说明：** `startHub` 中没有常驻的 Agent 健康巡检；恢复扫描在监听前同步执行。
> 批处理 tick 由 `jobs/tick.ts` 驱动，每 job 每 tick 只跑一轮；交互回合在跑时让路。

### 4.3 关闭序列

```text
1. 停止接受新任务（API 返回 503 + 明确错误码）
2. 等待进行中的命令完成或超时（可配置，默认 5s）
3. 将运行中的 Execution 标记为 unknown（不是 failed），交恢复流程处理
4. 向所有 harness 进程组发送 SIGTERM，超时后 SIGKILL
5. flush 事件队列，关闭 SQLite
```

> 关键点：**正常关闭也要把在跑的执行标成 `unknown`**。因为"我们不知道 Agent 到底做到哪一步"，这正是 PRD §15.1 说的"结果不确定"。

---

## 5. Brain 层设计

### 5.1 接口与边界

```ts
interface OrchestratorBrain {
  step(input: BrainInput): Promise<BrainAction[]>;
  explain(input: BrainInput): Promise<DecisionRationale[]>;
}
```

`BrainInput` 是**渲染好的快照**（不是数据库句柄）：

- Goal 摘要与预算余额
- 当前 `PlanRevision`
- 各 Subtask 的状态、进度摘要、证据引用（含 Agent 最终回答 `result`，与证据同一个 16k 上限；超长才截断并标记）
- 本会话此前成功执行的**目录**（`history.results`：id/标题/agent/字数/前 300 字，最多 8 条 ≤3k 字符）；全文不进快照，由 `read_result` 元工具按 id 读取（一回合 ≤3 次，ADR 0037）
- 执行用的 Agent 会话标识（`sessionId`），用于事后回查 Agent 侧原会话
- 可用 Agent 的能力与健康摘要（已过滤，只给候选）
- 待决事项（Approval、无进展告警、失败原因分类）
- 会话工作区 `workspace.path`（Chat 会话才有）——Brain 靠它判断“当前项目”，没有就只能按上下文猜
- 版本号（`stateVersion`）

`BrainAction` 是**意图**，不是副作用：

```ts
type BrainAction =
  | { type: "revise_plan"; subtasks: SubtaskDraft[]; reason: string }
  | { type: "delegate"; contract: DelegateRequest }
  | { type: "cancel"; executionId: string; reason: string }
  | { type: "accept"; subtaskId: string; rationale: string }
  | { type: "reject"; subtaskId: string; reason: string; next: "retry" | "replan" }
  | { type: "request_human"; question: string; options?: string[] }
  | { type: "finish"; summary: string };
```

Runtime 校验（schema → 权限 → 预算 → 幂等）后才落库执行。**Brain 永远拿不到数据库句柄，也拿不到 shell。**

### 5.2 一次回合的边界

| 约束 | 值（可配置） |
|---|---|
| 单回合最大 token | 目标 32k 输入 / 4k 输出量级 |
| 单回合最大动作数 | 16 |
| 单回合超时 | 90s |
| 输出格式 | JSON Schema 强约束 + 解析后 Zod 校验 |
| 重试 | schema 失败重试 1 次，带错误信息；仍失败则降级为 `request_human` |

### 5.3 提示词与上下文组装

```text
[系统策略]   角色、禁止事项（不写文件、不改契约、不臆造路径）
[任务上下文] Goal、PlanRevision、Subtask 契约与验收条件
[环境事实]   仓库 map（目录树 + 关键文件清单 + 最近提交）、可用 Agent 摘要
[证据摘要]   已完成 Subtask 的 diffstat 与验收结论
[待决问题]   需要本回合处理的决策点
[输出契约]   JSON Schema + 反例（禁止输出自然语言计划）
```

**上下文纪律：**

- 不注入 Agent 的原始工具调用流水（PRD §6.10.3）。
- 不注入完整日志，只给引用与摘要。
- 仓库 map 有大小上限（默认 ≤ 2k 行），超出按"改动相关目录 → 顶层结构"裁剪。

### 5.4 Pi 集成方式

- Pi 负责 agent loop、provider 适配、工具调用协议。
- 我们只为它注册**一组稳定元工具**（`discover_agents`/`get_agent_detail`/`delegate_task`/`await_any`/`get_task_result`/`read_result`/`cancel_task`/`revise_plan`/`request_human`），**不按 Agent 生成工具**。
- 每个元工具都是 Runtime 的瘦封装：参数校验 + 调用 Runtime + 精简返回。
- `agentId` 只作为偏好透传，实际执行者由 Selection Engine 决定。
- **`pi` 依赖只允许出现在 `src/brain/pi/`**，由 R3 规则强制（其余模块只看到 `orchestrator-brain.ts` 接口）。
- **agent directory 归 hub 所有**：默认 `<hubDir>/pi-agent`（显式 `HUBAGENT_PI_AGENT_DIR` 仍优先），不再默认读写用户的 `~/.pi/agent`。控制台「设置 → Model」直接读写这个目录里的 `models.json` / `settings.json`——沿用 Pi 原生契约，既不新增私有格式，也不改写 `config.toml`（那会丢用户注释）。
- **模型配置端点**（走统一 Bearer 中间件）：`GET /api/v1/settings/model` 回 `model` / `providers` / `catalog`，只回 `apiKeySet` 与字面量 key 的后 4 位，**永不回传明文**；`PUT /api/v1/settings/model` 为合并写入（省略 `apiKey` 保留旧值，传 `''` 删除），两个文件以 `0600` 落盘。校验失败是 `CONFIG_INVALID`（HTTP 400），损坏的 JSON 不会被覆盖。
- **模型目录来自 Pi**：`catalog` 列出 12 个推荐内置 provider + Suanli（精选自定义），另附 Pi 其余内置 provider 的简要摘要。完整模型列表走 `GET /api/v1/settings/model/catalog/:providerId/models`（搜索 / 分页 / 刷新）；自定义与精选自定义 provider 用 `POST …/models` 做**保存前预览**（可带尚未落盘的 key）。provider 的 `/models` 接口**只用于列模型，不做健康检查**：拉取失败回退静态或兜底列表，不阻塞配置。
- **写入语义按 provider 来源区分**：内置 provider 只写 `apiKey`，调参写 `modelOverrides`（合并语义，不覆盖 Pi 的模型元数据）；自定义 / 精选自定义写完整 `models`（含 `input` 等，替换语义）。旧版影子 `models` 条目惰性迁移到 `modelOverrides`，显式自定义条目不动。
- **不预设默认模型、按会话选择**：`settings.defaultProvider` / `defaultModel` / `defaultThinkingLevel` 只作为「会话未选」的兜底；真正生效的模型与思考档存在 `chat_threads.run_settings`，在 composer 里选择，对下一回合生效（`createAgentSession({ model, thinkingLevel })`）。`GET /api/v1/models/available` 只读给出已配置 provider 的模型与思考档。删除当前 provider 会清空兜底且不自动补选。
- **思考档**：内置 provider 由 Pi 模型目录推导（只读）；自定义 / 精选自定义默认交给 Pi 的 provider 默认值（≈同名，覆盖到 `high`），不额外暴露 `thinkingFormat`。设置页从不展示「当前模型」。
- **视觉能力**：内置 provider 的视觉能力从 Pi 模型目录推导；自定义 provider 由用户在 model 的 `input` 里勾选「支持图片输入」表达。本轮只建模与展示，不在对话链路启用图片上传（见 [PLAN-MODEL-PROVIDERS](PLAN-MODEL-PROVIDERS.md)）。

### 5.5 唤醒

`DecisionQueue` 是一张表（见 §11.6），不是内存队列：

- Runtime 在产生决策点时 `INSERT` 一行（含 `dedupe_key`）；
- 单写者循环 `claim` 一行（`UPDATE ... WHERE status='pending'`，且 `attempts` 未到上限）后执行一个 Brain 回合；
- 每次 claim 生成 `claim_token`；续租、完成、失败都必须带着它——租约过期被回收后，旧执行者无法再把别人的行标成完成（fencing）；
- 回合结束写入 `stateVersion`，冲突则重新 claim（乐观并发）；
- `explain` 没有独立超时，调用前先续租；续租失败即丢弃本轮动作；
- 进程重启后，未 claim 的行自动成为待处理项；已 claim 但持有者已死的行由恢复扫描按租约回收（可限定 Goal），**不在业务路径上隐式回收**；回收后仍需新的调度者重新 claim 才会继续（仅回收不等于恢复执行）。

> 这样"消息注入能否叫醒 Agent"就不再是正确性前提，只是延迟优化。

**M6 落地。** `brain/{types,snapshot,scripted-brain,validate}.ts` 定义接口、派生快照、测试替身与动作校验；`brain/pi/{session,pi-brain,meta-tools}.ts` 用 Pi 官方 SDK 创建 in-memory session，并注册一组稳定元工具（工具只读/记录 intent）；`brain/create-brain.ts` 按 env 选择。`runtime/{decision-queue,decision-record,brain-loop,clarify,brain-run}.ts` 实现表驱动队列、DecisionRecord、预算约束、clarify/decide 路由，以及 Goal → 拆计划 → dispatch（delegate/cancel/request_human）→ accept/finish 的 Brain 驱动入口。默认 `HUBAGENT_BRAIN_MODE=pi`，Pi 模型/认证缺失时 fail-closed；`ScriptedBrain` 只在显式 `scripted` 时用于测试/离线。`hubagent run` 默认走 Brain，`--no-brain` 保留 M4 固定脚本用于排障。

---

## 6. Runtime 层设计

### 6.1 状态机

状态枚举见 PRD §6.5。此处定义**执行语义**，实现必须以此为准：

```text
Task:    draft → planning → ready → running → (completed | failed | canceled)
                              ↕
                        waiting_approval / waiting_input / paused

Subtask: blocked → ready → assigned → running → (succeeded | failed | canceled | skipped)
                              ↕
                        waiting_approval / waiting_input / paused

Execution: created → starting → running → (succeeded | failed | timeout | canceled | unknown)
                              ↕                        ↕
                        waiting_permission / waiting_input   paused
```

**暂停的顺序约定（I5）：** 暂停 Task 前必须先把其下活跃 Execution 转为 `paused`（或终止），
恢复时顺序相反（先 Task → running，再 Execution → running）。
`paused` 不计入 `ACTIVE_EXECUTION_STATUSES`，但它仍持有工作区现场（租约不因暂停释放，见 PRD §6.5.6 / §11.12）。

**不变量（必须写成断言并测试）：**

1. `Task.completed` ⇒ 所有必需 Subtask 均为 `succeeded` 或 `skipped`。
2. `Subtask.succeeded` ⇒ 至少一个 `Execution.succeeded` **且** 存在 `verdict = pass | manual_required` 的 `VerificationRun`。
3. `Execution.succeeded` ⇒ 有证据记录；否则只能是 `unknown`。
4. 同一 `WorkspaceLease` 下，`running` 的写入型 Execution 数量 ≤ 1。
5. Task 暂停必须传播到其下所有 `running` Execution（转为 `paused` 语义由 Runtime 记录）。
6. 终态不可逆（`completed/failed/canceled` 不再迁移）。
7. `Task.completed` ⇒ 交付动作已落地（`branch-only` 的分支已保留 / `patch-export` 的 patch 已导出）。**验收通过不等于完成**（PRD §6.12.4）。

> **I7 是 V1.4 新增**，与 I1 同层校验：只检查子任务收敛会让“合并冲突未解决”的任务看起来完成了。
> 落地位置：M5（证据与验收）+ M7（交付与合并）。

> **I5 必须双向守卫。** 只拒绝“有活跃执行时暂停”不够——还要拒绝“暂停期间启动或恢复执行”，否则会出现 `task=paused + execution=running` 的非法组合。
> 这一点由 M1 的属性测试实测击穿后补上。

### 6.2 调度器

单线程事件循环 + SQLite 队列，**不引入外部队列**。

```text
loop（每 200ms 或收到唤醒信号）:
  1. 取 ready 的 Subtask（按 priority, created_at）
  2. 过滤：依赖未满足 / 预算耗尽 / Agent 不在线 / 无租约可用
  3. 选择 Agent（确定性打分，见 PRD §6.6）
  4. 申请 WorkspaceLease（冲突则排队或换 Agent）
  5. 创建 Execution + 契约记录，状态 assigned
  6. 交给 AgentHost 启动/复用 Session（异步）
```

**限流三个维度**（PRD §14.5）：

| 维度 | 实现 |
|---|---|
| Goal 级并发 | 配置上限，超出则排队 |
| Agent 级并发 | `AgentHealth.maxConcurrency`（由能力协商 + 实测得出） |
| Provider 级 | 令牌桶；429 归类为 `resource`，退避重试，**不计入 Agent 可靠性** |

### 6.3 执行与进程管理

| 关注点 | 做法 |
|---|---|
| 启动 | `spawn(cmd, args, { cwd, env: scrubbedEnv, detached: true })`；记录 pid 与进程组 |
| 输出分帧 | ACP 走 stdout 行分帧（JSON-RPC）；stderr 独立写入日志，**不混入协议流** |
| 背压 | stdout 使用流式解析 + 有界缓冲；超限即断开并判 `protocol` 失败 |
| 取消 | 先发 ACP cancel；超时后对进程组 `SIGTERM`，再 `SIGKILL` |
| 僵尸回收 | 进程退出必须被监听；daemon 退出时统一回收进程组 |
| 环境隔离 | 不继承无关环境变量；`PATH` 白名单；`HOME` 可控 |
| 超时 | 三层：协议握手、单次调用、总执行 |

### 6.4 事件与投影

写入路径（单事务）：

```text
```
BEGIN
  INSERT INTO events(seq AUTOINCREMENT, id, type, aggregate, actor, payload, trace_id) VALUES ...
  UPSERT 实体表（goals / tasks / subtasks / executions / verification_runs / approvals）
  UPDATE projection_meta（last_applied_seq）
COMMIT
```

> 注意：**实体表就是投影表**，不另建 `*_view`（M2 决策，见 PLAN M2 与 `001-init.ts` 注释）。
> 早期写的 `task_view / subtask_view / execution_view` 已废弃，两份命名必然漂移。

原则：

- `events.seq` 用 `INTEGER PRIMARY KEY AUTOINCREMENT`，天然单调、可续读。
- 原始事件只增不改；投影表可重建（提供 `rebuild-projections` 命令）。
- 不做全量 Event Sourcing：读路径走投影，写路径双写。
- 事件写入失败 = 操作失败，不允许"内存改成功、库没落"。

### 6.5 验证器（Verification Runner）

```text
输入：VerificationCheck[] + Execution 的工作区
流程：
  1. 校验命令在允许清单内（或命中"需审批"策略）
  2. 在工作区目录执行，env 清洗，超时 + 输出上限
  3. 采集 exitCode / 耗时 / 输出（落文件，库里只存引用）
  4. 计算 verdict：全通过=pass；有失败=fail；含 llmReview 或需人工=manual_required
  5. 写 VerificationRun + 证据
```

**禁止**：在验证里调用被验收 Agent；用自然语言判断代替退出码；证据缺失时给 `pass`。

**M5 落地。** `runtime/verify/runner.ts` 实现五类检查；命令经 AgentHost/SandboxProvider 执行，cwd 固定 worktree，输出写 `artifacts/<executionId>/<checkId>.log`，`VerificationCheckResult` 只存引用。verdict 规则：任一确定性检查失败 → `fail`；含 `llmReview` 或没有检查 → `manual_required`；全通过才 `pass`。`runAcpTask` 先写 evidence、再跑验收，最后按 verdict 收敛 Execution/Subtask；pass 时 Task 仍保持 running（交付属 M7），`sandbox_denied` 生成 Approval 并停在 `waiting_approval`。`task show --evidence` 与 `approval list/approve/reject` 由 CLI 提供。

### 6.6 工作区与租约

| 模式 | 实现 | 适用 |
|---|---|---|
| shared | 对 `project.rootPath` 加 DB 互斥锁 | 只读任务 / 路径不重叠 |
| worktree | `git worktree add ~/.hubagent/worktrees/<leaseId> <baseRef>` | 默认（写任务） |
| copy | 复制目录（排除 `node_modules`、`.git` 可选） | 大型实验任务 |

规则：

- 租约入库（`workspace_leases`），带 `expires_at`，进程崩溃后由恢复扫描判定是否 `abandoned`。
- 写入型执行结束：产出 `{ branch, commitSha, diffstat, changedFiles }`；`diffScope` 校验越界。
- **是否合并由人决定**（PRD §6.12.4）：默认 `branch-only`（不合并），或 `patch-export` 导出补丁；`auto-merge` 已删除（ADR 0031）；V1.0 不 `push`、不开 PR。
- 需合并时走确定性流程（`merge --no-ff` 或 cherry-pick），冲突即升级 Brain，**禁止静默覆盖**。
- 保留每个 Execution 的基线 ref，支持回滚到基线。

**M7 落地（核心库）。** `runtime/workspace/lease.ts` 实现租约互斥与过期 sweep；`git.ts` 用 `GitRunner`/`AgentHostGitRunner` 封装 worktree add/remove、`merge --no-ff`、`reset --hard`，Runtime 不直接 `child_process`；交付只有 `branch-only`（`session.ts` 直接用 `revParse` 回报分支与提交）与 `patch-export`（`deliver.ts`）。并行子任务之间的 `merge --no-ff` 仍由 `parallel.ts` 负责，与“交付进主干”是两件事。不同 worktree 路径可并行，同一路径只允许一个写入者。`run` 默认 worktree 隔离：自动注册项目、建 worktree、租约、branch-only 交付并完成 Task；`task clean` 默认拒绝丢弃未提交改动。`--agents a1,a2` 走一个 Goal/Task、两个 Subtask、各自 worktree/lease，并行执行后 `merge --no-ff`；冲突抛 `DELIVERY_CONFLICT`。

### 6.7 恢复扫描（重启后）

```text
对每个非终态 Goal：
  1. 读取最近投影与未消费事件
  2. 校验 WorkspaceLease 是否仍有效（目录存在 / branch 存在）
  3. 校验 Agent 是否仍在线、Session 是否可恢复
  4. 判定在跑 Execution：
       - 进程不存在 + 有 diff        → unknown → 进入核验
       - 进程不存在 + 无 diff        → 可安全重试
       - 进程仍存活                  → 重新 attach 或强杀（可配置）
  5. 在同一事务内迁移状态并写入恢复决策点：崩在两者之间会整体回滚，
     Execution 保持原状态，下次启动重来——不留“已 unknown 却无决策点”的半状态
       - 缺少 Task 投影、定位不到 Goal 时反而不能置 unknown：保持原状并报进 skippedIncomplete
```

**M8 落地。** `runtime/recovery/{failure,side-effect,no-progress,idempotency,scan,pause,fail}.ts` 实现失败分类与升级链、副作用核验、无进展检测、幂等契约、恢复扫描、暂停/恢复与最终失败收敛。`runtime/acp-retry.ts` 已接自动重试：协议/启动最多 2 次、无 diff 同 Agent 重试 1 次、无候选时交给 Brain 自动重规划（最多 2 次，新 Task 计划）；有 diff/审批/人工输入不静默重试。`hubagentd` 启动时执行 `scanRecovery`；`runAcpTask` 创建 Execution 前用 `delegation_contracts.idempotency_key` 去重。`scanRecovery` 的“置 unknown + 建决策点”在同一事务内提交（`test/unit/recovery.test.ts` 用 SQLite 触发器注入崩溃点，验证整体回滚）。租约检查等可能做 I/O 的步骤一律在事务外完成（事务内禁止 I/O）。换 Agent/重规划仍需 Selection Engine，`task retry` 只支持 paused 任务 resume。

---

## 7. Agent 接入层

### 7.1 ACP

| 关注点 | 设计 |
|---|---|
| 传输 | stdio JSON-RPC；预留 socket 传输以便未来 agent-host 拆进程 |
| 握手 | `initialize` 后**以协商结果为准**，不假设方法存在（PRD §6.4.5） |
| 会话 | `session/new` 按契约创建；`session/resume` 仅在协商支持时尝试 |
| 事件映射 | ACP 的进度/工具调用/权限请求 → 内部事件枚举（`execution.progress` 等），保持一一映射可回放 |
| 权限请求 | 转成 `Approval` 或直接拒绝，取决于策略；**Agent 的工具调用不等于自动授权** |
| 能力来源 | 声明能力 / 实测能力 / 统计表现三层分开存（PRD §6.3.4） |
| 兼容性矩阵 | 维护每个 harness 的支持矩阵（initialize 字段、resume、cancel、文件操作），随版本更新 |

**M4 落地（SDK 2.9.1）。** `adapters/acp` 用官方 SDK 的 `ndJsonStream` 做 ACP v1 分帧，自己不重写 JSON-RPC：

- `AgentHost` 已经把 stdout/stderr 按行切开；`transport.ts` 把 stdout 行编码为字节流交给 SDK，stderr 只进日志/证据回调。stdin 写方向用 `writeLineAsync` 等待 `drain`，不丢行。
- 客户端能力只声明最小面：不暴露 `fs/*` / `terminal/*`；`session/request_permission` 默认拒绝，调用方显式提供 handler 才可 allow。
- `session/close` 仅在 `agentCapabilities.sessionCapabilities.close` 声明时调用。会话接续按 `resume → load → new` 降级：优先 `session/resume`（协议不重放历史）；agent 只声明 `loadSession` 时用 `session/load`（协议**会**把历史以 `session/update` 重放，只在 `await` 期间当上下文接收、不进 UI/结果/transcript）；两者都不可用或失败才新开 session，`StartRunResult.restored` 为 `'new'`。实测 harness 能力：dsh 仅 resume；WorkBuddy 仅 loadSession；qwen / codex / opencode 两者都有。
- **默认模型是每 Agent 的配置**：`agents.model_provider` / `model_id` / `reasoning_effort` 存「接入 → Agent 详情 → 默认模型」的选择（`PUT /api/v1/agents/:name/model` 写入，`{reset:true}` 清除）。写入前按 `agents.model_options` 校验，只接受该 agent 在 `session/new` 广播过的组合。`agent_start` 未显式给 `model` 时，`LocalRunExecutor` 回落到它；两者都没有则保持 agent 自己的默认。模型选项的 `value` 格式不统一：DSH 等是 JSON 元组 `["provider","model"]`，OpenCode 是 `provider/model` 原文；推理档位的 config id 也有 `reasoning_effort` 与 `effort` 两种，客户端按广播结果选择。
- 所有协议超时/解析失败归因 `ADAPTER_INCOMPATIBLE`，不污染 Agent 可靠性统计。
- 固定脚本闭环：先 `initialize` + `session/new`，成功后才写 Goal/Task/Execution；prompt 后采集 git 证据，先写 `execution.evidence` 再置 succeeded（I3），Subtask/Task 留给 M5 验收。

### 7.2 A2A（runs-first 重写后）

- **入站**：独立端口、独立 Peer 鉴权（`a2a/peers.ts`：token 只存 sha256，证书指纹落 `a2a_peer_certs`）；mTLS 模式下只认客户端证书，绝不回退 token；非回环监听必须 TLS。监听生命周期见 `a2a/runtime.ts`，HTTP 面在 `a2a/server.ts`。
- **入站执行**：`a2a/ingest.ts` 把对端 Task 落成本机一条普通 run（`executor_kind='local'`，挂在自动创建的会话上），`a2a_tasks.run_id` 指回它。接收方只保证「执行完成 + 交付物完整」，验收在委托方。
- **出站**：`runs/executor-peer.ts` 通过注入的 `PeerTransport`（实现：`a2a/transport.ts` + `a2a/client.ts`）发送。**发送成功才落 run**；对端不可达时不建 run，返回可重试的 `agent_offline`。
- **状态映射**：`a2a/state.ts`。`input-required` / `auth-required` 不是终态——本地 run 保持 `running`，只标记 `needsHuman` 并通知。
- **数据**：`a2a_peers` / `a2a_peer_certs` / `a2a_connections` / `a2a_tasks`（含 `run_id`）；出站目标的 token 由 `shared/secret-box.ts` 加密（AES-256-GCM，AAD=行 id）。
- **HTTP**：`interfaces/http/a2a.ts`（`/api/v1/a2a/*`，沿用本机 Bearer，只回环）。
- **当前不做**：push notification、Relay、工作区快照往返、远程验收器（见 `REFACTOR-RUNS.md` §1.3 与 Step 6 偏差）。

> 下面 `7.3 Relay` 与 §11 的 `dispatch_queue` / `decision_*` / `executions` 等表属于 runs-first 之前的目标形态，当前代码中不存在；以 `REFACTOR-RUNS.md` 与 `storage/schema.ts` 为准。
### 7.3 Relay（V1.2）

- 出站 WSS 长连接，TLS + 短期凭证 + 可撤销。
- 信封：`{peer, purpose, nonce, ciphertext}`，X25519 + AES-GCM；Relay 只见路由元数据。
- 只承载 A2A 的 HTTP 语义封装，**不引入第二套业务协议**。
- 限流、消息大小上限、过期丢弃、断线重连退避。

---

## 8. 前端架构（Web Console）

### 8.1 形态决策

**同源 SPA，由 daemon 托管静态资源。**

```text
http://127.0.0.1:7788/                -> packages/web/dist/index.html
http://127.0.0.1:7788/api/v1/...      -> Hono API
http://127.0.0.1:7788/api/v1/events   -> SSE
```

- 生产：`vite build` 产出 `packages/web/dist`，由 `@hono/node-server/serve-static` 托管。无 CORS、无跨域 Cookie、单端口。
- 开发：Vite dev server 反向代理 `/api` 到 daemon，保持同源语义。

> 放弃 SSR：本地单用户控制台不需要 SEO 或服务端渲染，引入它只会让发布与鉴权变复杂。

### 8.2 路由与页面映射（对应 PRD §9.2）

| 路由 | 页面 | 主要数据 | 实时 |
|---|---|---|---|
| `/` | Dashboard | 系统状态、任务/Agent 计数、成本 | SSE 增量 |
| `/tasks` | Task Center | 任务列表 + 过滤 | SSE |
| `/tasks/:id` | Task Detail | 计划图、Subtask、证据、决策记录 | SSE |
| `/agents` | Agent Center | Agent 列表、健康、负载 | 轮询 5s + SSE 事件 |
| `/agents/:id` | Agent Detail | 能力、Session、执行历史、日志 | 按需 |
| `/approvals` | Approval Center | 待审批、风险等级 | SSE（必须即时） |
| `/network` | Network（V1.2） | Relay 状态、对端 | SSE |
| `/settings` | Settings | 模型、Agent、权限、并发、保留策略 | 无 |

### 8.3 数据获取与实时

```text
REST 读模型 ──► @tanstack/solid-query 缓存（staleTime 分级）
SSE /api/v1/events?sinceSeq=N ──►
   ├─ 轻量事件（进度、状态变更）→ 精准 invalidate 对应 queryKey
   ├─ 重要事件（审批产生）→ 同时触发通知/角标
   └─ 断线 → 记录 lastSeq，重连后从 lastSeq 续读
```

实现要点（Solid）：

- SSE 封装为 primitive `createEventStream({ sinceSeq })`：用 `createSignal` 暴露连接状态，`onCleanup` 关闭 `EventSource`。
- 高频事件用 `batch()` 合并，避免每个 token 触发一次渲染。
- **SSE 不是状态源**：只做失效通知 + 最小增量，最终以 REST 读为准。
- 审批事件不节流，且需桌面通知 + 标题闪烁。

### 8.4 任务图（自研，Solid 原生）

核心界面，也是唯一没有现成库的部分。

| 维度 | 决策 |
|---|---|
| 布局 | `dagre` 计算层级坐标；节点 > 100 或需正交路由时换 `elkjs` |
| 渲染 | 手写 SVG：节点 `<g>` + `rect`/`text`，边用贝塞尔路径 |
| 缩放平移 | `d3-zoom`（框架无关），作用于外层 `<g transform>` |
| 状态表达 | 颜色 + 图标 + 文本三重编码，不只靠红绿 |
| 交互 | 点击节点 → 右侧详情；hover 显示耗时/成本 |
| 性能 | < 200 节点直接渲染；更多时折叠子图 |
| 范围 | **V1 不做拖拽编排**（否则会滑向"工作流编辑器"，与产品定位冲突） |

约 300~500 行组件代码，换来无框架绑定、无版本升级风险、渲染性能可控。

### 8.5 核心交互设计要点

| 场景 | 设计要求 |
|---|---|
| Task Detail | 左侧自研 SVG 任务图，节点着色表状态；右侧 Tab：计划 / 证据 / 决策理由 / 成本 |
| 证据查看 | 命令 + 退出码 + 日志引用；大日志走分页与虚拟滚动 |
| 决策解释 | 每条 `DecisionRecord` 显示"为什么这样拆/为什么选它/为什么重规划" |
| 审批 | 展示动作、资源、风险、影响范围；支持"仅本次 / 按策略" |
| 长日志 | 虚拟列表 + 服务端分页，禁止一次性拉全量 |
| 空态 | 首次运行引导：发现 Agent → 注册项目 → 跑第一个任务 |

### 8.6 状态管理、组件层与构建

```text
routes/     页面骨架与路由参数
features/   按领域组织的 query hooks + 组件
  tasks/ agents/ approvals/ network/ settings/
components/
  graph/    自研任务图
  charts/   ECharts 薄封装
  ui/       基于 UI SDK 行为层的自研组件（门面）
  tokens/   设计令牌导出（色阶/间距/圆角/字体/密度）
shared/
  api/      fetch 封装（带 token、错误码统一处理）
  sse/      createEventStream
  lib/      格式化、节流
```

- 服务端数据：`@tanstack/solid-query`；UI 局部状态：`createStore` / `createSignal`。
- **禁止**把服务端数据复制进 store，也**禁止**引入外部状态库。
- 路由级代码分割；ECharts 按需引入；任务图懒加载。
- 首次可交互目标：本地 < 1.5s（冷启动）。
- SSE 每秒 ≤ 200 条事件时以 `batch` 合并；超出走服务端聚合。

#### 组件层约定（自研组件的纪律）

- **依赖白名单**：`tailwindcss`、`@ui-sdk/core`、`@ui-sdk/solid`、`lucide-solid`。新增 UI 依赖必须先写 ADR。
- **门面封装（强制）**：`features/**` 与 `routes/**` 只能 import `components/ui/*`，**不得直接 import `@ui-sdk/*`**。SDK 是 beta，必须留隔离带。
- **用行为，不用成品**：优先用 behavior（`createPopup` / `createSelection` / `createTypeahead` / `createVirtualizer`）组装；需要成熟组件时才用它的子路径导出（如 `@ui-sdk/solid/combobox`）。
- **手写易错项交给 SDK**：combobox / listbox / date picker / 虚拟滚动 / 命令面板，不手写键盘导航。
- **样式只走令牌**：颜色/间距/圆角/字号均来自 `@theme` 变量，组件内不写魔法值。
- **API 统一**：`class` 透传、受控/非受控一致、不暴露内部 state；组件内不做数据获取。
- **每个组件三件套**：`<Component>.tsx` + `<Component>.test.tsx` + `/dev/ui` gallery 条目。
- **Agent 接入**：在 `AGENTS.md` 登记 `node_modules/@ui-sdk/solid/docs/llms.txt`，并安装官方 skill（`npx skills@latest add vercel-labs/ui --skill ui-sdk`），避免 agent 凭记忆猜 API。
- **三道回归网**：gallery 截图（视觉）、`@axe-core/playwright`（a11y）、Vitest 行为测试。
- **手写易错项**：combobox / listbox / date picker 先用原生控件顶住；确需自研时针对 Ark UI 做兼容 spike，并补键盘导航用例。

### 8.7 Solid 纪律与陷阱（强制）

Solid 的失败模式是**静默**的：代码能编译、页面不报错，但数据不再更新。以下条目写进 `AGENTS.md`，并由 lint / E2E 兜底。

| # | 陷阱 | 规则 |
|---|---|---|
| S1 | 解构 props 会切断响应式 | 只用 `props.x`；拆分用 `splitProps` / `mergeProps`，由 `eslint-plugin-solid` 拦截 |
| S2 | 用 `map` 渲染列表 | 用 `<For>` / `<Index>`；`map` 会失去复用与粒度 |
| S3 | 直接改 store 对象 | 必须走 `setStore` 的路径写法或 `produce` |
| S4 | 把 `createEffect` 当 `useEffect` | 它是响应式副作用，依赖运行时收集；不要用它做数据获取 |
| S5 | 在组件外读取 signal | 读取必须发生在追踪作用域内（effect / memo / JSX） |
| S6 | 引入 React 心智 | 不装 `react` 及任何 React 生态包 |
| S7 | 2.x 是新 major | 锁定版本；不引入未声明支持 2.x 的依赖（例外须经 spike 验证并写入 ADR）；升级前跑完整 E2E |
| S8 | 自研小工具 | 优先 `@solid-primitives/*` |

**为什么保留 ESLint：** Biome 目前没有 Solid 响应式规则，而 S1/S2/S3 这类错误 `tsc` 抓不到、E2E 也可能漏。这是"两套 lint"的唯一理由，与风格偏好无关。

---

## 9. CLI 架构

| 关注点 | 设计 |
|---|---|
| 框架 | **commander**（语料密度高、子命令直白） |
| 输出 | 默认人类可读；`--json` 输出机器可读（供脚本与测试） |
| 长任务 | `hubagent run` 默认前台流式输出；`--detach` 后台执行并打印 taskId |
| 退出码 | 0 成功；2 参数错误；3 权限/审批被拒；4 验收失败；5 运行中异常 |
| 命令集 | `init / start / status / run / task * / agent * / approval * / config / logs / doctor` |
| 交互式 | 审批用 `hubagent approval list` / `approve` / `reject`，不做全屏 TUI（V1） |

`hubagent doctor` 是重要的落地功能：检查 Node 版本、SQLite 可写、git 可用、各 harness 能否启动、端口占用、配置文件合法性。

**M11 Chat（P2/P3）。** `chat_threads/chat_messages`（006/007）持久化 thread（新建为 `idle`，有回合才 `active`）；`ChatService` 在 daemon 内后台跑 `runGoalWithBrain`，`POST /api/v1/chat/threads/:id/messages` 返回 202。对话是默认路径：每个用户回合带最近若干轮 `conversation` 进 Brain 快照，Brain 用 `reply` / `finish` 直接回答（不建 Task），用 `request_human` 落 Clarification，只有 `revise_plan` 才建 Task 交给 ACP Agent；不再有 Run/Ask 双模式（ADR 0022）。`GET /api/v1/chat/threads/:id/stream` 是 SSE 增量通道：以 `rowid` 作为 seq 游标（ULID 同毫秒内不单调，不能当游标），推送 `message` 与 `status` 两类帧，线程离开 `active` 后自行关闭；前端不再轮询整页，断线时才回落到轮询。澄清卡通过 `GET /api/v1/clarifications/:id` 取 options（答案必须精确命中 options）。Chat UI 路由 `/chat/:id` 已接真实 API；`chat_messages.kind` 增加 `progress`（执行过程，`RunGoalWithBrainOptions.onProgress` 上报）与 `auth`（Agent 授权卡，迁移 010 带 `agent_name`），`turnsOf` 只把 text/clarification 喂给 Brain；前端用 `features/chat/store.ts` 缓存 thread/messages/游标/滚动/草稿，`/chat` 无 id 时回到上次 thread。会话管理走 `PATCH /api/v1/chat/threads/:id`（title / archived）与 `DELETE`，归档列 `archived_at`（迁移 011），列表默认过滤归档。
回合视图由前端按 user 消息派生（不落库）：steps + final + artifacts；`TurnBlock` 是唯一助手身份，卡片进入 steps。
Brain 流式：`OrchestratorBrain.step(input, sink)` 的 `BrainDeltaSink` 由 PiBrain 从 `session.subscribe` 的 `text_delta`/`thinking_delta` 转发；ChatService 80ms 节流写同一条消息，经 SSE `message.update` 刷新；JSON 输出不流式，回合结束仍无 reply 的文本降级为 thinking。
精确续跑：`execution_resume`（迁移 013）保存 worktree + checks；`resumeExecution` 审批后原地重跑验收（同一 execution）；`ChatService.continueWaitingTask` 对 waiting_input 子任务沿用同一 Task 开新 attempt。
Agent 进程沙箱的写授权 = `options.allowedWrite` + `agent.allowedWrite`（Agent 自身状态目录），否则 profile boot 会 EPERM 退出。状态目录由内置目录条目的 `allowedWrite` 声明；「验证」按 `catalog_id` / `variant_id` 重新解析 `allowedWrite`，目录条目修正后不需要删掉重接（`command` 不在此重写）。dsh 的内层沙箱通过 `DSH_PERMISSION_MODE=danger-full-access` 关闭，避免与 srt 嵌套（ADR 0025）。
**进度与心跳分开。** `session_info_update` / `available_commands_update` 只描述会话自身（心跳、可用命令），分别映射成 `session.info` / `session.commands`，不算实质进展；`tools/fold.ts` 只看思考/正文/工具/计划。若 90s 内只有心跳，会**在会话里落一条 notice**（“已 N s 没有实质进展（仍在运行）：可能是网络/鉴权重试，也可能是长任务”），恢复输出后收口——否则 Agent 反复重试时 AgentHost 的 idle 超时被心跳不断重置，界面会长时间「运行中」而什么都没有。
**Agent 的外部环境在入口处准备**（`agent/host/network-env.ts`，串起 `system-proxy.ts` / `ca-bundle.ts`，bin 入口调一次）：macOS 系统代理 → `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（**显式环境变量优先**，不覆盖用户设置）；系统信任库 → `$HUBAGENT_HOME/ca-bundle.pem` + `SSL_CERT_FILE`（7 天缓存）。后者是必需的：srt 沙箱里基于 rustls 的 Agent（实测 codex）读不到 macOS 信任库，TLS 握手会在收到服务器证书后由客户端侧断开，却报成 `error sending request`——看上去像网络不通，而同一沙箱里 curl 却正常。两条硬约束：**启动时检测失败要打在 stderr 上**（静默失败会让“只有一半生效”无从发现）；**每次派生 Agent 前按 30s 节流重试**，并把结果显式写进 `SandboxSpec.env`，不依赖启动那一刻的 `process.env` 恰好是对的。
文件预览：`GET /api/v1/tasks/:id/file` 只读，限定 evidence.changedFiles，根为最新 lease worktree 或 project root，带路径/大小/二进制防护。
执行过程：`runAcpTask` 的 `onEvent`（message.delta / tool.call / plan.updated）由 ChatService 折叠成 `kind='progress'` 行，`stage` 区分 thinking/tool/thought/output；思考与输出按 450ms 合并后原地更新，`chat_messages.updated_at`（迁移 012）作为 SSE 水位，增量推送 `message.update` 帧；A 侧注入的 `thinking` 步骤来自 DecisionRecord.rationale。右侧资源栏读取 `/api/v1/tasks/:id` 的 evidence（changedFiles、verification、approvals、以及每次执行的 Agent 最终回答 `result`，标题为「Agent 原文」）。**中断**：`POST /api/v1/chat/threads/:id/cancel` → `ChatService.cancel` abort 掉本轮 → `runAcpTask` 发 `session/cancel`（5s 宽限后断连）→ Execution/Subtask/Task 落 `canceled`（不是 `failed`，不进重试），会话回到 `idle`。消息 100 条分页，1,000 条 E2E 覆盖（“加载更早”的游标是**边界重叠**的：`created_at <= before`，客户端按 id 去重；早先的严格 `<` 会把同一毫秒的多条进度消息整批丢掉）。**最终回答按回合形状选**：一个回合命中了多个子任务时，回答是 Brain 的收尾总结（`finish.summary`，必须是对比与汇总），各 Agent 的原文留在运行详情/证据面，不再把几万字原始 markdown 当结论倒进对话；单子任务仍直接用 Agent 输出。历史版本曾经按执行逐条分段（`runtime/chat/agent-outputs.ts`），它作为**证据收集**仍保留，但不再默认当回答。助手文本按 Markdown 子集渲染（`components/ui/markdown-parse.ts` + `Markdown.tsx`：标题/列表/表格/引用/围栏代码/行内标记），不再以原字符显示。Approval/Clarification 的“继续”首版是 `/chat/threads/:id/resume` 新 attempt，不是原 execution 精确恢复（已记入 ADR 0018）。

**M11 落地（P1 生产基础）。** `interfaces/http/app.ts` 提供 tasks/evidence/decisions/agents/approvals/SSE；`hubagentd` 默认监听 `127.0.0.1:7788`，token 写入 `$HUBAGENT_HOME/token`（0600）。`packages/web` 是 Solid 2 + Vite + `@solidjs/router@2.0.1` 控制台，使用真实路由、三态主题、typed i18n、图标按钮与无边框选中；Chat 后端/UI 随后续控制台迭代推进。

**M9 落地。** CLI 已覆盖 `init/config/logs/gc/doctor/maintenance`、`agent add|list|show`、`run`（单 Agent / `--agents` 并行）、`task list|show|events|evidence|decisions|pause|resume|cancel|retry|clean|answer`、`approval list|approve|reject`，全部支持 `--json`。退出码由 `interfaces/cli/exit-codes.ts` 统一映射 0/2/3/4/5；`scripts/acceptance-v1.sh` 跑最小闭环。

---

## 10. API 设计

### 10.1 约定

| 项 | 约定 |
|---|---|
| 前缀 | `/api/v1`（PRD 中的 `/api/tasks` 视为 v1 之内） |
| 鉴权 | `Authorization: Bearer <token>`，token 在启动时生成写入 `~/.hubagent/token`（权限 0600） |
| Origin | 校验 `Origin`/`Host` 必须是回环地址；拒绝跨站请求（防 DNS rebinding） |
| 错误 | `{ code, message, details?, traceId }`，`code` 稳定可枚举 |
| 幂等 | 写接口支持 `Idempotency-Key` |
| 分页 | `cursor` + `limit`，禁止 offset 深翻 |
| 实时 | `GET /api/v1/events?sinceSeq=N`（SSE，`text/event-stream`） |

### 10.2 Hono 应用结构

```text
app.ts
 ├─ middleware: requestId / logger / auth / originGuard / errorHandler
 ├─ route("/api/v1/tasks",     tasks.routes)
 ├─ route("/api/v1/agents",    agents.routes)
 ├─ route("/api/v1/approvals", approvals.routes)
 ├─ route("/api/v1/projects",  projects.routes)
 ├─ route("/api/v1/system",    system.routes)
 ├─ get("/api/v1/events/stream", sseHandler)   // streamSSE
 └─ use("/*", serveStatic({ root: "packages/web/dist" }))
```

- 每个路由用 `@hono/zod-validator` 声明入参 schema，类型自动推导。
- 统一 `app.onError` 把领域错误码映射为 HTTP 状态，**不泄漏堆栈**。

### 10.3 端点分组

```text
Tasks      POST/GET /tasks, GET /tasks/:id, /plan, /evidence, /decisions, /artifacts
           POST /tasks/:id/{pause,resume,cancel}
Agents     GET/POST /agents, GET/PATCH/DELETE /agents/:id, /start /stop /health-check
Approvals  GET /approvals, POST /approvals/:id/{approve,reject}
Projects   GET/POST /projects
System     GET /system/status, GET/PATCH /system/config, GET /models, GET /usage
Events     GET /events, GET /events/stream
```

---

## 11. 存储设计（SQLite）

### 11.1 文件布局

```text
~/.hubagent/
├─ config.toml
├─ token                (0600)
├─ hubagent.lock
├─ state.db             WAL
├─ logs/                pino 输出，按天轮转
├─ artifacts/<goal>/    交付物与日志引用
└─ worktrees/<leaseId>/ git worktree
```

### 11.2 PRAGMA 基线

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous  = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
```

### 11.3 表清单

表结构以 `storage/schema.ts` 为准（`SCHEMA_VERSION='004-a2a'`，共 11 张）。

| 表 | 说明 | 关键索引 |
|---|---|---|
| `agents` | 本地 agent 注册；远端 peer 只有 `peer:<id>` 占位行（`status='remote'`） | `name UNIQUE`, `status` |
| `projects` | 项目与仓库根 | `root_path UNIQUE` |
| `chat_threads` | 会话；`job_id` 非空表示被批处理接管 | `(updated_at DESC)` |
| `chat_messages` | 一行一段可渲染内容，`finalized_at` 为 NULL 表示还在流 | `(thread_id, seq) UNIQUE` |
| `runs` | **一次尝试**的不可改写事实；重试 = 新 run | `idempotency_key UNIQUE`, `(job_id, step_seq)`, `(status, started_at)`, `(thread_id, step_seq) UNIQUE` |
| `jobs` | 批处理外壳（自然语言 + 预算 + `plan_json`） | `(status, created_at)` |
| `workspace_leases` | worktree 写租约（同目录同时最多 1 个写） | `(status, acquired_at)`, `(project_id, status)`, 部分唯一索引 |
| `a2a_peers` | 入站 Peer 身份（token 只存 sha256） | `token_hash UNIQUE`, `(status, last_seen_at)` |
| `a2a_peer_certs` | Peer 的客户端证书指纹（一个 peer 可多张） | `fingerprint PK`, `peer_id` |
| `a2a_connections` | 出站目标（token 只存密文） | `(enabled, updated_at)` |
| `a2a_tasks` | A2A Task 投影；`run_id` 指回本机 run | `(owner, updated_at)`, `context_id`, `run_id` |

### 11.4 无投影、无事件重放

runs-first 之后**没有** event store、projection 或 `rebuild-projections`：读写都直接落在上面的 11 张表。

- `chat_messages` 是会话的读模型，但它是**唯一直写**的（不靠事件重建）；启动时只把 `finalized_at IS NULL` 的行收敛成完成态。
- 任务的「进度」不单独建表：`jobs.plan_json` 只用于展示，状态由绑定到该项的 `runs.plan_item` 推导。
- transcript 是每个 run 一份 append-only JSONL（文件，不在 SQLite），用于分页回放大对象。

### 11.5 并发与写纪律

- 只有 daemon 进程写库。
- 事务短：**禁止在事务内做 I/O**（起进程、跑命令、调模型）。
- `runs` 只有 `runs/ledger.ts` 一个写入口：`starting → running → 终态`；终态不可回退，重试一律新建 run。
- `runs.idempotency_key` 唯一：daemon 重启重放不产生重复副作用。
- 同一 worktree 同时最多 1 个写租约（数据库部分唯一索引兜底）。
- 长耗时操作（索引扫描、diff 统计、日志解析）放到子进程/异步路径，避免阻塞事件循环。

---

## 12. 安全架构落地

```text
                     ┌───────────────┐
 浏览器/CLI ──token──►│ Hono middleware│──► 参数校验(Zod) ──► Runtime
                     └───────────────┘
                              │
                   路径白名单/租约校验
                              │
                     ┌────────▼────────┐
                     │ AgentHost 子进程 │
                     └────────┬────────┘
                              │
                     ┌────────▼─────────┐
                     │ SandboxProvider   │ 文件 + 网络 + 凭据 强制隔离
                     └────────┬─────────┘
                              │
                     diffScope / violation 归因
```

| 风险 | 落地措施 |
|---|---|
| 本地 API 被本机恶意页面/进程调用 | 回环监听 + Bearer token + Origin/Host 校验 + 拒绝无 token 的跨站请求 |
| Prompt injection | 外部内容标记 untrusted；契约不可被 Brain 运行期修改；越界写与新增依赖强制审批 |
| 路径穿越 | 路径只能由 `projectId` → 注册根目录解析，`path.resolve` 后再做 `startsWith` 前缀校验（含 realpath） |
| 越界修改 | `diffScope` 默认开启；CI/脚本/锁文件变更为高风险 |
| Secret 泄漏 | pino redact + 事件落库脱敏 + Artifact 导出前扫描；密钥存 OS Keychain |
| 供应链 | harness 命令首次使用需确认；记录可执行文件哈希；禁止自动执行下载脚本 |
| 子进程逃逸 | 固定 cwd + 清洗 env + 进程组统一回收；不授予额外 capability |

### 12.1 执行隔离（强制层）

V1.0 起，隔离是**强制层**，不是策略层。

**唯一执行入口。** 所有子进程必须经 `SandboxProvider` 启动，不允许旁路：

```text
AgentHost ──► SandboxProvider.wrap(spec) ──► spawn
Verifier  ──► SandboxProvider.wrap(spec) ──► spawn
```

由架构规则强制（§3.1 R8）：`agent-host/**` 与 `sandbox/**` 之外不允许出现 `child_process`。

**实现。** `@anthropic-ai/sandbox-runtime`：macOS 用 `sandbox-exec`（Seatbelt），Linux 用 `bubblewrap` + `socat`，Windows 用随包分发的 `srt-win`（`srt-sandbox` 本地账户 + WFP 出网围栏 + 写受限令牌 + NTFS ACL）。**三平台同一 `SandboxProvider` 接口**；平台矩阵与 Windows 已知限制见 PRD §6.9.8。实测要点（0.0.83 / macOS arm64，见 `poc/tc-014`）：

- `wrapWithSandboxArgv()` 返回 `{ argv, env }`，但 argv 仍是 `/bin/bash -c "env ... <cmd>"` —— **包装层必然引入一层 shell**。ACP 的 stdio 分帧与信号必须显式冒烟，不能假设 argv 形式就绕过了 shell。
- 强制拒绝路径（`.git/hooks`、`.git/config`、`.bashrc` 等）**以进程 cwd 为基准**：cwd 不在 worktree 内时该层保护静默失效（实测可从仓库外写 `.git/hooks/pre-commit`）。AgentHost 与 Verifier 都必须设 `cwd = worktree`。
- 传命令必须用 `-c`（字符串）或 argv；`srt "cmd"` 会把整串当成可执行文件名，返回 rc=127，极易被误认为“已拦截”。
- violation store 在库模式下不落数据（`getTotalCount()` 恒为 0），见下方“违规即证据”。
- **Windows 需一次性提权安装**（`windows-install`：账户 + 组 + 机器级 WFP 过滤器）；未安装时 `doctor` 报 `SANDBOX_NOT_PROVISIONED` 并拒绝执行。走 Schannel 的客户端（`curl.exe`、PowerShell `Invoke-WebRequest`、.NET、`winget`）在沙箱内无法握手——这是 srt 的已知限制，记录在案但**不做 per-harness 特判**（PRD §18.9）。

**会话级与命令级（0.0.83 实测）。** `SandboxManager` 是进程级单例：`initialize()` 固定网络代理、`allowLocalBinding`、`deniedDomains` 与 Windows 写授权；`wrap()` 的 `customConfig` 只能收紧文件与 profile，**不能**替代代理的会话域名白名单。因此：

- 单命令域名必须 `registerCommandNetworkLists(commandId, { allowedDomains })`，key 由 `SrtProvider` 随机生成（≥22 字符）并随 `wrap()` 返回；`AgentHost` 必须在子进程退出或启动失败后调用 `SandboxProvider.release(commandId)`。
- 后续命令若要求不同的 `allowLocalBinding` / `deniedDomains`（或 Windows 的写授权），重新初始化会打断在跑的命令；`SrtProvider` 对此 fail-closed，不静默放宽。
- Windows 的 `wrap` 不接受 `allowRead/allowWrite`（srt-win 只提供 per-exec deny），所以 Windows 的写授权固定在首个 `initialize()`；多 worktree 并行需要按任务重建会话或等待 srt 支持 per-exec grant。

**AgentHost（M3 落地）。** `agent-host/**` 是唯一 spawn 子进程的地方：

- 调用方只给 `worktree`，AgentHost 自己填 `SandboxSpec.cwd` 与 spawn `cwd`，从结构上保证 C2。
- stdout / stderr 分行，stderr 不进协议流；POSIX 用新进程组 + 负 pid 收尸，Windows 用 `taskkill /T /F`。
- 三层超时：`startupMs`（首段输出前）、`idleMs`（输出间隔）、`totalMs`（总时长）；取消走 SIGTERM → `killGraceMs` → SIGKILL。
- 输出保留策略按调用形态分两种（`outputRetention`）：
  - `full`（默认，短命令：验收、git）：整段留在内存，退出时经 `AgentExit.stdout/stderr` 交回；每流独立字节上限，超限即终止并标记 truncated。
  - `bounded`（长驻 ACP Agent）：只留头 16 KB + 尾 64 KB，中间丢弃并标记 truncated；**不因累计输出过多而终止进程**。它边到边消费行事件（转发/落盘），退出时没人读 `stdout`——真实事故是 review 回合 7.2 MB 输出顶穿 8 MB 上限，Agent 被误杀。
  - 唯一例外：`bounded` 下单行超过 4 MB 仍会终止（病态输出，正常 ACP 消息 ≤ 1 MB），避免 OOM。
- 退出路径只有一条：超时、取消、自然退出、spawn 失败最终都走 `finalize()`，并在此调用 `release(commandId)`。
- 真实链路冒烟：`pnpm test:srt-acp`（srt 包装层 + JSON-RPC 行往返 + 越界写拒绝）。

**默认策略。**

| 项 | 默认 | 说明 |
|---|---|---|
| 写 | 仅 worktree + 任务私有 tmp | 全局配置目录强制拒绝（`.bashrc`、`.gitconfig`、`.git/hooks` 等） |
| 读 | 系统路径 + worktree | 凭据目录默认拒绝（`~/.ssh`、`~/.aws`、`~/.kube`）；harness 自身状态目录放行 |
| 网络 | 本地受信 Agent：`agent-managed`；高风险/远程：`allowlist` / `deny` | 默认不套网络白名单，模型 API/外部资源由 Agent 自己负责；allowlist 才走项目 base + 子任务增量（ADR 0006） |
| 凭据 | 不进沙箱明文 | env 与文件走 mask / deny |
| 本地端口 | 按项目开关 | dev server / 集成测试需要（`allowLocalBinding`） |
| 依赖缺失 | **拒绝执行** | fail-closed，不用“降级为无隔离”换可用性 |

**违规即证据（降级实现，主要适用于 allowlist/deny）。** srt 0.0.83 的 violation store 在库模式下为空，因此证据来自：stderr 的拒绝信号（`Operation not permitted` / `403`）+ 我们自己记录的 spawn 规格（cwd、允许路径、允许域名）。写入 `ExecutionEvidence` 与事件流，不得只写日志。若后续版本修复 store，可在 `SandboxProvider` 内部切回结构化归因，上层不变。

**违规即审批（allowlist/deny）。** 因隔离失败的任务必须给出可操作的下一步：从 stderr 与契约声明的资源反推被拦项（域名 / 路径 / 端口），生成 `Approval`（`reason = sandbox_denied`，携带建议放宽项），用户批准后**仅本次**生效。

> 沙箱因此是“可协商的边界”，而不是黑盒报错。不设“跳过沙箱”的常规开关；必要时只能由用户显式、按项目、带有效期授权，并记为高风险事件。
>
> 决策依据、实测数据与被否方案：`docs/adr/0002-sandbox-from-day-one.md`、`docs/adr/0006-local-trusted-agent-network.md`；可执行验证：`poc/tc-014/`。

---

## 13. 可观测性

| 维度 | 实现 |
|---|---|
| 日志 | pino 结构化；字段 `traceId / goalId / subtaskId / executionId / agentId`；按天轮转 + 大小上限 |
| Trace | `traceId` 贯穿事件、Execution、模型调用；前端可按 traceId 聚合查看 |
| 模型调用 | 每次调用记录 provider/model/token/耗时/成本/是否命中缓存 |
| 指标 | 本地计数器表 + `/system/status` 暴露；可选 OTLP 导出（默认关闭） |
| 事件回放 | `events` 表 + 投影重建命令；用于排障与回归 |
| Agent transcript | 落文件、库里存引用；默认保留 30 天或 1 GB（先删最老），删除后引用标记为 `purged`（PRD §14.7）。落盘前痦身：丢 `raw._meta`（provider 遥测）、`message.delta` 的 `raw`、`tool.call.update` 的 `rawInput`——实测 7.88 MB → 2.42 MB，语义字段（kind/text/toolCallId/status/content/entries）全保留；推给 UI 的仍是原始事件（`runtime/acp-transcript.ts`） |

---

## 14. 性能与容量

| 场景 | 目标 | 手段 |
|---|---|---|
| 本地 API P95 | < 300ms | 投影读、避免事务内 I/O、索引覆盖 |
| SSE 推送延迟 | < 1s | 事件即写即推，批量合并 |
| 重启恢复（100 个历史任务） | < 3s | 只加载非终态 + 投影 |
| 事件写入 | < 20ms | 单事务、WAL |
| 并发执行 | 默认 3（可配） | 三层限流 |
| 磁盘 | 日志/artifacts 可清理 | 保留策略 + `hubagent gc` |

**已知瓶颈与对策：**

- `better-sqlite3` 是同步 API：长查询会阻塞事件循环 → 大范围查询必须走 worker thread。
- ACP stdout 高吞吐：解析必须是流式的，缓冲有界。
- 前端长列表：虚拟滚动 + 服务端分页。

---

## 15. 测试策略

| 层 | 工具 | 重点 |
|---|---|---|
| domain 单元 | Vitest | 状态迁移表、不变量、契约校验 |
| 状态机属性测试 | fast-check | 随机事件序列下不变量恒成立（如不出现双终态） |
| 适配器契约 | Vitest + 录制回放 | ACP/A2A 消息 ↔ 内部事件映射不漂移 |
| Runtime 集成 | Vitest + 临时目录 + 真实 git | worktree 隔离、租约互斥、diffScope、回滚 |
| HTTP | Vitest + `app.request()` | Hono 可直接测，无需起端口 |
| 前端组件 | Vitest + `@solidjs/testing-library` | 任务图渲染、SSE 续读、状态映射 |
| 架构约束 | dependency-cruiser | R1~R7 规则 |
| 故障注入 | 自研 harness | `kill -9` daemon / harness、磁盘满、DB 锁、429、超时 |
| E2E | Playwright | 创建任务 → 审批 → 查看证据 → 完成 |
| 回归基线 | `fixtures/regression-tasks` | 24 个任务描述符 + `pnpm bench`；默认 mock 编排基线，可用 `--agent-command` 接真实 harness |

**必须存在的负向测试**：越界写入、自述成功但构建失败、重复投递、不该拆的任务、重启不重复执行、仓库注入指令。

---

## 16. 分发、升级与迁移

| 项 | 方案 |
|---|---|
| 安装 | npm 包（`npm i -g hubagent`）+ Homebrew tap（macOS）+ 安装脚本（Linux） |
| 单文件（可选） | Node SEA 打包 `hubagentd`，用于不想装 Node 的用户 |
| 前端资源 | 随包发布 `packages/web/dist`，由 daemon 直接托管 |
| 升级 | `hubagent upgrade`（检查新版本 + 迁移预检）；自动更新默认关闭 |
| 数据库迁移 | 启动时执行；迁移前自动备份 `state.db`（保留最近 3 份） |
| 兼容性 | 迁移必须前向兼容一个次要版本；不支持降级（降级需从备份恢复） |
| 多实例 | 锁文件 + 端口检测，第二个实例直接退出并提示 |

---

## 17. 风险与演进

| 风险 | 影响 | 缓解 |
|---|---|---|
| harness 行为差异大 | 适配层不断打补丁 | **只实现标准 ACP，不做 per-harness 兼容**；能力差异走 capability 协商；不符合标准归因 `ADAPTER_INCOMPATIBLE`（PRD §18.9） |
| worktree 合并冲突率高 | 多 Agent 并行收益下降 | 默认"路径不重叠才并行"；冲突即串行化 |
| Brain 输出不稳定 | 计划抖动、重复拆解 | schema 强约束 + 只读快照 + 决策记录回放 |
| 上下文交接损耗 | 委派质量低于预期 | Task Brief 模板化 + 项目记忆 + 回归基线度量 |
| 成本失控 | 用户不敢用 | 四层预算 + 硬熔断 + 模型分级 |
| **沙箱造成“假失败”** | 用户误以为产品坏了 | violation 归因 + 可审批放宽 + `hubagent doctor` 依赖自检 |
| **UI SDK 处于 beta** | `0.1.0-beta` API 变更导致组件层返工 | 精确锁版本 + `components/ui` 门面 + gallery 截图回归 |
| **Solid 2 + SDK beta 双新叠加** | 新编译器/插件与新组件库同时不对 | Phase 0 先做 1 天 spike（渲染/交互/打包三项）；不同时引入第二套新工具链 |
| **包装层引入 shell** | ACP stdio 分帧或信号异常 | spawn 后必须做一次 stdio 往返冒烟；异常时回退到自研 argv 包装 |
| **Solid 生态缺口** | 部分组件需自建 | 视图层保持薄；仅任务图自研；其余选有官方适配的库 |
| **Solid 2.x 成熟度** | 第三方库与工具链适配滞后 | 锁版本；CI 跑完整 E2E；禁止引入未声明支持 2.x 的依赖 |
| **AI 生成 Solid 代码出错** | 静默不更新，难排查 | §8.7 纪律 + `eslint-plugin-solid` + AGENTS.md |
| 本地 API 被滥用 | 安全事件 | token + Origin 校验 + 最小暴露面 |

**演进路线（与 PRD §16 对齐）：**

1. V1.0：单进程 daemon + ACP + 本地闭环 + 证据链。
2. V1.1：A2A（含状态映射与远程重验）。
3. V1.2：Relay（出站隧道 + 信封加密）。
4. 后续：agent-host 拆进程（UDS）、可选沙箱、语义索引（仅在基线证明有效时）。

---

## 附录 A：关键技术接口（草案）

```ts
// Brain
interface BrainInput { goal: GoalSnapshot; plan: PlanSnapshot; facts: Facts; pending: Pending[]; stateVersion: number }
interface OrchestratorBrain { step(i: BrainInput): Promise<BrainAction[]>; explain(i: BrainInput): Promise<DecisionRationale[]> }

// Agent 宿主（未来可拆进程）
interface AgentHost {
  ensure(agentId: string): Promise<void>;
  createSession(agentId: string, opts: SessionOptions): Promise<SessionRef>;
  prompt(session: SessionRef, brief: TaskBrief): Promise<void>;
  cancel(session: SessionRef): Promise<void>;
  onEvent(cb: (e: AgentEvent) => void): () => void;
  kill(agentId: string): Promise<void>;
}

// 验证
interface Verifier { run(checks: VerificationCheck[], ws: WorkspaceRef): Promise<VerificationRun> }

// 存储（最小面）
interface Store {
  tx<T>(fn: (t: Tx) => T): T;
  appendEvents(events: NewEvent[]): Promise<void>;
  readSnapshot(goalId: string): Promise<BrainInput>;
}
```

## 附录 B：术语与 PRD 的对应

| 本文 | PRD |
|---|---|
| Brain | HubAgent Core / 决策层 |
| Runtime | Task Runtime + Agent Registry 的执行部分 |
| Agent Team | 本地 Agent Pool + 远程 Agent |
| 契约 | `DelegationContract` |
| 决策点 | §6.10.2 定义的六类事件 |
| 证据 | diff + 命令输出 + transcript 引用 |

## 附录 C：待与 PRD 附录 B 对齐的开放项

| 本文影响 | 依赖 PRD 开放问题 |
|---|---|
| 唤醒队列实现（Q4） | 决策点用进程内还是持久化待办 |
| A2A 传输（Q5） | 是否禁用 push notification |
| 验证命令允许清单（Q2） | 是否引入沙箱 |
| 计划确认交互（Q1） | 是否默认要求用户确认计划 |
| 依赖新增策略（Q7） | Agent 能否自行安装依赖 |
