import { createSignal, Show } from 'solid-js'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { Dialog } from '../../components/ui/Dialog'
import { Field } from '../../components/ui/Field'
import { SelectInput } from '../../components/ui/SelectInput'
import { TextInput } from '../../components/ui/TextInput'
import { type A2aProbeResult, a2aApi } from '../../shared/api'

export interface AddConnectionDialogProps {
  onClose: () => void
  onAdded: () => void
}

/**
 * 添加连接：地址 → 检查 → 确认指纹 → 填令牌（PLAN-A2A-CONNECTIONS §3.4）。
 *
 * 指纹只在系统不信任时要求确认；服务端添加时会**再探一次**并比对，
 * 所以这里前端勾选不是信任的唯一依据。
 */
export function AddConnectionDialog(props: AddConnectionDialogProps) {
  const app = useApp()
  const [address, setAddress] = createSignal('')
  const [probe, setProbe] = createSignal<A2aProbeResult>()
  const [probing, setProbing] = createSignal(false)
  const [trusted, setTrusted] = createSignal(false)
  const [token, setToken] = createSignal('')
  const [name, setName] = createSignal('')
  /** 出站工作区模式：直建时就能选，不用建完再进去改一次（ADR 0040）。 */
  const [workspaceMode, setWorkspaceMode] = createSignal<'repo' | 'snapshot'>('repo')
  const [adding, setAdding] = createSignal(false)
  const [error, setError] = createSignal('')

  const needsTrust = (): boolean => probe()?.ok === true && probe()?.tls?.systemTrusted === false

  const runProbe = async (): Promise<void> => {
    setProbing(true)
    setError('')
    setProbe(undefined)
    setTrusted(false)
    try {
      const result = await a2aApi.probe(address())
      setProbe(result.probe)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setProbing(false)
    }
  }

  const submit = async (): Promise<void> => {
    const result = probe()
    if (result?.ok !== true) return
    setAdding(true)
    setError('')
    try {
      await a2aApi.addRemote({
        address: address(),
        token: token(),
        workspaceMode: workspaceMode(),
        ...(name().trim() === '' ? {} : { displayName: name().trim() }),
        ...(result.tls !== undefined && !result.tls.systemTrusted
          ? { fingerprint: result.tls.fingerprint }
          : {}),
      })
      props.onAdded()
      props.onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setAdding(false)
    }
  }

  const canSubmit = (): boolean =>
    probe()?.ok === true && token().trim() !== '' && (!needsTrust() || trusted()) && !adding()

  return (
    <Dialog
      open
      onClose={props.onClose}
      title={app.t('connectionsAdd')}
      closeLabel={app.t('close')}
      panelClass="h-fit max-h-[calc(100dvh-32px)] w-[min(520px,calc(100vw-32px))] rounded-panel"
      bodyClass="flex flex-col gap-4 px-5 pt-1 pb-5"
    >
      <Field label={app.t('connectionsAddress')} hint={app.t('connectionsAddressHint')}>
        {(control) => (
          <TextInput
            id={control.id}
            value={address()}
            onInput={setAddress}
            placeholder={app.t('connectionsAddressPlaceholder')}
            inputmode="url"
            mono
            autofocus
          />
        )}
      </Field>

      <div class="flex items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={address().trim() === '' || probing()}
          onClick={() => void runProbe()}
        >
          {probing() ? app.t('connectionsProbing') : app.t('connectionsProbe')}
        </Button>
      </div>

      <div aria-live="polite" class="flex flex-col gap-2">
        <Show when={probe() !== undefined && probe()?.ok !== true}>
          <p role="alert" class="text-meta text-danger">
            {probe()?.error?.message}
          </p>
        </Show>

        <Show when={probe()?.ok === true}>
          <div class="rounded-control border border-line bg-subtle px-3 py-2 text-meta text-ink-2">
            <p class="text-ink">
              {app.t('connectionsDetected', { name: probe()?.card?.name ?? probe()?.url ?? '' })}
              <Show when={probe()?.card?.version !== undefined}>
                <span class="ml-1.5 text-ink-3">
                  {app.t('connectionsVersion', { version: probe()?.card?.version ?? '' })}
                </span>
              </Show>
            </p>
            <Show when={needsTrust()}>
              <div class="mt-2 flex flex-col gap-2">
                <p class="text-warning">{app.t('connectionsStatusUntrusted')}</p>
                <p class="text-badge text-ink-3">{app.t('connectionsFingerprintHint')}</p>
                <code class="max-h-20 overflow-auto rounded-control border border-line bg-surface px-2.5 py-1.5 font-mono text-badge break-all text-ink">
                  {probe()?.tls?.fingerprint}
                </code>
                <label class="flex items-start gap-2 text-meta text-ink-2">
                  <input
                    type="checkbox"
                    class="mt-0.5"
                    checked={trusted()}
                    onChange={(event) => setTrusted(event.currentTarget.checked)}
                  />
                  {app.t('connectionsTrustConfirm')}
                </label>
              </div>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={probe()?.ok === true}>
        <Field label={app.t('connectionsToken')} hint={app.t('connectionsTokenHint')}>
          {(control) => (
            <TextInput
              id={control.id}
              value={token()}
              onInput={setToken}
              type="password"
              autocomplete="off"
              mono
            />
          )}
        </Field>
        <Field label={app.t('connectionsName')} hint={app.t('connectionsNameHint')}>
          {(control) => (
            <TextInput
              id={control.id}
              value={name()}
              onInput={setName}
              placeholder={probe()?.card?.name ?? ''}
            />
          )}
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
      </Show>

      <Show when={error() !== ''}>
        <p role="alert" class="text-meta text-danger">
          {error()}
        </p>
      </Show>

      <div class="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={props.onClose}>
          {app.t('cancel')}
        </Button>
        <Button size="sm" disabled={!canSubmit()} onClick={() => void submit()}>
          {adding() ? app.t('connectionsAdding') : app.t('connectionsAddAction')}
        </Button>
      </div>
    </Dialog>
  )
}
