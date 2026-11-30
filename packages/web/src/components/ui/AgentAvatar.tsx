import { createMemo, Show } from 'solid-js'

/**
 * Agent 的身份标记：字母徽标。
 *
 * 为什么不做"品牌 logo"：仓库里没有任何品牌资源，catalog 也没有 icon 字段
 * （`packages/hub/catalog/builtin.json`）。自己画第三方商标既没必要也不合适，
 * 而从网络拉图标与「本地优先、零外网」冲突。所以统一用**首字母徽标**：
 * 同一台机器上的同一个 Agent 永远得到同一个色，扫一眼就能分辨谁是谁。
 *
 * 配色刻意落在灰阶（Graphite 原则：颜色只留给「判决」与「需要你」），
 * 靠字母 + 深浅区分身份，不引入第二套语义色。
 */

export interface AgentAvatarProps {
  /** 用于取首字母与稳定配色的标识（Agent 名 id）。 */
  name: string
  size?: number
  /** 叠在别人身上时描一圈画布色边，避免两个字母糊在一起。 */
  stacked?: boolean
  class?: string
}

const TONES = [
  'bg-ink text-canvas',
  'bg-ink-2 text-canvas',
  'bg-line-strong text-canvas',
  'bg-subtle text-ink-2',
  'bg-active text-ink',
] as const

/** 稳定的哈希：同一个名字在任意会话、任意刷新里都得到同一个色。 */
function toneOf(name: string): string {
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) % 9973
  }
  return TONES[hash % TONES.length] ?? TONES[0]
}

/** 取 1–2 个字母：`Claude Code` → `CC`，`dsh` → `DS`。中文名取前两个字。 */
function initialsOf(name: string): string {
  const words = name
    .split(/[\s._-]+/)
    .map((word) => word.trim())
    .filter((word) => word !== '')
  if (words.length >= 2) {
    const first = [...(words[0] ?? '')][0] ?? ''
    const second = [...(words[1] ?? '')][0] ?? ''
    return `${first}${second}`.toUpperCase()
  }
  const chars = [...(words[0] ?? name)]
  const clipped = /[\u4e00-\u9fff]/.test(chars[0] ?? '') ? chars.slice(0, 2) : chars.slice(0, 2)
  return clipped.join('').toUpperCase()
}

export function AgentAvatar(props: AgentAvatarProps) {
  const size = (): number => props.size ?? 18
  const label = createMemo(() => initialsOf(props.name))
  return (
    <span
      class={`inline-grid shrink-0 place-items-center rounded-control font-semibold leading-none select-none ${toneOf(
        props.name,
      )} ${props.stacked === true ? 'ring-2 ring-surface' : ''} ${props.class ?? ''}`}
      style={{
        width: `${size()}px`,
        height: `${size()}px`,
        'font-size': `${Math.max(8, Math.round(size() * 0.42))}px`,
      }}
      aria-hidden="true"
      title={props.name}
    >
      <Show when={label() !== ''} fallback={<span>·</span>}>
        {label()}
      </Show>
    </span>
  )
}
