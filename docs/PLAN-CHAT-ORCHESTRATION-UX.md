# PLAN-CHAT-ORCHESTRATION-UX：多 Agent 调度的对话呈现

> 状态：**P0 / P1 / §12 修复 / P2 / P3 / P4 / §16 工具行反馈 已实施**（2026-12-01）
> 关联：PRD §6.2 / §6.5、ADR 0036（Brain 决定并行）、ADR 0032（三栏外壳）、ADR 0033（工作纸表面语言）、ADR 0040（跨机工作区）、PLAN-CONSOLE-INTERACTION §3.6（过程流 v8 终稿）、PLAN-CHAT-TURNS
>
> 本文只回答一件事：**并行、多 Agent、跨机执行，在对话里怎么呈现**。
> 视觉语言（Graphite / 720px 量度 / 无 spinner / 动效只动三处）沿用 ADR 0030、ADR 0033 与 §3.8，不在本文重新讨论。

---

### 落地状态（2026-12-01）

| 阶段 | 状态 | 说明 |
|---|---|---|
| **P0** | ✅ 已落地 | 数据层 + 派生层。零视觉变化 |
| **P1** | ✅ 已落地 | 中栏 lane 视图、身份位官方图形、在跑不渲染 dock、已清掉 `RunDock` 死分支 |
| **P2** | ✅ 已落地 | 产物归属：lane 行直接显示 `+N −M`，展开看文件列表与 patch |
| **P3** | ✅ 已落地（降级） | 「N 分钟无输出」提示 + 失败 lane 打开运行证据；**无单 lane 重试/取消**（后端无端点，不做假按钮） |
| **P4** | ✅ 已落地 | 运行脉冲环、lane 进行中计时、§4.4 可展开计划清单、产物文件名可点开右栏 |

**当前代码与本文的差距（照实记录）：**

- 界面上已经按 lane 渲染；`dockAgents` 的 `split('：')` 已删除（`dockAgents` / `dockPlan` 整个派生一并移除）。
- `AgentAvatar` 已接官方图形；但**没走 `--brand-*` CSS 变量**——§4.6 把 `tokens.css` 列为不动，所以品牌色直接写在 `agent-glyphs.ts`，黑白标用 `currentColor`。
- **脉冲环已做（P4，§15.1）**：在跑的 lane 身份位多一圈向外扩散的环（`.hx-lane-pulse`，`motion.css`）。只挂在 lane 行的头像上，叠标里不画；`prefers-reduced-motion` 下关闭。
- lane 展开区的缩进用 `pl-[26px]`（与过程流一致），**没画样稿那根竖线**——竖线需要 17px 偏移，不在间距白名单（`spacing-scale.test.ts`）里，不值得为它拓宽刻度。
- **§4.4「计划行」已做（P4，§15.3）**：计划变成一行可展开的清单，状态直接来自 lane，点一项定位到对应 lane。
- **P3 降级实现（§14）**：没有单子任务的重试/取消端点，所以只做「N 分钟无输出」提示与「打开运行证据」，不做假按钮。
- **工具行按试用反馈改过（§16）**：去掉「· completed」，跑着的用转圈，折叠行带上命令/路径，展开区与 lane 文字对齐。
- **试用后报出两个缺陷，已在 §12 修复**：思考与工具不按时间交错（后端 `createEventSink` 累加同一条消息）、展开控件两套语汇。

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
| **P2** ✅ | 产物归属 + diff 展开 | `run-model.ts`（`laneArtifacts`）、`TurnBlock`（lane 行 + 产物块）、复用 `DiffPatch` | 「谁改了什么」不打开任务页也能回答；diff 可展开 | 1.5d |
| **P3** ✅ | 就地操作 + 卡住提示 | `features/chat/run-model.ts`（`laneIdleMs`）、`features/chat/ChatView.tsx`（lane 行内动作，**不进 dock**） | 「N 分钟无输出」提示；失败 lane 可打开运行证据；不再只能停整条 | 2d |
| **P4** ✅ | 打磨 | `AgentAvatar`（`pulse`）、`styles/motion.css`、`run-model.ts`（`laneElapsedMs` / `plan`）、`ChatView.tsx` | 运行脉冲环、per-lane 计时、计划勾选清单、产物文件名可点开 | 1d |

> P3 依赖后端端点：`retry` / `cancel` 目前只有任务级或线程级。**没有端点就不放假按钮**（ADR 0031），P3 实际只做了「N 分钟无输出」与「打开该 lane 的证据」（见 §14）。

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
| 新增 `web/components/ui/ProcessRow.tsx` | 过程行的唯一渲染口（图标 + 类型标签 + 单行摘要 + `<details>` 展开） |
| 新增 `hub/runtime/chat/event-sink.ts` | ACP 事件→过程行；工具调用处**分段**，思考/输出不累加到同一条 |
| `hub/storage/queries/chat.ts` | 新增 `pruneChatProgress` / `countChatProgressBefore`（只删 tool/thought/output 旧行） |
| `interfaces/cli/cli.ts` | `ha gc` 增 `--progress-days`（缺省 7）；归档线程即清该线程进度行 |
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

1. ✅ **P0 / P1 / §12 / P2 / P3 / P4 已完成**（2026-12-01）。
2. ✅ **P2**：产物归属 + diff 展开（§13）。
3. ✅ **P3**：lane 卡住提示 + 打开运行证据；**单 lane 重试/取消留待后端端点**（§14）。
4. ✅ **P4**：脉冲环、per-lane 计时、计划清单、产物文件名接右栏（§15）。
5. 每次改动按仓库门禁走：`typecheck` + 相关单测 + 明暗截图。

---

## 12. P1 修复（2026-12-01，已实施）

试用真实 dsh 回合后报告的两个问题。两个都是**独立缺陷**，不是同一件事。

### 12.1 问题 A：思考与工具不按时间交错

**现象**：一条 lane 展开后，所有思考堆在上面，所有工具行在下面；dsh 内部的顺序是 思考 → 工具 → 思考 → 工具。

**证据（后端，不是渲染）**

| 位置 | 事实 |
|---|---|
| `chat-service.ts:857-863` | 每个 sink **只有一对** `thoughtId` / `outputId` |
| `chat-service.ts:946-954` | 所有 `message.delta`（role=thought）都追加到**同一条**消息，`schedule()` 原地更新 |
| `chat-service.ts:955-965` | `output` 同理 |

后果：这条「思考」消息的 `created_at` 停在**第一次**思考的那一刻，内容却包含全程。
时间轴上它永远排在本次 run 的所有工具行之前 → 读起来就是「思考全在上、工具全在下」。

**渲染侧没错**：`run-model.ts` 按消息顺序追加，`lane.steps` 保序。所以**不需要动 `run-model` / `TurnBlock` 的分组逻辑**。

**修法：按工具调用分段**

1. `tool.call` / `tool.call.update` 到达时「封段」：先 `flush()`，再 `thoughtId = undefined; outputId = undefined`（`thoughtText` / `outputText` 一并清空）。
2. 下一段 delta 自然新建一条消息 → 顺序变成 思考 → 工具 → 思考 → 工具。
3. `finalizeOutput()` 连带改：返回**最后一段**的 `{ id, 该段正文 }`，而不是 `agentOutput` 全文；否则回答行会把前面所有段再重复一遍。
4. `agentOutput` 保留（多子任务 synthesis 仍可能用全文）。

**边界**

- 消息条数约 2×（想法段 + 工具行各一条）。现状工具本来就是一条一个，所以是同一量级，不是爆炸。
- 单条仍 ≤6000 字符。
- **加护栏**：段数超过 ~50 后不再新开段（后续增量并回当前段），防止极端长跑把 DB 灌爆。
- 并行 / 跳机：每个 Agent 独立 sink，互不影响。
- SSE 走 `updated_at` 水位，新段是新消息（`updated_at` 更新），能拿到；实现时需确认 `listChatMessagesUpdatedAfter` 不漏。

### 12.2 问题 B：展开控件不统一

**现象**：工具行悬停才出箭头，文本输出是「展开」文字链接且默认两行——
同一个过程里并存两套折叠语汇（截图里 `> todo_write` 与 `展开` 就挨着）。

**决定性输入（2026-12-01，用户）**：封装一个**公共折叠组件**，思考 / 功能执行等所有行统一用它；
布局照 dsh：**默认折叠，单行展示图标 + 类型标签 + · + 内容**；**不再有「展开/收起」文字按钮**。

**证据（前端）**

| 行类型 | 位置 | 现状 |
|---|---|---|
| tool（有 detail） | `ChatView.tsx:1873-1910` | `<details>` + 悬停图标↔箭头交叉淡入，摘要单行 |
| tool（无 detail） | `ChatView.tsx:1864-1871` | 纯文本行，**不可展开** |
| thought / output | `ChatView.tsx:1936-1941` → `StepText`（`1819-1836`） | `line-clamp-2` + 「展开/收起」文字按钮 |

**修法：新建 `components/ui/ProcessRow.tsx`**（与 `ProcessTrace` 同级、同属门面）

行形态（照 dsh）——左列 18px 图标槽，`类型标签` 退一档墨色，`·` 分隔，内容占满剩余并单行截断：

```
⊠  思考 · git status output empty? It printed nothing after git status. Maybe clean. Let me …
>_ 运行命令 · List tracked files
```

| 行类型 | 折叠态（单行） | 展开后 |
|---|---|---|
| tool（有 detail） | 标签 + 命令（mono） | command / path / output 卡片 |
| tool（无 detail） | 标签 + 命令（mono） | 不可展开 |
| thought / output / thinking | 标签 + 正文 | 全文 `whitespace-pre-wrap` |
| 状态行（planned/dispatching/waiting/completed/failed） | 标签 + 内容 | 不可展开（短标签，加折叠只是噪音） |

规则：

- **默认折叠**：`<details>` 不带 `open`；状态由 DOM 持有，不用 signal（回合重建时 `For` 按消息对象复用节点，展开不会丢）。
- **折叠态只一行**：`truncate`；完整文本进 `title` 兼作悬停提示。
- **折叠态行内内容是「最新」的**：内容会随流式增长而重渲染，所以那一行永远反映当前最新文本，不会停在第一句。
- **只有可展开的行**在悬停时交叉淡入箭头，在 `details[open]` 时旋转 90°；不可展开的行悬停不变形。
- **删掉**「展开/收起」文字按钮，以及它带来的第三行高度；`StepText` 整个删除。
- `chatExpand` / `chatCollapse` 两个 i18n 键随之删除（全仓只 `StepText` 用过）。
- 语义：`<details>/<summary>` 自带键盘与展开状态，不额外加 `aria-hidden`。

### 12.3 计划外的结构性改动（为了能测）

`createEventSink` 现在是私有方法，绑在 `this.options.db` 上，无法直接测。
建议抽成 `runtime/chat/event-sink.ts` 的工厂函数：

```ts
export function createChatEventSink(input: {
  db: Db
  threadId: ChatThreadId
  agentName: string
}): { onEvent: (event: AcpExecutionEvent) => void; flush: () => void; finalizeOutput: () => { id: string; text: string } | undefined }
```

`chat-service` 只剩一行调用。这样顺序回归可以直接断言，不用起真实 ACP 进程。

### 12.4 验证

1. hub 新增单测：`thought → tool → thought` 三段事件，断言消息顺序与 stage 序列；再断言 `finalizeOutput` 只指最后一段。
2. `pnpm typecheck` / `lint` / `test:unit` / `arch`。
3. web：真实 `/chat` 页面截图（长文本行 + 工具行混排），明暗 × 1440/390。
4. axe 10 条不回归（`<details>` 改动会碰 chat 页与画廊）。
5. 手工：跑一次真实 dsh，确认顺序与展开手感。

### 12.5 不做

- 不改 lane 分组、不改 `run-model` 的归属规则（它们已经保序）。
- 不改 dock。
- 不引入新依赖（图标仍走 `components/ui/Icon` 门面）。
- 不给状态行加折叠。

### 12.6 顺序与估时

| # | 内容 | 估时 |
|---|---|---|
| 1 | 抽 `event-sink.ts` + 分段修复 + 单测 | 0.5d |
| 2 | `ProcessRow` 公共折叠组件 + 删 `StepText` | 0.5d |
| 3 | 截图核对与门禁 | 0.2d |

**已定（2026-12-01，用户确认）**：

1. 回合级的 `thinking`（「正在分析你的请求…」那一行）也收成一行 + 可展开。
2. 状态行（派给 / 完成）强制单行、不可展开。
3. 思考按**段**落库（工具调用处分段）。
4. 单段思考字符上限从 6000 下调到 **2000**（全文在 transcript 里，对话面是摘要）。
5. `chat_messages` 补 gc：进度行（`tool` / `thought` / `output`）保留 **7 天**；线程归档时即清进度行；结论与授权记录永久。

**实施时的两处取舍（与计划字面的差异）**：

- **工具行不带类型标签**：我们的工具内容已经自带动词（`执行 ls -la` / `读取 README.md`），
  再加「运行命令 · 」就成了 `运行命令 · 执行 ls -la`。所以标签只给无自动词的自由文本行（思考 / 输出 / 计划）。
  若要严格对齐 dsh 的「种类 · 参数」，得在后端把动词从内容里拆出去（未做）。
- **「最新内容」的取法**：`live` 行（流式追加的最后一行）取**最后一行**，其余行取**第一行**。
  已收尾的段落取首行保留主语，在跑的那行才跟着最新句子跑。

**实测结果**：真实 `/chat` 页面（mock 一条 dsh lane）顺序为
思考 → 执行 ls -la → 思考 → 执行 git ls-files → 思考 → 读取 README → todo_write，
与 dsh 自己的 TUI 一致；展开态分别渲染全文与命令卡片；明暗两套主题均正常。

**P1 遗留（不阻塞 P2）**：

- 运行态的**脉冲环**未做（需新增 keyframe，§4.6 把全局样式排除在外）——归入 P4。
- lane 行上还没有进行中计时（只有完成/失败才显示耗时），同样归 P4。
- §4.4 的可展开勾选清单未做，目前只是「有 lane 时隐藏散文计划行」。

---

## 13. P2 产物归属（2026-12-01，已实施）

### 13.1 做了什么

lane 行右侧多了产物摘要，展开才看文件列表与 patch：

```
[cc] 修复 truncate 的截断逻辑                  +10 −2  完成  1:10
     ↳ 读取 truncate.js · completed
     ↳ 思考 · 超长时要补省略号，短的不动。
       truncate.js
       truncate.test.js
       ▸ 补丁 · 2 个文件        ← 点开是红绿行
```

- 新增 `run-model.laneArtifacts(executions)`：按 `subtaskId` 与 `executionId` **双键**索引，
  重试多次时后一次覆盖前一次（读者关心的是最终产物）。
- 数据直接用已加载的 `taskDetail().executions`，**不额外请求**（与 `changedFiles` 同一个来源）。
- 只在 `done` / `failed` 的 lane 上展示：在跑的时候数字还在变。
- `+N −M` 不画 `−0`（`+6 −0` 是噪声）；没有增删的只画 `+0`。

### 13.2 一个必须写下来的细节：行数从哪来

`git diff --stat` **每行的 `+`/`-` 是按宽度缩放的**，直接相加会得到错数字
（真实案例：14 行新增可能只显示 `+1`）。
所以 `diffTotals()` **优先读结尾 summary 行**
（`2 files changed, 14 insertions(+), 8 deletions(-)` —— 这行是精确的），
没有 summary 时才退回累加，且这种情况下的数字可能偏小。

新增单测守住这一点（`run-model.test.ts` 里「行数取 summary 行的精确值，不把缩放过的 +/- 相加」）。

### 13.3 未做

- 没有用 `DiffView`（按文件列 `+`/`-` 的表格）：lane 里先给文件名列表更紧凑，
  patch 用 `DiffPatch`；`DiffView` 留给右栏与本任务详情页。
- 产物块里的文件名**已接右栏**（P4，§15.4）：点文件名走 `onOpenFile`，打开右栏文件观察面。

---

## 14. P3 就地操作与卡住提示（2026-12-01，已实施）

### 14.1 为什么没有「重试 / 取消」按钮

后端只有两个相关入口：`POST /api/v1/chat/threads/:id/cancel`（**线程级**）与 CLI `ha task retry <id>`（**任务级**，且只对 paused/failed 生效）。
**单子任务 / 单 lane 没有 HTTP 端点**，而 ADR 0031 不允许假按钮，所以 P3 不做重试与取消。

真要做的最小路径（留给以后）：新增 `POST /tasks/:id/subtasks/:subtaskId/retry` 与 `.../cancel`，由 Runtime 校验子任务状态后执行；Brain 的 `reject(next=retry)` 已经在，可复用。

### 14.2 卡住提示（纯前端）

- `run-model.laneIdleMs(lane, nowMs)`：只对 `running` 有意义，返回 `now - 最后一次步骤的 createdAt`。
- `LANE_STALL_MS = 2 分钟`；超过就在 lane 行右侧用 `text-warning` 显示「{minutes} 分钟无输出」，**替换**「执行中」标签——两句话说同一件事只会更吵。
- 「现在」复用既有 250ms 时钟（`ChatView` 新增 `nowMs` signal，与 `thinkingMs` 同一支 interval），不另起 timer，也不假装后端有心跳。

### 14.3 打开运行证据

- failed lane 行尾多一个 `panelRight` 图标按钮（`aria-label` = 「运行详情」），点开**右栏**任务详情（executions / verdict / diff 都在那里）。
- 只在 `failed` 且回合带 task 时出现；`needs_you` 的决策卡已经在行内，不重复。
- 与 §15.4 区分：lane 行尾打开的是**运行面板**，产物块里点的是**具体文件**。

### 14.4 验证

- 单测：`laneIdleMs` / `laneElapsedMs`（running / done / queued / nowMs=0）。
- 视觉：临时 playwright spec mock 3 条 lane（running / failed / queued），1440 与 390、明暗各一张，确认提示与图标对齐；spec 用完删除，不入库。

---

## 15. P4 打磨（2026-12-01，已实施）

### 15.1 运行脉冲环

- `AgentAvatar` 新增 `pulse?: boolean`：只在 `state === 'running'` 时渲染一个 `absolute inset-0` 的环。
- `.hx-lane-pulse` 落在 `motion.css`：`scale(1) → 1.5` 并淡出，1.6s 循环；`prefers-reduced-motion` 下 `animation: none; opacity: 0`。
- **只挂在 lane 行的头像上**，回合头右侧的身份叠标不加，避免多个环互相干扰。
- 没有改 `tokens.css`，也没动 Tailwind 主题——仍守 §4.6 的「不动 tokens」（环色用既有 `--hx-line-control`）。

### 15.2 per-lane 计时

- 问题：`lane.elapsedMs` 只在**收尾时**算，running 时一直是空，分轨计时停在 `0:00`。
- `laneElapsedMs(lane, nowMs)`：running 用 `now - startedAt` 实走，其余用记下的 `elapsedMs`。同样复用 `nowMs`，不额外开时钟。

### 15.3 计划清单（§4.4）

- `RunView.plan: RunPlanItem[]`：来自 `planned.detail.plan` 的结构化项，按 id 去重保序；状态取对应 lane 的 `state`（一条事实，不解析文字）。
- 渲染：过程区顶部一行 `ProcessRow`（`icon=tasks`、label=「计划」、summary=各标题用 ` / ` 连接），**默认折叠**；展开是清单项：状态图标（完成 check / 失败 alert / 在跑 activity / 其余 clock）+ 标题 + 状态文字。
- 点一项：先确保该 lane 展开，再 `scrollIntoView({ block: 'nearest' })` 定位（lane 的 `<li>` 带 `id`）。不另造一套导航。
- 有 lane 时**仍隐藏**散文行「计划 N 个步骤：a / b / c」，两处写同一件事只会重复。

### 15.4 产物文件名接右栏

- 产物块的文件名从 `<li>` 纯文本改成按钮：`onClick → onOpenFile(path)`，打开右栏文件观察面（§13.3 的那条尾巴）。

### 15.5 不做

- 复制 / 引用、触屏长按等额外入口：现有展开本来就能点，没加第二套手势。
- 计划清单**不做可勾选**：它反映 Runtime 状态，不是用户维护的 todo，勾了也不会改变执行。

### 15.6 验证

`typecheck` / `lint` / `arch` / `test:unit`（752 passed）/ `contrast` / `build:web`（gzip 135.85 → 136.77 kB，+0.92 kB）全绿；`/chat` 明暗、1440/390 截图人工核对通过。

---

## 16. 工具行（2026-12-01，试用反馈）

试用 dsh 真实回合后报的三点，全部落在工具行。

### 16.1 去掉「· completed」

旧实现把状态写进正文：`content = `${title} · ${status}``，于是折叠行是 `bash · completed`。
现在 **`content` 只留工具名**，状态进 `detail.status`。
旧数据不会重写，所以 UI 侧（`toolRow`）仍会剥掉末尾的**已知状态词**——只认 `completed / failed / cancelled / in_progress / pending / running`，
不会把 `运行命令 · ls` 里的 `ls` 误当状态吃掉。

### 16.2 折叠行带上命令 / 路径

折叠行现在读 `detail.command ?? path ?? pattern`（`pattern` 是新加的，收 `pattern / query / glob`），
所以是 `bash · git status --short`、`read · src/auth/session.ts`、`glob · src/**/*.ts`。
标题里已经包含命令时不重复（`title.includes(target)`）。没有命令/路径的工具（`skill`、`todo_write`）只显示工具名。
lane 副标题用同一个规则（`laneLine`），不再只剩一个 `bash`。

**展开块 = 头行 + 输出预览**：头行是这条工具到底做了什么（`$ 命令` / 路径 / 模式），
**固定单行、过长省略**（悬停看全文），不换行也不出现横向滚动条——这是「高度协调」的关键；
下面才是输出预览，封顶 `max-h-40`（与 `RegistryView.monoBlock` 同一个刻度），超出在框内滚动。
ACP 常把结果包在 `<path>/<type>/<content>` 里，路径已经在头行显示了，
所以预览会剥掉这层壳（`stripToolWrapper`，**只在输出开头就是这个形状**时才剥，普通输出原样返回）。

### 16.3 在跑用转圈，跑完就消失

`ProcessRow` 新增 `busy`：图标位换成一个转圈（与 `Sidebar` 已有 spinner 同一套 `animate-spin` 样式，不另造一套动效），
完成即恢复成工具图标，**不写「已完成」**。
`busy` 判定在 `toolRow`：`status` 存在且不在 `completed / failed / cancelled / canceled` 里。

### 16.4 缩进：一列对齐

两处叠加造成了「缩进过多」：

1. lane 展开区额外的 `pl-[26px]`（已删除）；
2. 嵌套 `<ol>` **没带 `p-0`**，于是继承了浏览器默认的 `padding-inline-start: 40px`（其它列表都带 `p-0`，只有它漏了）。

修完实测（`getBoundingClientRect().left`）：

| 元素 | x |
|---|---|
| lane 头像 | 518 |
| lane 子级图标 | 518 |
| lane 标题 | 543 |
| lane 子级文字 | 543 |

图标对齐头像、文字对齐标题，整列读下来是一条竖线。

### 16.5 验证

- 单测新增：`toolRow` 5 条（剥状态、路径、busy、无内容、不误剥）+ lane 副标题 1 条；`event-sink` 断言正文不再带状态、`detail.status` 落库。
- 全量 `test:unit` **758 passed**；`typecheck` / `lint` / `arch` / `contrast` / `build:web`（gzip 137.11 kB）全绿。
- 视觉：临时 spec mock 工具行（completed / in_progress），1440 与 390 截图核对后删除。
