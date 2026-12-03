# HubAgent Console UI 规范（v1）

- **状态：** 生效（P2–P9 已落地；§12 工作纸表面语言已落地）
- **日期：** 2026-11-28
- **适用：** `packages/web`
- **决策来源：** ADR 0019、ADR 0030、ADR 0029、ADR 0016、ADR 0004、ADR 0033
- **实现状态：** §1–§11 是已实现的 v1 口径（令牌、基元、壳层与六个目的地；进度见 [PLAN-CONSOLE-INTERACTION.md](PLAN-CONSOLE-INTERACTION.md) §6，§9 是验收口径）；§12 是 2026-11-28 落地的表面语言 v2——**与 §1–§11 的旧口径冲突处，以 §12 为准**

---

## 1. 设计原则

1. **Chrome 安静，数据发声。** 导航、页头、面板不抢内容的注意力。
2. **一个强调色。** 主操作用 accent；运行/待办/失败各自使用语义色，不共用一色。
3. **层级靠 tone step 与 1px 线**，静置面板不加阴影；位移与浮起只属于浮层。
4. **动效只解释状态变化**，不做装饰性入场；长列表里不逐条动画。
5. **令牌是唯一来源。** 组件内不写裸色值、字号、间距、圆角。

---

## 2. 颜色令牌

> 代码中的 CSS 变量带 `--hx-` 前缀（如 `--hx-bg-canvas`），用于与迁移前的 legacy 变量共存；Tailwind 语义名不带前缀（`bg-canvas`）。P3 删除 legacy 后统一。

### 2.1 语义角色（B · Graphite，ADR 0030）

> 主张：**chrome 全灰阶；颜色只出现在两处——产品有判决的地方（pass / fail）与「需要你」（signal 琥珀）。**
> 因此 `--accent` 不再用于主操作或“运行中”，它只表示“这件事轮到你了”。主按钮用 `--fg-default` 实底墨色。

| token | Light | Dark | 用途 | 实测对比 |
|---|---|---|---|---|
| `--bg-desk` | `#E8EBEF` | `#08090B` | 纸外那 8px 桌面（页面底） | — |
| `--bg-zone` | `#F1F3F6` | `#0E1114` | 左栏 / 右栏 / 设置页导航列与页头 | — |
| `--control-surface` | `#FFFFFF` | `#1B1F24` | 输入壳（比纸面高一档） | — |
| `--control-ring` | `rgb(18 21 26 / 10%)` | `rgb(255 255 255 / 9%)` | 输入壳与搜索框的 1px 环 | — |
| `--bg-canvas` | `#F6F7F9` | `#0B0C0E` | 命令块 / 代码块（**不再作对话区底色**） | — |
| `--bg-surface` | `#FFFFFF` | `#111316` | **纸面：**对话区 / 设置内容（原「卡片」升格） | — |
| `--bg-raised` | `#FFFFFF` | `#171A1E` | 用户气泡、浮层、激活页签 | — |
| `--bg-subtle` | `#F1F3F6` | `#171A1E` | 证据块、代码、命令 | — |
| `--bg-hover` | `#ECEFF3` | `#1C2025` | hover 填充 | — |
| `--bg-active` | `#E5E9EE` | `#22272D` | 选中填充 | — |
| `--fg-default` | `#12151A` | `#E6E8EB` | 正文、标题 | 17.1 / 15.9 |
| `--fg-muted` | `#545B65` | `#A8AEB6` | 次级文字 | 6.40 / 8.75 |
| `--fg-subtle` | `#636B78` | `#7C848E` | 元信息（最低档） | 5.02 / 5.17 |
| `--line-subtle` | `#E4E7EB` | `#22262B` | 面板边界、表格行线 | ≈1.2（装饰） |
| `--line-default` | `#CFD5DC` | `#2E343B` | 分组线、卡片边 | ≈1.4（装饰） |
| `--line-control` | `#838B95` | `#5F6873` | 输入框/控件边界 | 3.22–3.46 |
| `--accent`（signal） | `#8A5A00` | `#F5A524` | **只表示「需要你」** | 5.53 / 9.59 |
| `--accent-hover` | `#6D4700` | `#FFBE4D` | signal hover | — |
| `--accent-soft` | `#FDF3E0` | `#2A2010` | 「等你」容器浅底 | — |
| `--success` / `--success-soft` | `#187531` / `#E8F3EC` | `#3FB950` / `#10221A` | **判决通过**、完成 | ≥5.09 |
| `--warning` / `--warning-soft` | `#8A5A00` / `#FDF3E0` | `#F5A524` / `#2A2010` | 待你处理（= signal） | 5.53 / 9.59 |
| `--danger` / `--danger-soft` | `#B3261E` / `#FBECEB` | `#F85149` / `#2A1414` | **判决未通过**、拒绝 | ≥5.18 |
| `--ring` | `#8A5A00` | `#F5A524` | 焦点环（与 signal 同源） | 5.53–5.93 / 9.12–9.59 |

对比度**由脚本守**，不靠手记：`pnpm contrast`（`scripts/contrast.mjs`）读 `tokens.css` 的
`light-dark(a, b)`，对全部文字/边界配对按明暗两套算（当前 56 组文字 ≥4.5、8 组控制边界 ≥3），
不过线就退出非 0，已接进 `pnpm verify`。P9 就是靠它拓到两处真问题：`success` 在 `success-soft` 上只有 4.47、
`line-control` 只有 1.8（两者均已重取）。

**令牌不只颜色：动效也进令牌层**（`--hx-ease-out: cubic-bezier(.23,1,.32,1)`、`--hx-ease-drawer`、`--hx-dur-{fast,base,enter,exit}`）。内置 `ease` 太软，撑不起“有意为之”的观感。

### 2.2 使用规则

- **正文只用 `--fg-default`。** 整段灰字视为未完成状态。
- **`--fg-subtle` 只能用于 12–13px 的元信息**。实测下限来自选中行（`bg-active`）：4.60:1，刚过 AA；若背景再深一档，此档位需要重新取值。
- **边框三档：**
  - 面板/表格行：`--line-subtle`（1.2:1，靠 tone 分离即可）；
  - 分组：`--line-default`；
  - 控件：`--line-control`（3.22–3.46，WCAG 1.4.11）。
  - **四层背景不得混用**：画布/卡片/抬升面/次级块在两种主题下必须是四个可区分的值（细则见 PLAN-CONSOLE-INTERACTION §3.8.1）。
- **焦点：** `outline: 2px solid var(--ring); outline-offset: 2px`；输入框可用 `offset: -1px`。
- **禁止：** 渐变、发光、玻璃、彩色图标底、彩色 KPI 卡。

### 2.3 状态语义

| 业务状态 | tone | 展示 |
|---|---|---|
| `running` / `queued` / `active` | neutral（`fg-2` / `fg-3`） | 点 + 文案；**不用琥珀**——在跑不是“轮到你” |
| `waiting_approval` / `waiting_input` / `pending` / `paused` | signal（琥珀） | 点 + 文案；审批容器用 `accent-soft` 浅底 |
| `completed` / `pass` / `approved` | success | 点 + 文案 |
| `failed` / `error` / `rejected` / `blocked` | danger | 点 + 文案 |
| `idle` / `offline` / 未知 | neutral | 灰点 + 文案 |

规则：一行只能有一个状态标记；列表行用 **dot + 文字**，胶囊用于标题/详情。

---

## 3. 字体与排版

### 3.1 字体栈

```css
--font-sans:
  "Inter", "Noto Sans SC Subset", "PingFang SC", "Hiragino Sans GB",
  "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif;
--font-mono:
  "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
```

- 拉丁：**Inter Variable**（自托管，OFL 1.1），`font-optical-sizing: auto`。
- 等宽：**JetBrains Mono**（自托管，OFL 1.1），只用于 ID、命令、日志、diff。
- 中文：**Noto Sans SC 子集**（自托管，OFL 1.1）+ 系统回退。
  - 子集覆盖：`packages/web` 全部 UI 文案、CJK 标点、常用 500–800 字。
  - 用户生成内容（任务标题）若缺字，浏览器**按字形**自动回退到 PingFang SC / 微软雅黑，不需要 `unicode-range`。
  - 目标体积：UI 子集 ≤ 600KB woff2；若后续要求全中文自托管，再加 GB2312 子集（≤ 2MB），单独评审。

### 3.2 加载

- 全部 woff2 放 `packages/web/src/assets/fonts/`，`@font-face` 写在 `styles` 入口。
- Latin 与 Mono 预加载（`<link rel="preload" as="font" crossorigin>`）；CJK 子集不预加载。
- `font-display: swap`；回退字体用 `size-adjust` 校准，减少 CLS。
- 许可文本随字体一起入库（`FONT-NOTICES.txt` + `LICENSE-OFL-1.1.txt`）。
- P0 实测体积：Inter latin 48KB、latin-ext 85KB、JetBrains Mono 31KB、Noto 子集 59KB；英文首屏实际传输约 140KB。
- 中文子集**由脚本生成**：`pnpm fonts` 只报告差异，`pnpm fonts:write` 从 `packages/web/src` 提取实际用到的 CJK 字符，写入 `assets/fonts/cjk-chars.txt` 并向 Google Fonts 的 `text=` 接口取单文件变量字体（wght 400..700）。文案（含中文）改完必须重跑一次，否则新字会静默回退到系统字体。单测钉住「zh 文案 ⊆ cjk-chars.txt」。

### 3.3 字号阶梯（5 级）

| 角色 | size / line-height | 字重 | 用途 | tracking |
|---|---|---|---|---|
| Page title | 24 / 1.2 | 600 | 页面 h1 | -0.02em（CJK 0） |
| Section title | 16 / 1.35 | 600 | 面板/卡片标题、线程标题 | -0.01em（CJK 0） |
| Body | 14 / 1.55（CJK 1.65） | 400 | 正文、导航、输入 | -0.006em（CJK 0） |
| Meta | 13 / 1.45 | 400 | 时间、ID、说明、字段标签 | 0 |
| Badge | 11 / 1.3 | 500 | 状态胶囊、计数 | 0 |

- 只用 400 / 500 / 600；不再出现 700。
- 数字一律 `font-variant-numeric: tabular-nums`；表格数值右对齐。
- CJK 行高 1.65（正文），不使用负 tracking。
- **移除全局 `-webkit-font-smoothing: antialiased`**；深色面板可局部保留。

---

## 4. 空间、圆角、层级

- **间距：** 4px 网格为主（4 / 8 / 12 / 16 / 20 / 24 / 32 / 48），外加一组**已审核的**例外：
  2 / 3 / 5 / 7（控件内光学校正）、9 / 14 / 18 / 22（来自 v9 / v2 已批准视觉稿）、26（过程流标识位缩进）。
  由单测 `spacing-scale.test.ts` 看守：**新增**的任意值直接变红，避免量度慢慢漂移。
- **内容量度：** 720px 居中（对话/正文/dock/输入框/任务页/Agent 页/设置页共用）。
- **页面留白：** 桌面 24px，≤860px 16px；面板内 16px；列表行 40–44px。
- **圆角（三档 + 全圆）：** `--radius-control: 6px`、`--radius-panel: 12px`、`--radius-shell: 16px`；状态点/胶囊用 `rounded-full`。
  - 两个**小件例外**：行内代码 `5px`、代码块 `8px`（等宽字小件的光学校正，跟着字号与行高走，不按面板档走）。
- **抬升（仅浮层）：**
  - popover：`--shadow-popover` + 1px 线；
  - dialog：`--shadow-dialog` + 1px 线。
  - 静置卡片与面板**不加阴影**。
- **外壳：** 整窗是一张圆角纸（`--radius-shell: 16px`），纸外只露 8px 桌面（§12）；左侧工作区栏 **264px**（可折成 56px 图标条，§12.3；≤960px 收成抽屉）+ 中栏（flex，720px 内容量度居中）+ 右侧运行详情 320–760px（可拖、可收起到 0，≤1100px 盖住中栏）；**无顶栏**（ADR 0032）；断点 1100 / 960 / 860 / 560。

---

## 5. 组件契约

| 组件 | 规格 | 状态 | 备注 |
|---|---|---|---|
| Button | 32px 高，6px 圆角，13/500；primary/secondary/ghost/danger | hover / focus / disabled / loading | 一屏一个 primary；**例外**：审批页这种“多个并列的独立决策”清单，每个待批项各有一个（它们不属于同一个操作） |
| IconButton | 32×32 | hover / active / focus | 必须有 `aria-label` |
| Field / Input | 36px 高，1px `--line-control`，6px 圆角 | focus / invalid / disabled / hint | label 在上，不用 placeholder 顶替；控件本身用 `TextInput` |
| Select | 36px，原生 `<select>` + 自绘 chevron（`SelectInput`，`appearance-none pr-9`） | 同 Field | 复杂筛选才用 `@ui-sdk/select` |
| Panel | `--bg-surface`，1px `--line-subtle`，12px 圆角（`--radius-panel`），16px 内边距 | — | 不加阴影 |
| StatusDot / StatusBadge | 7px 点；胶囊 20px 高、11px 字 | — | 见 §2.3 |
| Segmented / Tabs | 30px 高，track `--bg-subtle`，active `--bg-surface` | 键盘左右 | Run/Ask、主题、语言 |
| Tooltip | 浮层 1 行，12px；`@ui-sdk/tooltip` | hover / focus | 纯图标按钮必须有 |
| Dialog | 原生 `<dialog>` + `showModal()`；宽 400–520 | open / closing | 平台给焦点陷阱与 Esc；`:backdrop` 在 tailwind.css |
| Toast | `@ui-sdk/toast`；4s，hover 暂停 | success / error | 不做全局横幅 |
| CommandPalette | `@ui-sdk/command`；Cmd+K | 空查询 / 无结果 | 跳任务/线程/Agent |
| EmptyState | 虚线框 8px 圆角，1 句 + 1 动作 | — | 保留面板边框 |
| Skeleton | 与最终尺寸同高的灰条，无 shimmer | — | 不用渐变 |
| ThreadRow | 40px+，标题 13/500，预览 12，meta 13 | hover / active / running | dot 与首行对齐 |
| TaskRow | 两行；标题 13/500；meta 13 | hover / selected | 不显示完整 ID |
| EvidenceSpine | 竖向：计划 → 需要你 → 执行 → 验收 → 记录（`features/tasks/EvidenceNode.tsx`） | done / active / failed / todo | 产品签名元素（P5 取代旧的 RunSpine 横排四段） |
| ApprovalCard | 标题 15/600，资源 mono 12，风险 13 | pending / resolved | 主操作 Approve 实心 |
| ThinkingTrace | 折叠面板，步骤/推理/搜索/编码 | collapsed / streaming | 数据来自真实事件 |
| ToolChips | 20px 高 chips，最多 6 + `+n` | hover | 命令、attempt、exit |
| StreamingText | 末尾 8px 淡入 + 光标 | streaming / done | 不做逐字假流 |
| PromptBar | 54px 起；Run/Ask；`@`、`/` | focus / busy | IME 安全 |
| CodeBlock / Diff | 11.5px mono，行号，unified diff | — | 替换现有 `<pre>` |
| ContextCards | 证据/验收/决策卡片（`ChatView` 的 `<aside>`） | empty / filled | 由右栏 `InspectorPanel` 承接：只有当用户点开运行/文件时出现（≤1100px 覆盖中栏），见 ADR 0032 |

---

## 6. 动效

**允许（仅这四类）：**

| 场景 | 动效 | 时长 / 缓动 | 降级 |
|---|---|---|---|
| 加载 | 像素点脉冲 + 计时 | 1.1s 循环 | 静态点 + 文案 |
| 思考轨迹展开 | 高度 0fr→1fr + 淡入 | 160ms ease-out | 直接显示 |
| 流式文本 | 尾部 8px 淡入 + 光标闪烁 | 120ms / 1s | 直接显示 |
| 审批解决 | 卡片收拢为一行 | 160ms ease-out | 立即切换 |

**反馈（不算动效）：** hover/active 的背景、边框、透明度变化 ≤120ms；按下缩放 0.96（80ms）可选。

**禁止：** 逐条消息入场、列表高度动画、滚动联动、视差、渐变/发光、无限装饰动画。

**约束：**
- 只动 `transform` / `opacity`（进度条宽度除外）。
- 无限动画在页面不可见时暂停。
- `prefers-reduced-motion: reduce` 下全部退化为静态且不丢信息。
- 截图测试用 `data-visual-test` 冻结动画与计时器。
- 长列表 >200 条启用窗口化；流式期间不得出现 >50ms 长任务。

---

## 7. 图标

- 包：**`@lucide/solid@1.79.0`**（Solid 2 专用；不要用 `lucide-solid`，那是 Solid 1）。
- 必须按图标引入：`import Check from '@lucide/solid/icons/check'`。
- 尺寸：nav 18、inline 16、status 12；`stroke-width` 统一 **1.6**（与迁移前的手绘集同粗，整页文字与图标不打架）。
- 全部经过 `components/ui/Icon.tsx` 门面；`features/**`、`routes/**` 不直接 import 图标库。

---

## 8. 可访问性

- 正文 ≥4.5:1；控件边界 ≥3:1；焦点环可见且不被遮挡。
- 所有图标按钮有 `aria-label`；纯图标按钮有 tooltip。
- 键盘顺序遵循阅读顺序；Dialog/CommandPalette 焦点陷阱与回退。
- 状态变化使用 `aria-live="polite"`，但避免每次轮询都播报。
- `prefers-reduced-motion` 与 `forced-colors` 都要有可读呈现。

---

## 9. 验收清单（P9 收口，2026-11-28 逐条核对）

每条都给了可复跑的验法。没有机器守卫的项，写明人工走查的范围，不拿“已通过”糊过去。

| # | 项 | 状态 | 验法 / 证据 |
|---|---|---|---|
| 1 | 文案对比度 ≥4.5:1；控件边界 ≥3:1 | ✅ | `pnpm contrast`（`scripts/contrast.mjs`，已接进 `pnpm verify`）：全部文字与边界配对按明暗各算一遍（当前 56 组文字 + 8 组边界）。P9 靠它抓到两处**真不达标**并改掉：`--hx-success` 在 `success-soft` 上只有 4.47（`#1a7f37` → `#187531`，现 5.09）；`--hx-line-control` 只有 1.8（`#b3bac3`/`#3a424a` → `#838b95`/`#5f6873`，现 3.22–3.46） |
| 2 | 字号只有 24 / 16 / 14 / 13 / 11 五级 | ✅ | `text-title` / `section` / `body` / `meta` / `badge`，无任意字号（§3.3） |
| 3 | 圆角只有 6 / 12 / 16 + full | ✅（两个小件例外） | `--radius-control: 6` / `--radius-panel: 12` / `--radius-shell: 16`；行内代码 5、代码块 8 是等宽字小件的光学校正（见 §4） |
| 4 | 间距落在同一套刻度上 | ✅ | 4px 网格（4/8/12/16/20/24/32/48）+ **已审核例外**（2/3/5/7 光学校正、9/14/18/22 来自已批准稿、26 过程流缩进）。`packages/web/test/spacing-scale.test.ts` 看守：新增任意间距值直接变红 |
| 5 | 一个页面只有一个主操作；三种信号不共用一色 | ✅（人工走查） | 颜色只有三种语义：signal = 需要你、success = 通过、danger = 失败，由 `tokens.css` 定义并被 #1 的配对覆盖。主操作的唯一性：单决策容器（dock / 浮层 / 任务详情）一个 primary；审批页是**并列的独立决策清单**，每个待批项各一个（见 §5 例外）。靠渲染评审（P5–P9）与视觉回归人工确认，**没有自动守卫**。本轮顺手修掉任务详情页两个 `h1`（顶栏页名降为 `span`） |
| 6 | Inter / JetBrains Mono / Noto SC 子集实际加载 | ✅ | 自托管 woff2（§3.2）；CJK 子集由 `pnpm fonts:write` 从 `packages/web/src` 提取，当前约 167KB（预算 ≤600KB），单测钉住「zh 文案 ⊆ `cjk-chars.txt`」 |
| 7 | 每页 axe 0 critical / serious | ✅ | `playwright.visual.config.ts` → `tests/visual/console.spec.ts`：8 个目的地（chat / tasks / task-list / approvals / settings / registry / agents-unsupported / agents），0 critical / serious |
| 8 | 视觉回归覆盖全部目的地（1440 / 768 / 390 × 明暗） | ✅（基线不入库） | 7 个目的地做像素比对（7 × 3 宽度 × 2 主题 = 42 张）：`chat / tasks / task-list / approvals / settings / registry / agents-unsupported`。`/agents` 是 WebGL 舞台、场景非确定 → **只跑 axe**；像素用 `?unsupported=1`（确定性阻断态 DOM）。基线落在 `tests/visual/*-snapshots/`（gitignore），像素比对需 `VISUAL_SNAPSHOTS=1`，CI 只跑 axe |
| 9 | 10k 消息滚动不掉帧；流式期间无长任务 | ✅（2026-12-02 按当前实现重核） | 历史由服务端按**回合边界**分页：`getThread` 一次取 `limit` 行，但窗口切在回合中间时会把该回合开头补齐（否则回看会出现「没有提问的回答」），并返回 `hasMore` / `oldestSeq`；前端每页 200 行，「加载更早」用 `beforeSeq` 游标、插入后保持视口位置。**P9 当时的客户端窗口化（`visibleTurns` / `RENDER_TURNS` / `.hx-virtual-row`）已随 runs-first 重写移除**，`transcript-window` / `transcript-scroll` 两个 e2e 也一并删除；当前没有 DOM 窗口化，DOM 随用户主动翻页增长（每回合 key 仍是字符串，`For` 按值复用行）。**2026-12-02 补回两个必需件**：① 滚动采用「跟底意图」（`features/chat/scroll-follow.ts`：贴底 24px 内才跟随，往上翻历史后不被新内容拽回；打开会话/发送是显式回到底部）；② 回合对象按消息列表是否变化复用（`turns()` 的 `turnCache` + 尾部命中/二分插入的消息合并），避免每帧 SSE 重建所有回合与 Markdown 解析。**列表必须按 key 复用 DOM**：侧栏的会话行（`<For keyed={id}>`）、聊天回合/步骤行、任务条行都是——否则每次摘要/消息更新都会重建行，转圈动画跟着跳回开头（表现为「loading 不连贯」）。**同理，不要用“每次调用返回新节点”的函数渲染会变的部分**：跑起来的图标位必须用 `<Show when={busy}>` 切换（`ProcessRow` 的 `StepMark`），而不是 `busy ? <span/> : <Icon/>` 返回新元素。**流式 Markdown 按块复用**：`parseMarkdownReusing` 把内容未变的块换回上一次的对象（连带行内 token），`For` 按引用复用 DOM，每帧只重建正在增长的那一块；否则整篇回答（含代码块/表格）每帧重画。守卫：单测 `packages/web/test/markdown.test.ts`「parseMarkdownReusing」+ e2e「streaming appends reuse the already-rendered markdown blocks」（在首段打记号，整篇重画则记号消失）。 |
| 10 | `features/**`、`routes/**` 无 `@ui-sdk/*`、`@lucide/solid` 直连 | ✅ | 画廊已移出 `features/` → `packages/web/src/dev/DevUiView.tsx`（`import.meta.env.DEV` 才进图）；`packages/web/test/ui-boundary.test.ts` 三条守卫：只有 `components/ui/**` 与画廊可 import、features/routes 一律走门面、画廊不得回到 `features/` |

> 结论：10 项全部达成。唯一“无自动守卫”的是 #5（主操作唯一性），按人工走查记账；其余都能用一条命令复跑。

---

## 10. 迁移顺序（详见 ADR 0019）

1. **P0** 依赖与 spike：Tailwind 4.3.5、`@ui-sdk` beta.17、`@lucide/solid` 1.79.0、`/dev/ui`、3 个 Beautiful UI 移植件。
2. **P1** 字体与令牌：本文件 §2–§4 落地，截图基线。
3. **P2** 基元：`components/ui/*` 重写，门面与 gallery。
4. **P3** 页面：壳层 → Chat → Tasks → Approvals → Agents → Settings。
5. **P4** 对话动效：Loading / Thinking / Streaming / Approval / Tool Chips / Context / CodeBlock。
6. **P5** 行为：Cmd+K、Toast、窗口化、可拖拽、`@` `/`。
7. **P6** 收口：删旧 CSS、CI、文档与许可。

---

## 11. 调度台：2D 传送带（ADR 0042）

`/agents` 的唯一形式是调度台：一条会走的传送带 = 时间轴（设计稿 `docs/design/agents-stage.md` / `v10.html`）。
HUD 沿用本文的令牌与基元；传送带是 DOM + CSS，没有画布、没有 WebGL。

**边界：** 本节只作用于 `/agents`。Agent 接入是设置里的独立分区，不属于本节范围。

### 11.1 颜色

- 只走令牌：机身 / 皮带用 `--hx-bg-surface` 与 `--hx-fg-default` 的 `color-mix`；正文 `--hx-fg-*`；线 `--hx-line-*`。
- 色相只留三处：完成 `--hx-success`、需要你 `--hx-accent`（失败/取消）、以及任务身份色（低饱和，只出现在吊索与落地光晕上）。
- 身份色表收在 `features/agents/stage/controller.ts` 的 `TINTS`，不在渲染代码散落 hex；箱体保持中性。

### 11.2 怎么读

| 元素 | 含义 |
|---|---|
| 一排 Agent（官方标） | 已注册的 Agent；亮边 = 此刻有 run 在跑 |
| 垂下的虚线 | 这个 Agent 此刻在提这一件（只表示进行时） |
| 传送带上的行李箱 | 一次 run；标题 = `runs.label` → 会话标题 → 短 id |
| 同一格叠成一摞 | 同一 10 分钟格里落了几件；往上每层窄 7px，最上层露提手、最下层露轮子 |
| 箱顶小点 | 在跑（呼吸）/ 完成（绿、变淡）/ 失败（琥珀边框）/ 取消·中断（虚线） |
| 箱下副行 | 已耗时（`formatDuration`），不写状态词 |
| 底部刻度 | 每 5 分钟一格，整 10 分钟带 `HH:MM`，与皮带同速左移 |
| 「现在」竖线 + 落料口 | 真实时钟；左边是过去，右边是空带（未来） |

### 11.3 动效白名单

- 时间推进 = 真实时间（1×）；货位只按 `started_at` 与当前时刻算出，不做演示式快进。
- 允许：皮带纹路 / 滑轮 / 背景带子匀速、在跑状态点呼吸、吊索虚线流动、刚落带光环。
- **禁止**随机走动、假进度、按演示速度重放、完成后跳起/警报音。
- 渲染：每 100ms 一次；只改 `style.left/top` 与 class，不重建 DOM。

### 11.4 reduced motion / 可访问性

- `prefers-reduced-motion: reduce`：所有 CSS 动画关闭，时刻改为每 5s 更新一次；位置与状态仍完整可读。
- 传送带是图形；读屏走页内 `sr-only` 清单（Agent 名 + 当前 run 标题 / 空闲）。
- 悬停货箱会同时点亮它的吊索与 Agent，回答「这件是谁在提」。

### 11.5 空态与失败态

- 无 Agent：中间给「暂无已注册 Agent」+ 去接入的入口。
- 有 Agent 但窗口内没有 run：带上保留 Agent 一排，补一句「最近 40 分钟没有任务」。
- `GET /api/v1/agents/activity` 失败：**不冒充没有 Agent**——Agent 一排退回 `GET /api/v1/agents`，页头提示「调度台数据不可用」并给重试。
- 手机竖屏尚未适配（v10 已知问题），需要另一套构图。

---

## 12. 表面语言 v2：工作纸（ADR 0033，已落地）

> **状态：** 已落地（2026-11-28）。本节与 §2 / §4 的口径以本节为准；§12.4–§12.7 的面板与弹框规则是对 §5 的覆盖。
> **一句话：** 整窗是一张圆角纸，纸外只露 8px 桌面；三栏是纸内的三个色阶区，**一条分栏线都不画**。

### 12.1 令牌增补（5 个新变量）

| token | Light | Dark | 用在哪 |
|---|---|---|---|
| `--bg-desk` | `#E8EBEF` | `#08090B` | 纸外那 8px 衬边（页面底） |
| `--bg-zone` | `#F1F3F6` | `#0E1114` | 左栏 / 右栏 / 设置页的导航列与页头 |
| `--control-surface` | `#FFFFFF` | `#1B1F24` | 输入壳（比纸面高一档） |
| `--control-ring` | `rgb(18 21 26 / 10%)` | `rgb(255 255 255 / 9%)` | 输入壳与搜索框的 1px 环 |
| `--bg-surface` | `#FFFFFF` | `#111316` | **角色变更：**由「卡片」升为「纸面」 |

同时收窄两个旧角色：`--bg-canvas` 不再作对话区底色（只留给命令块/代码块），`--bg-raised` 只留给浮层。

**阶梯规则（明暗两套都要成立）：** `desk < zone < surface`，单调递亮。

- `zone` 与 `subtle` 在浅色主题下同值（都是 `#F1F3F6`）是允许的：它们永远不相邻——`zone` 是栏底，`subtle` 只出现在纸面上。§2.2 的“四层必须有差值”因此限定为**相邻层**。
- 输入壳是**唯一**允许带 1px 环的静置元素（表单控件的可感知边界）；环用 `--control-ring`，不借用 `--line-*`。
- `scripts/contrast.mjs` 的配对表已补 `fg-* × bg-zone`、`fg-* × bg-desk` 两组；这两档此前没有文字跑在上面。desk 只是 8px 衬边、没有文字承载，所以 `fg-subtle × desk`（恰好 4.50）不写进门禁。

### 12.2 分区与滚动边界

- **不画分隔线**：栏与栏之间不画线，页头不画下划线，卡片不描边。
- **滚动边界用 mask 淡出**：对话区 18px、右栏 16px；内容在页头/输入面下“化开”，不切一刀。
- 栏底浓度不随滚动变化；纸本身不参与滚动。

### 12.3 三栏就地折叠（修订 ADR 0032 §3）

| 项 | 值 |
|---|---|
| 左栏 | `264px` ↔ `56px`（图标条）；0032 的 268 一并改为 264（与 56 同取 8 的倍数） |
| 右栏 | 默认 `420px` ↔ `0`；0032 的拖拽（320–760）保留，收起只把宽度归零 |
| 容器过渡 | `width 200ms var(--hx-ease-out)` |
| 栏内内容 | `opacity 90ms`（收起）/ `110ms`（展开）先淡出 |
| 行宽 | 固定 `calc(var(--rail) - 16px)`：文字不重排，只被裁掉 |
| 收起态行宽 | 40px、图标居中；`navlabel / count / 时间 / 分组名 / 会话行 / 分区标题` 淡出或 `display: none` |
| 右栏收起态 | 子元素保持 `min-width` 不动，整体 `opacity 0` |
| 快捷键触发 | **不加过渡**，直接切换（与 §6 “键盘动作不加动画”一致） |

纸不移动、不加遮罩、不做抽屉。窄屏（≤960px）的抽屉行为不变，仍按 ADR 0032。

### 12.4 面板极简

- **右栏无页头、无关闭图标**：内容从面包屑直接开始；开关只有页头右侧一颗面板图标（`aria-pressed`）。例外：≤1100px 覆盖中栏时、以及没有来源会话（中栏退回索引）看不到页头时，保留一颗悬浮关闭，避免把用户困在面板里。
- **左栏脚注只留设置图标**（齿轮 16px，32×32 热区），不带文字。
- **注意力只用一个点**：需要审核的会话在标题前放 6px 点；不设“等你处理”导航项。
- **审核判决用图标**：`✓` 实心 ink 圆（批准）/ `✕` 描边（拒绝），30px 圆，`gap 6`，靠右。

### 12.5 列表的节奏（左栏）

| 元素 | 规格 |
|---|---|
| 品牌行 | 40px 高，标记 24，折叠开关 24（右上，收起后 `right 16`） |
| 新建 / 导航行 | 32px 高（新建行是 `raised` + 卡片投影的按钮） |
| 分区标题 | 26px 高，11 / 600 / `fg-subtle`，左侧 8 |
| 分组名 | 22px 高，11 / 600 / `fg-subtle`，文件夹图标 12 + `gap 6`，文字与下方会话标题**同一条左基线** |
| 分组折叠 | 组头整行就是开关（`aria-expanded`）；折叠只留组头，右侧补一个会话条数。图标同时表达**状态**：有事等你 `folder-dot`（accent）> 在跑 `folder-sync` > 展开 `folder-open` / 折叠 `folder`。折叠状态按完整路径存 `localStorage`，搜索时不认折叠；导航进被折叠组里的会话时该组自动展开 |
| 会话行 | 28px 高，`padding-left 26px`（左侧留状态槽），13 / `fg-muted` |
| 待审点 | 6px，绝对定位在槽内（`left 11`），因此**不影响标题对齐** |
| 组间距 | 12px（首个分组紧贴分区标题 4px） |
| 搜索态 | 点放大镜：分区标题隐去，24px 输入框铺满整行（`control-surface` + `control-ring`），Esc 还原 |

### 12.6 输入壳（Composer）

- 量度 720 居中，圆角 `--radius-panel`（12），底色 `--control-surface` + `control-ring`，投影只做“浮起一档”。
- 控件行（22px 高，11 / `fg-subtle`）：权限 = **可点触发器**（盾 11 + 文案 + chevron）；**能派给谁 = 一个就地弹出的小面板**（ADR 0038）：未选时是漏斗图标，选了就把 Agent **字母徽标**叠起来（最多 3 个 + `+N`）。选中项立即落库到该会话，没有「保存」按钮；面板里每行 = 徽标 + 名称 + 状态，空选择 = 全部可用。验收命令已从契约删除，这一层不再承担任何验收语义
- 页头不再重复权限（只留标题 + mono 路径）。

### 12.7 设置页（独立页面，ADR 0039）

- **占满整张纸**：进入设置时左栏（工作区）与右栏（运行详情）都不渲染；配置是另一种表面，不与现场并排。
- **顶部一行 48**：`← 返回`（32×32 图标按钮，`aria-label` 给明确动作语）+ 标题「设置」（h1，13/600）；无边框，靠 `bg-zone` 与纸面区分。
- **左右布局**：左导航 196（`bg-zone`）+ 右内容（`surface`），内容量度 **720 居中**、**独立滚动**；高度由视口决定，**不再有固定高度档位**。
- ≤720px：导航由 196 竖列变为横向可滚动条，切分区时把当前项滚进视野（直接设 `nav.scrollLeft`，不调用 `scrollIntoView`）。
- 导航项是真链接（`<a href="/settings/:section">`），`aria-current="page"` 标当前项；添加分区不需要新建高度常量。
- `/settings` 渲染「通用」；未知分区回落「通用」。`/registry` 是一跳别名 → `/settings/agents`。
- 内容**上下布局**：`[图标 18] 标题 13/600` 在上，控件在下，与标题文字同基线（缩进 26）；分区 `padding 18 0 20`，后续分区顶部只留 2。
- 列表行不用灰块：`min-height 38`，只有 hover 底色；状态（默认/已授权）用 10px accent 文本，操作用 28 图标按钮。
- **底部不放「完成」**：改动即时生效，返回即离开。

### 12.8 动效与降级

| 场景 | 动效 |
|---|---|
| 折叠 / 展开 | `width 200ms`；内容 `opacity 90–110ms` |
| 弹框 / 浮层 | 入场 `opacity + scale(.97)` 140ms（`transform-origin` 贴触发侧），退场 100ms |
| 行 hover / 选中 | 底色 150ms |
| 按下 | 按钮 `scale(.98)`、图标按钮 `.96` |

`prefers-reduced-motion`：宽度直接切换、不做缩放位移，只保留 ≤200ms 的透明度。

入场动效已落地（`dialog[open]` 与行菜单的 `hx-pop-in`）。**退场 100ms 未做**：原生 `<dialog>` 关闭即卸载，要做退场需要额外的关闭态与定时器；当前接受“原生关闭即消失”，不为此引入一份影子状态。

### 12.9 落地清单

| 文件 | 落地情况 |
|---|---|
| `packages/web/src/styles/tokens.css` | ✅ 新增 §12.1 的 5 个变量；收窄 canvas / raised 的注释与用途；body 底色改为 desk |
| `scripts/contrast.mjs` | ✅ 补 `fg-* × bg-zone`、`fg-* × bg-desk` 配对（56 组文字全过） |
| `app/AppLayout.tsx` | ✅ 纸 + 8px 衬边；⌘/Ctrl+B 折叠左栏、加 Alt 折叠右栏；折叠状态持久化 |
| `app/shell.ts` | ✅ 新增：左 / 右折叠状态与持久化（模块级 signal） |
| `app/Sidebar.tsx` | ✅ 264 ↔ 56 图标条、分组基线对齐、行前 6px dot、搜索态输入框、图标脚注、去掉“等你处理”行 |
| `app/InspectorPanel.tsx` | ✅ 删除页头与关闭图，只留页头面板图标；宽度收起为 0，内容保持 min-width + opacity |
| `features/chat/ChatView.tsx`、Composer | ✅ 输入壳新表面 + 控件行（权限触发器 / 可派给谁的徽标叠放））；页头不再重复权限 |
| `features/inbox/*`、`DecisionBody` | ✅ 审核判决改为 ✓ / ✕ 图标（保留 `aria-label` + tooltip）；全局队列已移除，判决在 dock / 详情就地做 |
| `features/settings/SettingsDialog.tsx` | ✅ 56 标题栏、380 固定高度、上下布局、右上关闭、去底部按钮；列表行去灰块、状态 10px 文字、操作图标按钮 |
| `packages/web/test`、`tests/e2e` | ✅ 单测全绿；`tests/e2e` 22/24（`transcript-window` 的 1.5s 长任务下限在本机改动前后都略微超过，属既存环境抖动） |
| `tests/visual/*` | ⏳ 像素基线不入库（需 `VISUAL_SNAPSHOTS=1` 重拍）；落地后需在 1440 / 768 / 390 × 明暗重跑 axe |
