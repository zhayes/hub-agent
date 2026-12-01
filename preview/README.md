# Web Console previews

Standalone HTML previews for the Signal Console direction. Mock data only; no API calls.

## Chat v2 — theme / i18n / collapse

```bash
open preview/web-chat-v2.html
# light + Chinese:
open 'preview/web-chat-v2.html?theme=light&lang=zh'
# collapsed sidebars:
open 'preview/web-chat-v2.html?left=collapsed&right=collapsed'
# approval thread:
open 'preview/web-chat-v2.html#t2'
```

What this version adds:

- System / Light / Dark theme cycle (bottom-left moon/sun icon)
- English / 中文 toggle (language icon)
- Collapsible Threads and Context panes (buttons in conversation header)
- No decorative selection borders; selected thread uses background + weight
- Higher-contrast dark tokens; light tokens with `light-dark()`
- IME-safe Enter submit in the composer
- Inline icons for theme, language, collapse, copy

## Chat v1

```bash
open preview/web-chat.html
```

## Tasks / Agents / Approvals

```bash
open preview/web-console.html
open 'preview/web-console.html#agents'
open 'preview/web-console.html#approvals'
```

Production implementation plan: `docs/WEB-CONSOLE-PLAN.md`.

## Chat v2 visual refinements (same file)

- Composer has no decorative border; uses surface background.
- Primary actions are icon-only: Run/Ask mode, Send, New, Open task, Copy, Collapse.
- Threads and Context each have a collapse control in their header; the conversation header keeps both toggles.
- Collapsed Context exposes a clickable vertical rail.

## 调度台（Agent 活动）· 2D

生产页 `/agents` 是传送带（v10 设计稿）：`docs/design/agents-stage-v10.html`，
说明见 `docs/design/agents-stage.md`，决策见 ADR 0042。

```bash
open 'docs/design/agents-stage-v10.html'
# 定格某一分钟：?t=748（= 12:28）；暗色：以上地址加 #dark
```

要点：

- 纯 CSS + DOM，无 WebGL、无 `three`；主线只看 `GET /api/v1/agents/activity`。
- 一条会走的传送带 = 时间轴：任务按 `started_at` 落位、随时刻左移，同一 10 分钟格叠成一摞。
- 不写字：状态靠位置、明暗、边框与状态点；空窗口时页面才补一句说明。
- 只动真数据：货位来自 run 的 `started_at`，吊索来自 `status = running`，不造假进度。
