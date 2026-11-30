import { Show } from 'solid-js'
import { Icon } from '../../components/ui/Icon'
import type { AttentionItem } from '../../shared/attention'
import type { Translator } from '../../shared/i18n'
import { DecisionBody } from '../inbox/DecisionBody'

export interface RunDockProps {
  /**
   * 本会话（同一 task）里待你仲裁的事。
   *
   * 空数组时调用方**不渲染**这个 dock：在跑时 lane 就在正文里，
   * 跑完更不需要一个容器；只有「轮到你」才值得占输入框上方这一行。
   */
  approvals: AttentionItem[]
  open: boolean
  onToggle: () => void
  onApprove: (approvalId: string) => void
  onReject: (approvalId: string) => void
  t: Translator
}

function approvalMeta(props: RunDockProps): string {
  return props.approvals.length === 1
    ? props.t('dockApprovalOne')
    : props.t('dockApprovals', { count: props.approvals.length })
}

/**
 * 输入框上方的决策体（v9 §3.7.3 收窄后的形态）。
 *
 * 对话回答「发生过什么」，lane 回答「谁在做什么」，
 * **只有「轮到你」需要一个额外的容器**——所以这里只放待你拍板的事，
 * 不再复述「谁在跑」（那份信息正文里的 lane 已经有了，重复一遍就是第二套算法）。
 *
 * 它本身是一张卡片——否则会和对话、输入框糊成一片；卡片只有一层：内部不套框。
 */
export function RunDock(props: RunDockProps) {
  return (
    <section class="mx-auto mb-2 w-full max-w-[720px] px-0" aria-label={props.t('dockTitle')}>
      <div class="rounded-panel bg-accent-soft px-3 pt-2 pb-2.5">
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-control px-1 py-0.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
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
          <span class="shrink-0 text-meta font-medium text-warning">
            {props.t('chatTurnWaiting')}
          </span>
          <span class="flex-1" />
          <span class="shrink-0 text-badge tabular-nums text-ink-3">{approvalMeta(props)}</span>
        </button>

        <Show when={props.open}>
          <div class="px-1 pb-1">
            <Show when={props.approvals[0]} keyed>
              {(item) => (
                <DecisionBody
                  item={item}
                  t={props.t}
                  onApprove={props.onApprove}
                  onReject={props.onReject}
                />
              )}
            </Show>
          </div>
        </Show>
      </div>
    </section>
  )
}
