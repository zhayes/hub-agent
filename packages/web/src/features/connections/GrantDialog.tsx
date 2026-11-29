import { createSignal, Show } from 'solid-js'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { Dialog } from '../../components/ui/Dialog'
import { Field } from '../../components/ui/Field'
import { TextInput } from '../../components/ui/TextInput'
import { a2aApi } from '../../shared/api'

export interface GrantDialogProps {
  /** 监听地址与证书指纹，生成后一并给出去。 */
  url?: string
  fingerprint?: string
  onClose: () => void
  onCreated: () => void
}

/**
 * 生成授权（PLAN-A2A-CONNECTIONS §3.5）。
 *
 * 令牌**只显示这一次**：生成成功就把输入换成只读令牌与复制按钮，
 * 关掉弹框后再也拿不到，只能撤销重发。
 */
export function GrantDialog(props: GrantDialogProps) {
  const app = useApp()
  const [name, setName] = createSignal('')
  const [creating, setCreating] = createSignal(false)
  const [token, setToken] = createSignal('')
  const [error, setError] = createSignal('')
  const [copied, setCopied] = createSignal(false)

  const create = async (): Promise<void> => {
    setCreating(true)
    setError('')
    try {
      const result = await a2aApi.createPeer(name().trim() === '' ? 'A machine' : name().trim())
      setToken(result.token)
      props.onCreated()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCreating(false)
    }
  }

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(token())
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <Dialog
      open
      onClose={props.onClose}
      title={app.t('connectionsGrant')}
      closeLabel={app.t('close')}
      panelClass="h-fit max-h-[calc(100dvh-32px)] w-[min(520px,calc(100vw-32px))] rounded-panel"
      bodyClass="flex flex-col gap-4 px-5 pt-1 pb-5"
    >
      <Show
        when={token() === ''}
        fallback={
          <div class="flex flex-col gap-3">
            <div>
              <h3 class="text-meta font-semibold text-ink">{app.t('connectionsTokenOnceTitle')}</h3>
              <p class="mt-1 text-badge text-ink-3">{app.t('connectionsTokenOnceHint')}</p>
            </div>
            <code class="max-h-28 overflow-auto rounded-control border border-line bg-subtle px-3 py-2 font-mono text-meta break-all text-ink">
              {token()}
            </code>
            <div class="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => void copy()}>
                {app.t('connectionsCopyToken')}
              </Button>
              <Show when={copied()}>
                <span class="text-badge text-ink-3">{app.t('copy')}</span>
              </Show>
            </div>
            <Show when={props.url !== undefined}>
              <p class="text-badge text-ink-3">
                {app.t('connectionsListenerUrl')}: <span class="font-mono">{props.url}</span>
              </p>
            </Show>
            <Show when={props.fingerprint !== undefined && props.fingerprint !== ''}>
              <p class="text-badge text-ink-3">
                {app.t('connectionsFingerprint')}:{' '}
                <span class="font-mono break-all">{props.fingerprint}</span>
              </p>
            </Show>
          </div>
        }
      >
        <Field label={app.t('connectionsPartnerName')} hint={app.t('connectionsNameHint')}>
          {(control) => (
            <TextInput
              id={control.id}
              value={name()}
              onInput={setName}
              placeholder={app.t('connectionsPartnerName')}
              autofocus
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
          <Button size="sm" disabled={creating()} onClick={() => void create()}>
            {creating() ? app.t('connectionsCreating') : app.t('connectionsCreateGrant')}
          </Button>
        </div>
      </Show>

      <Show when={token() !== ''}>
        <div class="flex justify-end">
          <Button variant="secondary" size="sm" onClick={props.onClose}>
            {app.t('close')}
          </Button>
        </div>
      </Show>
    </Dialog>
  )
}
