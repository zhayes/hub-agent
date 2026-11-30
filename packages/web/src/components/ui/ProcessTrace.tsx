import type { JSX } from '@solidjs/web'
import { Icon } from './Icon'

export interface ProcessTraceProps {
  /** 这一段是什么，例如「执行过程」。已经翻译好。 */
  title: string
  /** 「7 步 · 用时 1:12」或「2/3 · 1:12」。 */
  meta?: string
  /**
   * 标题右侧的槽位（身份位）。
   *
   * 渲染在弹性空隙**之前**：身份跟在同一行文字后面，
   * 而不是被推到行尾——「状态 → 进度 → 谁在跑」从左到右读一次就够。
   */
  trailing?: JSX.Element
  /**
   * 是否展开。**受控**：状态由调用方保存。
   *
   * 回合块每次进度更新都会被重建，组件内部的 signal 会被重置——
   * 那正是“展开后一有新步骤就跳回默认值”的原因。所以这里不持有状态。
   */
  open: boolean
  onToggle: () => void
  children?: JSX.Element
}

/**
 * 过程流（v8/v9 终稿，PLAN-CONSOLE-INTERACTION §3.5）。
 *
 * - **默认折叠**：过程是记录，不是现场；展开后由调用方记住用户的选择。
 * - **展开区有限高**：超过 `max-h` 内部滚动，长任务不会把输入框挤出屏幕。
 * - **不画横线**：节奏靠留白与分组空隙，行内状态用 `· 完成` 而不是另起一列。
 * - **箭头在最左**：与步骤的 18px 身份位对齐，整列读起来是一条竖线。
 * - 无卡片、无底色：过程是记录，不该和「要你拍板」抢体积。
 */
export function ProcessTrace(props: ProcessTraceProps) {
  return (
    <div>
      <button
        type="button"
        class="group/proc flex w-full items-center gap-2 rounded-control py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        aria-expanded={props.open ? 'true' : 'false'}
        onClick={() => props.onToggle()}
      >
        <span class="grid size-[18px] shrink-0 place-items-center text-ink-3" aria-hidden="true">
          <Icon
            name="chevronRight"
            size={11}
            class={`transition-transform duration-150 ${props.open ? 'rotate-90' : ''}`}
          />
        </span>
        <span class="shrink-0 text-meta font-medium text-ink-2">{props.title}</span>
        {props.meta === undefined ? null : (
          <span class="shrink-0 text-badge tabular-nums text-ink-3">{props.meta}</span>
        )}
        {props.trailing}
        <span class="flex-1" />
      </button>
      {props.open ? (
        <div class="mt-1 max-h-[min(45vh,520px)] overflow-y-auto overscroll-contain pr-1 pl-[26px]">
          {props.children}
        </div>
      ) : null}
    </div>
  )
}
