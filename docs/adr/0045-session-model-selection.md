# ADR 0045：模型与思考档按会话选择，设置页只做配置

- **状态：** 已接受（已落地）
- **日期：** 2026-12-04
- **相关：** ADR 0043（Pi 模型目录）、ADR 0019（设置页）、ARCHITECTURE §5.4、[PLAN-MODEL-UX](../PLAN-MODEL-UX.md)
- **证据：** `@earendil-works/pi-coding-agent@1.6.0` 的 `createAgentSession({ model, thinkingLevel })`（按会话覆盖、自动 clamp）；`@earendil-works/pi-ai` 的 `getSupportedThinkingLevels`；`models.json` 的 `reasoning` / `thinkingLevelMap`

## 背景

「当前模型」原先存在 Pi 的全局 `settings.json`（`defaultProvider` / `defaultModel` / `defaultThinkingLevel`），设置页里切换。问题是：

- 不同对话往往想用不同模型，全局一个值做不到；
- composer 才是「发这一轮」的地方，模型选择放在设置里要来回跳；
- 思考档与模型强相关，放在全局设置里同样别扭。

## 决定

1. **模型/思考档属于会话**：存 `chat_threads.run_settings`（JSON），无 schema 迁移。
2. **在 composer 选择**：对「下一回合」生效；Pi 每回合新建 session 时按它 `createAgentSession({ model, thinkingLevel })`。会话未选则回退 Pi 全局默认。
3. **设置页只做配置**，且**全内联、无弹框**：provider / Key / Base URL / 模型清单 / 视觉 / 思考档。
4. **思考档来源**：内置模型由 Pi 目录推导（只读）；自定义模型默认交给 Pi 的 provider 默认值（≈同名，覆盖到 `high`），不额外暴露 `thinkingFormat`。
5. 新增只读 `GET /api/v1/models/available` 供 composer 列「已配置 provider 的模型」。

## 被否方案

- **全局当前模型**（设置页里切换）：无法为不同对话分别选，且与 composer 的自然位置冲突。
- **composer 用弹框选择器**：与「全部内联、不要弹框」的产品要求冲突。
- **给自定义模型硬写 `thinkingLevelMap`**：绝大多数 OpenAI 兼容端点靠 Pi 的 URL 自动探测 + 默认值即可；硬写反而要用户理解传输细节。

## 后果

- `ChatRunSettings` 增 `model` / `thinkingLevel`；`PATCH runSettings` 必须**按字段合并**，否则改 Agent 范围会把模型冲掉。
- 设置页不再展示「当前模型」；`default*` 仅作为「会话未选」的兜底，不作为设置项。
- 自定义模型的逐模型思考档编辑（`thinkingLevelMap`）暂未开放，遇到非标准端点再补。

## 复审触发条件

- 需要「会话级」之外的更强隔离（如按工作区/按 Agent 固定模型）；
- 需要把 composer 的选择反向同步成 Pi 的全局默认；
- 真实自定义端点无法用「自动探测 + 默认值」跑通，必须暴露 `thinkingFormat`。
