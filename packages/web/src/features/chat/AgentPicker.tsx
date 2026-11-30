import { For, Show } from 'solid-js'
import { AgentAvatar } from '../../components/ui/AgentAvatar'
import { Icon } from '../../components/ui/Icon'
import type { AgentRow } from '../../shared/api'
import { statusKey, type Translator } from '../../shared/i18n'

/**
 * 「本次会话能派给谁」——输入框底部那个漏斗换成的东西（ADR 0038）。
 *
 * 只有一件事要配：**扇出范围**。验收命令已经从契约里删掉：跑完是否算完成
 * 由 Agent 自己收尾 + 证据决定，判断交给人或另派一个复核 Agent。
 *
 * 选择**立刻**落库到这条会话（`PATCH /chat/threads/:id`），没有「保存」按钮：
 * 它是会话级偏好，不是表单提交。空选择 = 全部可用 Agent。
 */
export interface AgentPickerProps {
  agents: readonly AgentRow[]
  /** 当前会话圈定的 Agent 名；空 = 全部。 */
  selected: readonly string[]
  t: Translator
  onToggle: (name: string) => void
  onClear: () => void
  onClose: () => void
}

export function AgentPicker(props: AgentPickerProps) {
  return (
    <>
      {/* 透明遮罩只负责「点外面关掉」，不挡输入框的键盘操作。 */}
      <div class="fixed inset-0 z-[60]" aria-hidden="true" onClick={() => props.onClose()} />
      <div
        class="hx-pop-in absolute bottom-[calc(100%+6px)] left-0 z-[70] w-[252px] rounded-panel border border-line bg-surface p-1.5 shadow-popover"
        role="dialog"
        aria-label={props.t('agentScope')}
      >
        <div class="flex items-baseline gap-1.5 px-1.5 pt-0.5 pb-1">
          <span class="text-badge font-semibold text-ink-2">{props.t('agentScope')}</span>
          <span class="min-w-0 flex-1 truncate text-badge text-ink-3">
            {props.t('agentScopeHint')}
          </span>
        </div>

        <Show
          when={props.agents.length > 0}
          fallback={<p class="px-1.5 py-2 text-badge text-ink-3">{props.t('noAgents')}</p>}
        >
          <div class="max-h-[240px] overflow-y-auto">
            <For each={props.agents}>
              {(agent) => {
                const picked = (): boolean => props.selected.includes(agent.name)
                return (
                  <button
                    type="button"
                    class={`flex w-full items-center gap-2 rounded-control px-1.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
                      picked() ? 'bg-active' : 'hover:bg-hover'
                    }`}
                    aria-pressed={picked() ? 'true' : 'false'}
                    onClick={() => props.onToggle(agent.name)}
                  >
                    <AgentAvatar name={agent.name} size={18} />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-meta font-medium text-ink">
                        {agent.name}
                      </span>
                      <span class="block truncate text-badge text-ink-3">
                        {props.t(statusKey(agent.status))}
                      </span>
                    </span>
                    <Show when={picked()}>
                      <Icon name="check" size={12} class="shrink-0 text-accent" />
                    </Show>
                  </button>
                )
              }}
            </For>
          </div>
        </Show>

        <div class="mt-1 flex items-center border-t border-line pt-1">
          <button
            type="button"
            class="w-full rounded-control px-1.5 py-1 text-left text-badge text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            onClick={() => props.onClear()}
          >
            {props.t('agentScopeClear')}
          </button>
        </div>
      </div>
    </>
  )
}
