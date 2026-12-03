import { For, Show } from 'solid-js'
import { AgentAvatar } from '../../components/ui/AgentAvatar'
import { Icon } from '../../components/ui/Icon'
import { visibleDispatchAgents } from '../../shared/agent-scope'
import type { AgentRow } from '../../shared/api'
import { agentStatusKey, type Translator } from '../../shared/i18n'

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
  /* 空选择 = 全部可用，所以“全部”是一个可被选中的常态，而不是一个“恢复”动作。 */
  const allChosen = (): boolean => props.selected.length === 0
  /*
   * 「可派给」只列在线 agent：连接失败/未接入的派了也跑不起来。
   * 已勾选的要保留：否则它掉线后会从列表消失，没法单独取消（只剩「允许全部」）。
   */
  const visible = (): readonly AgentRow[] => visibleDispatchAgents(props.agents, props.selected)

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
        </div>

        <Show
          when={visible().length > 0}
          fallback={<p class="px-1.5 py-2 text-badge text-ink-3">{props.t('noAgents')}</p>}
        >
          <div class="max-h-[240px] overflow-y-auto">
            <For each={visible()}>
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
                        {props.t(agentStatusKey(agent.status))}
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

        <div class="mt-1 border-t border-line pt-1">
          <button
            type="button"
            class={`flex w-full items-center gap-2 rounded-control px-1.5 py-1 text-left text-badge transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
              allChosen() ? 'bg-active text-ink' : 'text-ink-2 hover:bg-hover'
            }`}
            aria-pressed={allChosen() ? 'true' : 'false'}
            onClick={() => props.onClear()}
          >
            <span class="grid size-[18px] shrink-0 place-items-center">
              <Show when={allChosen()}>
                <Icon name="check" size={12} class="text-accent" />
              </Show>
            </span>
            <span class="min-w-0 flex-1 truncate">{props.t('agentScopeAllowAll')}</span>
          </button>
        </div>
      </div>
    </>
  )
}
