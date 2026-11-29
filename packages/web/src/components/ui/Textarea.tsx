import { fieldControl } from './Field'

/**
 * Multi-line control on the shared field surface.
 *
 * Native textarea; no preflight means the UA border must be reset explicitly,
 * so it reuses `fieldControl` and only overrides height and vertical rhythm.
 */
export interface TextareaProps {
  id?: string
  value: string
  onInput: (value: string) => void
  placeholder?: string
  rows?: number
  disabled?: boolean
  mono?: boolean
  class?: string
  'aria-label'?: string
  'aria-describedby'?: string
  'aria-invalid'?: 'true' | 'false'
}

export function Textarea(props: TextareaProps) {
  return (
    <textarea
      id={props.id}
      class={`${fieldControl} h-auto min-h-[88px] resize-y py-2 leading-relaxed${
        props.mono === true ? ' font-mono' : ''
      }${props.class === undefined ? '' : ` ${props.class}`}`}
      value={props.value}
      rows={props.rows ?? 4}
      placeholder={props.placeholder}
      disabled={props.disabled}
      aria-label={props['aria-label']}
      aria-describedby={props['aria-describedby']}
      aria-invalid={props['aria-invalid']}
      onInput={(event) => props.onInput(event.currentTarget.value)}
    />
  )
}
