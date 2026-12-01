# ADR 0042：调度台改用 2D 传送带，删除 3D Agent Office

- **状态：** 已接受（Accepted）
- **日期：** 2026-12-02
- **取代：** ADR 0020（3D-only 的 Agent 舞台）
- **相关：** `docs/UI-SPEC.md` §11、`docs/design/agents-stage.md`、`docs/design/agents-stage-v10.html`、ADR 0030 / 0033

---

## 1. 背景

ADR 0020 把 `/agents` 做成了 3D Dispatch Floor：`three` + WebGL2 硬门槛、8 工位 + 6 等候位、
约 3650 行代码与 520 kB 懒加载 chunk。落地后复盘发现三件事：

1. **它表达的信息别处已经有。** 真正传出的只有「谁在、谁在忙、谁需要你」；
   这三件事在会话行、侧栏 Agent 列表、输入框上方的任务条里更准、更快、更省地方。
2. **它显示的是错误的信息。** presence 读模型为了喂 3D 契约，
   把 `taskTitle` 写成 `''`、`subtaskId` 塞成 `thread_id`、`pendingApprovals` 恒为 `[]`；
   审批端点早已删除，抽屉里的按钮点了就是 404。3D 的代价不只是体积，还有一条长期造假的读链路。
3. **持续成本高。** 每次数据模型改动都要同步场景；`three` 只能出现在 `office/scene/**` 的边界测试要一直维护。

同时 v10 设计稿（`docs/design/agents-stage.md`）给出了一条纯 2D 的表达：
**一条会走的传送带 = 时间轴**，货位由 run 的 `started_at` 决定，叠高表达同一时间格的密度，
吊索表达「这个 Agent 此刻在提这一件」。信息量与 3D 相同，成本低一个数量级。

## 2. 决策

### 2.1 `/agents` 只保留 2D 传送带

- 删除 `features/agents/office/**`（场景、HUD、presence 映射、布局、测试）。
- 新增 `features/agents/stage/**`：几何纯函数 + 轮询 store + DOM 控制器 + 一层 Solid 骨架。
- 不引入任何 3D / 画布依赖；传送带是 DOM + CSS。

### 2.2 数据接口换成只读的 `GET /api/v1/agents/activity`

- 一次返回 `{ asOf, agents, runs }`：注册的 Agent + 最近两小时与**仍在跑**的 run。
- run 只给库里真有的字段：`id / agentId / agentName / threadId / threadTitle / status / label / startedAt / endedAt`。
- 标题取 `runs.label`（派活首行）→ 会话标题 → 短 id；不再伪造空标题、假审批、假子任务。
- 删除 `storage/queries/agent-presence.ts` 与 `GET /api/v1/agents/presence`：它唯一消费者是 3D 舞台，且数据不诚实。
- 读模型只读（`storage/queries`，R5），不写 `agents.status`。

### 2.3 移除 `three`

- `packages/web/package.json` 去掉 `three` / `@types/three`；UI 依赖白名单回到
  `tailwindcss` / `@ui-sdk/core` / `@ui-sdk/solid` / `@lucide/solid`。
- 删除 `preview/agent-office-3d.html` 与 `preview/vendor/three.module.js`；
  视觉基线换成 `docs/design/agents-stage-v10.html`。

### 2.4 数据诚实（比 ADR 0020 更严）

- 位置只由 `started_at` 决定；不做随机走动、不造假进度、不按演示速度「快进」。
- 「现在」是真实时钟；窗口默认 40 分钟，若有更早开始且未结束的 run，按 10 分钟档拉长到最多 120 分钟，
  避免长任务从看板上消失——这是唯一的位置折衷，且货箱副行照实显示已耗时。
- 空窗口显示一句说明；接口失败时**不冒充「没有 Agent」**：Agent 一排退回 `GET /api/v1/agents`，
  并明确提示活动数据不可用 + 重试。

## 3. 后果

**正面**

- 少约 3650 行与 520 kB chunk；不再需要 WebGL2 预检、context lost、unsupported 阻断卡。
- `/agents` 在任意设备、任意主题下可直接打开；信息与真相同源。
- 一个只读接口同时服务 Agent 名册与 run 时间轴，e2e 只需 mock 一处。

**代价 / 风险**

- 表达力从「空间感」退到「时间轴上的一摞行李」；需要向老板/客户演示时，
  用设计稿截图或录屏，而不是产品页（这是产品判断，不是工程判断）。
- 传送带每 100ms 只改 `style.left/top`（10fps 足够：真实时间推进约 0.4px/s），
  但长时间开页仍有常驻 rAF；页面隐藏时浏览器自动停帧。
- 手机竖屏未适配（v10 已知问题），需要另起构图。

## 4. 被否掉的选项

| 选项 | 否决理由 |
|---|---|
| 保留 3D，只把数据修对 | 仍需长期同步场景 + 维护 three 边界；信息量没有增加，成本继续存在 |
| 打 tag / 挪分支后删除 | 等价于删除，但会让人误以为还要维护；需要时从 git 历史取 |
| 用 WebGL 做 2D 传送带 | 为了动效引入 GPU 依赖，收益与 WebGL2 门槛不成比例 |
| 只留表格/看板 | 退回「注册了哪些 Agent」，丢掉「此刻谁在干什么」的时间轴 |

## 5. 验收（摘要）

- `pnpm typecheck` / `lint` / `test:unit` / `build:web` 全绿；产物里没有 `three` chunk。
- e2e：调度台在中间栏、接入在设置；运行中的任务标题出现在带上；零 Agent 时给的是去接入的入口。
- 每个可见货位 / 状态 / 时长都能追到 `GET /api/v1/agents/activity`；接口失败时页面明说不可用。

## 6. 复审触发条件

- 需要把 `/agents` 当作对外演示物料，且 2D 构图被明确判定「不够」时；
- 或者产品决定新增「空间/工位」语义（例如并行容量可视化），2D 时间轴无法承载时。
