# HubAgent 文档索引

这份索引回答一个问题：**要改某个东西，应该看/改哪份文档。**
同一件事只在一份文档里写全，其他位置只放结论和链接——避免同一条规则散落在 PRD、PLAN、ADR、UI-SPEC 里各说一套。

## 入口

- 在仓库里动手之前先读 [AGENTS.md](../AGENTS.md)：分层规则、硬性约束、常用命令。
- 产品口径有冲突时，**PRD 优先**；实现方式以 ARCHITECTURE 为准；进度以 PLAN 为准。

## 文档地图

| 文档 | 回答什么问题 | 什么时候必须更新 |
|---|---|---|
| [README.md](../README.md) | 给使用者：安装、`ha web`、扫描/接入、限制 | 用法或限制变化时 |
| [AGENTS.md](../AGENTS.md) | 在这个仓库里怎么干活：依赖规则、Solid 纪律、常用命令 | 命令/目录结构/硬性约束变化时 |
| [PRD.md](PRD.md) | 产品边界、版本范围、验收标准、状态机与不变量 | 产品行为或验收口径变化时 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 分层、进程模型、数据与接口的落地方式 | 跨层接口/进程模型变化时 |
| [PLAN.md](PLAN.md) | 里程碑顺序、门禁、每个 M 的实现进度 | 每个里程碑完成或范围调整时 |
| [PLAN-AGENT-ONBOARDING.md](PLAN-AGENT-ONBOARDING.md) | **Agent 接入**：内置目录、扫描、接入、`authenticate`、`ha web` | 接入规则/目录条目/状态机变化时 |
| [PLAN-A2A.md](PLAN-A2A.md) | **跨机器 A2A 编排**：远程委托、Peer 信任、Runtime 唤醒/恢复、Relay 与验收门禁 | A2A/Relay 设计、接口或实施顺序变化时 |
| [PLAN-A2A-CONNECTIONS.md](PLAN-A2A-CONNECTIONS.md) | **控制台跨机连接**：设置入口、探测/信任、监听与接收设置、入站执行修正 | 连接管理或入站执行语义变化时 |
| [PLAN-A2A-GAME-TEST.md](PLAN-A2A-GAME-TEST.md) | **A2A 游戏集成测试**：确定性裁判、双机对抗、跨机混合组队、故障注入与通过指标 | 游戏测试规则、拓扑或验收指标变化时 |
| [adr/0042-2d-dispatch-belt.md](adr/0042-2d-dispatch-belt.md) | 调度台（`/agents`）为什么是 2D 传送带、数据接口与删除 3D 的取舍 | 舞台形态或数据源变化时 |
| [PLAN-CHAT-UX.md](PLAN-CHAT-UX.md) | **对话页体验**：状态保持、消息层级、执行过程、授权卡片 | 对话页交互/数据源变化时 |
| [PLAN-CHAT-TURNS.md](PLAN-CHAT-TURNS.md) | 对话回合视图、右侧资源阅读器、流式与精确续跑 | 回合布局/资源预览/续跑语义变化时 |
| [PLAN-CHAT-ORCHESTRATION-UX.md](PLAN-CHAT-ORCHESTRATION-UX.md) | **多 Agent 调度的对话呈现**：按子任务分 lane、身份位、产物归属 | `RunProgressStep` 字段或过程流分组变化时 |
| [WEB-CONSOLE-PLAN.md](WEB-CONSOLE-PLAN.md) | 控制台前端的分阶段实施 | 控制台范围变化时 |
| [PLAN-CONSOLE-INTERACTION.md](PLAN-CONSOLE-INTERACTION.md) | **控制台交互重构**：信息架构、注意力模型、运行详情、分阶段门禁 | 控制台导航/交互口径变化时 |
| [PLAN-CROSS-MACHINE-WORKSPACE.md](PLAN-CROSS-MACHINE-WORKSPACE.md) | **跨机工作区（C 方案）**：快照随请求走、对端沙箱内执行、diff 回传落地；分阶段计划与失败矩阵 | 跨机委托的工作区来源/隔离/回收语义变化时 |
| [UI-SPEC.md](UI-SPEC.md) | 视觉令牌、布局、组件与可访问性规范 | 设计系统或页面规范变化时 |
| [REAL-HARNESS-BENCH.md](REAL-HARNESS-BENCH.md) | 真实 harness 的实测记录与命令 | 新增/复核真实 harness 时 |
| [BRAIN-PI.md](BRAIN-PI.md) | Brain 与 Pi SDK 的接入方式 | Brain 契约或 Pi 升级时 |
| [adr/](adr/) | 每个重要决定的背景、备选与被否方案 | 做新决定或推翻旧决定时 |
| [THIRD-PARTY.md](../THIRD-PARTY.md) | 第三方依赖与许可 | 依赖变化时 |

## 文档约定

1. **一个事实只写一处。** 需要重复时写结论 + 链接，不复制细节。
2. **改了行为就同 PR 改文档。** 包括 PLAN 里的“实现进度”，不要留到下一轮。
3. **不写死会漂移的数字。** 用例数、模块数以 `pnpm verify` 的实际输出为准，文档里只写“全绿”。
4. **文档与代码冲突先报告。** 按 AGENTS.md：先确认哪一边才是意图，再动手改。
5. **新增专项计划**命名 `docs/PLAN-<TOPIC>.md`，并登记到本索引；完成后在 PLAN.md 留一行指向它。

## 当前已知的文档债

见 [PLAN-AGENT-ONBOARDING.md §5](PLAN-AGENT-ONBOARDING.md) 的对齐清单（C1–C15），随实现进度逐条销账。
