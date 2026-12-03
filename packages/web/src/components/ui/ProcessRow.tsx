import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'
import { Icon, type IconName } from './Icon'

/**
 * 过程流里的**一行**（v9 之后统一到这里）。
 *
 * 为什么必须只有一个组件：之前工具行是 `<details>` + 悬停出箭头，
 * 而思考/输出是 `line-clamp-2` + 「展开 / 收起」文字按钮——同一个过程里并存两套折叠语汇，
 * 相邻两行一个带 `>`、一个带「展开」，读起来像两个不同系统拼出来的。
 *
 * 现在的形态照 Agent 自己的 TUI（dsh 等）：
 *
 * ```text
 * [icon] 思考 · git status output empty? It printed nothing after git status. Maybe …
 * [icon] 运行命令 · List tracked files
 * ```
 *
 * 规则：
 * - **默认折叠**，折叠态**永远一行**；内容单行截断，完整文本进 `title` 兼作悬停提示。
 * - **只有可展开的行**才在悬停时把图标交叉淡入成箭头；展开后箭头旋转 90°。
 *   不可展开的行悬停不变形（没有箭头就没有"这里能点"的承诺）。
 * - 展开态由 `<details>` 的 DOM 持有：回合重建时 `For` 按消息对象复用节点，展开不会丢。
 */

export interface ProcessRowProps {
  /** 18px 槽位里的类型图标。 */
  icon: IconName
  /** 类型标签（思考 / 输出 / 计划…）；不给就不显示前缀。 */
  label?: string
  /** 内容原文：折叠态取其中一行，展开态由 `children` 决定怎么画。 */
  summary: string
  /**
   * 展开态隐藏摘要。正文类行（思考 / 输出）展开后正文已在 `children` 里完整展示，
   * 头部再留摘要就是重复；工具行的展开内容是命令 / 输出明细，标题应保留，
   * 所以只有正文类行设这一项。
   */
  dedupe?: boolean
  /**
   * 这一行是"正在发生的那一行"。
   *
   * 折叠态改为显示**最后一行**内容——流式追加时它才跟得上最新一句话；
   * 已收尾的行显示**第一行**，保留主语。
   */
  live?: boolean
  /** 等宽字体（命令 / 路径）。 */
  mono?: boolean
  /** 还在跑：图标位置换成转圈，跑完就恢复图标（不写「已完成」）。 */
  busy?: boolean
  /** 图标颜色；只用于失败 / 完成 / 等待这几个语义状态。 */
  tone?: 'default' | 'danger' | 'success' | 'warning'
  /** 展开后的内容；不给表示不可展开。 */
  children?: JSX.Element
}

/** 去掉 markdown 前缀，免得折叠行里出现一堆 `##` / `-`。 */
function clean(line: string): string {
  return line.replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|>\s+)/, '').trim()
}

function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const value = clean(line)
    if (value !== '') return value
  }
  return ''
}

function lastLine(text: string): string {
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const value = clean(lines[index] ?? '')
    if (value !== '') return value
  }
  return ''
}

const TONES = {
  default: 'text-icon',
  danger: 'text-danger',
  success: 'text-success',
  warning: 'text-warning',
} as const

export function ProcessRow(props: ProcessRowProps) {
  const tone = (): string => TONES[props.tone ?? 'default']

  return (
    <Show
      when={props.children !== undefined}
      fallback={
        <div class="flex items-start gap-2">
          <span class={`mt-[2px] grid size-[18px] shrink-0 place-items-center ${tone()}`}>
            <StepMark busy={props.busy === true} icon={props.icon} />
          </span>
          <StepText
            label={props.label}
            summary={props.summary}
            live={props.live === true}
            mono={props.mono === true}
            dedupe={props.dedupe === true}
          />
        </div>
      }
    >
      <details class="group/row">
        <summary class="flex cursor-pointer list-none items-start gap-2 [&::-webkit-details-marker]:hidden">
          <span class={`relative mt-[2px] grid size-[18px] shrink-0 place-items-center ${tone()}`}>
            <span class="grid place-items-center transition-opacity group-hover/row:opacity-0 group-open/row:opacity-0">
              <StepMark busy={props.busy === true} icon={props.icon} />
            </span>
            <Icon
              name="chevronRight"
              size={11}
              class="absolute opacity-0 transition-all group-hover/row:opacity-100 group-open/row:rotate-90 group-open/row:opacity-100"
            />
          </span>
          <StepText
            label={props.label}
            summary={props.summary}
            live={props.live === true}
            mono={props.mono === true}
            dedupe={props.dedupe === true}
          />
        </summary>
        <div class="mt-1.5 ml-[26px]">{props.children}</div>
      </details>
    </Show>
  )
}

/**
 * 图标位：在跑时是转圈。
 *
 * 必须用 `Show` 切换，而不是「每次渲染返回一个新元素」：流式输出时消息对象每
 * 80–400ms 变一次，若这里的 `<span>` 被重建，CSS 动画会从 0 重播——
 * 表现就是“转圈永远只转一半、像被中途重置”。
 */
function StepMark(props: { busy: boolean; icon: IconName }) {
  return (
    <Show when={props.busy} fallback={<Icon name={props.icon} size={12} />}>
      <span
        class="size-[10px] animate-spin rounded-full border-[1.5px] border-line-strong border-t-ink-3"
        aria-hidden="true"
      />
    </Show>
  )
}

/** 行文字：类型标签 + 摘要。只在原节点上改文本，不重建。 */
function StepText(props: {
  label?: string
  summary: string
  live?: boolean
  mono?: boolean
  dedupe?: boolean
}) {
  const first = (): string =>
    props.live === true ? lastLine(props.summary) : firstLine(props.summary)

  return (
    <span class="min-w-0 flex-1 truncate" title={props.summary}>
      <Show when={props.label}>
        {(label) => (
          <>
            <span class="text-ink-3">{label()}</span>
            <span class={`text-ink-3 ${props.dedupe === true ? 'group-open/row:hidden' : ''}`}>
              {' · '}
            </span>
          </>
        )}
      </Show>
      {/*
       * 正文类行（`dedupe`）：展开后正文已在下面铺开，这一行再留摘要就是重复，
       * 所以展开态藏起摘要；工具行不去重，展开后标题仍保留。
       */}
      <span
        class={`${props.dedupe === true ? 'group-open/row:hidden' : ''} ${
          props.mono === true ? 'font-mono text-badge text-ink' : 'text-ink'
        }`}
      >
        {first()}
      </span>
    </span>
  )
}
