# PLAN-CHAT-ORCHESTRATION-UX：多 Agent 调度的对话呈现

> 状态：**P0 / P1 已实施**（2026-11-30），P2–P4 未开始
> 关联：PRD §6.2 / §6.5、ADR 0036（Brain 决定并行）、ADR 0032（三栏外壳）、ADR 0033（工作纸表面语言）、ADR 0040（跨机工作区）、PLAN-CONSOLE-INTERACTION §3.6（过程流 v8 终稿）、PLAN-CHAT-TURNS
>
> 本文只回答一件事：**并行、多 Agent、跨机执行，在对话里怎么呈现**。
> 视觉语言（Graphite / 720px 量度 / 无 spinner / 动效只动三处）沿用 ADR 0030、ADR 0033 与 §3.8，不在本文重新讨论。

---

### 落地状态（2026-11-30）

| 阶段 | 状态 | 说明 |
|---|---|---|
| **P0** | ✅ 已落地 | 数据层 + 派生层。零视觉变化 |
| **P1** | ✅ 已落地 | 中栏 lane 视图、身份位官方图形、在跑不渲染 dock、已清掉 `RunDock` 死分支 |
| **P2–P4** | ⬜ 未开始 | — |

**当前代码与本文的差距（照实记录）：**

- 界面上已经按 lane 渲染；`dockAgents` 的 `split('：')` 已删除（`dockAgents` / `dockPlan` 整个派生一并移除）。
- `AgentAvatar` 已接官方图形；但**没走 `--brand-*` CSS 变量**——§4.6 把 `tokens.css` 列为不动，所以品牌色直接写在 `agent-glyphs.ts`，黑白标用 `currentColor`。
- **脉冲环没做**：运行时只有「底亮一档 + 一圈描边」，静止帧可分辨，但少了动效。已归入 P4。
- lane 展开区的缩进用 `pl-[26px]`（与过程流一致），**没画样稿那根竖线**——竖线需要 17px 偏移，不在间距白名单（`spacing-scale.test.ts`）里，不值得为它拓宽刻度。
- §4.4「计划行」只做了数据：有 lane 时隐藏「计划 N 个步骤：a / b / c」的散文行（lane 就是清单），但没有可展开的勾选清单。

---

## 0. 一句话

现在对话页把多 Agent 编排渲染成**一条线性日志**：并行看不见、谁在跑要靠读中文句子、执行过程与输入框上方 dock 各算一遍。
本计划把「运行」变成一等对象：**按子任务分 lane、按状态收敛、按产物归属**，并让 UI 不再从散文里解析结构。

**已定（2026-11-30，用户拍板）：**

1. **在跑时不显示 dock**。dock 只在「轮到你」时出现（决策体）；在跑时 lane 就在正文里，停止入口在输入框右侧。
2. **P0 加 `subtaskId`**。这是并行分 lane 的唯一稳定依据，不再靠 `agentName` + 相邻顺序配对。

---

## 1. 现状证据（代码事实，不是观感）

> **这份表记录的是 P0 之前的状态（基线）。** 第 5 条已经不成立：`RunProgressStep` 现在带
> `subtaskId / executionId / peer / verdict / plan`。其余几条（并行不可见、dock 解析散文）仍然成立，
> 因为它们属于 P1。

| # | 现象 | 证据 | 后果 |
|---|---|---|---|
| 1 | **并行不可见** | `ChatView.tsx:912-941` 把消息切回合后，`steps` 平铺；`ChatView.tsx:1595-1611` 顺序渲染 | 3 个 Agent 同时跑，读起来是「派给 A」「派给 B」「A 的工具」「B 的工具」交错，看不出是两条并行轨道 |
| 2 | **过程行没有身份位** | `ChatView.tsx:1686-1793` 只画 `stageIcon(stage)`；`2060-2083` 是图标映射 | 即使消息带 `agentName`（`chat-service.ts:857-865` 确实写了），过程里也分不出谁是谁；v8 §3.6.5 第 2/5 条要求徽标，未落地。样稿已改用官方图形（Claude / DeepSeek / OpenAI / Qwen / CodeBuddy / Qoder / OpenCode），见 `docs/design/comps/orchestration.html` |
| 3 | **同一个消息有两种渲染器** | `MessageRow`（`1864-2058`）会拆 `**标题**\n\n正文` 并加徽标；`TurnStep` 末尾（`1857-1861`）直接 `RichText` | 多子任务回合里，Agent 产出是 `steps` 而不是 `final`，于是**在展开的过程里丢掉归属**；同一段内容在别处又有归属 |
| 4 | **结构靠解析中文散文** | `dockAgents`：`step.content.split('：').at(-1)`（`ChatView.tsx:1043`） | 文案改一个字，dock 静默降级；跨机行 `委托远程对端 …` 没有 `agent` 字段，直接掉出 dock |
| 5 | **结构化字段在边界被丢掉** | `RunProgressStep` 只有 `{stage, text, agent?}`（`brain-run.ts:65-69`）；派单处 `subtask.id`、完成处 `verdict` 都在作用域内（`628-632`、`725-734`），但 `chat-service.ts:1049-1058` 只落 text/stage/agent | UI 无法按子任务分组、无法深链、无法算 per-lane 状态 |
| 6 | **派单与完成是两行** | `brain-run.ts` 分别报 `dispatching` 与 `completed/failed` | 一个子任务至少 2 行；代码注释已经记录过真实回合有 154 / 58 步（`ChatView.tsx:909-911`），近一半是「同一子任务的第二行」 |
| 7 | **dock 与正文两套算法** | `dockPlan` 依赖右栏 `taskDetail()?.subtasks`（`1069-1079`）；正文用过程流 | 同一件事两个数据源；右栏没拉过任务时，dock 的计划区是空的 |
| 8 | **产物只到回合级** | `changedFiles` 是回合级 chips（`772-780`） | 三个 Agent 各改了什么，只能逐个打开看；而 `Execution` 本来就带 `subtaskId` / `agentId` / `evidence.changedFiles`（`entities.ts:149-159`），信息是够的 |
| 9 | **状态词表重叠且缺一档** | `dockPhase`（`1021-1030`）合并 approvals 与 `thread.status` 字符串；没有 per-lane 状态，也没有「N 分钟无输出」 | 「在跑」和「卡住」看起来一样；只能整条线程停（`stopRun`，`458-468`） |

**一句话归因**：不是配色或间距的问题，是**数据模型到界面之间少了一层「运行视图」**。现在界面是从「消息流」直接推出来的，所以并行只能退化成顺序。

---

## 2. 参考产品：借什么、不借什么

### 2.1 T3 Code（`pingdotgg/t3code`，MIT）

事实（来自其公开站点，不是推测）：一个界面编排 Claude Code / Codex / OpenCode / Cursor / Grok 等多个 harness；**每个 agent thread 写自己的分支**；事后以 **diff 为主线**审阅，一个按钮完成 commit / push / PR；支持连接远端机器；thread 是侧栏的一等对象。

| 可借鉴 | 落到我们这里 |
|---|---|
| thread = 工作单元（谁跑、在哪跑、产出什么绑成一个对象） | 直接对应 `Task` / `Subtask` / `Execution`，不需要新概念 |
| diff 优先于散文 | 完成态先给「改了哪些文件、+18 −6」，叙述退到展开里（`DiffView` / `DiffPatch` 已有） |
| 状态显式化（working → needs review → done） | 收敛成 5 态：`queued / running / needs_you / failed / done`，所有界面共用 |
| 远端机器与本地同一套视图 | 跨机 lane 与本地 lane 同一形态，只有身份位不同（ADR 0040） |

| 不借 | 理由 |
|---|---|
| 分支 / PR / commit 作为完成对象 | ADR 0031：只承诺 `branch-only` 与 `patch-export`，不做自动合并，也不做假按钮 |
| 中途换模型 / 换 harness 的中间态 | 我们的对应物是 agent scope + 重试换 Agent，语义不同，不硬套 |
| 内嵌终端 | 与沙箱与「验收不得自证」的边界冲突，不在本轮 |

### 2.2 其它同类（Claude Code / Codex CLI、Cursor 后台 Agent、Conductor 类）

- 工具调用**一行一次、默认折叠**，展开才看输出 → 我们已有 `<details>`，缺的是「按 lane 内聚」。
- **计划清单原地勾选**，而不是再写一条「计划 3 个步骤：a / b / c」的散文 → 我们现在两种都有，重复。
- 并行 agent 用**列表 / 卡片**表示（每张卡：状态、工作区、耗时），而不是交错日志。
- **中断粒度到单个 agent / 单个子任务**，而不是只能停整条。

这些都能直接映射到 `Subtask` + `Execution` + `attempt`，不需要引入新的领域概念。

---

## 3. 目标（可验收）

| # | 目标 | 验收口径 |
|---|---|---|
| T1 | 并行一眼可见 | ≥2 个子任务并行时按 lane 可读，每 lane 有 Agent 身份、状态、已用时、最后一行 |
| T2 | 不再解析散文 | 分组与状态只来自结构化字段；改中文文案不影响任何状态或分组 |
| T3 | 一条子任务一行 | 派单 + 完成合并；154 步的回合折叠后 ≤ 6 行 |
| T4 | 产物有归属 | 完成态能回答「谁改了什么、多少行」，可展开 diff |
| T5 | 单一事实源 | dock 与正文共用同一个派生模型；同一状态只有一个来源 |

---

## 4. 方案

### 4.1 数据口径（只做加法，不改语义）

`RunProgressStep` 增加：

```ts
export interface RunProgressStep {
  stage: RunProgressStage
  text: string
  agent?: string                                  // 保留
  subtaskId?: string                              // 派单/完成/失败/等待审批都带
  executionId?: string                            // 失败时直接定位证据
  peer?: string                                   // 跨机派单的目标标签（无 agentName）
  verdict?: NonNullable<RunAcpTaskResult['verdict']> // 仅 completed / failed
  plan?: readonly { id: string; title: string }[] // 仅 planned：已落库的子任务
}
```

实现时补了一条原计划没有的：`plan`。没有它，未开跑的子任务在界面上不存在，
「3 个步骤里 2 个在跑」只能退化成「2/2」。为拿到 id，`planned` 的上报从
`createTaskPlan` **之前**挪到了之后（顺序仍早于首次派单，视觉无变化）。

落库：复用 `chat_messages.detail`（TEXT，已有前例：tool 行存 `{command,path,output}`，`migrations/014-chat-tool-detail.ts`）为
`{"subtaskId": "...", "executionId": "...", "verdict": "pass"}`，**不新增列、不加迁移**。

理由：`detail` 的既有语义就是「这一行的结构化明细」，扩展同义；等将来真需要按 `subtaskId` 查询再加列（031）。

降级路径（必须有）：老消息没有 `subtaskId` → 按 `agentName` + 派单/完成相邻顺序配对。表现与现状等价，**不得**出现空 lane 或「未知」行。

### 4.2 派生层：`features/chat/run-model.ts`（纯函数、可单测）

```ts
type RunState = 'queued' | 'running' | 'needs_you' | 'failed' | 'done'

interface RunLane {
  key: string              // subtaskId ?? `${agent}#${ordinal}`
  subtaskId?: string
  agentName?: string
  peer?: string
  title?: string           // 结构化字段，不再从散文切
  state: RunState
  startedAt?: string
  endedAt?: string
  elapsedMs?: number
  lastLine?: string
  /** 仅 completed / failed 带判定 */
  verdict?: string
  /** 失败时的执行 id，用来直连证据 */
  executionId?: string
  steps: ChatMessage[]     // 该 lane 自己的工具 / 思考 / 输出
}

interface RunView {
  shared: ChatMessage[]    // 编排行：thinking / planned / waiting / 验收
  lanes: RunLane[]
  outcome: { state: RunState; done: number; total: number }
}
```

- lane 状态由「子任务状态 + 该 subtask 的 execution 状态 + 是否有待你审批」推出，映射到 5 态。
- `TurnBlock` 与 `RunDock` 都只读 `RunView`（**P1 接线**；P0 时还没有消费者）。
- **删除** `dockAgents` 里的 `split('：')`；`dockPlan` 对 `taskDetail()` 的硬依赖改为「有就用、没有也能出 lane」（**P1**，P0 未动）。

### 4.3 三种形态（沿用 v8 三态默认，不改语言）

**在跑**（默认展开）：

```
▾ 执行中 · 2/3 · 1:07  [CC][DS][QC]
  [CC]  修复 cookie 写入顺序   · 编辑 src/auth/session.ts   0:48
  [dsh] 补 Safari 回归用例     · 执行 pnpm vitest run auth   0:19
  [HB]  改文档                 · 排队中
```

身份位紧跟在状态与计数后面（不推到行尾）：一行从左到右读作「状态 → 进度 → 谁在跑」，而不是让眼睛跑到最右边才知道是谁。

**等你**（默认收起）：一条「需要你」行 + 决策体，并指明**是哪个 lane** 在等（而不是只说线程在等）。

**跑完**（默认收起）：

```
▸ 已完成 · 3/3 · 2 分 31 秒  [CC][DS][QC]
  修复 cookie 写入顺序   CC   +18 −6   ✓
  补 Safari 回归用例     dsh  +34      ✓
  改文档                 HB   +2       ✓
  验收 8 项通过 · 查看证据
  （Brain 汇总结论）
```

**dock 的位置固定，职责收窄**：只在「等你」出现，承载决策体；在跑与跑完都不渲染。
换句话说：**正文回答「发生过什么」，lane 回答「谁在做什么」，只有「轮到你」需要一个额外的容器。**

### 4.4 计划行

把散文行「计划 3 个步骤：a / b / c」换成可展开的子任务清单（来源 = `planned` 步骤的结构化列表；拿不到时保留散文）。清单项与 lane 用同一个 key，点击定位到对应 lane。

### 4.5 身份位：官方图形 + 品牌色（2026-11-30 定）

v8 当时用首字母徽标，是因为仓库里没有品牌素材（“凭空画别家的标是不该做的事”）。现在改为**官方图形**，前提是图形与色值都来自公开图标库，不手绘：

| Agent | 图形来源 | 颜色 |
|---|---|---|
| Claude Code | simple-icons | `#d97757`（iconify `logos` 官方 fill） |
| dsh（DeepSeek） | simple-icons | **官方标就是黑白** → 跟随主题，不上色 |
| Qwen Code | simple-icons | `#623ae7` |
| Codex（OpenAI） | lobe-icons | 官方标就是黑白 → 跟随主题翻转 |
| Qoder | lobe-icons | 同上（黑白） |
| OpenCode | simple-icons | 官方是灰/黑多色 → 单色 `#4a4a4a`，暗色下提亮 |
| Hermes（`hermes-acp`） | thesvg（`nousresearch-hermes`，MIT） | 官方标是插画 → 黑白，跟随主题；矢量 ~19KB，故预栅格化 96×96 PNG 当 mask |
| WorkBuddy（CodeBuddy） | simple-icons | **无公开色值，回退墨色**（不猜品牌色） |

实现要点：

- 图形以 **CSS mask** 内联为 `data:` URI（落在 `components/ui/agent-glyphs.ts`），颜色用 `currentColor` 或品牌字面值；暗/明不需要两套资源。
- **运行中不反色**（反色会把品牌色盖掉）；运行态 = 底亮一档（`bg-hover`）+ 一圈描边（`ring-ink-3`）。**脉冲环留到 P4**：它要新增 keyframe，而 §4.6 把全局样式排除在外。
- 多色标（Qwen 的白内芯、OpenCode 的多灰阶）压成单色时，内部细节会变成镂空——18px 下可接受；若以后要原样多色，得把图标从 mask 改成内联 `<svg>`。
- 商标归各自所有者；只用于本地设计样稿，进产品前需再过一次授权口径（ADR 级）。

### 4.6 落地边界：只动中栏内容区（2026-11-30 定）

样稿（`docs/design/comps/orchestration.html`）为了把对比看清楚，自己拼了一个**常驻左栏 + 简化页头 + 简化输入框**。这些跟真实控制台并不一致（真实是三栏外壳 + 会话抽屉 + 既有 composer），**不落地**。

实现只允许两级改动：

| 允许 | 具体位置 |
|---|---|
| 中栏会话内容区 | `ChatView.tsx` 的 `turns` 派生、`<For each={visibleTurnKeys()}>` 渲染段、`TurnBlock` / `TurnStep` / `MessageRow` 的**内部**布局 |
| 身份位（换 logo） | `components/ui/AgentAvatar.tsx`（唯一入口）+ 新增 `components/ui/agent-glyphs.ts`（图形数据）+ `ChatView.tsx` 的 `MessageRow` 徽标 |
| 运行视图派生 | 新增 `features/chat/run-model.ts`（纯函数） |
| 数据层（已单独批准） | `subtaskId` 进 `RunProgressStep` → `chat_messages.detail`，不加迁移 |

| 不动 | 理由 |
|---|---|
| `app/AppLayout.tsx`、抽屉、页头、右栏 inspector | 属于壳层，本轮没有视觉结论 |
| composer 结构（权限 / 扇出 / 发送键） | 已经定稿，样稿里的“工作区内修改”只是示意 |
| `tokens.css`、字号/量度（720px） | Graphite 与量度不变 |
| 其他页面（tasks / approvals / agents / registry / settings） | 一行不改，视觉基线必须零差异 |

**验收推论**：除 `/chat` 以外 7 个目的地的视觉基线截图应当逐像素不变；`/chat` 的页头、抽屉、composer 也应当不变，只有中间的消息区与身份位变化。

一个实现细节（**2026-11-30 定：走 ②，已落地**）：`RunDock` 目前只在“在跑”时用到 Agent 行，而本轮又定了“在跑不显示 dock”——所以 `RunDock` 的 agent/plan 分支会变成死代码。**已删掉死分支，`RunDock` 只留决策体。**

已删除清单：

- `RunDock` 的 agent 行 / plan 行渲染与它们的 props（`DockAgent` / `DockStep`）与 `RunPhase`
- `agentBadge()` —— 身份位统一由 `AgentAvatar` 承担
- `ChatView` 侧对应的 `dockAgents` / `dockPlan` / `dockStepStatus` / `agentNameOf` / `dockPhase` 派生

**与 P1 的先后关系**：必须先让 `ChatView` 在跑态不渲染 `<RunDock>`，再删分支；反过来删，会在跑时渲染一个空 dock。已同一次提交。

---

## 5. 分阶段

| 阶段 | 内容 | 主要文件 | 验收 | 粗估 |
|---|---|---|---|---|
| **P0** ✅ | 结构化字段（**含 `subtaskId`**）+ `run-model`，**零视觉变化** | `runtime/brain-run.ts`、`runtime/chat/chat-service.ts`、`domain/chat.ts`、`web/shared/api.ts`、新增 `features/chat/run-model.ts`、`packages/web/test/run-model.test.ts` | 单测覆盖：3 并行、同 Agent 2 子任务、跨机、等待归轨、老数据降级、0 子任务；`typecheck` / `lint` / `arch` / 全量单测全绿；**未跑像素比对**（无渲染改动，按结构保证） | 1.5d |
| **P1** ✅ | **只改中栏**：lane 视图 + 身份位状态 + 派单/完成合并 + 在跑态不渲染 dock + **清掉 `RunDock` 死分支（②）** + **删 `dockAgents` 的 `split('：')`** | `features/chat/ChatView.tsx`（`TurnBlock`/`TurnStep`/`MessageRow` 内部 + `RunDock` 渲染条件）、`features/chat/RunDock.tsx`（只留决策体）、`components/ui/AgentAvatar.tsx`（加图标与 `state`）、新增 `components/ui/agent-glyphs.ts`、`components/ui/ProcessTrace.tsx`（`trailing` 槽位） | 3 并行在 1440 与 390 都可读；154 步折叠 ≤ 6 行；在跑时页面上只有一份「现在」；改中文文案不影响分组；**页头/抽屉/composer 与其他页零变化** | 2.5d |
| **P2** | 产物归属 + diff 展开 | `run-model.ts`、`TurnBlock`、复用 `DiffView`/`DiffPatch`、`taskDetail` 映射 `execution.subtaskId → lane` | 「谁改了什么」不打开任务页也能回答；diff 可展开 | 1.5d |
| **P3** | 就地操作 + 卡住提示 | `interfaces/http`（重试单子任务 / 取消单 lane）、`features/chat`（lane 行内动作，**不进 dock**）、`run-model` | 失败 lane 就地重试；「N 分钟无输出」提示；不再只能停整条 | 2d |
| **P4** | 打磨（可选） | — | 复制/引用、per-lane 计时、触屏展开入口、减动效复核 | 1d |

> P3 依赖后端端点：`retry` / `cancel` 目前只有任务级或线程级。**没有端点就不放假按钮**（ADR 0031），P3 可以先只做「打开该 lane 的证据」。

---

## 6. 接口与数据变更

| 位置 | 变更 |
|---|---|
| `domain/chat.ts` | `ChatMessage.detail` 语义扩展（tool 明细 → 通用步骤明细）；**不改列** |
| `runtime/brain-run.ts` | `RunProgressStep` 增 `subtaskId` / `executionId` / `peer` / `verdict` / `plan`；在派单、完成、失败、等待处填全（`retrying` 是 Agent 级换人，**不带** subtaskId） |
| `runtime/chat/chat-service.ts` | `onProgress` 把上述字段序列化进 `detail`；agent sink 行为不变 |
| `web/shared/api.ts` | 新增 `ChatMessageDetail`：tool 行（`command/path/output`）与步骤行（`subtaskId/executionId/peer/verdict/plan`）同住一列，全字段可选 |
| 新增 `web/features/chat/run-model.ts` | 纯派生；被 `ChatView` 的 `TurnBlock` 消费（P1 已接线） |
| `components/ui/AgentAvatar.tsx` | 增加 `state?: 'running' \| 'done' \| 'failed' \| 'idle'`（反色 + 环，不新增语义色）—— **P1** |
| 迁移 | **无**（031 留待确有查询需求时） |

---

## 7. 风险与边界

- **滚动锚点与渲染窗口很脆**：`ChatView.tsx:943-976` 的注释记录了两次真实事故（行被重建 → 高度归零 → 跳回顶部）。lane 视图**不得**改变回合根节点结构，先跑 `tests/e2e/transcript-window.spec.ts`。
- **老数据没有 `subtaskId`**：必须走降级配对，且不允许出现空 lane。
- **同一 Agent 并行两个子任务**：这是必须靠 `subtaskId` 而不是 `agentName` 分组的核心理由。
- **跨机 lane**：`peer` 目标没有 `agentName`，身份位用对端标签，不能混进 `shared`。
- **不逐 token 落库**：progress ≤ 8 条/回合的既有约束不变。
- **文案耦合**：当前 dock 从中文冒号切标题，本身就是本计划的动机；改完必须有一条单测守住「改文案不影响分组」。

---

## 8. 验证与门禁

**P0 已实际执行（2026-11-30）**

1. `pnpm typecheck` / `pnpm lint` / `pnpm arch` 全绿。
2. `pnpm test:unit`：102 个文件 / 728 条全过（含新增 11 条）。
3. `packages/web/test/run-model.test.ts` 覆盖：3 并行、同 Agent 双轨、跨机、等待归轨、回合级等待、老数据降级、0 子任务、全完成计时、失败优先、`parseDetail` 容错。
4. `packages/hub/test/unit/brain-run.test.ts` 扩展：`planned.plan` 与 `dispatching/completed.subtaskId` 一致、`executionId` 与 `verdict` 落位。
5. 视觉：**未跑像素比对**。依据是「零渲染改动」——`detail` 驱动的代码框仅在 `stage === 'tool'` 时渲染，而新增 `detail` 只出现在 `planned/dispatching/completed/failed/waiting`。

**P1 已实际执行（2026-11-30）**

1. `pnpm typecheck` / `pnpm lint` / `pnpm arch` 全绿；`pnpm test:unit` 102 文件 / 729 条全过。
2. `pnpm test:visual --grep axe`：10 条全过（含 `chat` 页），无 critical/serious 违规。
3. `pnpm --filter @hubagent/web build` 通过。
4. 真实页面实例（mock 三个并行 Agent + 一条跨机 + 一条排队）：lane 分组、身份位、状态、耗时、派单/完成合并均正确；明暗两套主题各截一张。
5. 截图揭出两个 bug 并已修复：跨机轨道复用计划行时丢 `peer`（现补上，有单测）；未知 Agent 的排队轨道曾渲染成「·」空块（现留空槽位保持对齐）。
6. 间距刻度守卫（`spacing-scale.test.ts`）拦下了一个 17px 缩进，按白名单改成 26px。

**P2+ 待执行**

1. `tests/e2e/transcript-window.spec.ts` 不回归；新增「3 Agent 并行 + 154 步」用例。
2. 视觉基线：**除 `/chat` 外 7 个目的地逐像素不变**；`/chat` 的页头、抽屉、composer 也不变；新增 lane 三态（在跑 / 等你 / 跑完）与身份位的明暗截图。
3. axe 不新增违规；390px 无横向溢出。
4. dev 画廊新增「最坏数据」条目：5 个 Agent、60 步、超长标题、无子任务。

---

## 9. 非目标

- 不做看板 / 甘特 / 拓扑图（v8 §3.6 已否：「调度不靠一张图」）。
- 不做自动合并、PR、commit。
- 不做 token / 成本（ADR 0031 已移出）。
- **不改壳层**（`AppLayout` / 抽屉 / 页头 / 右栏 inspector）：样稿里的常驻左栏与简化页头只是示意，不落地。
- **不改** composer 结构、`tokens.css`、720px 量度、其他页面。
- 不引入新 UI 依赖（品牌图标以 data URI + mask 内联，不加包）。

---

## 10. 设计 skill 建议

**本地已装（本次可直接用）**

| skill | 用在哪一步 |
|---|---|
| `break-ui` | P1/P2 验收前，用最坏数据（5 Agent、超长标题、0 子任务）压一遍 |
| `animate` / `choreograph` | 只为三处动效定参数（lane 出现、状态切换、展开），不新增动效语汇 |
| `mobile-native` | 390px 的 lane 行与展开区 |
| `web-design-guidelines` | a11y 与交互细节复核（焦点、键盘、可读性） |
| `emil-design-eng` | 仓库既定口径，保持一致 |

**注册表里可装（本次未能拉到正文，仅按注册表描述判断是否对口）**

- `jakubkrehel/interface-review` —— 只评审「这次改动」的界面质量，正好用于 P1 之后。
- `kemiljk/design-for-repetition` —— 专看高频复用场景的等待、上下文保持、专家路径，最贴近「每天用的 Agent 控制台」。
- `kemiljk/interaction-contracts` —— 先把「跑着时再发一条 / 重试单 lane / 断线恢复」的行为写成契约，再动手。
- `raphaelsalaja/states`、`raphaelsalaja/stress` —— 穷举状态与最坏数据。
- `arla6ka/ui-review` —— 按严重度排序的界面评审。

最贴的一组：**design-for-repetition（为什么）+ states（穷举）+ break-ui（压测）+ interface-review（评审）**。

---

## 11. 建议的下一步

1. ✅ **P0 / P1 已完成**（2026-11-30）：并行在界面上能看到，一个子任务一行，身份位直接用官方图形。
2. **P2 下一步**：产物归属 + diff 展开。`Execution` 已带 `subtaskId` / `evidence.changedFiles`，只需把 `taskDetail` 映射到 lane，复用现有 `DiffView` / `DiffPatch`。
3. P3 注意：lane 行内的重试/取消需要先有后端端点；**没有端点就只做「打开证据」**（ADR 0031）。
4. 每次改动按仓库门禁走：`typecheck` + 相关单测 + 明暗截图。

**P1 遗留（不阻塞 P2）**：

- 运行态的**脉冲环**未做（需新增 keyframe，§4.6 把全局样式排除在外）——归入 P4。
- lane 行上还没有进行中计时（只有完成/失败才显示耗时），同样归 P4。
- §4.4 的可展开勾选清单未做，目前只是「有 lane 时隐藏散文计划行」。
