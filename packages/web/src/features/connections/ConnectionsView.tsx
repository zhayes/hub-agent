import { createSignal, For, onSettled, Show } from 'solid-js'
import { useApp } from '../../app/store'
import { Button } from '../../components/ui/Button'
import { Icon } from '../../components/ui/Icon'
import {
  type A2aInboundSettings,
  type A2aListenerStatus,
  type A2aPeer,
  type A2aRemote,
  type A2aRemoteStatus,
  a2aApi,
} from '../../shared/api'
import { formatDateTime, formatRelativeTime, type MessageKey } from '../../shared/i18n'
import { AddConnectionDialog } from './AddConnectionDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { EditRemoteDialog } from './EditRemoteDialog'
import { GrantDialog } from './GrantDialog'
import { ReceiveSettingsDialog } from './ReceiveSettingsDialog'

/**
 * 跨机连接（PLAN-A2A-CONNECTIONS §3.2）。
 *
 * 一个分区装两件事：**出站**（我能委托给谁）和**入站**（谁能委托给我）。
 * 两者共用一套行样式：状态点 + 名称 + 11px 次行，无分隔线，动作靠右。
 */

const section = 'pb-5 pt-[18px]'
const sectionNext = 'pb-5 pt-0.5'
const sectionHead = 'mb-2.5 flex items-center gap-2'
const sectionBody = 'ml-[26px] max-[720px]:ml-0'
const list = 'flex flex-col gap-px'
const row =
  'flex items-center gap-3 rounded-control px-2 py-2 transition-colors hover:bg-raised max-[700px]:flex-wrap'
const rowMain = 'min-w-0 flex-1'
const rowName = 'truncate text-meta font-medium text-ink'
const rowSub = 'mt-0.5 block truncate text-badge text-ink-3'
const rowActions = 'flex shrink-0 items-center gap-1.5 max-[700px]:w-full max-[700px]:justify-end'
const empty = 'rounded-panel border border-dashed border-line-strong px-4 py-4 text-meta text-ink-2'
const emptyTitle = 'block font-medium text-ink'
const hint = 'mt-1 text-badge text-ink-3'
const scopeNote = 'mt-2.5 text-badge text-ink-3'
const listenerCard =
  'flex items-center gap-3 rounded-control border border-line bg-raised px-3 py-2.5 max-[700px]:flex-wrap'
const mono = 'font-mono text-badge text-ink-3'

const STATUS_DOT: Record<A2aRemoteStatus, string> = {
  unknown: 'bg-ink-3',
  ok: 'bg-success',
  auth_required: 'bg-accent',
  untrusted: 'bg-accent',
  version: 'bg-accent',
  unreachable: 'bg-danger',
  disabled: 'bg-ink-3',
}

const STATUS_LABEL: Record<A2aRemoteStatus, MessageKey> = {
  unknown: 'connectionsStatusUnknown',
  ok: 'connectionsStatusOk',
  auth_required: 'connectionsStatusAuth',
  untrusted: 'connectionsStatusUntrusted',
  version: 'connectionsStatusVersion',
  unreachable: 'connectionsStatusUnreachable',
  disabled: 'connectionsStatusDisabled',
}

export function ConnectionsView() {
  const app = useApp()
  const [status, setStatus] = createSignal<A2aListenerStatus>()
  const [remotes, setRemotes] = createSignal<A2aRemote[]>([])
  const [peers, setPeers] = createSignal<A2aPeer[]>([])
  const [inbound, setInbound] = createSignal<A2aInboundSettings>({
    agentName: '',
    repoRoot: '',
    commands: [],
    workspaceMode: 'repo',
    networkMode: 'deny',
    allowedDomains: [],
    secretsMode: 'deny',
    maxWorkspaceBytes: 67108864,
  })
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [checkingId, setCheckingId] = createSignal('')
  const [listenerBusy, setListenerBusy] = createSignal(false)
  const [addOpen, setAddOpen] = createSignal(false)
  const [grantOpen, setGrantOpen] = createSignal(false)
  const [receiveOpen, setReceiveOpen] = createSignal(false)
  const [editing, setEditing] = createSignal<A2aRemote>()
  const [confirm, setConfirm] = createSignal<
    { kind: 'remote' | 'peer'; id: string; name: string } | undefined
  >()

  const reload = async (): Promise<void> => {
    try {
      const [statusResult, remotesResult, peersResult, settingsResult] = await Promise.all([
        a2aApi.status(),
        a2aApi.remotes(),
        a2aApi.peers(),
        a2aApi.inboundSettings(),
      ])
      setStatus(statusResult.status)
      setRemotes(remotesResult.remotes)
      setPeers(peersResult.peers.filter((peer) => peer.status === 'trusted'))
      setInbound(settingsResult.settings)
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  onSettled(() => {
    void reload()
  })

  const toggleListener = async (): Promise<void> => {
    setListenerBusy(true)
    setError('')
    setNotice('')
    try {
      const current = status()
      if (current?.running === true) await a2aApi.stopListener()
      else await a2aApi.startListener()
      await reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setListenerBusy(false)
    }
  }

  const check = async (remote: A2aRemote): Promise<void> => {
    setCheckingId(remote.id)
    setNotice('')
    try {
      const result = await a2aApi.checkRemote(remote.id)
      setRemotes(result.remotes)
      if (!result.result.ok) {
        setNotice(result.result.error?.message ?? app.t('connectionsStatusUnreachable'))
      }
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCheckingId('')
    }
  }

  const confirmAction = async (): Promise<void> => {
    const target = confirm()
    if (target === undefined) return
    setConfirm(undefined)
    setNotice('')
    try {
      if (target.kind === 'remote') await a2aApi.removeRemote(target.id)
      else await a2aApi.revokePeer(target.id)
      await reload()
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const relative = (iso: string | undefined): string =>
    iso === undefined ? '' : formatRelativeTime(app.locale(), iso)

  const tlsLabel = (current: A2aListenerStatus): string =>
    current.tls.requireClientCert ? app.t('connectionsTlsMutual') : app.t('connectionsTlsSingle')

  return (
    <div class="w-full">
      <section class={section}>
        <div class={sectionHead}>
          <Icon name="globe" size={18} class="text-ink-3" />
          <h2 class="text-meta font-semibold text-ink">{app.t('connectionsOutboundTitle')}</h2>
          <Show when={remotes().length > 0}>
            <Button variant="secondary" size="sm" class="ml-auto" onClick={() => setAddOpen(true)}>
              {app.t('connectionsAdd')}
            </Button>
          </Show>
        </div>

        <div class={sectionBody}>
          <Show
            when={remotes().length > 0}
            fallback={
              <div class={empty}>
                <span class={emptyTitle}>{app.t('connectionsEmptyOutboundTitle')}</span>
                <p class={hint}>{app.t('connectionsEmptyOutboundHint')}</p>
                <div class="mt-3">
                  <Button size="sm" onClick={() => setAddOpen(true)}>
                    {app.t('connectionsAdd')}
                  </Button>
                </div>
              </div>
            }
          >
            <div class={list}>
              <For each={remotes()}>
                {(remote) => (
                  <div class={row}>
                    <span
                      class={`size-[7px] shrink-0 rounded-full ${STATUS_DOT[remote.status]}`}
                      aria-hidden="true"
                    />
                    <div class={rowMain}>
                      <div class={rowName}>{remote.displayName}</div>
                      <span class={rowSub} title={remote.url}>
                        <span class="font-mono">{remote.url}</span>
                        {` · ${app.t(STATUS_LABEL[remote.status])}`}
                        <Show when={remote.lastOkAt ?? remote.lastCheckedAt}>
                          <span>{` · ${relative(remote.lastOkAt ?? remote.lastCheckedAt)}`}</span>
                        </Show>
                        <Show when={remote.workspaceMode === 'snapshot'}>
                          <span>{` · ${app.t('connectionsWorkspaceModeSnapshot')}`}</span>
                        </Show>
                      </span>
                    </div>
                    <div class={rowActions}>
                      <Show when={remote.source === 'config'}>
                        <span class={mono}>{app.t('connectionsSourceConfig')}</span>
                      </Show>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={checkingId() !== '' || !remote.enabled}
                        onClick={() => void check(remote)}
                      >
                        {checkingId() === remote.id
                          ? app.t('connectionsChecking')
                          : app.t('connectionsCheck')}
                      </Button>
                      <Show when={remote.source === 'ui'}>
                        <Button variant="ghost" size="sm" onClick={() => setEditing(remote)}>
                          {app.t('connectionsEdit')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setConfirm({ kind: 'remote', id: remote.id, name: remote.displayName })
                          }
                        >
                          {app.t('connectionsRemove')}
                        </Button>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            </div>
            <p class={scopeNote}>{app.t('connectionsScopeHint')}</p>
          </Show>

          <Show when={notice() !== ''}>
            <p role="status" aria-live="polite" class="mt-2 text-badge text-danger">
              {notice()}
            </p>
          </Show>
        </div>
      </section>

      <section class={sectionNext}>
        <div class={sectionHead}>
          <Icon name="shield" size={18} class="text-ink-3" />
          <h2 class="text-meta font-semibold text-ink">{app.t('connectionsInboundTitle')}</h2>
          <Show when={status()?.running === true}>
            <Button
              variant="secondary"
              size="sm"
              class="ml-auto"
              onClick={() => setGrantOpen(true)}
            >
              {app.t('connectionsGrant')}
            </Button>
          </Show>
        </div>

        <div class={sectionBody}>
          <Show when={status() !== undefined}>
            <div class={listenerCard}>
              <span
                class={`size-[7px] shrink-0 rounded-full ${
                  status()?.running === true
                    ? 'bg-success'
                    : status()?.lastError !== undefined
                      ? 'bg-danger'
                      : 'bg-ink-3'
                }`}
                aria-hidden="true"
              />
              <div class={rowMain}>
                <div class="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <span class={rowName}>
                    {status()?.running === true
                      ? app.t('connectionsListenerOn')
                      : status()?.lastError !== undefined
                        ? app.t('connectionsListenerFailed')
                        : app.t('connectionsListenerOff')}
                  </span>
                  <Show when={status()?.url !== undefined}>
                    <span class="truncate font-mono text-badge text-ink-3">{status()?.url}</span>
                  </Show>
                </div>
                <span class={rowSub}>
                  {tlsLabel(status() as A2aListenerStatus)}
                  {` · ${app.t('connectionsAuthorizedCount', {
                    count: status()?.authorizedPeers ?? 0,
                  })}`}
                  <Show when={status()?.tls.certificate?.validTo !== undefined}>
                    <span>
                      {` · ${app.t('connectionsCertExpires', {
                        date: formatDateTime(
                          app.locale(),
                          status()?.tls.certificate?.validTo ?? '',
                        ),
                      })}`}
                    </span>
                  </Show>
                </span>
                <Show when={status()?.lastError !== undefined}>
                  <p class="mt-0.5 text-badge text-danger">{status()?.lastError}</p>
                </Show>
              </div>
              <div class="flex shrink-0 items-center gap-1.5 max-[700px]:w-full max-[700px]:justify-end">
                <Button variant="ghost" size="sm" onClick={() => setReceiveOpen(true)}>
                  {app.t('connectionsListenerSettings')}
                </Button>
                <Button
                  variant={status()?.running === true ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={listenerBusy() || status()?.tls.configured !== true}
                  onClick={() => void toggleListener()}
                >
                  {status()?.running === true
                    ? app.t('connectionsStopListener')
                    : app.t('connectionsStartListener')}
                </Button>
              </div>
            </div>

            <Show when={status()?.tls.configured !== true}>
              <div class={`${empty} mt-2.5`}>
                <span class={emptyTitle}>{app.t('connectionsCertMissing')}</span>
                <p class={hint}>{app.t('connectionsCertHint')}</p>
              </div>
            </Show>

            <Show when={(status()?.running ?? false) && peers().length === 0}>
              <p class={scopeNote}>{app.t('connectionsTokenHint')}</p>
            </Show>

            <Show when={peers().length > 0}>
              <div class={`${list} mt-2`}>
                <For each={peers()}>
                  {(peer) => (
                    <div class={row}>
                      <span
                        class="size-[7px] shrink-0 rounded-full bg-success"
                        aria-hidden="true"
                      />
                      <div class={rowMain}>
                        <div class={rowName}>{peer.displayName}</div>
                        <span class={rowSub}>
                          {app.t('connectionsCreatedAt', {
                            date: relative(peer.createdAt),
                          })}
                          {` · ${
                            peer.lastSeenAt === undefined
                              ? app.t('connectionsNeverUsed')
                              : app.t('connectionsLastSeen', { date: relative(peer.lastSeenAt) })
                          }`}
                        </span>
                      </div>
                      <div class={rowActions}>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setConfirm({ kind: 'peer', id: peer.id, name: peer.displayName })
                          }
                        >
                          {app.t('connectionsRevoke')}
                        </Button>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={status()?.running !== true}>
              <div class={`${empty} mt-2.5`}>
                <span class={emptyTitle}>{app.t('connectionsEmptyInboundTitle')}</span>
                <p class={hint}>{app.t('connectionsEmptyInboundHint')}</p>
                <Show when={status()?.tls.configured === true}>
                  <div class="mt-3">
                    <Button
                      size="sm"
                      disabled={listenerBusy()}
                      onClick={() => void toggleListener()}
                    >
                      {app.t('connectionsStartListener')}
                    </Button>
                  </div>
                </Show>
              </div>
            </Show>
          </Show>

          <Show when={loading() && status() === undefined}>
            <p class={hint}>{app.t('loading')}</p>
          </Show>
          <Show when={error() !== ''}>
            <p role="alert" class="mt-2 text-badge text-danger">
              {app.t('connectionsLoadFailed')}: {error()}
            </p>
          </Show>
        </div>
      </section>

      <Show when={addOpen()}>
        <AddConnectionDialog onClose={() => setAddOpen(false)} onAdded={() => void reload()} />
      </Show>

      <Show when={grantOpen()}>
        <GrantDialog
          url={status()?.url}
          fingerprint={status()?.tls.certificate?.fingerprint}
          onClose={() => setGrantOpen(false)}
          onCreated={() => void reload()}
        />
      </Show>

      <Show when={editing()}>
        {(remote) => (
          <EditRemoteDialog
            remote={remote()}
            onClose={() => setEditing(undefined)}
            onSaved={() => void reload()}
          />
        )}
      </Show>

      <Show when={receiveOpen()}>
        <ReceiveSettingsDialog
          initial={inbound()}
          onClose={() => setReceiveOpen(false)}
          onSaved={() => void reload()}
        />
      </Show>

      <Show when={confirm()}>
        {(target) => (
          <ConfirmDialog
            title={
              target().kind === 'peer'
                ? app.t('connectionsRevokeTitle')
                : app.t('connectionsRemoveTitle')
            }
            body={
              target().kind === 'peer'
                ? app.t('connectionsRevokeBody')
                : app.t('connectionsRemoveBody')
            }
            confirmLabel={app.t('connectionsConfirm')}
            danger
            onConfirm={() => void confirmAction()}
            onClose={() => setConfirm(undefined)}
          />
        )}
      </Show>
    </div>
  )
}
