# HubAgent 文档索引

这份索引回答一个问题：**要改某个东西，应该看/改哪份文档。**
同一件事只在一份文档里写全，其他位置只放结论和链接——避免同一条规则散落在 PRD、计划、ADR、UI-SPEC 里各说一套。

## 入口

- 在仓库里动手之前先读 [AGENTS.md](../AGENTS.md)：分层规则、硬性约束、常用命令。
- 产品口径有冲突时，**PRD 优先**；实现方式以 ARCHITECTURE 为准；进度以 [REFACTOR-RUNS.md](REFACTOR-RUNS.md) 与各自专项计划为准。

## 文档地图

| 文档 | 回答什么问题 | 什么时候必须更新 |
|---|---|---|
| [README.md](../README.md) | 给使用者：安装、`ha web`、扫描/接入、限制 | 用法或限制变化时 |
| [AGENTS.md](../AGENTS.md) | 在这个仓库里怎么干活：依赖规则、Solid 纪律、常用命令 | 命令/目录结构/硬性约束变化时 |
| [PRD.md](PRD.md) | 产品边界、版本范围、验收标准、状态机与不变量 | 产品行为或验收口径变化时 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 分层、进程模型、数据与接口的落地方式 | 跨层接口/进程模型变化时 |
| [REFACTOR-RUNS.md](REFACTOR-RUNS.md) | **runs-first 重构**：从「任务状态机」到「runs + tools」的分步实施、验收门禁与删除清单 | 重构分步/顺序/删除清单变化时 |
| [PLAN-MODEL-PROVIDERS.md](PLAN-MODEL-PROVIDERS.md) | **内置模型提供商**：12 个 Pi 内置 + Suanli 精选自定义、完整模型列表、用户选择当前模型、视觉能力与分阶段实施 | 模型设置 / Provider 目录 / 视觉能力变化时 |
| [PLAN-MODEL-UX.md](PLAN-MODEL-UX.md) | **模型选择进 Composer、设置只做配置**：当前模型与思考档、设置页去弹框平铺与搜索、自定义 provider 获取可用模型 | 模型选择位置 / 设置页模型交互变化时 |
| [UI-SPEC.md](UI-SPEC.md) | 视觉令牌、布局、组件与可访问性规范 | 设计系统或页面规范变化时 |
| [adr/](adr/) | 每个重要决定的背景、备选与被否方案 | 做新决定或推翻旧决定时 |
| [THIRD-PARTY.md](../THIRD-PARTY.md) | 第三方依赖与许可 | 依赖变化时 |

> **历史计划文档：** runs-first 清场（[REFACTOR-RUNS.md](REFACTOR-RUNS.md) 第 1 步）删除了旧世界的专项计划——`PLAN.md`、`PLAN-A2A*.md`、`PLAN-CHAT-*.md`、`PLAN-AGENT-*.md`、`PLAN-CONSOLE-INTERACTION.md`、`PLAN-CROSS-MACHINE-WORKSPACE.md`、`BRAIN-PI.md`、`WEB-CONSOLE-PLAN.md`、`REAL-HARNESS-BENCH.md`。文档与 ADR 里指向这些文件的失效引用已清理；遗留决定的结论以 [adr/](adr/) 与当前 [ARCHITECTURE.md](ARCHITECTURE.md) 为准。

## 文档约定

1. **一个事实只写一处。** 需要重复时写结论 + 链接，不复制细节。
2. **改了行为就同 PR 改文档。** 包括重构计划/专项计划里的“实现进度”，不要留到下一轮。
3. **不写死会漂移的数字。** 用例数、模块数以 `pnpm verify` 的实际输出为准，文档里只写“全绿”。
4. **文档与代码冲突先报告。** 按 AGENTS.md：先确认哪一边才是意图，再动手改。
5. **新增专项计划**命名 `docs/PLAN-<TOPIC>.md`，并登记到本索引（[文档地图](#文档地图)）。

## 当前已知的文档债

无独立清单。旧 runs-first 之前的历史计划文档已按 [REFACTOR-RUNS.md](REFACTOR-RUNS.md) 第 1 步删除，文档中指向它们的引用也已清理（见上文「历史计划文档」）。
