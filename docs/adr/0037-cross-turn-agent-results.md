# ADR 0037：跨轮次的 Agent 原文可见性——快照只放清单，全文按需用元工具拉

- 状态：已接受（2026-11-30，方案 B 已落地）
- 日期：2026-11-30
- 关联：ADR 0022（对话是对话）、ADR 0024（回合与续跑）、ADR 0027（Brain 回合与派发语义）、ADR 0036（Brain 决定并行，多 Agent 同轮产出成为常态）

## 1. 背景

同一轮里多个 Agent 跑完后，Brain 已经能看到各自的完整回答（证据 16k）。但**跨轮次就断了**：

- `chat_threads` 只存**最近一次**的 `goalId / taskId`；
- `BrainInput` 只包含**当前 goal** 的 tasks/subtasks/executions；
- 会话历史 `history()` 只取 `kind in ('text','clarification')`，单条 4k、总预算 6k、24 轮（`chat-service.ts`）；
- ADR 0036 之后，多 Agent 回合的回答是 Brain 的汇总，**Agent 原文不再以 text 消息落进对话历史**——于是原文在下一轮完全不可见。

真实事故（会话语料）：用户先让 dsh / workbuddy 各自评审，然后说「只汇总这两份」。Brain 看不到原文，只能反复追问口径，最后**又派了 3 个子任务去 Agent 自己的会话目录里"把原文取回来"**（读 `~/.codebuddy/projects/...`），既慢又不可靠，其中一份还因为缺材料直接拒绝。整个对话因此断裂。

结论：这不是"预算调大一点"的问题，是**Brain 缺少一条读取本会话既有执行产物的正规通道**。

## 2. 决定

**快照只放清单，全文按需拉取。**

### 2.1 清单进快照（很小，且必须进 prompt）

`BrainInput` 新增：

```ts
history?: {
  /** 本会话此前成功执行的结果清单，最近在前。 */
  results: Array<{
    subtaskId: string
    taskId: string
    title: string
    agentName: string
    /** 该执行的最终回答有多少字（未截断时的真实长度）。 */
    chars: number
    /** 前 300 字，只为让 Brain 认出是哪份，不是给它的材料。 */
    preview: string
  }>
}
```

预算：最多 **8 条**、每条 preview **300 字**、整块不超过 **3k 字符**。超出的旧条目直接省略（不是截断成半句）。

### 2.2 全文用元工具按需拉取（不进 prompt）

新增元工具：

```
read_result({ subtaskId }) -> { title, agentName, chars, truncated, text }
```

- 返回该执行 `evidence.result` 的**完整文本**，上限与证据一致（16k），超长时 `truncated: true` 并给出真实 `chars`；
- 每次 Brain 回合最多调用 **3 次**（≈48k 字符上限）；超限返回 `{ error: 'read_limit_reached' }` 而不是静默截断；
- 找不到时返回 `{ error: 'result_not_found' }`，**不返回空字符串**（空串会被模型当成"原文是空的"）。

### 2.3 数据怎么到工具里（分层约束）

`brain/**` 不得 import `storage/**`（R2），而 `BrainInput` 是会被 `JSON.stringify` 进 prompt 的纯快照。所以分两条通道：

- 清单 → `BrainInput.history`（进 prompt，见 2.1）；
- 全文 → `BrainTurnContext`（**只给工具**）：`OrchestratorBrain.step(input, sink?, context?)` 增加第三个可选参数，形如 `{ results?: ReadonlyMap<string, string> }`。

`runtime/chat` 在开回合前只负责一件事：**找出本线程出现过的 task_id**（新模块 `runtime/chat/history-results.ts`）：

1. 从 `chat_messages` 取 `thread_id = ? AND task_id IS NOT NULL`，按时间倒序，最多 8 个，再并上 `thread.taskId`；
2. 把这组 id 作为 `historyTaskIds` 传给 `runGoalWithBrain` → `runBrainRound`。

组装放在 `runBrainRound` 里做：它本来就会 `loadState`（`brain-loop.ts:128`），用**同一份 state** 过滤 executions —— `status = 'succeeded'`、`taskId ∈ historyTaskIds`、`taskId ≠ 当前 goal 的任务`、`result` 非空 —— 再生成清单（preview 截 300）与全文映射，分别放进 `buildBrainInput({ history })` 与 `brain.step(input, sink, { results })`。**不额外 `loadState`。**

`hubagent run` / A2A 入口不传 `historyTaskIds`，行为与今天完全一致。

### 2.4 Brain 什么时候该拉（写进系统提示词）

- 用户的话指向"已经做过的工作"（刚才 / 之前 / 那份 / 再补一份 / 对比一下 / 汇总）时，**先 `read_result`**，不要重新派任务；
- 清单里有但拉不到，就如实说"这份原文没有留存"，**不得**用"重新跑一遍"冒充"取回原文"；
- **禁止**派 Agent 去读 Agent 自己的会话目录（`~/.codex`、`~/.codebuddy`、`~/.dsh` 等）来取回原文——那是越权且不稳定的做法，也是这次事故的直接原因。

## 3. 被否方案

0. **把 `delegate_task` 做成阻塞式工具，让结果直接作为工具返回值进上下文**（最直觉的方案，值得单独说明）。

   在“同步工具调用 + 常驻 session”的前提下它是对的，但这套实现有两个前提不成立：
   - `delegate_task` 只记 intent 就返回（ADR 0027 D1）；执行完由 Runtime 驱动**下一回合**，不是同一次调用返回；
   - `PiBrain.step` **每回合新建 session 并 dispose**，工具返回值只活在那一轮，跨轮无载体。

   要让这个方案成立，必须推翻两个已接受的决策：阻塞会长时间占住上下文与决策点租约（180s）、A2A 分钟级任务必超时、重启续跑失去落点（ADR 0027 的被否方案）；而 session 常驻会打破“每回合可重放”的前提（stateVersion 乐观并发）。
   因此本 ADR 保留异步架构，只把“结果以工具返回值形式进来”这件事**挪到需要的那一刻**；ADR 0027 的复审触发条件里已经包含“实测证明多回合读快照比单回合阻塞更贵”，到时候再议。

1. **把全文直接放进快照**：`buildBrainUserPrompt` 会把整个 `BrainInput` 序列化进 prompt，等于每回合重复几万字，成本和注意力都被稀释；而且多数回合根本不需要这些原文。
2. **只调大 `HISTORY_CHARS`**：对话历史是"用户说了什么 / 助手回了什么"，Agent 产物是证据。两者混在一个预算里，调大会挤掉用户意图，调小又会丢材料——问题定义本来就错。
3. **用 `transcriptRef` 续读**：那是原始 ACP 事件流（含工具调用、stdout），不是"最终回答"；体量大且需要新的读取器。PRD §6.5.8 已明确 transcript 默认不让 Brain 读。
4. **让 Brain 再派 Agent 去"取回原文"**：贵（完整一轮 ACP 会话）、慢、结果不可靠，且 Agent 会去翻它自己的私有目录。事故就是这条。
5. **新增 `chat_thread_tasks` 表**：更"正统"，但需要迁移 + 写路径维护；当前 `chat_messages.task_id` 已经覆盖每个 task（`onTaskCreated` 必写一条 `kind='task'` 消息）。等真的需要按 task 分页检索时再升级。
6. **做成 HTTP 端点给前端调用**：前端不需要这份数据（右栏已有"Agent 原文"），这是 Brain 的读取通道。

## 4. 后果

实施位置（2026-11-30 落地）：`brain/types.ts`（`HistoryResultRow`/`BrainHistory`/`BrainTurnContext`）、`brain/result-text.ts`（截断标记 → 真实字数）、`brain/snapshot.ts`、`brain/pi/meta-tools.ts`（`read_result` + 每回合 3 次上限）、`brain/pi/pi-brain.ts`、`brain/pi/prompt.ts`、`runtime/brain-loop.ts`（用已加载 state 组装目录）、`runtime/brain-run.ts`（`historyTaskIds` 透传）、`runtime/chat/history-results.ts`（目录构建）、`storage/queries/chat.ts`（`listChatThreadTaskIds`）、`runtime/chat/chat-service.ts`（开回合前取 taskId）。

- Brain 可以在"再补一份""对比一下"这类追问里读到真实原文，不必重跑；对话不再因为缺材料而反复确认。
- 每回合多一次内存过滤（executions 已在 `runBrainRound` 已加载的 state 里，不额外 `loadState`）；只有真正调用 `read_result` 时才把大文本交给模型。
- 清单有轻微 prompt 成本（≤3k 字符），远小于"把全文塞进去"。
- 会话很长时只保留最近 8 个 task；更早的原文仍在库/右栏里，只是 Brain 看不到——这是刻意的（避免无边界增长）。
- **人看的地方不靠这个通道**：控制台右栏运行详情的「Agent 原文」展开项直接读 `/api/v1/tasks/:id` 的 evidence，与 Brain 的读取互不影响。本 ADR 只解决“编排中枢看不看得到”。

## 5. 验证方式

| 断言 | 位置 |
|---|---|
| 清单按时间倒序、最多 8 条、preview ≤300 字、总长 ≤3k，超出丢弃而不是半句截断 | `packages/hub/test/unit/chat-history-results.test.ts` |
| `read_result` 返回完整文本（≤16k），超长带 `truncated` 与真实 `chars` | `packages/hub/test/unit/meta-tools.test.ts` |
| 一回合第 4 次调用返回 `read_limit_reached`；未知 id 返回 `result_not_found` | 同上 |
| `buildBrainUserPrompt` 不含任何执行全文（只含 preview） | `packages/hub/test/unit/brain.test.ts` |
| 不传 `history` 时快照与今天一致（`hubagent run` 回归） | `packages/hub/test/unit/brain-run.test.ts` |

## 6. 复审触发条件

1. 出现跨**线程**引用需求（"上周那个会话里的评审"）——需要会话级索引，本 ADR 只覆盖单线程；
2. 需要按 execution 取中间产物（不是最终回答），例如"第三步的 diff"；
3. `evidence.result` 的 16k 上限调整，或需要分页读取；
4. 实测发现 8 条清单/3 次读取不够用（或反过来，prompt 成本偏高）；
5. Agent 原文中开始承载结构性数据（需要按字段取而不是全文）。
