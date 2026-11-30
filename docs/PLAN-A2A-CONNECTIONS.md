# PLAN-A2A-CONNECTIONS：控制台跨机连接（内网直连）

**状态：** 规划基线 · 2026-11-29
**范围：** 控制台「设置 → 跨机连接」+ 连接管理 API + 入站执行修正。只覆盖同一内网 / VPN 内可直接访问的 HTTPS；不含 Relay、网段发现与多用户鉴权。
**前置：** [PLAN-A2A.md](PLAN-A2A.md)（协议、对账、Peer 身份）、ADR 0026（暴露面与 Peer 身份）、ADR 0027（Brain 回合与派发）、ADR 0031（只承诺能执行的事）、ADR 0032（三栏外壳）、ADR 0033（工作纸表面）
**视觉基线：** [../prototype/a2a-connections.html](../prototype/a2a-connections.html)（静态原型 + `prototype/shots/`；`prototype/` 按 `.gitignore` 不入库，仅作本地参考）
**已确认的四项决策：** 入口放设置；不做网段扫描；首次信任用指纹确认（TOFU）；手机端设置弹框 460 高。

---

## 0. 一句话结论

把「跨机委托」从手写 `config.toml` 变成一个可核对的产品流程：**在设置里看到本机监听状态，添加一台对端，看到它的身份与证书指纹，确认后填令牌；对端可以撤销我；Brain 立刻能委托，结果回到本机由本机验收。** 入站执行必须先修到“真的能成功”，否则连接 UI 只是把失败路径做得更漂亮。

---

## 1. 需求

### 1.1 用户故事

| # | 故事 | 今天怎么做 | 目标 |
|---|---|---|---|
| US-CONN-01 | 我想让这台机器把活派给另一台机器 | 手写 `config.toml` 的 `[[a2a.remotePeers]]`，重启 | 设置里添加、检查、停用、删除，不重启 |
| US-CONN-02 | 我想确认连的是不是那台机器 | 看 IP / 端口，无法核对身份 | 看到对端名称、协议版本、证书指纹，确认后才添加 |
| US-CONN-03 | 我想让另一台机器把活派给我 | 手写 `[[a2a.peers]]` token，重启 | 开启监听、生成授权（只显示一次）、随时撤销 |
| US-CONN-04 | 我想知道我的机器接活时用哪个 Agent、哪个目录 | 由 `ha web` 的启动目录决定，多 Agent 直接失败 | 在「接收设置」里选 Agent、选仓库、写验收命令 |
| US-CONN-05 | 对端崩了 / 超时了，我不想任务永远挂着 | 永久 `WORKING`、永久轮询 | 有明确终态或 `unknown` 交人工，不重发 |
| US-CONN-06 | 我要能一眼看出结果来自哪台机器，并决定接受与否 | 过程流显示内部 `peer-b`；验收只能走 API | 显示对端名；任务详情可接受 / 拒绝 |

### 1.2 范围

- 设置里的连接管理：监听状态、出站对端、入站授权、接收设置。
- 服务端探测（Agent Card + TLS 证书指纹）与连接检查。
- 出站对端从“配置驱动”改为“数据库为准、配置可导入”。
- 入站执行的三个阻塞项：默认验收、按任务 worktree、指定 Agent。
- 重启恢复、远端截止时间。
- 任务页的远程归属与人工接受/拒绝。

### 1.3 非目标（本计划不做）

| 不做 | 原因 / 去向 |
|---|---|
| Relay / NAT 穿透 | PLAN-A2A A4；本期只有内网直连 |
| 网段扫描、mDNS 发现 | 与“不自动探测”冲突；如要做必须显式确认、默认关闭（P3+） |
| 网页上传 mTLS 客户端私钥 | 私钥进浏览器风险高；出站 mTLS 仍走 `config.toml` |
| 邀请码（一键把地址+令牌+指纹打包） | P2；不改变信任模型 |
| 一键生成自签证书 | P2；需要 ADR（依赖或经 AgentHost 调 openssl） |
| 按 peer 的预算 / 速率限制 | P3；本期只有全局入站并发上限 |
| 多用户 / 远程鉴权 | 控制台仍是 localhost 单用户 + Bearer |
| `ha run` 远程委托 | CLI 不接 remote；远程入口只有控制台对话 |

### 1.4 功能需求

| ID | 需求 | 验收 |
|---|---|---|
| FR-CONN-01 | 查看本机监听：开/关/错误、URL、TLS 模式、证书到期、已授权数；可开启/停止 | 无证书时开启给出具体原因与准备证书的入口；成功开启后 `GET /a2a/status` 为 running；停止后端口不再监听 |
| FR-CONN-02 | 添加出站对端：地址 → 探测 → 指纹确认 → 令牌 → 添加 | 自签证书可添加；指纹与探测不一致返回 409；不可达/版本不支持/需要客户端证书各有明确错误 |
| FR-CONN-03 | 对端列表：状态、上次检查、上次成功、最近错误；检查 / 停用 / 删除 | 检查只发生在打开分区与手动动作；停用后 Brain 快照不再包含；删除后解析失败 |
| FR-CONN-04 | 入站授权：生成令牌（只显示一次）、列表、撤销、最近请求时间 | 撤销后对端下一次检查/委托立即 401；任何读接口都不回显明文令牌 |
| FR-CONN-05 | 接收设置：Agent、仓库目录、验收命令 | 多 Agent 机器设置后能接收入站任务；未设置时返回 `NO_AGENT_CONFIGURED` / `WORKSPACE_NOT_CONFIGURED`，不猜 |
| FR-CONN-06 | Brain 实时可见：新增/停用/删除后无需重启 | 添加成功后下一回合的 `delegate.peerId` 可选到；停用后不可选 |
| FR-CONN-07 | 入站执行语义：每任务一个 worktree、默认 diffScope、只交付完整 diff | 两机任务成功；B 任务完成；A 应用 patch 并跑检查；截断的 diff 不当作成功；completed 但没有交付物时默认转人工 |
| FR-CONN-08 | 故障恢复：B 重启把 `WORKING` 收成 `FAILED`；A 侧超时收成 `unknown` 并交人工 | kill B 后 A 在超时内看到终态或 `unknown`；重启后没有永久 `WORKING`；不重发 |
| FR-CONN-09 | 安全：回环、Bearer、令牌加密、日志脱敏、不自动信任 | 安全用例全绿；GET 无令牌；日志无令牌/私钥 |
| FR-CONN-10 | 远程归属与人工验收：过程流/任务详情显示对端名；`waiting_input` 可接受/拒绝 | 显示“Studio Mac”；接受后任务继续，拒绝后失败并交回 Brain |

### 1.5 体验与质量要求

- 沿用 Graphite 令牌、设置弹框 900×380（桌面）、行规格、`Dialog`/`Button`/`Field` 门面；不新增 UI 依赖、不新增导航。
- 设置弹框手机端 460 高（已确认），切换分区不跳高。
- 所有破坏性动作（撤销授权、删除对端）要确认并说明后果。
- 错误必须就地可见，不只靠 toast。
- 320px 无横向溢出；键盘全路径；`prefers-reduced-motion` 不位移。
- 新文案同时进中英字典，并跑 `pnpm fonts:write`。

---

## 2. 本轮 UI 审核结论

### 2.1 已确认的决策

| # | 决策 | 影响 |
|---|---|---|
| 1 | 入口只放「设置 → 跨机连接」 | 不改导航；Agent 页不加第二个入口 |
| 2 | 不做“输入 IP 扫网段”，只做“检查这一台” | 探测是单地址、显式动作；发现能力另行设计 |
| 3 | 首次信任用指纹确认（TOFU），不填 CA 文件 | 勾选“我已核对指纹”才允许添加；服务端仍会重探比对 |
| 4 | 手机端设置弹框 460 高 | 桌面仍 380；需同步 UI-SPEC §12.7 |

### 2.2 审核中发现并已修掉的问题

| 问题 | 处理 |
|---|---|
| 空态出现两个「添加连接」 | 分区头在空态隐藏，只留空态面板里的主按钮 |
| 地址与端口两个输入读起来像两个字段 | 合并为一个 `host:port` 输入，缺省 7789 |
| 380 高在手机上把监听卡片截断 | 手机端 460；桌面不变 |
| 弹框打开时关闭按钮带焦点环 | 弹框自身 `tabindex="-1"` 并聚焦，关闭按钮不再抢焦点 |
| 文案出现 Agent Card / CA / NAT / Relay | 默认文案改为“身份信息 / 本机还不信任 / 跨网络暂不支持”，协议细节只在检查结果里 |
| 状态用彩色胶囊会变成灯泡墙 | 只用一个点 + 一个词（沿用 RegistryView） |

### 2.3 证据

- `observe.mjs tells`：默认、添加弹框、空态 × 1440 / 390 均 `CLEAR`。
- 对比度抽查全部 ≥ 4.5:1：提示文字 5.38、暗色次行 4.92、警告块 16.62、主按钮 17.07、导航 6.17 / 8.47、警告图标 5.38 / 7.84。
- 截图：`prototype/shots/a2a-{light,dark,add,add-dark,empty,mobile,add-mobile}.png`。
- 原型使用与产品同一份字体子集和 `tokens.css` 的色值；没有第二套设计系统。

### 2.4 实现时必须保持

- 列表行：状态点 + 名称 + 11px 次行；无分隔线；hover 抬起；动作靠右。
- 设置分区：18px 图标 + 13px 标题；内容左侧 26px 缩进（手机取消缩进）。
- 空态：虚线面板 + 一句下一步 + 一个主按钮。
- 一个屏面只有一个实心动作；「检查」「撤销」「停止」都是次级。
- 服务端返回的状态词就是界面上的词，不另造。

### 2.5 相对原型新增的三块（同一套视觉）

| 新增 | 位置 | 为什么原型没画 |
|---|---|---|
| 「生成授权」弹框 | 入站分区 | 需要把令牌“只显示一次”的语义画清楚 |
| 「接收设置」弹框 | 监听卡片右侧「设置」 | Agent / 仓库 / 验收命令是入站能跑通的前提 |
| 任务详情的「接受 / 拒绝」 | 任务详情「需要你」节点 | 属于远程结果收口，和连接管理同一批交付 |

---

## 3. 信息架构与交互

### 3.1 入口

- 唯一入口：设置弹框第四个分区「跨机连接」，深链 `/settings/connections`。
- `SettingsSection` 增加 `'connections'`；`SettingsRoute` 的白名单同步。
- 命令面板不加新项；Agent 页不加新链接。

### 3.2 分区结构

```text
跨机连接
├─ 可以委托的机器                         [添加连接]
│  ├─ 行：Studio Mac   可用   地址 · 刚刚检查        [检查] [⋯]
│  ├─ 行：Office iMac  不可达 地址 · 超时 12 分钟前  [检查] [⋯]
│  └─ 说明：只支持同一内网 / VPN 内可直连的地址；跨网络暂不支持
└─ 本机接收委托                           [生成授权]（监听开启时）
   ├─ 监听卡片：已开启 / 未开启 / 错误 + URL + TLS + 已授权数
   │             [设置]（接收设置） [停止/开启]
   └─ 授权行：A 机  令牌 · 创建于 · 最近请求       [撤销]
```

### 3.3 状态

| 对象 | 状态词 | 触发 |
|---|---|---|
| 监听 | 未开启 / 开启中 / 已开启 / 启动失败 | 运行时开关与启动错误 |
| 出站对端 | 未检查 / 可用 / 需要令牌 / 证书未信任 / 版本不支持 / 不可达 / 已停用 | 检查结果 |
| 入站授权 | 已授权 / 已撤销 | 生成与撤销 |
| 入站任务 | 与本地 Task 状态一致 | 执行与恢复 |

颜色只用 `success / accent / danger / ink-3`；不把“已停用”画成错误。

### 3.4 添加连接

1. **地址**：一个输入，`host[:port]`，缺省 7789；只接受 `https://`（回环允许 `http://`）。
2. **检查对端**：服务端探测，返回名称、版本、协议、流式、证书指纹、系统是否信任。
3. **确认信任**：证书不受系统信任时，展示警告与指纹；勾选“我已核对”才可继续。
4. **令牌**：必填（本期不做网页 mTLS）；提示“在对方机器的「本机接收委托 → 生成授权」里生成，只显示一次”。
5. **添加**：服务端重新探测并比对指纹；不一致返回 409，不写入。

失败态：不可达（超时）、端口拒绝、证书变化、协议版本不支持、需要客户端证书、令牌错误（检查阶段）。

### 3.5 生成授权

- 输入对端称呼（默认“A 机”之类，可改）。
- 生成后展示：监听 URL、令牌（只此一次，等宽、可复制）、证书指纹。
- 提示：令牌等同于访问权限，走可信渠道发送；可随时撤销。
- 列表行显示创建时间与最近请求时间；撤销要确认。

### 3.6 接收设置

| 字段 | 规则 |
|---|---|
| Agent | 已接入的 Agent 下拉；未设置时：只有一个则用它，多个则拒绝入站并提示配置 |
| 工作区模式 | `repo`（默认，用下面的仓库目录开 worktree）或 `snapshot`（用对方发来的快照；**不需要仓库目录**，见 ADR 0040） |
| 仓库目录 | `repo` 模式必填、绝对路径、存在、是 git 仓库；用现有系统目录选择框。`snapshot` 模式下不用 |
| 验收命令 | 可选，每行一条；留空只做 `diffScope`；界面直说“最终由对方机器验收” |
| 敏感文件 | `snapshot` 模式新增：是否接受携带 `.env` 等敏感文件（默认拒绝，双侧显式允许）。**网络不额外限制**：agent 用哪个模型由它自己的配置决定，见 ADR 0040 §6 |

保存后对下一次入站任务生效；不重跑正在执行的任务。

> 迁移 `028-inbound-workspace` 已落地**准入闸门**：入站请求按 `workspace_mode` / `secrets_mode` / 体积上限在**选 Agent、建 worktree 之前**判定，不满足直接 `failed`（`WORKSPACE_MODE_REJECTED` / `SECRETS_REJECTED` / `WORKSPACE_TOO_LARGE`），不降级。`snapshot` 模式已可物化发起方发来的工作区并回传过滤后的 diff（P1）；含密钥的工作区需**双侧显式允许**（发起方 `remotePeers[].secrets='allow'` + 本机 `secrets_mode='allow'`），回传内容会脱敏，任务终态销毁快照（P2）。发送前的交互式确认与控制台开关留到 P4。

### 3.7 空态与错误文案

| 场景 | 文案方向 |
|---|---|
| 没有出站对端 | 说明另一台机器要先开启「本机接收委托」，给「添加连接」 |
| 未开启监听 | 说明开启后别人才能委托；给「开启监听」与「如何准备证书」 |
| 证书未配置 | 给可复制的 `mkcert` / `openssl` 命令，不假装可以一键生成 |
| 证书未信任 | 展示指纹与“核对后再继续”，不提供“跳过” |
| 不可达 | 显示地址、耗时、最后一次成功时间；不暗示在线 |

### 3.8 键盘与响应式

- 所有动作可 Tab 到达；探测结果用 `aria-live="polite"`。
- 添加弹框内 `Enter` 提交、`Escape` 关闭；焦点回到触发按钮。
- ≤720px：设置导航变横向；内容取消 26px 缩进；弹框 460 高。
- 320px：地址输入与按钮不横向溢出。

---

## 4. 后端详设

### 4.1 现状与缺口（已核对代码）

| 缺口 | 现状 | 后果 |
|---|---|---|
| 对端只来自配置 | `loadRemotePeers(config)` 在启动时读一次 | 网页无法添加；Brain 看不到新对端 |
| 入站必须恰好一个 Agent | `resolveAgent(db)` 在多个时抛 `NO_AGENT_AVAILABLE` | 多 Agent 机器无法接活 |
| 入站工作区是 daemon 启动目录 | `startHub` 传 `options.worktree ?? process.cwd()` | 远程任务写进 `ha web` 的启动目录 |
| 入站没有默认验收 | `createInboundTaskRunner` 不传 `checks` → `manual_required` | 被映射成 A2A `FAILED`，活干了但对方看到失败 |
| B 重启后 A2A 任务永久 `WORKING` | 没有启动恢复 | A 永久轮询 |
| A 侧没有远端截止时间 | `remote-reconcile` 只有轮询节流 | 永不升级 |
| Card 名字固定 `HubAgent` | `buildAgentCard({ name: 'HubAgent' })` | 列表里每台都叫 HubAgent |
| 远程派单显示内部 id | `委托远程对端 ${peerId}` | 用户看到 `peer-b` |
| 接受/拒绝只有 API | 控制台没有入口 | 远程结果停在 `waiting_input` 无法收口 |

### 4.2 分层与模块

| 文件 | 职责 | 依赖约束 |
|---|---|---|
| `storage/migrations/027-a2a-connections.ts` | 新表与列 | 只被迁移器加载 |
| `storage/write/a2a-remotes.ts` | 对端/授权/接收设置的写入 | 只被 runtime 调用（R5） |
| `storage/queries/a2a-remotes.ts` | 读模型 | http 可用 |
| `shared/secret-box.ts` | 令牌加密（AES-256-GCM + 本地 key） | 叶子层 |
| `adapters/a2a/probe.ts` | 单地址探测：TLS、证书链、Agent Card | 不 import runtime（R4） |
| `adapters/a2a/mtls.ts` | 扩展：只给 `ca` 的 https fetch（固定证书） | 不 import runtime |
| `runtime/a2a-connections.ts` | 连接 CRUD、探测编排、信任判定、配置导入 | 可 import adapters |
| `runtime/a2a-listener.ts` | 监听启停、状态、证书信息 | 可 import `interfaces/a2a` |
| `runtime/a2a-inbound.ts` | 入站执行：Agent、worktree、checks、收尾 | 可 import runtime |
| `runtime/a2a-peers.ts` | 扩展：生成令牌、撤销、`last_seen_at` | 现有 |
| `runtime/remote-endpoints.ts` | 改为“数据库 + 配置种子”的注册表 | 现有 |
| `runtime/remote-reconcile.ts` | 远端截止时间与 `unknown` 收口 | 现有 |
| `interfaces/http/a2a.ts` | 新端点（Bearer） | 只用 queries + runtime（R5） |
| `interfaces/http/server.ts` | 组装 listener/registry/reconcile | 组合根 |
| `interfaces/a2a/server.ts` | Card 名字、启动恢复、入站 runner 依赖 | 现有 |

### 4.3 数据模型（迁移 027）

```sql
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
```

要点：

- `trust_pem` 存**证书链**（探测时从 TLS 连接取），只在 `trust_mode='pinned'` 时使用；`system` 模式为空。
- `token_cipher` 为空表示该对端只走 mTLS（本期不由 UI 创建，但表结构允许）。
- `source='config'` 的行在界面上只读；启动时按配置导入，并删除配置里已不存在的 config 行。
- `workspace_leases.task_id` 用于让 `task clean` 能找到入站任务的 worktree；`onTaskCreated` 后回填。`cleanTaskWorkspace` 除了按 execution 收集租约，还要按 `task_id` 收集一次。

### 4.4 凭据与信任

**令牌加密**（`shared/secret-box.ts`）：

- key 文件 `~/.hubagent/a2a-secret.key`，32 字节随机，`0600`，原子创建；缺失即生成。
- 格式 `v1.<nonce>.<tag>.<ciphertext>`（base64url），`aes-256-gcm`，AAD 用行 id，防止密文被复制到别的行。
- key 丢失 → `A2A_TOKEN_UNREADABLE`，界面提示“重新添加该连接”，不静默降级为明文。
- 读取失败的行在列表里显示错误，不参与 Brain 快照。

**信任模型**：

1. 先以系统信任校验（`rejectUnauthorized: true`）探测；成功 → `trust_mode='system'`，不存 PEM。
2. 失败（自签 / 私有 CA）→ 以 `rejectUnauthorized: false` 重探，取证书链与指纹；`trust_mode='pinned'`，保存链 PEM。
3. 添加时用用户提交的指纹再探一次比对；不一致 409 `A2A_CERT_CHANGED`，防止探测与添加之间换证。
4. 证书轮换（链变了）→ 检查显示“证书已变化”，要求重新确认；不自动接受。
5. 不在探测阶段发送令牌；令牌只在保存后的检查/委托中使用。

### 4.5 出站注册表与 Brain 实时可见

```ts
interface RemotePeerRegistry {
  peers(): RemotePeerSummary[]            // 只含 enabled
  resolvePeer: (id: string) => PeerEndpoint | undefined
  get(id: string): RemotePeerView | undefined
}
```

- 由 `db + config` 构建；每次调用读库（低频），不缓存，保证新增立即可见。
- `createChatService` 的 `remote` 改成注册表；每次 `run` 时取 `peers()`，`runGoalWithBrain` 的快照因此是最新的。
- `resolvePeer` 解密令牌、读取 `trust_pem`，返回 `{ url, token?, ca? }`；已停用/已删除返回 `undefined`。
- `PeerEndpoint` 增加可选 `ca`；`connectRemoteAgent` 在只有 `ca` 时使用只校验服务端的 https fetch（不要求客户端证书）。`tls`（客户端证书）保持原样。
- `runSchedulerTick` 的 `reconcile` 使用同一个 `resolvePeer`。
- 配置导入：启动时 upsert `source='config'` 行、删除已移除的行；与 UI 行 id 冲突时保留 UI 行并在日志里警告。

### 4.6 探测与检查

**探测**（`adapters/a2a/probe.ts`，不执行任何任务）：

| 步骤 | 规则 |
|---|---|
| 规范化 | `host[:port]`；缺省 7789；拒绝用户名密码、query、hash；只允许 http(s) |
| 明文限制 | 仅回环允许 `http://`；其余必须 `https://` |
| 第一次 | `rejectUnauthorized: true`，超时 5s，跟随重定向 0 次 |
| 第二次 | 证书错误时 `rejectUnauthorized: false`，取证书链与 `fingerprint256`，标记系统不信任 |
| 卡片 | `GET /.well-known/agent-card.json`，响应上限 64 KB；必须声明 A2A 1.0 + JSONRPC |
| 输出 | `{ reachable, tls:{systemTrusted, fingerprint, subject, issuer, validTo, chainPem}, card?, error? }` |
| 安全 | 不带令牌；不跟随跨主机重定向；不记录响应正文 |

**检查**（已保存的对端）：

- 用注册表解密的令牌 + `ca` 建 `connectRemoteAgent`。
- 用一个随机 taskId 调 `get`：`TaskNotFound` → 令牌通过；401/403 → `A2A_AUTH_FAILED`；TLS 错 → `A2A_TLS_UNTRUSTED`；超时 → `A2A_UNREACHABLE`。
- 结果写 `last_checked_at / last_ok_at / last_error`；界面只在打开分区与手动点击时触发。

### 4.7 监听面生命周期

- `A2aListenerController` 持有 `A2aServerHandle`，提供 `status() / start() / stop()`。
- 启动时读 `a2a_listener_settings.enabled`（无行则用 `config.a2a.enabled`）。
- `start()`：校验 host / TLS / 证书可读；非回环无 TLS 拒绝；失败返回具体错误码，不写 enabled。
- `stop()`：关闭监听并写 enabled=0。
- 状态里给出证书主题、到期时间、指纹（`X509Certificate`），供界面显示。
- 启动失败仍按 ADR 0026 fail-closed：daemon 不静默降级（风险见 §8）。

### 4.8 入站执行（让“连上”真的能成功）

`runtime/a2a-inbound.ts` 替换现有 `createInboundTaskRunner` 的内部实现：

1. 读 `a2a_inbound_settings`。
2. Agent：`agent_name` 有值则 `resolveAgent(db, name)`；为空且只有一个 Agent 用它；多个则失败 `NO_AGENT_CONFIGURED`。
3. 仓库：`repo_root` 必填、绝对、存在且含 `.git`；否则 `WORKSPACE_NOT_CONFIGURED`。
4. `createWorktreeSession({ db, provider, repoRoot, agentId })`：每个入站任务一个 worktree + 租约；`onTaskCreated` 回填 `workspace_leases.task_id`。
5. `runGoalWithBrain({ worktree: session.worktreePath, checks: [{diffScope,['.']}, ...settings.checks], ... })`。
6. 结果映射：
   - `pass` → `completed`，交付完整 diff；
   - `fail` → `failed`，带原因；
   - `manual_required` / `waiting_approval` / `sandbox_denied` → `failed`（入站固定带 diffScope，不应出现；出现了也不假装成功）；
   - 启动错误 → `failed`，错误码进 A2A 任务消息。
7. 收尾：成功走 `finalizeWorktreeSession`（branch-only，释放租约）；失败走 `abortWorktreeSession`；worktree 保留供审计，`task clean`（按 `task_id`）/ `gc` 清理。
8. 取消：`cancel(taskId)` 取消本地 Task 并释放租约。
9. 并发：全局上限 `config.a2a.maxInboundConcurrency`（默认 2），超限直接失败 `A2A_BUSY`，不排队。
10. 交付物：只发完整 diff；`diffTruncated` 不发，让对方走人工验收。A 侧收到 `completed` 但没有 patch 时同样转人工，**不在未改动的 worktree 上跑检查判成功**。

> 信任边界：**B 只保证“执行完成 + 交付物完整”，验收在 A。** 因此 B 的默认 diffScope 通过不等于任务成功；A 应用 patch 后必须自己跑检查。

### 4.9 远端超时与恢复

- `remote_task_refs.deadline_at` 在提交时写入：`now + config.a2a.remoteTaskTimeoutMs`（默认 2h）。
- `reconcileRemoteTasks` 先看截止：超时 → 关单 `unknown`，产出 `remote_timeout` 决策点，`settleRemoteExecution` 交人工；不重发。
- B 启动时 `failInterruptedA2aTasks(db)`：把 `submitted / working` 的 `a2a_tasks` 置为 `failed`，消息“接收方重启，任务中断”，同时更新 `task_json`；`input_required` 保留。
- 旧行 `deadline_at` 为 NULL 时按 `created_at + 默认值` 计算。

### 4.10 HTTP API

全部挂在现有 `/api/v1/*` Bearer 中间件下，仅回环。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/a2a/status` | 监听状态、URL、TLS、证书到期、已授权数、最近错误 |
| POST | `/a2a/listener/start` | 启动监听（成功才持久化 enabled=1） |
| POST | `/a2a/listener/stop` | 停止监听（持久化 enabled=0） |
| GET | `/a2a/remotes` | 出站列表（不含令牌） |
| POST | `/a2a/remotes/probe` | `{ address }` → 探测结果（不落库） |
| POST | `/a2a/remotes` | `{ displayName, address, token, fingerprint }` → 重探、加密、保存 |
| PATCH | `/a2a/remotes/:id` | 改名 / 启停 |
| DELETE | `/a2a/remotes/:id` | 删除 |
| POST | `/a2a/remotes/:id/check` | 检查可达与鉴权 |
| GET | `/a2a/peers` | 入站授权列表（`lastSeenAt`） |
| POST | `/a2a/peers` | `{ displayName }` → `{ peer, token }`（令牌只此一次） |
| DELETE | `/a2a/peers/:id` | 撤销 |
| GET | `/a2a/inbound-settings` | Agent / 仓库 / 验收命令 |
| PUT | `/a2a/inbound-settings` | 保存并校验 |

响应约定：`{ ok, ... }`；探测失败仍 200 + `ok:false` + `error.code`（便于界面就地展示）；写入失败用 4xx/409。

### 4.11 错误码

| code | 场景 |
|---|---|
| `A2A_TLS_REQUIRED` | 非回环地址用了 http |
| `A2A_TLS_UNTRUSTED` | 证书不受信且未确认指纹 |
| `A2A_CERT_CHANGED` | 添加/检查时指纹与已保存不一致 |
| `A2A_UNREACHABLE` | 超时 / 连接拒绝 / DNS |
| `A2A_VERSION_UNSUPPORTED` | 卡片未声明 A2A 1.0 + JSONRPC |
| `A2A_AUTH_FAILED` | 令牌被拒（401/403） |
| `A2A_NEEDS_CLIENT_CERT` | 对端要求 mTLS，本机未配客户端证书 |
| `A2A_TOKEN_UNREADABLE` | 本地 key 丢失/密文损坏 |
| `A2A_BUSY` | 入站并发已满 |
| `NO_AGENT_CONFIGURED` | 接收方多 Agent 且未指定 |
| `WORKSPACE_NOT_CONFIGURED` | 接收仓库未设置/不是 git 仓库 |
| `A2A_LISTENER_FAILED` | 监听启动失败（证书/端口/配置） |

新错误码加进 `shared/errors.ts` 的 `ErrorCode`；CLI 退出码语义不变。

### 4.12 安全与审计

- 令牌：只在创建响应出现一次；GET 永不返回；日志与错误消息脱敏。
- 传输：监听面独立 TLS；非回环必须 TLS；mTLS 模式只认证书、不接受 token 降级（现状保留）。
- 探测：SSRF 面收敛到 http(s)、单地址、显式用户动作、不跟随重定向、响应 64 KB 上限。
- 信任：不自动接受任何证书；指纹确认是必填动作。
- 审计：结构化日志记录 `a2a.peer.added/removed`、`a2a.listener.started/stopped`、`a2a.auth.failed`、`a2a.inbound.failed`；P1 不建完整审计表。
- 回环：新端点与现有 API 同一鉴权；A2A 监听面不复用本机 token。

### 4.13 配置与迁移

```toml
[a2a]
enabled = false                 # 无 a2a_listener_settings 行时的初始值
displayName = "studio-mac"      # 新增；缺省 os.hostname()
remoteTaskTimeoutMs = 7200000   # 新增；默认 2h
maxInboundConcurrency = 2       # 新增；默认 2
```

- `[[a2a.remotePeers]]` 仍支持：启动时导入为 `source='config'`，之后以数据库为准；配置删除后启动时同步删除。
- `[[a2a.peers]]` 仍支持：`ensurePeer` 幂等；界面生成的授权与配置授权并列，撤销都立即生效。
- 迁移 027 是加法；回滚只需停止使用新表，旧代码忽略它们。

### 4.14 可观测性

- `ha doctor` 增加 A2A 一节（非阻塞）：监听配置/运行状态、证书到期、出站对端数、最近错误、接收设置是否齐全。
- 任务详情：远程执行显示对端名、远端 taskId、截止时间、最近错误。
- 入站任务在 B 的任务页正常可见，带来源 `a2a:<peer>`。

---

## 5. 前端详设

### 5.1 文件与路由

```text
packages/web/src/
  app/settings.ts                       + 'connections'
  routes/SettingsRoute.tsx              白名单 + 'connections'
  features/settings/SettingsDialog.tsx  分区表 + 渲染
  features/connections/
    ConnectionsView.tsx                 分区主体：加载/刷新/错误
    ListenerCard.tsx                    监听状态与开关
    RemotePeerRow.tsx                   出站行
    AddConnectionDialog.tsx             地址 → 探测 → 指纹 → 令牌
    GrantDialog.tsx                     生成授权（令牌只显示一次）
    ReceiveSettingsDialog.tsx           Agent / 仓库 / 验收命令
  shared/api.ts                         类型 + 方法
  shared/i18n.ts                        zh/en
```

### 5.2 组件与数据流

- `ConnectionsView` 在挂载时并行拉 `status / remotes / peers / inbound-settings`；本地信号，不写全局 store。
- 每次写操作（启动、停止、添加、删除、撤销、保存设置）后重新拉取相关列表，不用乐观更新。
- 探测结果是临时状态：`probe` 信号保存地址与结果；添加成功即清空并关闭弹框。
- 失败就地显示：探测错误在弹框内；列表错误在分区顶部；启动失败在监听卡片内。
- 破坏性动作（撤销授权、删除对端）用 `Dialog` 二次确认，写清“对方将立即无法…”。

### 5.3 API client

在 `shared/api.ts` 增加：

```ts
type A2aStatus, A2aRemote, A2aPeer, A2aInboundSettings, A2aProbeResult
a2a: {
  status(), startListener(), stopListener(),
  remotes(), probe(address), addRemote(input), patchRemote(id, patch),
  removeRemote(id), checkRemote(id),
  peers(), createPeer(displayName), revokePeer(id),
  inboundSettings(), saveInboundSettings(input)
}
```

类型与后端 DTO 一一对应；不把令牌放进列表类型。

### 5.4 复用

- `Dialog`（原生 dialog）、`Button`、`Field`、`TextInput`、`SelectInput`、`IconButton`、`Toaster`。
- 行规格直接照 `RegistryView` 的常量（`row / rowMain / rowSub / dot / rowActions`）。
- 图标只用现有集合：`globe / shield / plug / key / copy / refresh / plus / alert / x`。
- 多行验收命令：新增 `components/ui/Textarea.tsx`，沿用 `fieldControl` 的边框/焦点令牌（不引入依赖）。

### 5.5 文案与字体

- 新 key 同时进 zh / en；`settingsConnections`、`a2aAdd`、`a2aProbe`、`a2aFingerprint`、`a2aTrustConfirm`、`a2aToken`、`a2aRevoke`、`a2aReceiveSettings` 等。
- 默认文案不出现 A2A / peer / mTLS / CA / NAT / Relay；协议细节只在探测结果里。
- 新增中文字符后跑 `pnpm fonts:write`，并确认 `i18n.test.ts` 通过。

### 5.6 可访问性与响应式

- 探测结果 `aria-live="polite"`；错误 `role="alert"`。
- 弹框焦点：打开聚焦面板，关闭回到触发按钮；`Escape` 关闭。
- 手机端设置弹框 460；导航横排可滚动；内容取消 26px 缩进。
- 320px 无横向溢出；表格行在窄屏换行时动作不压住名称。
- `prefers-reduced-motion` 下只保留透明度。

### 5.7 视觉回归

- 新增 3 个状态截图：默认列表、添加弹框（未信任证书）、空态；1440 / 768 / 390 × 明暗。
- `pnpm test:visual` 的 destinations 增加 settings-connections（像素）与 add 弹框（像素）。
- `observe.mjs tells` 对三个状态各跑一次；`pnpm contrast` 不新增失败。

---

## 6. 测试与验收

### 6.1 单元

| 用例 | 覆盖 |
|---|---|
| `secret-box.test.ts` | 加解密、AAD 防搬运、篡改失败、key 缺失 |
| `a2a-probe.test.ts` | 地址规范化、超时、自签、证书链、版本不支持、重定向不跟随 |
| `a2a-remotes.test.ts` | CRUD、配置导入/清理、停用后解析失败、令牌不回显 |
| `a2a-peers.test.ts` | 令牌生成长度/熵、只存 hash、撤销、`last_seen_at` |
| `a2a-inbound.test.ts` | 多 Agent 拒绝、单 Agent 回退、非 git 仓库拒绝、worktree 创建、diffScope 默认 |
| `a2a-recovery.test.ts` | `working → failed`、`input_required` 保留 |
| `remote-timeout.test.ts` | 截止时间关机、决策点、不重发 |
| `a2a-attribution.test.ts` | 进度文案用对端显示名 |

### 6.2 集成（真实 HTTP）

- 两个独立 runtime（各自 SQLite + 真实 `startA2aServer` + 自签 TLS + Peer token）：
  添加对端（API）→ 检查 → 委托 → 对账 → 应用 patch → 本地验收 → 完成。
- 错误路径：错令牌、撤销后重试、证书换掉、版本头缺失、对端重启。
- 并发：两个入站任务各得一个 worktree，互不覆盖。
- 恢复：B 在任务中 kill，重启后 A2A 任务为 `failed`；A 在超时后收 `unknown`。

### 6.3 E2E

- 设置 → 跨机连接：导航、列表、添加弹框、探测失败、指纹确认、令牌缺失禁用。
- 空态：两个方向各一个下一步；只有一个主按钮。
- 撤销确认、删除确认、停止监听。
- 手机 390：460 高、横排导航、无溢出。
- 键盘：Tab 顺序、Escape、焦点归还。

### 6.4 安全

- `GET /a2a/remotes`、`GET /a2a/peers`、日志、错误响应都不含令牌。
- 非回环 + 无 TLS 的监听启动被拒。
- 探测拒绝 `file://`、带凭据 URL、跨主机重定向。
- 撤销立即 401；停用后不在 Brain 快照。
- `a2a-secret.key` 权限 0600。

### 6.5 双机手动验收

1. B：配置 TLS 证书 → `ha web` → 设置 → 跨机连接 → 开启监听 → 接收设置（Agent / 仓库 / 验收命令）→ 生成授权，复制令牌。
2. A：`ha web` → 设置 → 添加连接 → 地址 → 检查 → 核对指纹 → 填令牌 → 添加。
3. A 对话：让 Brain 把子任务委托给 B；过程流显示对端名；B 任务页出现远程任务。
4. A 应用 patch 并跑本地检查；证据在任务详情可见。
5. B 撤销授权 → A 检查显示需要令牌；再次委托失败。
6. 任务执行中 kill B → A 在超时内看到失败/未知；重启 B 没有永久 `WORKING`。

### 6.6 完成判据

- `pnpm typecheck && pnpm lint && pnpm test:unit && pnpm test:e2e && pnpm arch && pnpm contrast` 全绿。
- 两机手动脚本 6 步全部通过。
- `observe.mjs tells` 三个状态 CLEAR；axe 0 critical/serious。
- 文档与 ADR 同 PR 更新。

---

## 7. 分阶段实施

| 阶段 | 内容 | 估时 | 门禁 |
|---|---|---|---|
| **P0 入站正确性** | 默认 diffScope；Agent 选择；仓库 + 每任务 worktree；`task_id` 回填；B 启动恢复；A 截止时间；Card 名字；远程归属文案 | 4–5d | 两机无 UI 也能成功；kill/重启不挂 |
| **P1 连接管理后端** | 迁移 027；secret-box；remotes/peers CRUD；探测/检查；监听启停；配置导入/清理；HTTP API；doctor | 4–5d | API 全绿；无令牌泄漏；撤销即时 |
| **P2 控制台 UI** | 设置分区；监听卡片；两个列表；添加弹框；生成授权；接收设置；i18n；e2e/视觉 | 4–5d | 原型对齐；320/390 无溢出；tells/axe |
| **P3 收口** | 任务详情接受/拒绝；远程归属映射；邀请码；证书一键生成（需 ADR）；`gc` 清理 worktree | 3–4d | 远程结果可收口；邀请码 3 步连通 |

合计 **15–19 人日**（不含 Relay）。顺序不能颠倒：P0 不完成，P2 只是把失败路径做得更好看。

---

## 8. 风险与回滚

| 风险 | 触发 | 应对 |
|---|---|---|
| 自签证书轮换导致连接全断 | 对端换证 | 检查显示“证书已变化”，要求重新确认；提供重新信任入口；不自动接受 |
| 本地 key 丢失 | 换 `HUBAGENT_HOME` / 误删 | 明确错误 + “重新添加”；不回落明文 |
| 配置与数据库双源冲突 | 同一 id 两处都有 | config 只导入缺失行；冲突保留 UI 行并告警；界面标注“来自配置” |
| 入站 worktree 占满磁盘 | 大量远程任务 | 每任务一个 worktree + `gc` 清理；租约过期扫描 |
| 监听证书过期导致 daemon 起不来 | 长期未换证 | doctor 提前告警；是否改为“本地控制台可起、A2A 不启”需独立 ADR（本期保持 fail-closed） |
| 探测被当成端口扫描 | 用户误用 | 只允许单地址、显式动作；不做网段循环；超时与并发限制 |
| 入站并发打满 | 多台同时委托 | 全局上限 2，超限 `A2A_BUSY`；不静默排队 |
| `a2a_tasks` 恢复写坏 | 并发重启 | 一个事务内更新 `state` 与 `task_json`；单元覆盖 |

回滚：迁移 027 为加法；停用新端点与 UI 即可回到现状。config 导入逻辑可独立关闭。

---

## 9. 文档与 ADR

| 文档 | 变更 |
|---|---|
| `docs/PRD.md` | 新增 FR-CONN 或并入 FR-A2A；§9.2 能力清单加“跨机连接”；§7.6/§7.7 补入站 worktree 与验收边界 |
| `docs/ARCHITECTURE.md` | 连接管理分层、数据模型、监听生命周期、入站 worktree |
| `docs/PLAN.md` | 指向本文件；标注 P0 是 A2A 可用性的前置 |
| `docs/PLAN-A2A.md` | §9 待办表更新；P1“Web 接受/拒绝”落到本文件 P3 |
| `docs/README.md` | 索引登记本文件 |
| `docs/UI-SPEC.md` | §12.7 手机端 460；新增跨机连接分区与添加弹框规格 |
| `README.md` | 用户视角的跨机连接步骤与限制（内网/HTTPS/证书） |
| **ADR 0034** | 跨机连接：数据库为准、TOFU 指纹、令牌加密、配置导入 |
| **ADR 0035** | 入站委托语义：每任务 worktree、接收方只保证执行与交付、验收在委托方 |

---

## 10. 剩余待确认

1. **令牌有效期**：本期不自动过期，只支持撤销；过期/轮换放 P3。
2. **出站 mTLS**：本期只支持令牌；网页上传私钥不做。
3. **监听证书过期**：保持 daemon fail-closed（与 ADR 0026 一致），还是改为“本地可用、A2A 不启”？需要单独 ADR。
4. **邀请码**：P2 是否要在本期一起做（不改变信任模型，只是便携载体）。
5. **每 peer 限额**：P3 前只有全局并发上限；是否需要按 peer 的任务数/速率限制，等真实使用后决定。

---

## 11. 落地记录（2026-11-29）

### 11.1 已实现

| 阶段 | 内容 | 落点 |
|---|---|---|
| P0 | 接收设置（Agent/仓库/命令）、每任务 worktree、默认 `diffScope`、`task_id` 回填、B 启动恢复、A 截止时间、卡片机器名、远程文案用显示名 | `runtime/a2a-runner.ts`、`a2a-recovery.ts`、`workspace/{lease,session}.ts`、`remote-task.ts`、`remote-dispatch.ts`、`remote-reconcile.ts`、`brain-run.ts`、`interfaces/a2a/server.ts` |
| P1 | 迁移 027、`secret-box`、探测/固定证书、连接 CRUD/检查、监听启停、DB 注册表、令牌生成与撤销、HTTP API | `storage/migrations/027-*`、`shared/secret-box.ts`、`adapters/a2a/{probe,mtls,client}.ts`、`runtime/{a2a-connections,a2a-listener,a2a-peers}.ts`、`interfaces/http/a2a.ts`、`interfaces/http/server.ts` |
| P2 | 设置第四分区、监听卡片、两个列表、添加/生成授权/接收设置弹框、i18n、手机 460、导航滚入视野 | `packages/web/src/features/connections/*`、`app/settings.ts`、`routes/SettingsRoute.tsx`、`features/settings/SettingsDialog.tsx`、`shared/{api,i18n}.ts`、`components/ui/Textarea.tsx` |

### 11.2 与计划的差异（需要知道的）

1. **设置弹框高度**：桌面「跨机连接」为 **560**，不是 380。该分区天然是两个列表，380 会把最后一行切在中间；其余分区仍是 380，移动端仍 460。已同步 `docs/UI-SPEC.md` §12.7。
2. **config 对端不导入数据库**：`createRemoteRegistry` 在**读侧**把 `configEntries` 合并进来（数据库优先），而不是写 `source='config'` 行。原因：config 的 `remotePeers` 可以带客户端证书，DB 表达不了私钥，导入会造成 mTLS 静默降级。`a2a_remotes.source` 列保留，当前值为 `'ui'`。
3. **对账常开**：注册表改读库后，`reconcileRemoteTasks` 每轮都运行（无对端时是空集），不再依赖“启动时配了 remotePeers”。
4. **固定证书的取信方式**：`ca=chainPem` + `checkServerIdentity` 比对指纹，**在握手阶段**拒绝换证；而不是 `rejectUnauthorized:false`。

### 11.3 未做（P3）

- 任务详情的「接受 / 拒绝」按钮（API 已存在，控制台入口未加）。
- 远程执行归属 `remote:<peerId>` → 显示名 的界面映射。
- 邀请码、一键自签证书（需新 ADR）、worktree `gc`。

### 11.4 验证

- `pnpm typecheck` / `lint` / `arch` / `contrast` 全绿；`test:unit` 652 通过（新增 `secret-box`、`a2a-probe`、`a2a-remotes`、`a2a-inbound`、`a2a-recovery`、`remote-timeout`）。
- 新增 e2e `tests/e2e/connections.spec.ts`（4 条：列表/接收状态、探测失败、指纹确认门禁、撤销与移除二次确认）通过。
- 视觉目的地新增 `settings-connections`：1440/768/390 × 明暗，axe 0 critical/serious。
- 真实 daemon 冒烟：`/api/v1/a2a/{status,remotes,peers,inbound-settings,remotes/probe}` 返回符合约定；`observe.mjs tells` 在 1440/390 均 `CLEAR`。
