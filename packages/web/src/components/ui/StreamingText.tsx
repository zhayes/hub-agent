export interface StreamingTextProps {
  /** Text received so far. The component renders exactly this, never a fake animation. */
  text: string
  /** 流式输出中（当前不再渲染光标，保留字段以兼容调用方）。 */
  streaming?: boolean
  /** Assistant plan/result copy sits one step quieter than user text. */
  quiet?: boolean
}

/** Ported from Beautiful UI's Streaming Text (MIT), reduced to plain text. */
export function StreamingText(props: StreamingTextProps) {
  return (
    <p
      class={`max-w-[72ch] whitespace-pre-wrap text-body leading-relaxed ${
        props.quiet === true ? 'text-ink-2' : 'text-ink'
      }`}
    >
      {props.text}
    </p>
  )
}
