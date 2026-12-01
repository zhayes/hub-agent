import { createMemo, Show } from 'solid-js'
import { agentGlyph } from './agent-glyphs'

/**
 * Agent 的身份标记。
 *
 * 有官方图形（`agent-glyphs.ts`）就画图形，没有就回退**首字母徽标**——
 * 第三方 Agent 本来就没有图标，凭空画别家的标是不该做的事。
 *
 * 图形用 **CSS mask**，颜色由 `currentColor` 或品牌色决定：
 * 暗/明两套主题不用维护两份资源，也不引入新依赖（ADR 0004 / ADR 0019）。
 *
 * 配色仍守 Graphite：品牌色只出现在图形本身，底始终是中性一档；
 * 徽标回退路径继续用灰阶，靠字母 + 深浅区分身份。
 */

/** 身份位的运行状态；只影响描边，不改底色（避免盖掉品牌色）。 */
export type AgentAvatarState = 'running' | 'done' | 'failed' | 'idle'

export interface AgentAvatarProps {
  /** 用于取图形 / 首字母与稳定配色的标识（Agent 名）。 */
  name: string
  size?: number
  /** 叠在别人身上时描一圈画布色边，避免两个标糊在一起。 */
  stacked?: boolean
  /** 在跑时上一圈缓慢扩散的脉冲环（P4）。只在 lane 行用，叠标里不画。 */
  pulse?: boolean
  state?: AgentAvatarState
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
  return chars.slice(0, 2).join('').toUpperCase()
}

export function AgentAvatar(props: AgentAvatarProps) {
  const size = (): number => props.size ?? 18
  const glyph = createMemo(() => agentGlyph(props.name))
  const label = createMemo(() => initialsOf(props.name))

  /* 只描边、不换底色：反色会把品牌色盖掉，而状态词在行内已经有文字。 */
  const stateRing = (): string =>
    props.state === 'running'
      ? glyph() === undefined
        ? 'ring-1 ring-ink-3'
        : ''
      : props.state === 'failed'
        ? 'ring-1 ring-danger'
        : ''

  const pulsing = (): boolean => props.pulse === true && props.state === 'running'

  /* 在跑：底亮一档 + 一圈描边。不用反色（会盖掉品牌色）。 */
  const tile = (): string => {
    if (glyph() === undefined) return toneOf(props.name)
    return props.state === 'running' ? 'bg-hover ring-1 ring-ink-3' : 'bg-subtle ring-1 ring-line'
  }

  const root = (): string =>
    [
      'inline-grid shrink-0 place-items-center rounded-control font-semibold leading-none select-none',
      tile(),
      props.stacked === true ? 'ring-2 ring-surface' : '',
      stateRing(),
      pulsing() ? 'relative' : '',
      props.class ?? '',
    ]
      .filter((part) => part !== '')
      .join(' ')

  const maskStyle = (mask: string): Record<string, string> => ({
    width: '72%',
    height: '72%',
    background: 'currentColor',
    'mask-image': `url("${mask}")`,
    'mask-size': 'contain',
    'mask-repeat': 'no-repeat',
    'mask-position': 'center',
    '-webkit-mask-image': `url("${mask}")`,
    '-webkit-mask-size': 'contain',
    '-webkit-mask-repeat': 'no-repeat',
    '-webkit-mask-position': 'center',
  })

  return (
    <span
      class={root()}
      style={{
        width: `${size()}px`,
        height: `${size()}px`,
        'font-size': `${Math.max(8, Math.round(size() * 0.42))}px`,
        ...(glyph()?.color === undefined ? {} : { color: glyph()?.color }),
      }}
      aria-hidden="true"
      title={props.name}
    >
      <Show when={pulsing()}>
        <span class="hx-lane-pulse pointer-events-none absolute inset-0 rounded-control" />
      </Show>
      <Show
        when={glyph()}
        fallback={
          <Show when={label() !== ''} fallback={<span>·</span>}>
            {label()}
          </Show>
        }
      >
        {(mark) => <span class="block shrink-0" style={maskStyle(mark().mask)} />}
      </Show>
    </span>
  )
}
