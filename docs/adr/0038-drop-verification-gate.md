# ADR 0038：拆掉「验收门禁」——HubAgent 只派单收证据，不承担判定

- 状态：已接受（2026-12-01）
- 日期：2026-12-01
- 关联：ADR 0029 §2.4（Web 接管 CLI 能力）、ADR 0031（预算旋钮移出门禁）、ADR 0036（Brain 决定并行）

## 1. 背景

控制台的会话运行设置里有一个「验收命令」旋钮（ADR 0029 §2.4 的硬门禁之一）。实际使用两条结论：

1. **不会有人配它。** 它是线程级、藏在弹框里、要用户主动想起打开。真实会话里几乎恒为 0 条。
2. **配了也没有独立性。** 编码型 Agent（dsh / codex…）本来就在自己的循环里跑 `pnpm test`、看输出、自己修。运行时再跑一遍：同一个 worktree、同一批刚被这个 Agent 写过的代码**和测试文件**；它能改断言让命令变绿，`diffScope` 也拦不住。也就是「执行方独立」，但不是「判定依据独立」，更不是「证据独立」。

更糟的是判决机有一个洞：`verificationChecks()` **无条件**追加一条 `diffScope`，于是「0 条命令」永远走不到 `manual_required`，而是判 `pass`（`runtime/verify/runner.ts:220-222`），子任务直接进 `succeeded`。这恰好推翻 `acp-run.ts:133` 自己写的意图（「空 = 无法自动判定，verdict 为 manual_required」）。

真实工作方式不是这样：**Agent 跑完，人看一眼；或者把「检查」当成一个普通子任务派给另一个 Agent，取它的结论。** 这两件事都不需要 HubAgent 内置一个判定器。

## 2. 决定

**执行完成 = Agent 自己收尾（ACP `stopReason === 'end_turn'`）+ 采集到证据。不再由「检查是否通过」定义。**

1. 会话契约 `ChatRunSettings` **只保留 `agents`**（派单范围）。`verifyCommands` 删除；输入框底部的设置只剩「能派给谁」。
2. **没有显式检查时不跑验收**：不调用 Verification Runner、不写 `verification.recorded`、不判 verdict、不阻断流程，执行直接完成。界面也不许出现「验收通过」。
3. 保留 `succeeded 必须有证据` 这条不变量（`domain/invariants.ts:68`）：证据（diff / changedFiles / transcript / result）仍是事实来源，但**证据的存在**与「某一组检查过了」解耦。
4. **显式要求检查的调用方保持原语义**：CLI 的 `--verify-command`、A2A 请求方自带 `checks`、`llmReview` 类检查——跑了就出 verdict，没跑就不判定。
5. 文案改成事实陈述：「已完成 · 改动 N 个文件」「Agent 自跑 `pnpm test:unit` 通过（transcript）」，不再有「通过 / 未通过」这种由 HubAgent 代替项目下结论的说法。

## 3. 被否方案

- **保留弹框，改成从项目派生命令**（`package.json` 脚本 / `.hubagent/config.json`）。看起来聪明，实际是替项目决定"什么算过"，而且与 Agent 循环内的自检重复：项目约束文档（`AGENTS.md` / `package.json` / CI）已经存在，不需要第二份。真需要独立判定时，正确做法是**另派一个 Agent 去检查**——那是一个普通任务，不是框架能力。
- **空检查 → `manual_required`**。语义最正，但每个子任务都要人点一下才收敛，「一个会话派多个 Agent → 汇总成一份结论」这条主路径直接不可用。
- **保留 `diffScope` 当"通过"**。只证明"改动没越出工作区"，连"什么都没改"都通过。已有真实事故（Agent 文本写着 HTTP 401，界面报"验收 通过"）。

## 4. 后果

**正面**

- 契约更小（`ChatRunSettings` 只剩一个字段），不再有为"没人配的旋钮"服务的分支。
- 不会再出现"没人配 → 判通过"的假绿；也不会因为配了而多花一次全量测试的时间。
- 行为与真实工作方式对齐：Agent 自检 + 人工确认 / 复核 Agent。

**代价与需要同步的文档**

- PRD「验收不得自证」要重新表述为「**界面不得把 Agent 的自述当成结论**」。原文隐含"运行时必须跑检查"，现在把判定权交回人 / 复核 Agent。
- `docs/PRD.md` §硬门禁（Web 必须接管"验收命令"）、§会话运行设置、§1273（未配置验收命令的文案）需要改写。
- `docs/adr/0029-*.md` §2.4 的「验收命令 ✅ 会话运行设置的『验收命令』」需要改成「控制台不再承担；CLI `--verify-command` 保留，供自动化」。
- 无人值守的自动化路径若仍需硬判定，必须**显式**传 checks（CLI / A2A 仍可），不再有隐式默认。

**迁移**

- 旧库 `run_settings` JSON 里的 `verifyCommands` 读时忽略（`normalizeRunSettings` 容忍未知字段），不回写、不做数据迁移。
- `verification` 相关代码退化为"可选能力"：`runtime/verify/runner`、`resume-execution`、`remote-verify` 只在显式 checks 时启动，不再是控制台的必经路径。

## 5. 本轮不做（已排期）

- 把 `runtime/verify/**`、`acceptance.ts` 的门禁角色、`remote-verify.ts` 里"必经假设"彻底删除：需要同时改 20 个测试文件与 A2A 任务状态映射，单独一轮做。
- 从 transcript 的 `tool.call`（`title` / `toolKind` / `status` / 输出）里提取「Agent 自跑过什么命令」作为**证据**展示（不叫验收）。
