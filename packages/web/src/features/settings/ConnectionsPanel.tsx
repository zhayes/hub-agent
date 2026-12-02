import { createSignal, For, onSettled, Show } from 'solid-js'
import { Button } from '../../components/ui/Button'
import { TextInput } from '../../components/ui/TextInput'
import {
  type A2aConnection,
  type A2aListenerStatus,
  type A2aPeer,
  a2aApi,
} from '../../shared/a2a-api'
import type { Translator } from '../../shared/i18n'

/**
 * 设置 → 跨机连接。
 *
 * 两块能力，各自独立：
 *   - **入站**：授权谁能向本机派活（token 只在创建时显示一次）；
 *   - **出站**：本机可以把任务派给谁（`agent_start` 的 `executor: peer:<id>`）。
 *
 * 监听开关只影响入站；出站连接不依赖它。所有写操作都直接落库，没有“保存”按钮。
 */
export interface ConnectionsPanelProps {
  t: Translator
}

const heading = 'mb-1 text-meta font-semibold text-ink'
const hint = 'mb-3 text-badge text-ink-3'
const card = 'rounded-panel border border-line bg-surface'
const row = 'flex items-center gap-2 border-b border-line px-3 py-2 last:border-b-0'
const muted = 'text-badge text-ink-3'
const formGrid = 'mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]'

export function ConnectionsPanel(props: ConnectionsPanelProps) {
  const [status, setStatus] = createSignal<A2aListenerStatus>()
  const [peers, setPeers] = createSignal<A2aPeer[]>([])
  const [connections, setConnections] = createSignal<A2aConnection[]>([])
  const [error, setError] = createSignal('')
  const [busy, setBusy] = createSignal(false)

  const [peerName, setPeerName] = createSignal('')
  const [issued, setIssued] = createSignal<{ name: string; token: string }>()

  const [connName, setConnName] = createSignal('')
  const [connUrl, setConnUrl] = createSignal('')
  const [connToken, setConnToken] = createSignal('')

  const load = async (): Promise<void> => {
    try {
      setError('')
      const [nextStatus, nextPeers, nextConnections] = await Promise.all([
        a2aApi.status(),
        a2aApi.peers(),
        a2aApi.connections(),
      ])
      setStatus(nextStatus.status)
      setPeers(nextPeers.peers)
      setConnections(nextConnections.connections)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  onSettled(() => void load())

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    if (busy()) return
    setBusy(true)
    try {
      await action()
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const listenerState = (): string => {
    const current = status()
    if (current === undefined) return '—'
    if (current.running) return props.t('a2aRunning')
    return props.t('a2aStopped')
  }

  return (
    <div class="flex flex-col gap-6 pb-6">
      <Show when={error() !== ''}>
        <div class="rounded-panel bg-danger-soft px-3 py-2 text-badge text-danger" role="alert">
          {error()}
        </div>
      </Show>

      {/* 入站端口 */}
      <section class="flex flex-col gap-2 pt-[18px]">
        <div class="flex items-center justify-between gap-3">
          <div>
            <h2 class={heading}>{props.t('a2aListener')}</h2>
            <p class="text-badge text-ink-3">
              {listenerState()}
              <Show when={status()?.url}>
                {(url) => <span class="ml-2 font-mono">{url()}</span>}
              </Show>
              <Show when={status() !== undefined}>
                <span class="ml-2">
                  {props.t('a2aPeersCount', { count: String(status()?.peers ?? 0) })}
                </span>
              </Show>
            </p>
          </div>
          <div class="flex gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={busy() || status()?.running === true}
              onClick={() => void run(() => a2aApi.startListener())}
            >
              {props.t('a2aStart')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy() || status()?.running !== true}
              onClick={() => void run(() => a2aApi.stopListener())}
            >
              {props.t('a2aStop')}
            </Button>
          </div>
        </div>
        <Show when={status()?.lastError}>
          {(message) => <p class="text-badge text-danger">{message()}</p>}
        </Show>
      </section>

      {/* 入站授权 */}
      <section>
        <h2 class={heading}>{props.t('a2aInbound')}</h2>
        <p class={hint}>{props.t('a2aInboundHint')}</p>

        <Show when={peers().length > 0} fallback={<p class={muted}>{props.t('a2aNoPeers')}</p>}>
          <ul class={`${card} mb-2 list-none p-0`}>
            <For each={peers()}>
              {(peer) => (
                <li class={row}>
                  <span class="min-w-0 flex-1 truncate text-meta text-ink">{peer.displayName}</span>
                  <span class={muted}>{peer.status}</span>
                  <Show when={peer.lastSeenAt}>
                    {(at) => <span class={muted}>{new Date(at()).toLocaleString()}</span>}
                  </Show>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy() || peer.status === 'revoked'}
                    onClick={() => void run(() => a2aApi.revokePeer(peer.id))}
                  >
                    {props.t('a2aRevoke')}
                  </Button>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <div class={formGrid}>
          <TextInput
            value={peerName()}
            onInput={setPeerName}
            placeholder={props.t('a2aName')}
            aria-label={props.t('a2aName')}
          />
          <span />
          <Button
            size="sm"
            disabled={busy() || peerName().trim() === ''}
            onClick={() =>
              void run(async () => {
                const result = await a2aApi.createPeer(peerName().trim())
                setIssued({ name: result.peer.displayName, token: result.token })
                setPeerName('')
              })
            }
          >
            {props.t('a2aAdd')}
          </Button>
        </div>

        <Show when={issued()}>
          {(value) => (
            <div class="mt-2 rounded-panel bg-warning-soft px-3 py-2" role="status">
              <p class="text-badge text-ink-2">{props.t('a2aTokenOnce')}</p>
              <p class="mt-1 break-all font-mono text-meta text-ink">{value().token}</p>
            </div>
          )}
        </Show>
      </section>

      {/* 出站连接 */}
      <section>
        <h2 class={heading}>{props.t('a2aOutbound')}</h2>
        <p class={hint}>{props.t('a2aOutboundHint')}</p>

        <Show
          when={connections().length > 0}
          fallback={<p class={muted}>{props.t('a2aNoConnections')}</p>}
        >
          <ul class={`${card} mb-2 list-none p-0`}>
            <For each={connections()}>
              {(connection) => (
                <li class={`${row} flex-wrap`}>
                  <span class="min-w-0 flex-1 truncate text-meta text-ink">
                    {connection.displayName}
                  </span>
                  <span class="min-w-0 max-w-[280px] truncate font-mono text-badge text-ink-3">
                    {connection.url}
                  </span>
                  <span class={connection.enabled ? muted : 'text-badge text-danger'}>
                    {connection.enabled ? props.t('a2aEnable') : props.t('a2aDisable')}
                  </span>
                  <Show when={connection.lastError}>
                    {(message) => <span class="text-badge text-danger">{message()}</span>}
                  </Show>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy()}
                    onClick={() =>
                      void run(() =>
                        a2aApi.patchConnection(connection.id, { enabled: !connection.enabled }),
                      )
                    }
                  >
                    {connection.enabled ? props.t('a2aDisable') : props.t('a2aEnable')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy()}
                    onClick={() => void run(() => a2aApi.removeConnection(connection.id))}
                  >
                    {props.t('a2aRemove')}
                  </Button>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <div class={formGrid}>
          <TextInput
            value={connName()}
            onInput={setConnName}
            placeholder={props.t('a2aName')}
            aria-label={props.t('a2aName')}
          />
          <TextInput
            value={connUrl()}
            onInput={setConnUrl}
            placeholder="http://127.0.0.1:7789"
            aria-label={props.t('a2aUrl')}
            mono
          />
          <TextInput
            value={connToken()}
            onInput={setConnToken}
            type="password"
            placeholder={props.t('a2aToken')}
            aria-label={props.t('a2aToken')}
          />
        </div>
        <div class="mt-2 flex justify-end">
          <Button
            size="sm"
            disabled={busy() || connName().trim() === '' || connUrl().trim() === ''}
            onClick={() =>
              void run(async () => {
                await a2aApi.addConnection({
                  displayName: connName().trim(),
                  url: connUrl().trim(),
                  ...(connToken().trim() === '' ? {} : { token: connToken().trim() }),
                })
                setConnName('')
                setConnUrl('')
                setConnToken('')
              })
            }
          >
            {props.t('a2aAdd')}
          </Button>
        </div>
      </section>
    </div>
  )
}
