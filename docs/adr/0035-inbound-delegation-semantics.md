# ADR 0035：入站委托语义——每任务一个 worktree，接收方只保证执行与交付

- **状态：** 已接受（2026-11-29 落地）
- **日期：** 2026-11-29
- **相关：** ADR 0007（验收决定成功）、ADR 0026（A2A 监听）、ADR 0031（只承诺能执行的事）、`docs/PLAN-A2A-CONNECTIONS.md` §4.8
- **证据：** `runtime/a2a-runner.ts`、`runtime/a2a-recovery.ts`、`runtime/workspace/{session,lease}.ts`、迁移 `027-a2a-connections`；单测 `a2a-inbound / a2a-recovery / remote-timeout`

---

## 1. 背景

A2A 入站把远端任务接到本地 `runGoalWithBrain` 时，旧实现有三处会导致“连上了但一定失败”：

1. 工作区是 daemon 的启动目录（`process.cwd()`），远程任务写进 `ha web` 所在目录；
2. Agent 必须恰好一个，多 Agent 机器直接 `NO_AGENT_AVAILABLE`；
3. 不传 `checks` → 本地判定 `manual_required` → 被映射成 A2A `FAILED`，活干了对方却看到失败。

同时缺少两件收尾：B 重启后入站任务永久 `WORKING`；A 侧没有远端截止时间，永不升级。

## 2. 决策

### 2.1 接收方自己声明 Agent、仓库与验收命令

新增 `a2a_inbound_settings`（单行）：`agent_name / repo_root / checks_json`。

- Agent：指定名字就用它；未指定且只有一个 Agent 用它；多个则失败 `NO_AGENT_CONFIGURED`——**不猜**。
- 仓库：必填、绝对路径、必须是 git 仓库；否则 `WORKSPACE_NOT_CONFIGURED`。
- 验收命令：可选，只是“额外命令”；**始终**先带 `diffScope(['.'])`。

### 2.2 每个入站任务一个 worktree

- `createWorktreeSession()` 每任务建一个 worktree + 租约，任务之间互不覆盖。
- `onTaskCreated` 把 `task_id` 回填到 `workspace_leases`，于是 `task clean` 也能按 task 找到并清理它。
- worktree 在任务结束后**保留**供审计；只释放租约、回收 git host。

### 2.3 接收方只保证“执行完成 + 交付物完整”，验收在发起方

- B 侧 `diffScope` 通过 → 回 `COMPLETED` 并附完整 diff；`fail` → `FAILED`。
- `manual_required`（含被截断的 diff）**不假装成功**：不把 `INPUT_REQUIRED` 当作结果（那会让 A 再发一次消息重跑），直接按失败回报，让 A 转人工。
- A 侧收到 `COMPLETED` 但没有可用 patch 时转人工；**绝不在未改动的 worktree 上跑检查判成功**。

### 2.4 恢复与截止时间

- B 启动时 `failInterruptedA2aTasks()` 把 `SUBMITTED/WORKING` 收敛为 `FAILED`（同事务更新 `state` 与 `task_json`）；`INPUT_REQUIRED` 保留。
- A 侧提交时写 `remote_task_refs.deadline_at = now + remoteTaskTimeoutMs`（默认 2h）。超时 → 关单 `unknown` + `remote_timeout` 决策点 + 交人工，**不重发**。旧行按 `created_at + 默认值` 推算。
- 入站并发上限 `maxInboundConcurrency`（默认 2），超限直接 `A2A_BUSY`，不排队。

## 3. 被否方案

- **继续用 daemon cwd 当工作区。** 已经真实发生过“远程任务写进我们自己的仓库”。
- **多 Agent 时自动挑第一个。** “替别人选一个 Agent 跑他的活”比拒绝更危险，且结果不可预期。
- **不给默认 `diffScope`、保持 `manual_required`。** 对方永远看到失败；这不是保守，是把可判定的情况判错。
- **把 `manual_required` 映射成 A2A `INPUT_REQUIRED`。** 语义是“等回答后继续跑”，而这里需要的是“交人来验收”，会让 A 误以为可以续跑。
- **超时后自动重发。** 远端可能已经在执行；重发会制造两份改动（PRD §7.6.4）。
- **入站任务排队而不是拒绝。** 远端会以为已受理并等待一个可能很久的结果；显式 `A2A_BUSY` 更诚实。

## 4. 后果

**正面**

- 多 Agent 机器可以接活，且不会把任务写进无关目录。
- 入站有了真实的可判定结论（diffScope + 可选命令），不再一律失败。
- 进程重启、网络中断都有确定性收口，不会出现永久 `WORKING` 或无限轮询。

**负面 / 必须承担**

- 接收方需要先配置仓库与 Agent，否则入站以稳定错误码失败——这是**配置前提**，不是缺陷。
- 每任务一个 worktree 会占磁盘，依赖 `task clean` / `gc` 回收。
- B 的 diffScope 通过不代表任务做成；A 必须自己应用 patch 并跑检查，跨机验收成本高于本机。

## 5. 复审触发条件

- 出现“入站任务大量堆积 worktree 撑爆磁盘” → 先做自动 `gc`，再考虑共享 worktree（需另议互斥）。
- 需要支持“接收方也必须本地验收” → 这会让 B 拥有最终判决权，与 ADR 0007 冲突，必须重新设计责任边界。
- 截止时间默认值在真实使用中明显过短/过长 → 调整为按 peer 或按任务类型配置。
