# 0041：以 runs 为执行事实，删除任务状态机

- 状态：已采纳（2026-12-01）
- 取代：0007（运行时验收）、0008（脚本化 brain）、0010（失败恢复）、0013（自动重试）、0014（选择引擎）中与任务域状态机耦合的部分

## 背景

旧模型把「一次 agent 尝试」和「一份工作」压进同一棵树：
`goal → task → subtask → execution → verification → approval`。

后果：

1. 一次运行失败即整条任务判死，错误只落在会话里，外部无感知。
2. 状态可回退（execution 反复 running），导致「第一次为什么失败、当时用哪个模型」不可追溯。
3. 重试无法换模型：直接改 execution 会与历史证据冲突。
4. 失败处理要先建 Task，于是「已有任务记录 = 可能有副作用 = 不自动重试」。

## 决策

1. `runs` 是**一次尝试的不可改写事实**，线性状态，终态不回退；重试 = 新 run。
2. 删除任务树与 projection/rebuild；不做事件重放。
3. 编排交给 Pi（原生 tool call），工具是唯一副作用入口，全部 fail-closed。
4. 计划（`jobs.plan_json`）是模型的私有数据，runtime 不解析。
5. 交互与批处理共用 thread + runs；「转后台」= thread 挂 `job_id`。
6. A2A 的 `remote_*` 预留为 `runs.executor_kind='peer'`，对外协议不变。

## 后果

- 失去：任务级审核队列、跨 attempt 的状态保证、projection 缓存。
- 得到：失败可换模型续跑、重启可恢复、跨机器与本地混排、代码量与状态数大幅下降。
- 兜底：不再依赖状态机之后，**成本止损只靠 `provider_quota` 与「连续 3 次无 diff」**；任何实现都不得移除这两条。

详见 `docs/REFACTOR-RUNS.md`。
