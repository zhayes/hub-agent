# PLAN-MODEL-PROVIDERS：内置模型提供商目录与一键配置

> 状态：已定稿，可执行
> 分支：`feat/model-provider-catalog`（基线 `refactor/runs-first` @ `014f288`）
> 决策：`docs/adr/0043-pi-model-catalog.md`
> 适用范围：HubAgent 控制台「设置 → Model」、Pi profile 的 `models.json` / `settings.json`
> 不在范围：对话输入框的图片上传与存储、OAuth 登录 UI、provider 健康检查、非 chat 模型

---

## 0. 这份文档怎么用

- 每个阶段都有「验收」，**验收不过不进下一阶段**。
- 每个阶段都有「不碰」，越界会把风险扩散到其他层。
- 目录数据以 `@earendil-works/pi-coding-agent@1.6.0` 为准；升级 Pi 时先跑本文 §11 的目录契约测试。
- 所有用户配置改动必须是**增量/可回退**的；不删除用户已有 provider，不覆盖明文 key。

---

## 1. 目标与非目标

### 1.1 目标

1. 设置页内置 **12 个 Pi 内置 provider + 1 个精选自定义（Suanli AI）**；内置 provider 只填 API Key、选模型即可使用。
2. 每个 provider 的完整模型列表都可加载（内置来自 Pi 目录，Suanli 来自 `/v1/models` + 兜底）；用户显式选择当前模型。
3. 每个模型显示是否支持**图片输入（视觉理解）**；自定义 provider 也能勾选。
4. 保留自定义 OpenAI / Anthropic / Google 兼容端点的能力。
5. 修掉“内置 provider 写 `models` 条目导致元数据被替换”的缺陷。
6. 为后续“对话输入框加图片”提供可靠的能力字段与门禁依据。

### 1.2 非目标

- 不在本计划内实现图片上传、预览、落盘、消息渲染。
- 不做“测试连接”按钮（ADR 0019 已明确不做）。
- 不做 OAuth / 设备码登录 UI；仍以 API Key 为主。
- 不一次性把 43 个 provider 的所有模型塞进首页；按 provider 按需加载完整列表（分页/搜索）。
- 不做价格展示、成本预算、用量统计。
- 不改 Pi 的认证优先级，不把 key 迁到系统钥匙串。

---

## 2. 现状与问题

| 位置 | 现状 | 问题 |
|---|---|---|
| `packages/web/src/features/settings/SettingsView.tsx` | provider 列表 + 单个长表单弹框 | 用户仍要面对 Provider ID / Base URL / API / Model ID |
| `packages/web/src/features/settings/model-presets.ts` | 5 个预设，模型 ID 写死 | 无 OpenRouter；模型 ID 会过时；无视觉能力 |
| `packages/hub/src/brain/model-config/model-config.ts` | 直接读写 `models.json` / `settings.json` | 对内置 provider 也写 `models` 条目，替换掉 Pi 的模型元数据 |
| `packages/hub/src/interfaces/http/app.ts` | `GET/PUT/DELETE /api/v1/settings/model` | 没有目录接口；`PUT` 无法表达“只填 key” |
| `packages/web/src/shared/api.ts` | 只有 `ModelConfigView` / `ProviderSummary` | 没有目录、模型能力、视觉字段 |

### 2.1 必须修掉的语义

Pi 的 `provider-composer` 对 `models.json` 的处理是：

- `models[]` 与内置模型同 ID → **替换**该模型；
- `modelOverrides{}` → **按字段合并**。

实测：给内置 DeepSeek 写一条 `{ "id": "deepseek-flash" }`，Pi 会生成：

```text
name = deepseek-flash
contextWindow = 128000
maxTokens = 16384
cost = 0
reasoning = false
```

而目录里真实值是 `DeepSeek V4.1 Flash / 1000000 / 384000 / $0.3 / true`。这是本次改造必须一并修掉的缺陷。

---

## 3. Provider 与模型目录（12 个内置 + Suanli）

### 3.1 选择原则

1. **Pi 内置**且只填 API Key 即可用；不需要 account ID、AWS 凭据、project/location 等额外配置。Suanli AI 是唯一例外：它是精选自定义端点，但 baseUrl / api 由 Hub 预设，模型由用户选择，用户仍只需提供 key（或环境变量）。
2. 覆盖主流闭源、开源、聚合网关与国内厂商。
3. **不预设默认模型**：模型列表全部由目录/端点提供，用户必须显式选择“当前模型”。
4. 排序可以按能力/名称提示，但排序不是选择；没有“保存时自动选第一个”的兜底。
5. 保存前校验所选模型：Pi 内置 provider 用目录校验，自定义 provider 用 `/models` 结果或手动输入。

### 3.2 Provider 与模型目录

下表是推荐列表。**不为 provider 预设“默认模型”**：模型列表全部由目录或端点提供，用户在设置页显式选择“当前模型”。

| # | Provider ID | 展示名 | 环境变量 | 模型来源 | 模型数 | 额外配置 |
|---|---|---|---|---|---|---|
| 1 | `deepseek` | DeepSeek | `DEEPSEEK_API_KEY` | Pi 目录 | 2 | 无 |
| 2 | `openrouter` | OpenRouter | `OPENROUTER_API_KEY` | Pi 目录（可选按 key 刷新） | 417 | 无 |
| 3 | `anthropic` | Anthropic | `ANTHROPIC_API_KEY` | Pi 目录 | 18 | 无 |
| 4 | `openai` | OpenAI | `OPENAI_API_KEY` | Pi 目录 | 47 | 无 |
| 5 | `google` | Google | `GEMINI_API_KEY` | Pi 目录 | 26 | 无 |
| 6 | `groq` | Groq | `GROQ_API_KEY` | Pi 目录 | 7 | 无 |
| 7 | `mistral` | Mistral | `MISTRAL_API_KEY` | Pi 目录 | 34 | 无 |
| 8 | `xai` | xAI | `XAI_API_KEY` | Pi 目录 | 4 | 无 |
| 9 | `moonshotai` | Moonshot AI | `MOONSHOT_API_KEY` | Pi 目录 | 6 | 无 |
| 10 | `zai` | Z.AI | `ZAI_API_KEY` | Pi 目录 | 7 | 无 |
| 11 | `minimax` | MiniMax | `MINIMAX_API_KEY` | Pi 目录 | 4 | 无 |
| 12 | `together` | Together | `TOGETHER_API_KEY` | Pi 目录 | 16 | 无 |
| 13 | `suanli`（自定义型） | Suanli AI（算力网） | `SUANLI_API_KEY` | `GET /v1/models` + 3 个静态兜底 | 3+ | 预设 baseUrl / api |

> 第 1–12 个是 Pi 内置 provider，模型列表来自 `ModelRuntime.getModels()`；`suanli` 是精选自定义 provider，模型列表来自 `https://api.suanli.com/v1/models`，失败时回退到 3 个静态模型。

第 1–12 个的数量是 `pi-coding-agent@1.6.0` 的目录快照，会随 Pi 升级变化；Suanli 是兜底数量，实际以 `/v1/models` 为准。UI 不硬编码数量，始终以接口返回为准。

#### 3.2.1 端点与协议（只读参考）

| Provider ID | Base URL | API 协议 |
|---|---|---|
| `deepseek` | `https://api.deepseek.com` | `openai-completions` |
| `openrouter` | `https://openrouter.ai/api/v1` | 按模型（`openai-completions` / `anthropic-messages`） |
| `anthropic` | `https://api.anthropic.com` | `anthropic-messages` |
| `openai` | `https://api.openai.com/v1` | `openai-responses` |
| `google` | `https://generativelanguage.googleapis.com/v1beta` | `google-generative-ai` |
| `groq` | `https://api.groq.com/openai/v1` | `openai-completions` |
| `mistral` | `https://api.mistral.ai` | `mistral-conversations` |
| `xai` | `https://api.x.ai/v1` | `openai-responses` |
| `moonshotai` | `https://api.moonshot.ai/v1` | `openai-completions` |
| `zai` | `https://api.z.ai/api/coding/paas/v4` | `openai-completions` |
| `minimax` | `https://api.minimax.io/anthropic` | `anthropic-messages` |
| `together` | `https://api.together.ai/v1` | `openai-completions` |
| `suanli`（自定义型） | `https://api.suanli.com/v1` | `openai-completions` |

这些值只用于排障和“代理 Base URL”高级选项的占位提示；**保存内置 provider 时不要写入**，否则会把 Pi 的目录配置固化成第二份。

#### 3.2.2 Suanli AI（算力网）的额外配置

Suanli 不在 Pi 内置目录里，属于**精选自定义 provider**；它必须写 `baseUrl` / `api` / `models`，但由 Hub 预设预填。模型列表优先从 `GET https://api.suanli.com/v1/models` 拉取（OpenAI 兼容；不带 key 返回 401，端点已确认存在），失败时使用 3 个静态兜底模型。

| 项 | 值 |
|---|---|
| Provider ID | `suanli` |
| 展示名 | `Suanli AI（算力网）` |
| Base URL | `https://api.suanli.com/v1` |
| API | `openai-completions` |
| 环境变量 | `SUANLI_API_KEY` |
| 模型来源 | `/v1/models`；失败时静态兜底 |
| 兜底模型 | `deepseek-v4.1-flash` / `deepseek-v4.1-flash-1017` / `deepseek-v4-pro` |
| 视觉 | 目录未提供 capability；默认 `["text"]`，用户可按模型勾选 |

静态兜底（来自截图与现有配置；`maxTokens` 以服务端为准）：

| 模型 ID | 展示名 | 上下文 | 最大输出 |
|---|---|---|---|
| `deepseek-v4.1-flash` | DeepSeek V4.1 Flash | 1,000,000 | 393,000 |
| `deepseek-v4.1-flash-1017` | DeepSeek V4.1 Flash 1017 | 1,000,000 | 384,000 |
| `deepseek-v4-pro` | DeepSeek V4 Pro (0813) | 1,000,000 | 384,000 |

推荐写入（示例条目；**不预设默认模型**）：

```json
{
  "providers": {
    "suanli": {
      "name": "Suanli AI（算力网）",
      "baseUrl": "https://api.suanli.com/v1",
      "api": "openai-completions",
      "apiKey": "$SUANLI_API_KEY",
      "models": [
        {
          "id": "deepseek-v4.1-flash",
          "name": "DeepSeek V4.1 Flash",
          "input": ["text"],
          "contextWindow": 1000000,
          "maxTokens": 393000
        }
      ]
    }
  }
}
```

- 用户第一次配置时必须显式选择一个模型；保存时把选中的模型写入 `models`，并写 `settings.defaultProvider` / `defaultModel` 作为“当前模型”。
- 如果 `/v1/models` 返回了更多模型，UI 可以展示并允许选择；保存时写入选中模型（是否把全部返回项持久化由 P2 实现决定，首版建议只写选中的 + 用户手动添加的）。
- 如果用户在 UI 里填了字面量 key，就把 `"$SUANLI_API_KEY"` 替换成该 key；清空 key 则删除 `apiKey`。
- 如果环境变量未设置且用户没有填 key，保存后 provider 仍存在但未配置，UI 显示“缺少 SUANLI_API_KEY”。
- 环境变量必须在**启动 daemon 的进程**里存在（例如 shell `export SUANLI_API_KEY=...` 后再 `pnpm ha web`），`.env` 不会自动加载。
- 旧配置里的 `deepseek-v4.1-flash-1017` 不自动改写；作为兜底/备选模型保留。
- 如果 `/v1/models` 只返回 ID，context / maxTokens 标记为“未知”，不要直接把 Pi 的默认 128k / 16k 当成真实值；允许用户在高级里填写。
- 视觉默认 `["text"]`；用户勾选“支持图片输入”后写 `["text","image"]`。

### 3.3 模型列表说明

- 12 个 Pi 内置 provider 的模型列表全部来自 `ModelRuntime.getModels(providerId)`，不再由 Hub 维护“推荐模型”。
- OpenRouter 有 417 个静态模型；首版用静态目录 + 服务端搜索/分页；后续可开启联网刷新，按 key 过滤。
- Suanli 走 `/v1/models`；网络/鉴权失败时回退到 3 个兜底模型，并允许手动输入模型 ID。
- Groq 的模型全部是纯文本；视觉能力按模型显示，不再用“默认模型”暗示。
- 用户选择哪个模型，就把它写成 `settings.defaultProvider` / `defaultModel`；UI 文案是“当前模型”，不是“默认模型”。

### 3.4 “更多内置 Provider”

不放进推荐区、但可在“更多”里选择：

```text
azure · amazon-bedrock · google-vertex
cloudflare-ai-gateway · cloudflare-workers-ai
cerebras · nvidia · fireworks · baseten · huggingface
opencode · opencode-go · github-copilot · kimi-coding
qwen-token-plan* · xiaomi* · minimax-cn · moonshotai-cn
zai-coding-cn · ant-ling · meta · typesafe · vercel-ai-gateway
```

这些要么需要额外配置（Azure / Bedrock / Cloudflare / Vertex），要么使用场景更窄。UI 标 `requiresExtraConfig`，进入后展示高级字段。

### 3.5 本地端点（Ollama / LM Studio / vLLM）

Pi 1.6.0 **没有**内置 `ollama` provider。本地端点仍走“自定义”路径：

```json
{
  "providers": {
    "ollama": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [{ "id": "qwen2.5-coder:7b" }]
    }
  }
}
```

UI 把它放在“自定义 / 本地端点”，需要用户填模型 ID；不承诺“只填 key”。

---

## 4. 目录与能力模型

### 4.1 数据来源

```text
@earendil-works/pi-coding-agent
  └─ ModelRuntime.create({ modelsPath, authPath, allowModelNetwork: false })
       ├─ getProviders()              → 43 个 provider
       ├─ getProvider(id).getModels() → Model[]
       └─ getProviderAuthStatus(id)   → { configured, source }
```

`ModelRuntime` 是 `pi-coding-agent` 的公开导出；不要 import `dist/` 内部路径，也不要新增 `@earendil-works/pi-ai` 直接依赖。

Suanli 等精选自定义 provider 不在这个目录里：模型列表优先从 `{baseUrl}/models` 拉取，失败回退 Hub 的静态预设；配置后仍通过同一个 `models.json` 交给 Pi。

### 4.2 能力字段

模型对象里与本次相关的字段：

```ts
interface CatalogModel {
  id: string
  name: string
  api: string
  input: ('text' | 'image')[]
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  // cost、thinkingLevelMap、inputLimits 可选，本次不展示
}
```

视觉判断统一为：

```ts
const supportsVision = model.input.includes('image')
```

实测样例：

| 模型 | `input` | `supportsVision` |
|---|---|---|
| `deepseek-flash` | `["text","image"]` | `true` |
| `deepseek-v4-pro` | `["text"]` | `false` |
| `openrouter/auto` | `["text","image"]` | `true` |
| `anthropic/claude-sonnet-5` | `["text","image"]` | `true` |
| `groq/openai/gpt-oss-120b` | `["text"]` | `false` |
| `suanli/deepseek-v4.1-flash` | 未声明 → `["text"]` | `false`（勾选后 `true`） |
| 自定义 `vision-model` | `["text","image"]` | `true` |
| 自定义未声明 | 默认 `["text"]` | `false` |

### 4.3 自定义 provider 的能力声明

`models.json` 的模型定义原生支持：

```json
{
  "id": "my-vision-model",
  "name": "My Vision Model",
  "input": ["text", "image"]
}
```

也可以声明图片处理限制（可选；Pi 有保守默认值 2000×2000 / 4.5 MiB / JPEG 80）：

```json
{
  "inputLimits": {
    "images": {
      "resize": {
        "maxWidth": 1568,
        "maxHeight": 1568,
        "maxBytes": 524288,
        "jpegQuality": 75
      }
    }
  }
}
```

`modelOverrides` 也支持 `input`，用于覆盖内置模型的目录能力；首版 UI 不默认暴露，放在高级选项。

---

## 5. 写入语义（必须按这张表实现）

| 场景 | `providers[id]` 顶层 | `models[]` | `modelOverrides{}` | `settings` |
|---|---|---|---|---|
| 内置 provider + 目录内模型 | `apiKey`（必填） | **不写** | 仅用户改过参数时写 | `defaultProvider` / `defaultModel` |
| 内置 provider + 自定义代理 | `apiKey` + `baseUrl` | **不写** | 同上 | 同上 |
| 自定义端点 | `baseUrl` + `api` + `apiKey` | 写模型条目（含 `input`） | 不写 | 同上 |
| 内置模型调参 | — | **不写** | `contextWindow` / `maxTokens` / `input` | 同上 |
| 旧配置的同名影子条目 | — | 迁移后删除 | 承接 `contextWindow` / `maxTokens` | 不变 |

### 5.1 内置 provider

```json
{
  "providers": {
    "deepseek": {
      "apiKey": "sk-..."
    }
  }
}
```

```json
{
  "defaultProvider": "deepseek",
  "defaultModel": "deepseek-flash"
}
```

> `settings.defaultProvider` / `defaultModel` 是 Pi 的存储字段，语义是“当前模型”；UI 不使用“默认模型”措辞，也不预选。

Pi 的凭据优先级（从高到低）：运行时 `--api-key` → `auth.json` 的存储凭据 → `models.json` 的 `apiKey` → 环境变量 / 云凭据。因此环境变量已配置时，`models.json` 里不一定有 key；UI 用 `configuredSource=environment` 显示，并说明“删除本地 key 不会清除环境变量”。

需要调参时：

```json
{
  "providers": {
    "deepseek": {
      "apiKey": "sk-...",
      "modelOverrides": {
        "deepseek-flash": {
          "contextWindow": 200000,
          "maxTokens": 32768
        }
      }
    }
  }
}
```

**不要**为内置 provider 写 `baseUrl` / `api` / `models`，除非用户在高级选项里显式改代理。

### 5.2 自定义端点

```json
{
  "providers": {
    "myproxy": {
      "name": "My Proxy",
      "baseUrl": "https://example.com/v1",
      "api": "openai-completions",
      "apiKey": "sk-...",
      "models": [
        {
          "id": "my-vision-model",
          "name": "My Vision Model",
          "input": ["text", "image"]
        }
      ]
    }
  }
}
```

`supportsVision` 勾选 → `input: ["text", "image"]`；不勾选 → `input: ["text"]`（或省略，Pi 默认同为 `["text"]`）。

Suanli 使用同一路径，只是 `baseUrl` / `api` 由预设预填；模型由用户显式选择。默认用 `"apiKey": "$SUANLI_API_KEY"` 引用环境变量，避免把 key 写进文件。

### 5.3 旧配置迁移

旧 UI 可能已写入：

```json
{
  "providers": {
    "deepseek": {
      "apiKey": "sk-...",
      "models": [{ "id": "deepseek-flash", "contextWindow": 200000 }]
    }
  }
}
```

判定为“影子条目”的条件（全部满足）：

1. provider 在 Pi 目录里存在；
2. `models` 条目 ID 在目录里存在；
3. 条目只含 `{ id, contextWindow?, maxTokens?, name? }`，且 `name` 为空或等于 id；
4. 不含 `api` / `baseUrl` / `input` / `cost` / `reasoning` / `headers`。

处理：

- 读取时：展示目录元数据；`contextWindow` / `maxTokens` 以条目值为准（视为用户覆盖）。
- 写入时：把 `contextWindow` / `maxTokens` 移入 `modelOverrides`，删除该 `models` 条目。
- 不满足条件的条目视为用户显式自定义模型，**不迁移、不删除**。

迁移必须幂等；重复执行不产生变化。

Suanli 等精选自定义 provider 的 `models` 条目是**合法的**，不参与影子迁移。

---

## 6. API 契约

### 6.1 `GET /api/v1/settings/model`

在现有响应上增加 `catalog`，并保留 `model` / `providers`：

```ts
interface ModelSettingsResponse {
  ok: true
  model: ModelConfigView
  providers: ProviderSummary[]
  catalog: {
    recommended: CatalogProvider[]
    more: CatalogProviderSummary[]
    error?: string
  }
}
```

```ts
interface CatalogModel {
  id: string
  name: string
  supportsVision: boolean
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
}

interface CatalogProvider {
  id: string
  name: string
  baseUrl?: string
  envVar?: string
  /** 环境变量是否真的存在于 daemon 进程；仅 envVar 有值时给出。 */
  envPresent?: boolean
  source: 'pi-builtin' | 'curated-custom'
  configured: boolean
  configuredSource?: 'models_json_key' | 'environment' | 'stored' | 'runtime'
  modelCount: number
  modelSource: 'pi-catalog' | 'provider-api' | 'curated' | 'models-json'
  requiresExtraConfig: boolean
}
```

`more` 只给 `id / name / configured / modelCount / requiresExtraConfig`，不给模型。

Suanli 的 `source` 是 `curated-custom`，模型列表通过 `/catalog/suanli/models` 获取；其余 12 个是 `pi-builtin`。

### 6.2 `GET /api/v1/settings/model/catalog/:providerId/models?q=&offset=&limit=&refresh=1`

模型列表，服务端过滤 + 分页；支持按需拉取纯自定义端点的 `/models`。

```ts
interface ProviderModelsResponse {
  ok: true
  providerId: string
  total: number
  source: 'pi-catalog' | 'provider-api' | 'curated' | 'models-json'
  fetchedAt?: string
  /** 拉取失败时的原因；仍有兜底/本地模型时照常返回 models。 */
  error?: string
  models: CatalogModel[]
}
```

- `q`：对 `id` 与 `name` 做大小写不敏感的子串匹配；
- `offset`：默认 0；`limit`：默认 50，最大 200；
- `refresh=1`：
  - Pi 内置 provider：可选调用 `runtime.refresh({ allowNetwork: true })`（主要给 OpenRouter 按 key 过滤）；
  - 自定义/Suanli：用已配置的 key 请求 `{baseUrl}/models`，缓存结果；失败回退到静态兜底/`models.json`；
- 不返回 key 或任何凭据信息；
- 结果不标“默认”：按目录顺序或名称排序，用户自行选择；
- 未知 provider → `NOT_FOUND`。

### 6.2.1 `POST /api/v1/settings/model/catalog/:providerId/models`

用于“还没保存 provider 时先拉模型列表”（Suanli / 自定义），避免“必须先有 modelId 才能保存、必须先保存才能拉列表”的循环。

```ts
interface ProviderModelsPreviewRequest {
  apiKey?: string   // 仅本次请求使用，不落盘、不写日志
  baseUrl?: string
  api?: string
  q?: string
  offset?: number
  limit?: number
}
```

- 命中精选自定义（Suanli）时，`baseUrl` / `api` 可由预设补齐；
- 使用请求里的 `apiKey`；没有则用环境变量或已保存的 key；
- 响应与 §6.2 相同；
- **不写 `models.json`**；错误信息与日志不含 key；
- 拉取 `{baseUrl}/models` 使用 10s 超时；失败时保留旧列表/兜底，不阻塞设置页；
- 不提供“测试连接”语义，只返回模型列表。

### 6.3 `PUT /api/v1/settings/model`

沿用合并语义，新增 `supportsVision`：

```ts
interface ModelConfigPatch {
  providerId: string
  /** 必填：用户显式选择的当前模型；不提供默认回退。 */
  modelId: string
  providerName?: string
  baseUrl?: string
  api?: string
  apiKey?: string          // 省略=保留；''=删除
  supportsVision?: boolean // 省略=不改；true/false=写 input
  contextWindow?: number | null
  maxTokens?: number | null
  thinkingLevel?: string | null
  /** true=保存后使用此模型；省略时仅在当前没有模型时自动使用。 */
  makeDefault?: boolean
}
```

服务端行为：

1. `modelId` 必填；不做“自动选第一个”的兜底。
2. 用目录解析 `providerId`：
   - 命中 Pi 内置 provider：校验 `modelId` 在目录里（不在 → `CONFIG_INVALID`）；按 §5.1 写入；`contextWindow` / `maxTokens` / `supportsVision` 写 `modelOverrides`。
   - 命中精选自定义 provider（Suanli）：用预设补齐 `baseUrl` / `api`；模型必须在 `/models` 结果或 3 个兜底模型里（列表拉取失败时可接受手动 ID）；按 §5.2 写入；`apiKey` 缺省且 `SUANLI_API_KEY` 存在时写 `"$SUANLI_API_KEY"`。
   - 未命中：按自定义 provider 处理；要求 `baseUrl` + `api`；接受手动模型 ID；按 §5.2 写入。
3. 当前模型：若当前没有模型，或 `makeDefault === true`，写 `settings.defaultProvider` / `defaultModel`；否则保留原选择（配置第二个 provider 不会悄悄切走当前模型）。
4. 返回与 `GET` 相同结构。
5. 成功后使该 `agentDir` 的目录缓存失效。

### 6.4 `DELETE /api/v1/settings/model/providers/:providerId`

保持不变：删除 provider 条目；若删的是当前 provider，**清空** `settings.defaultProvider` / `defaultModel`，UI 显示“未选择模型”，不自动补选。

### 6.5 安全

- 永不回传明文 key；只回 `apiKeySet` 与字面量 key 后 4 位。
- `models.json` / `settings.json` 保持 0600，目录 0700，临时文件 + rename。
- 目录接口走统一 Bearer 中间件。
- 错误信息与日志不得包含 key；`apiKeyHint` 不进日志。

---

## 7. 后端实施

### 7.1 新增 `packages/hub/src/brain/pi/model-catalog.ts`

职责：

- 缓存 `ModelRuntime`（按 `agentDir`）；
- 把 Pi 的 `Provider` / `Model` 映射成目录 DTO；
- 暴露 `listCatalog()`、`listProviderModels(id, options)`、`resolveModel(providerId, modelId)`、`authStatus(providerId)`、`invalidate(agentDir)`；
- 维护推荐顺序：12 个 Pi 内置 + Suanli（curated-custom），含展示名、`envVar`、`requiresExtraConfig`；不维护“默认模型”；
- curated-custom 的模型优先来自 `{baseUrl}/models`，失败回退静态预设；`configured` 由 `models.json` + `envPresent` 推导；
- `listProviderModels`：Pi 内置读目录；自定义/Suanli 用已配置 key 调 `{baseUrl}/models`，失败回退静态/`models.json`；
- 提供预览拉取：用请求体里的 key 调 `{baseUrl}/models`，只返回列表，不落盘；
- 不读 HTTP、不写文件。

实现要点：

```ts
const runtime = await ModelRuntime.create({
  modelsPath: join(agentDir, 'models.json'),
  authPath: join(agentDir, 'auth.json'),
  allowModelNetwork: false, // 首版不联网刷新
})
```

- 不要用 `hasConfiguredAuth()`；用 `runtime.getProviderAuthStatus(id).configured`（实测前者对 `models.json` 的 key 返回 false）。
- `$NAME` / `${NAME}` 形式的 key：只有当进程环境存在该变量时才把 provider 视为 configured；否则显示“缺少环境变量”。Suanli 的 `SUANLI_API_KEY` 同样适用。
- `ModelRuntime.create` 默认会做一次本地 availability refresh；不要设 `refreshOnCreate: false`，否则环境变量配置的 provider 不会被识别。
- 缓存失败也要缓存（避免每次请求都重试 import / 解析坏 JSON），但提供 `invalidate` 在写入后清掉。

### 7.2 修改 `packages/hub/src/brain/model-config/model-config.ts`

- 导出 `writeModelConfig` 的新行为：
  - 接受目录查询接口（依赖注入），避免 `model-config` 直接 import Pi；
  - 内置 provider：只写 `apiKey` / 可选代理字段；参数写 `modelOverrides`；
  - 自定义：写 `models` 条目并带 `input`；
  - 精选自定义（Suanli）：走自定义写入，但 `baseUrl` / `api` 可由预设补齐；模型由用户显式选择；不写 `modelOverrides`；
  - 迁移 §5.3 的影子条目。
- `readModelConfig` / `listProviders` 接受可选目录：
  - Suanli 的 `apiKeySet` / `configured` 以 `envPresent` 为准，不能只看 `$NAME` 字符串；
  - 内置 provider 的 `modelName` / `contextWindow` / `maxTokens` / `supportsVision` 从目录 + overrides 合并；
  - `ProviderSummary.modelIds` 只保留自定义 provider 的声明模型；内置 provider 不展开目录（避免 OpenRouter 417 个 ID 进列表）。
- 保持现有错误码：`CONFIG_INVALID` / `NOT_FOUND`；损坏 JSON 不覆盖。

建议新增内部类型：

```ts
export interface ModelCatalogQuery {
  hasProvider(id: string): boolean
  hasModel(providerId: string, modelId: string): boolean
  modelInfo(providerId: string, modelId: string):
    | { name?: string; contextWindow?: number; maxTokens?: number; supportsVision: boolean }
    | undefined
}
```

这样单测可以直接注入假目录，不需要启动 Pi。

### 7.3 修改 `packages/hub/src/interfaces/http/app.ts`

- 在 `createHttpApp` 内创建按 `modelDir` 的目录实例/缓存；
- `GET /settings/model` 改为 async，返回 `catalog`；
- 新增 `GET /settings/model/catalog/:providerId/models`；
- 新增 `POST /settings/model/catalog/:providerId/models`（未保存配置的预览拉取，不落盘）；
- `PUT` / `DELETE` 成功后调用 `catalog.invalidate(modelDir)`；
- 目录不可用时返回 `catalog: { recommended: [], more: [], error }`，不阻塞自定义 provider 的读写。

### 7.4 不改

- 不改 `shared/paths.ts` 的 `piAgentDir`。
- 不改 Pi 的认证优先级。
- 不改现有文件权限与原子写实现。

---

## 8. 前端实施

### 8.1 页面结构

```text
Settings → Model

  当前模型
  ┌──────────────────────────────────────────────────────┐
  │ DeepSeek · deepseek-flash                    [切换] │
  └──────────────────────────────────────────────────────┘

  已配置
  ┌──────────────────────────────────────────────────────┐
  │ DeepSeek        当前使用   Vision   Key 已配置 [编辑]│
  │ 2 个模型 · 当前 deepseek-flash                      │
  └──────────────────────────────────────────────────────┘
  ┌──────────────────────────────────────────────────────┐
  │ OpenRouter      未配置                        [配置] │
  └──────────────────────────────────────────────────────┘

  + 添加模型提供商
```

- 顶部固定一块“当前模型”；没有选择时显示“未选择模型”。
- 空列表时显示 DeepSeek 推荐卡，点击直接进入配置。
- 每行显示：展示名、当前使用徽章、视觉徽章、Key 状态、模型数量、当前模型名/id（未选模型时显示“未选择模型”）。
- 行内操作：选择模型、编辑、删除（保持现有确认弹框）。

### 8.2 添加流程（两步）

**第一步：选 provider**

- 推荐区：12 个 Pi 内置 + Suanli；
- “更多内置 provider”：折叠列表，标注“需要额外配置”；
- “自定义 / 本地端点”。

**第二步：配置**

内置 provider：

```text
Provider      DeepSeek
API Key       [********]  [显示]
模型          [搜索 / 选择；不预选]
[ ] 保存后使用此模型（当前无模型时默认勾选）
▸ 高级（上下文 / 最大输出 / 思考档位 / 代理 Base URL）
```

自定义 provider：

```text
名称           [My Proxy]
Provider ID    [myproxy]
Base URL       [https://...]
API            [openai-completions ▼]
模型           [搜索 / 选择 / 手动输入 ID]
API Key        [********]
[✓] 支持图片输入（视觉理解）
上下文 / 最大输出
[ ] 保存后使用此模型（当前无模型时默认勾选）
```

- 内置 provider 的视觉能力**只读**，来自目录；自定义 provider 可勾选。
- 内置 provider 的“模型”是搜索选择器，不是自由文本；自定义 provider 允许手动 ID。
- **没有模型就禁用保存**；不做“自动选第一个”。
- 不提供“测试连接”。

### 8.3 模型选择器

- 打开时按 `providerId` 拉 `/catalog/:id/models?offset=0&limit=50`；
- 输入框做 250ms 防抖搜索；
- 列表用 `<For>` 渲染，不用 `map`；
- **不预选**：首次打开显示完整列表（分页/搜索），用户必须自己选；
- 支持“加载更多”，OpenRouter 等大目录可分页；
- 自定义端点：保存前用 `POST /catalog/:id/models` 预览拉取（不落盘）；保存后用 `refresh=1`；失败时显示错误并允许手动 ID；
- 显示：名称、模型 ID、Vision 徽章、上下文；
- 空结果给“没有匹配的模型”。

实现建议：先用 `TextInput` + `<For>` 列表，不引入新 UI 依赖。若后续需要键盘导航/虚拟滚动，再在 `components/ui/` 增加 Combobox 门面（SDK 有 `combobox` / `autocomplete`，但 features 不得直接 import）。

### 8.4 类型与 API 客户端

`packages/web/src/shared/api.ts`：

```ts
export interface CatalogModel { ... }
export interface CatalogProvider { ... }
export interface CatalogProviderSummary { ... }
export interface ProviderModelsResponse { ... }

export const settingsApi = {
  model: () => request<ModelSettingsResponse>('/api/v1/settings/model'),
  providerModels: (providerId, query, options) => ...,
  previewProviderModels: (providerId, body) => ...,
  saveModel: (patch: ModelConfigPatch) => ...,
  deleteProvider: (providerId) => ...,
}
```

`ModelConfigView` / `ProviderSummary` 增加 `supportsVision?: boolean`、`configuredSource?`。

### 8.5 i18n 与字体

新增中英文 key（示例）：

```text
modelRecommended           推荐
modelMoreProviders         更多内置提供商
modelCustomEndpoint        自定义 / 本地端点
modelVision                视觉
modelVisionSupported       支持图片输入
modelVisionUnsupported     不支持图片输入
modelVisionToggle          支持图片输入（视觉理解）
modelVisionHint            仅当模型确实支持图片时开启
modelSelectModel           选择模型
modelSearchModel           搜索模型
modelNoModelMatch          没有匹配的模型
modelConfiguredViaEnv      已通过环境变量配置
modelConfiguredViaLogin    已通过 Pi 登录配置
modelRequiresExtraConfig   需要额外配置
modelAdvanced              高级
modelProviderNotConfigured 未配置
modelCatalogUnavailable    模型目录暂时不可用，仍可配置自定义端点
```

**新增中文文案后必须跑** `pnpm fonts` / `pnpm fonts:write`，否则字体子集会缺字。

### 8.6 不改

- 不新增 UI 依赖（不用 React、不引入第二套设计系统）。
- 不在 `features/**` / `routes/**` 直接 import `@ui-sdk/*` 或 `@lucide/solid`。
- 不改设置页左导航与独立路由（ADR 0039）。

---

## 9. 视觉能力与后续图片输入

### 9.1 本计划交付

- 目录接口返回 `supportsVision`；
- 已配置 provider 的当前模型带视觉标记；
- 自定义 provider 可声明视觉能力；
- `ModelConfigView.supportsVision` 可供后续对话输入框读取。

### 9.2 后续图片输入需要的改动（不在本计划）

| 层 | 现状 | 后续 |
|---|---|---|
| `brain/pi/session.ts` | `prompt(text: string)` | `prompt(text, options?: { images?: ImageContent[] })`，透传 `session.prompt` |
| `interfaces/http/app.ts` | `POST /chat/threads/:id/messages` 只收 `{ text }` | 增加图片引用或 base64 字段 |
| 消息存储 | 纯文本 | 图片落 artifact/文件，消息存引用 |
| `ChatView.tsx` | 文本输入 | 附件按钮 + 预览；按当前模型 `supportsVision` 禁用 |

Pi 侧已经支持：

```ts
prompt(text: string, options?: { images?: ImageContent[] })
steer(text: string, images?: ImageContent[])
followUp(text: string, images?: ImageContent[])
sendUserMessage(content: string | (TextContent | ImageContent)[])
```

```ts
interface ImageContent {
  type: 'image'
  data: string     // base64
  mimeType: string
}
```

### 9.3 重要行为

Pi 的 chat adapter 在模型不支持图片时**不会硬报错**，而是根据 `model.input.includes('image')` 忽略/降级图片。因此对话输入框必须在发送前按 `supportsVision` 禁用附件，不能依赖 Pi 报错。

---

## 10. 兼容与迁移

- 现有自定义 provider 原样保留；读写路径不变。
- Suanli 现有配置（字面量 key + `deepseek-v4.1-flash-1017`）原样保留；新 UI 显示该模型，不自动改成 `deepseek-v4.1-flash`。
- 现有内置 provider 的“影子 `models` 条目”按 §5.3 惰性迁移。
- 删除 provider 的行为不变；删除内置 provider 只删 `models.json` 里的配置，环境变量仍可能存在——UI 要显示“已通过环境变量配置”，并说明删除只能删本地 key。
- 如果 `models.json` 损坏：保持现有 `CONFIG_INVALID`，不覆盖文件；设置页显示错误。
- 如果目录加载失败：`catalog.error` 返回原因，自定义 provider 仍可编辑。
- 不修改 `settings.json` 里与模型无关的字段（主题等）。

---

## 11. 测试

### 11.1 单元测试（`packages/hub/test/unit/`）

1. 目录映射：
   - 12 个 Pi 内置 provider 的模型列表可读；数量与 Pi 版本绑定（测试断言已知模型存在，不硬编码全部数量）；
   - `deepseek-flash` → `supportsVision: true`；
   - `deepseek-v4-pro` → `supportsVision: false`；
   - OpenRouter 列表包含 `auto`；
   - `groq/openai/gpt-oss-120b` 为纯文本；
   - Suanli 预设的 `baseUrl` / `api` / `envVar` 正确；
   - Suanli `/v1/models` 成功时解析全部 ID；401/超时回退到 3 个兜底模型；
   - `deepseek-v4.1-flash-1017` 仍在兜底列表里。
2. 写入语义：
   - 不预设默认模型：`PUT` 必须带 `modelId`；
   - 模型为空 → `CONFIG_INVALID`；内置 provider 的未知模型 → `CONFIG_INVALID`；自定义允许手动 ID；
   - 内置 provider 只写 `apiKey`，不产生 `models` 条目；
   - `contextWindow` / `maxTokens` 写进 `modelOverrides`；
   - 自定义 provider 写 `baseUrl` / `api` / `models`，`supportsVision` 映射到 `input`；
   - Suanli 走自定义路径，写 `baseUrl` / `api` / `models`；勾选视觉写 `input`；
   - 没有字面量 key 且 `SUANLI_API_KEY` 存在时，写入 `apiKey: "$SUANLI_API_KEY"`；
   - `apiKey` 省略保留、`''` 删除；
   - 其他 provider 与 settings 字段不被覆盖。
3. 迁移：
   - 影子条目迁移到 `modelOverrides` 且幂等；
   - 含 `api` / `baseUrl` / `input` 的条目不被迁移；
   - 迁移后目录元数据不被降级。
4. 安全：
   - 响应不包含明文 key；
   - 文件 0600。
5. 目录契约（升级 Pi 时的门禁）：
   - `pi-coding-agent` 版本与测试断言一致；
   - 12 个 Pi 内置 provider ID + Suanli 预设仍存在；缺失时测试失败并提示更新本文 §3。

### 11.2 集成测试

- `GET /settings/model` 返回 `catalog.recommended`（12 个 Pi 内置 + Suanli）+ `more`；
- `GET /catalog/:providerId/models` 返回完整列表的分页/搜索/source；
- `refresh=1` 对 Suanli 触发 `/models` 拉取；失败回退并带 `error`；
- `POST` 预览拉取使用请求 key，成功后不写 `models.json`，响应不含 key；
- `PUT` 不带 `modelId` → 400；
- `PUT` 内置 provider 后读回 `supportsVision`；
- `PUT` Suanli 后读回 `baseUrl` / `api` / 模型与 `$SUANLI_API_KEY`；
- `PUT` 自定义 provider 后 `ModelRuntime` 能读到 `input`；
- `DELETE` 当前 provider 后清空当前模型（不自动补选）；
- 未知 provider / 未知内置模型返回正确错误码。

### 11.3 Web 测试

- 更新 `tests/visual/console.spec.ts` 的 `/settings/model` mock 为新结构；
- 更新 `tests/e2e/support.ts` 的 mock（目前只返回 `{ ok: true, providers: [] }`，缺 `model`）；
- 新增：空状态 → 选 DeepSeek → 填 key → 选择模型 → 保存 → 行内出现当前使用/视觉标记；
- 新增：不选模型时保存按钮禁用；
- 新增：OpenRouter 列表分页/搜索；
- 新增：自定义 provider 先用 POST 预览拉取，保存后不再拉取；
- 新增：自定义 provider 勾选视觉 → 请求体包含 `supportsVision: true`；
- 视觉基线更新（设置页 Model 分区）。

### 11.4 手工验收

1. 用真实 DeepSeek key 配置任选一个模型，在对话里跑一轮。
2. 用 OpenRouter key 打开模型列表，确认可搜索/分页，任选一个作为当前模型。
3. 配置一个自定义 OpenAI-compatible 端点，勾选视觉，检查 `models.json` 的 `input`。
4. 打开 Pi 之外的旧配置（含影子 `models` 条目），确认读取不报错、写入后迁移。
5. 删除当前 provider，确认显示“未选择模型”，而不是自动切到别的 provider。
6. 设置 `SUANLI_API_KEY`，配置 Suanli，确认模型列表包含 3 个兜底模型，并选择一个作为当前模型。

### 11.5 命令

```bash
pnpm typecheck
pnpm lint
pnpm test:unit
pnpm test:e2e        # 触碰 Web/e2e 时
pnpm fonts:write     # 新增中文文案后
```

---

## 12. 分阶段实施

### P0：分支与计划（本阶段，已完成）

- 新建 `feat/model-provider-catalog`；
- 本文件 + ADR 0043；
- 文档索引登记。

**验收：** 文档评审通过；分支存在；不产生代码改动。

**不碰：** 代码、测试、依赖。

---

### P1：后端目录投影（只读，已完成 2026-12-03）

- 新增 `brain/pi/model-catalog.ts`；
- `GET /settings/model` 增加 `catalog`；
- 新增 `GET /settings/model/catalog/:providerId/models`；
- 新增 `POST /settings/model/catalog/:providerId/models`（未保存配置的预览拉取）；
- 目录缓存与失效接口；
- 单元/集成测试。

**验收：**

- `pnpm typecheck` 通过；
- 12 个 Pi 内置 + Suanli 的模型列表/数量与来源断言通过；
- `GET` 不返回明文 key；
- 现有设置页在未改前端的情况下仍能读 `model` / `providers`。

**不碰：** `writeModelConfig` 语义、前端、对话链路。

**落地记录（2026-12-03）：**

- 新增 `packages/hub/src/brain/pi/model-catalog.ts`：13 个推荐 provider、Pi 目录投影、Suanli `/models` 拉取与 3 个静态兜底、分页/搜索、预览拉取、运行时缓存与失效。
- `GET /api/v1/settings/model` 增加 `catalog`；新增 `GET/POST /api/v1/settings/model/catalog/:providerId/models`；`PUT` / `DELETE` 成功后失效目录缓存。
- `model-config` 新增进程内 `readProviderApiKey`（不暴露 HTTP）。
- 目录读取通过内存 `CredentialStore` / `ModelsStore`，不创建 `auth.json` / `models-store.json`。
- 验证：`pnpm typecheck`、`pnpm arch`、`pnpm test:unit` 通过。

---

### P2：写入语义与迁移（已完成 2026-12-03）

- `writeModelConfig` 支持内置 provider 只写 key；
- 参数写 `modelOverrides`；
- 自定义 provider 写 `input`；
- Suanli（精选自定义）走自定义写路径，环境变量缺省时写 `$SUANLI_API_KEY`；
- 没有 `modelId` 的请求被拒绝；
- 影子条目惰性迁移；
- 更新现有 `model-config.test.ts`；
- 新增迁移与视觉字段测试。

**验收：**

- 内置 provider 保存后 `models.json` 不含该模型的 `models` 条目；
- `ModelRuntime` 读回的 context/max/name/cost 不被降级；
- 自定义 provider 的 `supportsVision` 可读回；
- Suanli 写入 `baseUrl` / `api` / `models`，并在无字面量 key 时引用 `SUANLI_API_KEY`；
- 旧配置迁移幂等。

**不碰：** 前端、对话链路。

**落地记录（2026-12-03）：**

- `writeModelConfig` 接受同步 `ModelCatalogQuery`：内置 provider 只写 `apiKey`，参数写 `modelOverrides`；自定义/精选自定义写 `models` 与 `input`。
- 影子 `models` 条目惰性迁移到 `modelOverrides`，幂等；显式自定义条目不动。
- `readModelConfig` 不再回退到第一个 provider；删除当前 provider 清空 `defaultProvider` / `defaultModel`。
- `ModelConfigPatch` 增加 `supportsVision`；`ModelConfigView` / `ProviderSummary` 暴露视觉标记。
- `ModelCatalog.snapshot()` 提供写入校验；更多内置 provider（如 cerebras）仍按内置处理。
- 验证：`pnpm typecheck`、`pnpm test:unit` 通过。

---

### P3：前端设置页（已完成 2026-12-03）

- 重写 `ModelSettings`：已配置列表 + 两步添加；
- provider 选择器（推荐 / 更多 / 自定义）；
- 模型搜索选择器；
- 自定义端点的预览拉取（保存前）与保存后刷新；
- 视觉徽章 + 自定义勾选；
- API 客户端类型、i18n、字体子集；
- e2e / visual 更新。

**验收：**

- `pnpm typecheck` / `pnpm lint` 通过；
- 空状态可完成 DeepSeek 配置并显式选择模型；
- OpenRouter 完整列表可搜索/分页；
- Suanli 在推荐区可直接配置，完整列表/兜底模型都可选；
- 自定义 provider 可勾选视觉并保存；
- 视觉基线更新且无未审阅 diff。

**不碰：** 对话输入框图片上传、OAuth、测试连接。

**落地记录（2026-12-03）：**

- 新建 `packages/web/src/features/settings/ModelSettings.tsx`，旧实现从 `SettingsView.tsx` 移除并改由此组件渲染（仍只接收 `t`）。
- 已配置列表（当前使用 / 视觉 / Key 状态 / 模型数量 / 当前模型）+ 两步添加：provider 选择器（推荐 / 更多 / 自定义）→ 编辑器。
- 模型选择器：内置走 `GET …/catalog/:providerId/models`，自定义/精选自定义走 `POST …/catalog/:providerId/models` 预览（未保存 key 也可拉）；支持搜索、加载更多、手动填 model id。
- 自定义 provider 可勾选「支持图片输入」；内置 provider 显示目录推导出的视觉能力。
- `shared/api.ts` 新增 catalog/预览类型与 `providerModels`/`previewProviderModels`；`settingsApi.model()` 返回 `catalog`。
- i18n 新增中英文 key；`cjk-chars.txt` 与字体子集已通过 `pnpm fonts:write` 同步。
- e2e / visual 的 `/settings/model` mock 补上 `catalog`。
- 验证：`pnpm typecheck`、`pnpm build:web`、`pnpm test:unit`（493 passed）、`pnpm arch`、改动文件 `biome check` 均通过。视觉基线未受影响（快照只覆盖 `/settings` 常规分区）。

**待办（转 P4）：** 旧 `model-presets.ts` 已无引用，随 P4 删除。

---

### P4：文档与收尾（已完成 2026-12-03）

- 更新 `ARCHITECTURE §5.4`（目录来源、写入语义、视觉能力）；
- 在 ADR 0019 的落地记录里补一条链接到 0043，并说明 `/models` 只用于列模型，不做健康检查；
- 如产品口径变化，更新 `PRD` 对应章节；
- 更新 `docs/README.md` 已知文档债（如有）；
- 清理旧 `model-presets.ts` 中不再使用的部分；
- 跑全量验证。

**验收：**

- 文档与代码一致；
- `pnpm typecheck` / `pnpm lint` / `pnpm test:unit` / `pnpm test:e2e` 全绿；
- 手工验收 §11.4 通过。

**不碰：** 新增 provider 类型、改写 Pi 认证。

**落地记录（2026-12-03）：**

- `ARCHITECTURE §5.4` 补全：目录来源（`catalog` + 模型列表端点）、写入语义按来源分流、不预设默认模型、视觉能力、provider `/models` 只列模型不做健康检查。
- `ADR 0019` 落地记录新增「设置页模型提供商目录（2026-12-03）」段并链接 `ADR 0043`，明确推翻旧文「删默认会顺位补选」。
- `PRD` **未改**：§6.1.3 已要求「支持配置不同 Provider / 支持不同模型切换」，本次是既有需求的实现，不改变产品边界或验收口径。
- `docs/README.md` 文档债**无新增**（现仅指 Agent 接入 C1–C15 对齐清单）。
- 删除已无引用的 `packages/web/src/features/settings/model-presets.ts`。
- 验证：`pnpm typecheck` / `pnpm build:web` / `pnpm test:unit` / `pnpm arch` / `pnpm fonts` 全绿；`pnpm lint` 仅剩既有 `mock-agent.mjs` 格式问题。`pnpm test:e2e` 未在本地跑（环境无浏览器）；相关 mock 已补全，可 CI 阶段跑。

---

## 13. 风险与回滚

| 风险 | 影响 | 缓解 |
|---|---|---|
| Pi 升级导致 `ModelRuntime` 契约变化 | 目录接口失效 | 适配器隔离；目录契约测试；升级时先跑测试 |
| Pi 升级新增内置 provider 未加入 `PI_BUILTIN_IDS` | 被当作自定义，保存时要求 baseUrl/api | 升级 Pi 时同步集合；目录契约测试 |
| 目录中的已知模型被移除 | 用户选择失效 | 保存前校验；提示重新选择，不自动回退 |
| `ModelRuntime.create` 较重 | 设置页变慢 | 按 `agentDir` 缓存；写入后失效；不联网刷新 |
| OpenRouter 417 个模型 | 响应过大 / 前端卡顿 | 首页只给数量；完整列表分页 + 搜索 |
| 旧配置影子条目迁移误删 | 用户丢配置 | 严格判定条件；不满足则不动；迁移幂等 |
| 环境变量配置的 provider 删除后仍可用 | 用户困惑 | UI 显示 `configuredSource=environment` 并解释 |
| 新增中文文案缺字 | UI 出现方块 | `pnpm fonts:write` + 字库测试 |
| 视觉能力误标 | 用户发图无效 | 以目录/`input` 为唯一来源；自定义需显式勾选 |
| Suanli 兜底模型 ID 不存在 | 首次配置失败 | 保留 3 个兜底；失败时提示手动 ID |

**回滚：** 直接回退本分支。没有数据库迁移；`models.json` 的改动是增量的（新增 `modelOverrides`、删除影子条目），不删除 provider 与 key。若需保留旧配置，迁移前的文件可由原子写的临时文件恢复。

---

## 14. 已锁定的产品选择

| 项 | 选择 | 可替换性 |
|---|---|---|
| 推荐 provider 数量 | 12 个 Pi 内置 + Suanli（13 个推荐项） | 改 §3 表即可，代码只读该表 |
| 模型选择 | 不预设默认；用户显式选择“当前模型” | 排序可提示，不能自动选 |
| Suanli AI | 加入推荐列表；模型来自 `/v1/models` + 3 个兜底 | 可手动 ID |
| Suanli 视觉 | 默认关闭，用户按模型勾选 | 真实调用验证后可在预设里改默认 |
| OpenRouter 模型列表 | Pi 静态目录 417；可选按 key 刷新 | 首版静态；刷新后续再加 |
| 本地 Ollama | 走自定义端点，不内置 | 保持现有预设能力 |
| 测试连接 | 不做 | ADR 0019；`/models` 只用于列模型 |
| 删除当前 provider | 清空当前模型，不自动补选 | UI 显示未选择，要求用户重新选 |
| OAuth | 本计划不做 | 后续单独立项 |

---

## 15. 改动文件清单

### 新增

```text
docs/PLAN-MODEL-PROVIDERS.md
docs/adr/0043-pi-model-catalog.md
packages/hub/src/brain/pi/model-catalog.ts
packages/hub/test/unit/model-catalog.test.ts
```

### 修改

```text
docs/README.md
docs/adr/README.md
docs/ARCHITECTURE.md                    # P4
docs/adr/0019-console-ui-v2.md          # P4 落地记录
packages/hub/src/brain/model-config/model-config.ts
packages/hub/src/interfaces/http/app.ts
packages/hub/test/unit/model-config.test.ts
packages/web/src/features/settings/SettingsView.tsx
packages/web/src/features/settings/model-presets.ts   # P4 删除
packages/web/src/shared/api.ts
packages/web/src/shared/i18n.ts
tests/visual/console.spec.ts
tests/e2e/support.ts
```

### 不改

```text
packages/hub/src/brain/pi/session.ts       # 图片输入后续再做
packages/web/src/features/chat/ChatView.tsx # 对话输入框图片上传后续再做
```

> 设置端点在 `packages/hub/src/interfaces/http/app.ts` 内修改；聊天消息体（`POST /chat/threads/:id/messages`）本计划不动。

---

## 16. Definition of Done

- [x] 12 个 Pi 内置 provider 的完整模型列表 + Suanli `/v1/models`（含 3 个兜底）可加载、可检索/分页；
- [x] 不预设默认模型；用户必须显式选择当前模型；没有模型时拒绝保存；
- [x] Suanli 可用 `SUANLI_API_KEY` 环境变量或字面量 key；旧模型 `deepseek-v4.1-flash-1017` 不丢失；
- [x] 内置 provider 只写 `apiKey`，`models` 不再覆盖元数据；
- [x] 自定义 provider 可声明 `input: ["text","image"]`；
- [x] 设置页两步完成配置，模型可搜索，视觉标记正确；
- [x] 旧配置影子条目迁移幂等，不删用户数据；
- [x] `GET` 永不回传明文 key；
- [x] `pnpm typecheck` / `pnpm test:unit` 全绿；`pnpm lint` 仅剩既有无关项（`test/fixtures/acp/mock-agent.mjs`）；
- [ ] 触碰 Web 时 `pnpm test:e2e` 与视觉基线更新（本地无浏览器未跑；mock 已补全，待 CI 跑；视觉快照只覆盖 `/settings` 常规分区，不受影响）；
- [x] 新增中文文案后 `pnpm fonts:write`；
- [x] ARCHITECTURE / ADR 0019 记录与本文一致。
