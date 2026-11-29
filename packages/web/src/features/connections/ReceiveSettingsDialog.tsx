import { createSignal, For, Show } from 'solid-js'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { Dialog } from '../../components/ui/Dialog'
import { Field } from '../../components/ui/Field'
import { SelectInput } from '../../components/ui/SelectInput'
import { Textarea } from '../../components/ui/Textarea'
import { TextInput } from '../../components/ui/TextInput'
import { type A2aInboundSettings, a2aApi, chatApi } from '../../shared/api'

export interface ReceiveSettingsDialogProps {
  initial: A2aInboundSettings
  onClose: () => void
  onSaved: () => void
}

/**
 * 接收设置（PLAN-A2A-CONNECTIONS §3.6）：Agent / 仓库 / 验收命令。
 *
 * 这三项是“入站能跑通”的前提，缺哪一项入站任务都会以稳定错误码失败，
 * 所以界面直说，不把失败留给对端去猜。
 */
export function ReceiveSettingsDialog(props: ReceiveSettingsDialogProps) {
  const app = useApp()
  const [agentName, setAgentName] = createSignal(props.initial.agentName)
  const [repoRoot, setRepoRoot] = createSignal(props.initial.repoRoot)
  const [commands, setCommands] = createSignal(props.initial.commands.join('\n'))
  const [saving, setSaving] = createSignal(false)
  const [picking, setPicking] = createSignal(false)
  const [error, setError] = createSignal('')

  const agentOptions = (): Array<{ value: string; label: string }> => [
    { value: '', label: app.t('connectionsAgentAuto') },
    ...app.agents().map((agent) => ({ value: agent.name, label: agent.name })),
  ]

  const pickRepo = async (): Promise<void> => {
    setPicking(true)
    setError('')
    try {
      const result = await chatApi.pickDirectory()
      if (result.path !== undefined) setRepoRoot(result.path)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPicking(false)
    }
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setError('')
    try {
      await a2aApi.saveInboundSettings({
        agentName: agentName(),
        repoRoot: repoRoot(),
        commands: commands()
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== ''),
      })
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
      title={app.t('connectionsReceiveSettings')}
      closeLabel={app.t('close')}
      panelClass="h-fit max-h-[calc(100dvh-32px)] w-[min(520px,calc(100vw-32px))] rounded-panel"
      bodyClass="flex flex-col gap-4 px-5 pt-1 pb-5"
    >
      <Field label={app.t('connectionsAgent')} hint={app.t('connectionsAgentHint')}>
        {(control) => (
          <SelectInput
            id={control.id}
            value={agentName()}
            onChange={setAgentName}
            options={agentOptions()}
          />
        )}
      </Field>

      <Field label={app.t('connectionsRepo')} hint={app.t('connectionsRepoHint')}>
        {(control) => (
          <div class="flex items-center gap-2">
            <TextInput
              id={control.id}
              value={repoRoot()}
              onInput={setRepoRoot}
              placeholder="/Users/you/project"
              mono
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={picking()}
              onClick={() => void pickRepo()}
            >
              {app.t('connectionsChooseFolder')}
            </Button>
          </div>
        )}
      </Field>

      <Field label={app.t('connectionsCommands')} hint={app.t('connectionsCommandsHint')}>
        {(control) => (
          <Textarea
            id={control.id}
            value={commands()}
            onInput={setCommands}
            rows={3}
            placeholder={app.t('connectionsCommandsPlaceholder')}
            mono
            aria-describedby={control['aria-describedby']}
          />
        )}
      </Field>

      <Show when={error() !== ''}>
        <p role="alert" class="text-meta text-danger">
          {error()}
        </p>
      </Show>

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
