# PLAN-MODEL-UX：模型选择进 Composer（按会话），设置全内联只做配置

> 状态：已落地（2026-12-04）。P1 后端、P2 composer、P3 设置全内联、P4 自定义获取模型已完成；逐模型思考档编辑（`thinkingLevelMap`）暂未开放，见 §13。
> 前置：[PLAN-MODEL-PROVIDERS.md](PLAN-MODEL-PROVIDERS.md)（目录化、写入语义、视觉能力，已落地）
> 相关：ADR 0043（Pi 模型目录）、ADR 0019（设置页）、ARCHITECTURE §5.4

---

## 1. 目标与非目标

### 1.1 目标

1. **模型与思考档在选择处 = 会话 composer**：每段对话自己选「接下来这一轮用哪个模型、哪个思考档」。设置页**不出现**「当前模型」。
2. **设置页全内联**：管理 provider / API Key / Base URL / 模型清单 / 视觉 / 思考档，**不使用任何弹框**；模型平铺 + 头部搜索。
3. **自定义 provider 可配置每个模型的思考档**；**内置 provider 的思考档由 Pi 目录自动推导**，用户无需操作。
4. 自定义 / Suanli provider 支持「获取可用模型」主动拉取，勾选即配置，**高级项默认填好**。

### 1.2 非目标

- 不做「全局当前模型」（模型按会话走，见 D1）。
- 不做图片上传、不引入第二套 LLM 客户端、不做在线健康检查（沿用 ADR 0043）。

---

## 2. 现状事实（已核对的代码）

- **Pi 已支持按会话覆盖模型**：`createAgentSession({ model, thinkingLevel })`（`@earendil-works/pi-coding-agent`），并对思考档做 `clamp`。当前 `brain/pi/session.ts` **没有传**，所以一直用 `settings.json` 的全局默认。
- **思考档能力**：`@earendil-works/pi-ai` 的 `getSupportedThinkingLevels(model)` / `clampThinkingLevel`；`ModelThinkingLevel = off|minimal|low|medium|high|xhigh|max`。
- **自定义模型声明**：`models.json` 每条模型支持 `reasoning: boolean` 与 `thinkingLevelMap`（`null` = 该档不支持）。
- **目录**：`brain/pi/model-catalog.ts` 已能列内置 + Suanli + provider 完整模型，支持搜索/分页/保存前预览；`CatalogModel` 尚无 `thinkingLevels`。
- **会话存储**：`chat_threads.run_settings`（JSON）现含 `{ agents }`；`PATCH /chat/threads/:id` 已支持 `runSettings`。**扩展它即可存模型，无需 schema 迁移**。
- **composer**：`features/chat/ChatView.tsx` 底部是 `权限 ▾` + `Agent 范围` + `发送`，无模型/思考档。

---

## 3. 关键决策

### D1：模型按「会话」选择，存在 `run_settings`（推荐）

- 语义：每个对话在 composer 里选「接下来这一轮」用的模型 + 思考档；切换只影响本会话后续回合。
- 存储：`chat_threads.run_settings` 增 `model?: { providerId, modelId }` 与 `thinkingLevel?`（JSON，无迁移）。
- 生效：`runTurn` 把这两项传给 brain → `createAgentSession({ model, thinkingLevel })`，Pi 自动 clamp。
- 兜底：会话未选（`model` 缺省）→ 不传 model，Pi 用 `settings.json` 默认或首个可用模型（与今天一致）。
- 未建会话前（草稿）：选择先存 localStorage（同权限模式），首次发送随 `createThread` 的 `runSettings` 落库。

### D2：设置只做配置，全内联，无弹框

- 移除「当前模型」块；provider/模型/Key/思考档是「可选项池」。
- **零 `<dialog>`**：添加 provider、编辑、模型选择、获取模型全部在页面内展开。

### D3：思考档来源

- 内置模型：`getSupportedThinkingLevels(model)` 推导，**只读**。
- 自定义 / Suanli：默认从元数据推断（`reasoning:true` → `off…high`；否则 `off`），**高级可改**；写 `models.json` 的 `reasoning` + `thinkingLevelMap`。

---

## 4. 数据与存储

- **会话模型**：`chat_threads.run_settings` =
  ```json
  { "agents": ["dsh"], "model": { "providerId": "suanli", "modelId": "deepseek-v4.1-flash-1017" }, "thinkingLevel": "high" }
  ```
  `normalizeRunSettings` 增读这两个字段；`PATCH` 时**按字段合并**（未传 = 保留），避免「改 Agent 范围把模型冲掉」。
- **自定义模型思考档**：`models.json` 每条写 `reasoning` + `thinkingLevelMap`。
- **全局 `settings.json`**：仍保留 `defaultProvider/defaultModel/defaultThinkingLevel` 作为「会话未选」的兜底，但**设置页不再展示/编辑它**。

---

## 5. 后端接口

### 5.1 目录扩展

`CatalogModel` 增 `thinkingLevels?: string[]`：

- 内置：`getSupportedThinkingLevels(model)`（在 `brain/pi/**` 内，符合 R3「只有 brain/pi import Pi」）。
- 自定义：读 `models.json` 的 `thinkingLevelMap` / `reasoning`。

### 5.2 会话选择（复用现有 PATCH）

- `PATCH /api/v1/chat/threads/:id` 的 `runSettings` 接受 `model` / `thinkingLevel`（合并语义）。
- `chatApi.create` 的 `runSettings` 同样接受（草稿首次发送）。
- 校验：`model` 必须是已配置/provider 目录内存在的模型；`thinkingLevel` 若不支持则 clamp。

### 5.3 Composer 数据源（只读）

```http
GET /api/v1/models/available
→ {
    ok: true,
    providers: [
      { id, name, configuredSource,
        models: [{ id, name, supportsVision, reasoning, thinkingLevels }] }
    ]
  }
```

- 只列**已配置**（有 key / 环境变量 / models.json）的 provider；这是 composer 选择器的数据源。
- 内置 provider 的模型即 Pi 目录；自定义 provider 的模型即 `models.json` 里已配置的。

### 5.4 自定义 provider「获取可用模型」

- 复用 `POST /api/v1/settings/model/catalog/:providerId/models`（预览，可带未保存 key/baseUrl/api）。
- 返回项已含 `contextWindow/maxTokens/supportsVision/reasoning/thinkingLevels`，前端据此预填。
- 内置 provider 不调用。

---

## 6. UI 设计（全内联）

### 6.1 Composer：模型 + 思考档（按会话）

底部一行右侧加一个 pill；点击后**在 composer 卡片内就地展开**（不是浮层弹框）。

```
┌──────────────────────────────────────────────────────────────┐
│ 描述任务…                                                      │
│                                                               │
│  🛡 完全权限 ▾   ⏷                [Suanli · deepseek-v4.1 ▾ 高] ⬆ │
└──────────────────────────────────────────────────────────────┘
```

展开态（在输入卡片内部，向上撑开，不遮挡页面其他部分）：

```
┌──────────────────────────────────────────────────────────────┐
│ 描述任务…                                                      │
│ ┌──────────────────────────────────────────────────────────┐ │
│ │ 🔎 搜索模型…                                               │ │
│ │  Suanli AI                                                 │ │
│ │   ✓ deepseek-v4.1-flash-1017   1.0M   👁   思考 off·low…·max│ │
│ │     deepseek-v4-pro            1.0M       思考 off·low…·max │ │
│ │  DeepSeek                                                  │ │
│ │     deepseek-chat              128K       思考 off·low·high │ │
│ │ ── 思考档 ─────────────────────────────────────────────── │ │
│ │   ( off )( low )( 中 )( 高 )( 极高 )   ← 仅当前模型支持的档  │ │
│ └──────────────────────────────────────────────────────────┘ │
│  🛡 完全权限 ▾   ⏷                              [Suanli · …] ⬆ │
└──────────────────────────────────────────────────────────────┘
```

- **触发器 pill**：`ProviderShort · modelId` + 当前思考档短名；宽度不足时省略 provider。
- **展开面板**（in-flow，非 dialog）：
  - 顶部搜索（按 model id/name 过滤，跨 provider）。
  - 按 provider 分组；每项显示 `id · 上下文 · 视觉 · 思考档徽标`；当前项打钩。
  - 底部思考档分段：**只列当前模型支持的档**；切换即时生效。
  - 空态：无已配置模型 → 「去设置里添加模型提供商」（跳 `/settings/model`）。
- **写入**：选择 → `PATCH runSettings{ model, thinkingLevel }`（有会话）或写本地草稿（无会话）；下次发送即生效。
- **交互**：运行中可改（对下一回合生效）；`Esc` 收起；键盘 `↑/↓`/`Enter`；焦点留在搜索框；`role=listbox`。

### 6.2 设置 › 模型：全内联配置页

无任何弹框；添加 provider 也在页面内展开。

```
模型
────────────────────────────────────────────────────────────
[🔎 搜索模型…]                                   [+ 添加提供商]

┌ DeepSeek ─────────────────────────── 已配置 · 2 个模型 ─┐
│ API Key  sk-••••wxyz                        [编辑] [删除] │
│  • deepseek-chat        128K   👁      思考 off·low·medium·high │
│  • deepseek-reasoner    128K   👁 🧠   思考 off·low·high·max     │
└────────────────────────────────────────────────────────┘

┌ Suanli AI（算力网） ─────────────── 已配置 · 3 个模型 ─┐
│ Base URL  https://api.suanli.com/v1   API openai-completions │
│ API Key   $SUANLI_API_KEY                   [编辑] [删除]    │
│                                     [获取可用模型]           │
│  ☑ deepseek-v4.1-flash   1.0M·393K  思考 off·low·medium·high │
│  ☐ deepseek-v4-pro       1.0M·384K  思考 off·low·high·max    │
│                                                    [保存]     │
└────────────────────────────────────────────────────────┘

┌ 自定义端点 ─────────────────── 未配置（就地展开填写） ─┐
│ [name] [providerId] [Base URL] [API] [Key]              │
│                               [获取可用模型]            │
│ 拉取后平铺勾选；「高级」就地展开：context/maxTokens/api/ │
│ baseUrl/reasoning/思考档（默认已填）                     │
└─────────────────────────────────────────────────────────┘
```

要点：
- **头部搜索**过滤所有 provider 的模型。
- **模型平铺**：不再有「选择模型」弹框；每行直接显示 `id · 上下文 · 视觉 · 思考档`。
- **获取可用模型**：仅自定义 / Suanli；拉取后平铺勾选，新增项**预填**高级项。
- **内置 provider**：思考档只读（Pi 推导），无「获取可用模型」。
- **零 `<dialog>`**：所有编辑/添加都在页面内展开、就地保存。

### 6.3 与旧交互的差异

| 旧 | 新 |
|---|---|
| 设置页「当前模型」块 | 移除；由 composer 按会话决定 |
| 设置页弹框（编辑/模型选择/添加） | 全部内联展开 |
| 模型选择器弹框 | 平铺 + 搜索 |
| 无思考档 | 内置只读推导；自定义可配 |
| 自定义无获取模型 | 「获取可用模型」+ 勾选 + 预填 |

---

## 7. 内置默认与「高级项默认填好」

- **内置**：思考档 `thinkingLevels` 由 Pi 推导、只读；新增模型上下文/视觉等来自目录，用户无感。
- **自定义 / Suanli**：预览返回项已带 `contextWindow/maxTokens/supportsVision/reasoning/thinkingLevels`，勾选即写入，**高级默认已填**；思考档默认 `reasoning:true` → `off…high`，否则 `off`，高级可改。

---

## 8. 分阶段实施

### P0：计划与决策（本文件）

- 本文件 + 新增 ADR 0045（模型按会话选择、设置全内联、thinkingLevels 来源）。
- `docs/README.md` 登记。
- 验收：文档评审通过，不改代码。

### P1：后端（会话模型 + 思考档 + available）

- `ChatRunSettings` 增 `model` / `thinkingLevel`；`normalizeRunSettings` + `PATCH runSettings` 合并语义。
- `runTurn` → brain → `createAgentSession({ model, thinkingLevel })`（`brain/pi/session.ts` 用 `ModelRuntime.getModel` 解析）。
- `CatalogModel.thinkingLevels`（内置 `getSupportedThinkingLevels`；自定义读 `thinkingLevelMap`）。
- `GET /api/v1/models/available`（只列已配置）。
- 自定义模型写入 `reasoning` + `thinkingLevelMap`。
- 单测：run_settings 合并、模型/思考档校验、available 过滤、thinkingLevels 推导。
- 验收：`typecheck` + `test:unit` 通过；`GET` 不回明文 key。

### P2：Composer 选择器（按会话）

- 底部 pill + 就地展开面板（搜索/分组/思考档/空态）；草稿走本地、建会话后 `PATCH`。
- i18n、无障碍、键盘；运行中改对下一回合生效。
- 验收：e2e「选模型 → 发送 → 行显示」「刷新保持」「空态跳设置」；axe 无 critical/serious。

### P3：设置页全内联重做

- `ModelSettings.tsx` 重写：移除当前模型块；provider 卡片内联；模型平铺 + 搜索；高级折叠默认填好；**零 dialog**。
- 内置思考档只读；自定义可编辑。
- 验收：e2e「添加 provider（内联）→ 平铺模型 → 搜索 → 保存」；视觉基线（设置 model 分区）。

### P4：自定义「获取可用模型」

- 自定义 / Suanli 内联按钮 → 预览端点 → 勾选加入 + 高级预填；内置不显示。
- 验收：e2e「Suanli 预览 → 勾选 → 保存 → 行出现」；单测覆盖预填。

### P5：收尾

- 文档（ARCHITECTURE / ADR 0019 记录）、字体子集、全量验证。
- 验收：`typecheck / lint / test:unit / test:e2e / test:visual` 全绿（lint 既有无关项除外）。

---

## 9. 验收总表

- [ ] 设置页无「当前模型」，且零弹框，全内联。
- [ ] 会话 composer 可选模型 + 思考档，且按会话记忆、刷新保持。
- [ ] 设置页模型平铺可搜索。
- [ ] 内置 provider 思考档自动可用、只读。
- [ ] 自定义 / Suanli 可「获取可用模型」，勾选即配置，高级默认填好。
- [ ] 自定义可改思考档；内置只读。
- [ ] `GET` 不回明文 key；`/models` 不做健康检查。
- [ ] `typecheck / test:unit / test:e2e / test:visual` 通过；字体子集同步。

---

## 10. 风险

| 风险 | 缓解 |
|---|---|
| 改 Agent 范围时冲掉会话模型 | `PATCH runSettings` **按字段合并**，未传保留 |
| 会话模型指向已删 provider/模型 | 校验失败 → 回退「未选择」，composer 提示重选 |
| 自定义思考档与 provider 实际值不符 | 保守默认 + 高级可改；Pi clamp；`thinkingLevelMap` 同名映射 |
| 设置页整页重写范围大 | 分 P3/P4；后端 API 先稳定 |
| 内联展开撑高 composer | 面板限高 + 内部滚动，收起后回到原高 |

---

## 11. 改动文件（预估）

新增：`docs/PLAN-MODEL-UX.md`、`docs/adr/0045-*.md`、`packages/web/src/features/chat/ModelPicker.tsx`

后端：
```text
packages/hub/src/chat/types.ts                       # run_settings.model/thinkingLevel
packages/hub/src/storage/queries/chat.ts             # 合并语义
packages/hub/src/chat/turn.ts                        # 传给 brain
packages/hub/src/brain/pi/session.ts                 # createAgentSession({model,thinkingLevel})
packages/hub/src/brain/pi/model-catalog.ts           # thinkingLevels / available
packages/hub/src/brain/model-config/model-config.ts  # thinkingLevelMap 写入
packages/hub/src/interfaces/http/app.ts              # /models/available + runSettings 透传
packages/hub/test/unit/{chat,model-catalog,model-config,http}.test.ts
```

前端：
```text
packages/web/src/features/chat/ChatView.tsx          # 底部 pill + 内联面板
packages/web/src/features/chat/store.ts              # 草稿模型记忆
packages/web/src/features/settings/ModelSettings.tsx # 全内联重做
packages/web/src/shared/api.ts                        # available / runSettings 类型
packages/web/src/shared/i18n.ts
packages/web/src/assets/fonts/*
tests/e2e/*.spec.ts
tests/visual/console.spec.ts
```

文档：`docs/ARCHITECTURE.md` §5.4、`docs/adr/0019-console-ui-v2.md` 落地记录、`docs/README.md` 索引。

---

## 12. 开放问题

1. **新会话初始模型**：会话未选时沿用 Pi 自动默认（settings 或首个可用）。是否需要「上一次用过的模型」作为新会话初值（全局记忆，仅作初值，不展示为设置项）？推荐：是。
2. **自定义思考档的 provider 值映射**：默认「同名映射」是否够用？是否需要在高级里暴露 `thinkingFormat`？（推荐先同名，够用再扩展。）
3. **composer 面板高度**：模型很多的 provider（如 OpenRouter 417）在 composer 内是否需要分页/「更多」？（推荐：面板内虚拟滚动或分组折叠。）

---

## 13. 落地记录（2026-12-04）

- **后端**：`ChatRunSettings` 增 `model` / `thinkingLevel`，`PATCH runSettings` 按字段合并（防改 Agent 时冲掉模型）；`runTurn` → brain → `createAgentSession({ model, thinkingLevel })`；`CatalogModel` 增 `thinkingLevels`（内置由 Pi 目录推导）；新增只读 `GET /api/v1/models/available`。
- **前端 composer**：底部模型 pill + 就地展开面板（搜索/按 provider 分组成/思考档），选择写会话 `runSettings`；无会话时存草稿（localStorage，仅作新会话初值）；空态引导去设置。
- **设置页**：重写为全内联（零 `<dialog>`），移除「当前模型」；头部搜索、provider 卡片就地展开、模型平铺、必填预填；自定义 / Suanli 提供「获取可用模型」。
- **验证**：`typecheck` / `build:web` / `test:unit`（493）/ `test:e2e`（27）/ `test:visual`（axe 35）通过；字体子集已 `fonts:write`。
- **待做（已知）**：自定义 / Suanli 的「逐模型思考档」编辑尚未开放（当前由 Pi 推导或回退 `off`）；如需非标准端点，再补写 `models.json` 的 `thinkingLevelMap`。
- **决策记录**：[ADR 0045](adr/0045-session-model-selection.md)。
