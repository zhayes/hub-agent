import { Show } from 'solid-js'
import { Icon } from './Icon'

export interface CodeBlockProps {
  code: string
  language?: string
  /** Accessible name for the copy action; pass a translated string. */
  copyLabel: string
  class?: string
}

/** Fenced code from an assistant reply: mono block, language label, copy action. */
export function CodeBlock(props: CodeBlockProps) {
  const copy = (): void => {
    void navigator.clipboard?.writeText(props.code)
  }

  return (
    <div
      class={`overflow-hidden rounded-control border border-line bg-canvas${props.class === undefined ? '' : ` ${props.class}`}`}
    >
      <div class="flex items-center justify-between gap-3 border-b border-line px-3 py-1.5">
        <span class="font-mono text-badge text-ink-3">{props.language ?? 'text'}</span>
        <Show when={navigator.clipboard !== undefined}>
          <button
            type="button"
            class="inline-flex h-6 items-center gap-1 rounded-control px-1.5 text-badge text-ink-3 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            aria-label={props.copyLabel}
            title={props.copyLabel}
            onClick={copy}
          >
            <Icon name="copy" size={12} />
            <span>{props.copyLabel}</span>
          </button>
        </Show>
      </div>
      <pre class="overflow-x-auto px-3 py-2.5 font-mono text-meta leading-relaxed whitespace-pre text-ink">
        <code>{props.code}</code>
      </pre>
    </div>
  )
}
