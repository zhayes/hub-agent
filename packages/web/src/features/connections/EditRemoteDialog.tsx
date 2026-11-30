import { createSignal } from 'solid-js'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { Dialog } from '../../components/ui/Dialog'
import { Field } from '../../components/ui/Field'
import { SelectInput } from '../../components/ui/SelectInput'
import { TextInput } from '../../components/ui/TextInput'
import { type A2aRemote, a2aApi } from '../../shared/api'

export interface EditRemoteDialogProps {
  remote: A2aRemote
  onClose: () => void
  onSaved: () => void
}

/**
 * 编辑对端（PLAN-CROSS-MACHINE-WORKSPACE P4）。
 *
 * 目前能改两件事：显示名与**出站工作区模式**。后者决定“发任务给这台机器时，
 * 带不带我的代码快照”（ADR 0040）——不是“在哪跑”，执行永远在远端。
 */
export function EditRemoteDialog(props: EditRemoteDialogProps) {
  const app = useApp()
  const [name, setName] = createSignal(props.remote.displayName)
  const [workspaceMode, setWorkspaceMode] = createSignal<'repo' | 'snapshot'>(
    props.remote.workspaceMode ?? 'repo',
  )
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal('')

  const save = async (): Promise<void> => {
    const displayName = name().trim()
    if (displayName === '') {
      setError(app.t('connectionsNameHint'))
      return
    }
    setSaving(true)
    setError('')
    try {
      await a2aApi.patchRemote(props.remote.id, { displayName, workspaceMode: workspaceMode() })
      props.onSaved()
      props.onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      onClose={props.onClose}
      title={app.t('connectionsEditTitle')}
      closeLabel={app.t('close')}
      panelClass="h-fit max-h-[calc(100dvh-32px)] w-[min(460px,calc(100vw-32px))] rounded-panel"
      bodyClass="flex flex-col gap-4 px-5 pt-1 pb-5"
    >
      <Field label={app.t('connectionsName')} hint={app.t('connectionsNameHint')}>
        {(control) => <TextInput id={control.id} value={name()} onInput={setName} autofocus />}
      </Field>

      <Field
        label={app.t('connectionsWorkspaceMode')}
        hint={app.t('connectionsOutboundWorkspaceHint')}
      >
        {(control) => (
          <SelectInput
            id={control.id}
            value={workspaceMode()}
            onChange={(value) => setWorkspaceMode(value === 'snapshot' ? 'snapshot' : 'repo')}
            options={[
              { value: 'repo', label: app.t('connectionsWorkspaceModeRepo') },
              { value: 'snapshot', label: app.t('connectionsWorkspaceModeSnapshot') },
            ]}
          />
        )}
      </Field>

      {error() !== '' ? (
        <p role="alert" class="text-meta text-danger">
          {error()}
        </p>
      ) : null}

      <div class="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={props.onClose}>
          {app.t('cancel')}
        </Button>
        <Button size="sm" disabled={saving()} onClick={() => void save()}>
          {saving() ? app.t('loading') : app.t('save')}
        </Button>
      </div>
    </Dialog>
  )
}
