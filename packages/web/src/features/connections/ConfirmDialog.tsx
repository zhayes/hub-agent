import type { JSX } from '@solidjs/web'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { Dialog } from '../../components/ui/Dialog'

export interface ConfirmDialogProps {
  title: string
  body: string
  confirmLabel: string
  danger?: boolean
  onConfirm: () => void
  onClose: () => void
  children?: JSX.Element
}

/**
 * 破坏性动作的二次确认。
 *
 * 复用原生 `Dialog`；正文写清“对方会立刻怎样”，避免把撤销授权点成静默开关。
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const app = useApp()
  return (
    <Dialog
      open
      onClose={props.onClose}
      title={props.title}
      closeLabel={app.t('close')}
      panelClass="h-fit w-[min(440px,calc(100vw-32px))] rounded-panel"
      bodyClass="flex flex-col gap-4 px-5 pt-1 pb-5"
    >
      <p class="text-meta text-ink-2">{props.body}</p>
      {props.children}
      <div class="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={props.onClose}>
          {app.t('cancel')}
        </Button>
        <Button
          variant={props.danger === true ? 'danger' : 'primary'}
          size="sm"
          onClick={() => props.onConfirm()}
        >
          {props.confirmLabel}
        </Button>
      </div>
    </Dialog>
  )
}
