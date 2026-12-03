# ADR 0043：内置模型提供商复用 Pi 模型目录，不引入第二套 LLM 客户端

- **状态：** 已接受（P1–P4 均已落地；实施记录见 `PLAN-MODEL-PROVIDERS.md`）
- **日期：** 2026-12-03
- **相关：** ADR 0012（Pi 统一负责模型配置/认证/session）、ADR 0022（不另起 OpenAI-compatible 客户端）、ARCHITECTURE §5.4、ADR 0019（设置页模型配置）
- **证据：** `@earendil-works/pi-coding-agent@1.6.0` 的公开导出 `ModelRuntime` 实测；数据见 `PLAN-MODEL-PROVIDERS.md` §3

---

## 1. 背景

设置页的 `Model` 分区目前是“预设 + 长表单”：

- 预设只有 DeepSeek / OpenAI / Anthropic / Ollama / Custom 五个；
- 模型 ID 由用户手填或由预设写死，会随厂商升级而过时；
- 页面不知道模型是否支持图片输入，后续无法在对话输入框安全地开放图片；
- 对内置 provider 写了一条与 Pi 目录同 ID 的 `models` 记录，而 Pi 的语义是**替换**，会把真实元数据（context、maxTokens、cost、reasoning、name）降级成默认值。

同时，Pi SDK 已经内置 43 个 provider 的模型目录，包含 DeepSeek、OpenRouter、OpenAI、Anthropic、Google、Groq、Mistral、Moonshot、Z.AI、MiniMax、Together 等；每个模型都带 `input: ("text" | "image")[]`、`contextWindow`、`maxTokens`、`reasoning`、`cost`。

## 2. 决策

1. **目录唯一来源是 Pi。** 通过 `@earendil-works/pi-coding-agent` 的公开导出 `ModelRuntime` 读取 provider / model 目录；适配器放在 `packages/hub/src/brain/pi/model-catalog.ts`（`brain/pi/**` 是唯一允许 import Pi 的目录）。不新增 npm 依赖。
2. **内置 provider 只写凭据。** 对 Pi 内置 provider，`models.json` 只写 `apiKey`；`baseUrl` / `api` / `models` 都交给 Pi 目录。需要调整模型参数时写 `modelOverrides`（合并语义），不写 `models`（替换语义）。
3. **自定义端点显式声明能力。** 自定义 provider 仍写 `baseUrl` + `api` + `models`；模型条目用 `input: ["text", "image"]` 声明是否支持图片。未声明时按 Pi 默认的 `["text"]` 处理。模型列表优先从 OpenAI 兼容的 `GET {baseUrl}/models` 拉取，失败回退静态兜底或手动 ID。Suanli AI 是精选自定义 provider：`baseUrl` / `api` 由 Hub 预设，凭据可用 `$SUANLI_API_KEY` 引用环境变量。
4. **视觉能力来自模型目录。** 统一用 `model.input.includes("image")` 计算 `supportsVision`，同时用于设置页展示与后续对话输入框的附件开关。
5. **不预设默认模型。** 推荐 provider 只定义元数据；模型列表全部来自 Pi 目录或自定义端点的 `/models`。用户必须显式选择“当前模型”；Pi 仍用 `settings.defaultProvider` / `defaultModel` 保存这个选择，但 UI 不预选、不自动回退。
6. **不引入 `multi-llm-ts` 或任何第二套 LLM 客户端。** 模型调用、认证、session 仍归 Pi；Hub 只做配置与目录投影。

## 3. 被否方案

### 3.1 `multi-llm-ts`

它是统一调用层（complete / stream / tools / structured output），直接依赖 OpenAI、Anthropic、Google、Mistral、Groq、Ollama 六套 SDK。放进本仓库的问题：

- 不能替代 Pi：Pi 负责 agent loop、工具协议、session、模型目录；换它等于重写 Brain。
- 会产生第二套凭据与模型列表，违反 ADR 0012。
- 违反 ADR 0022 对“另起 OpenAI-compatible 客户端”的禁令。
- 依赖膨胀与版本冲突（`zod@3` vs 仓库 `zod@4`）。
- 目录更小：12 个厂商 vs Pi 的 43 个，且与 Pi 运行时版本不一致。

### 3.2 在 Hub 里硬编码一份 provider / model 目录

会把模型 ID、context、价格复制到第二处，升级 Pi 后必然漂移；也没有 `input` 之外的运行时语义保证。

### 3.3 直接 import `@earendil-works/pi-ai` 的目录 JSON

能拿到数据，但绕过了 `models.json` 覆盖、`modelOverrides`、`auth.json`、环境变量与 OpenRouter 个性化目录，得到的是“目录”而不是“Pi 实际看到的模型”。而且需要新增直接依赖并保证与 `pi-coding-agent` 版本一致。

## 4. 后果

### 正面

- 用户选 provider、填 key、选模型即可用；不再手填 baseUrl / api / 模型元数据。
- 完整模型列表可检索，用户显式选择当前模型，不再有隐式默认。
- 模型目录、视觉能力、context / maxTokens 与 Pi 运行时一致，不会出现“UI 说支持、Pi 不知道”。
- 修掉内置 provider 的 `models` 条目覆盖元数据的问题。
- 后续加图片输入时，能力判断已经就位。

### 负面（已接受）

- `ModelRuntime` 是 SDK 公开导出，但仍随 Pi 版本演进；必须用一个适配器隔离，并在升级 Pi 时跑目录契约测试。
- 目录里的模型 ID、价格、能力会随 Pi 升级变化；用户选择要在保存前校验。
- 首次配置必须显式选择模型，多一步交互；这是刻意的。
- 删除当前 provider 后不再自动补选，UI 停在“未选择模型”。
- 大目录（OpenRouter 417）需要分页/搜索，不能一次性塞满前端。
- `models.json` 仍是凭据落盘位置（0600）；不改成系统钥匙串。

## 5. 复审触发条件

1. Pi 对 `ModelRuntime` / `models.json` 的公开契约做破坏性变更；
2. 需要 OAuth 登录、非 chat 模型（image / classifier）或 provider 级额外配置的 UI；
3. 需要把凭据迁移到系统钥匙串；
4. 目录/端点模型列表变化导致已知模型失效；
5. 对话输入框开始支持图片，需要把 `supportsVision` 扩展到运行时门禁。
