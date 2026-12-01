/**
 * 出站传输的实现：把 `a2a/client.ts` 适配成 `PeerTransport`，并按连接缓存。
 *
 * 缓存键带 `updated_at`：连接改了地址/令牌就自动重连，不需要重启 daemon。
 */

import type {
  PeerSendInput,
  PeerSendResult,
  PeerTaskView,
  PeerTransport,
} from '../runs/executor-peer'
import { HubError } from '../shared/errors'
import type { SecretBoxOptions } from '../shared/secret-box'
import type { Db } from '../storage/db'
import { connectRemoteAgent, type PeerClient } from './client'
import { connectionToken, getConnection, markConnectionChecked } from './connections'

export interface PeerTransportOptions {
  /** 覆盖 secret-box 的 key 路径（测试）。 */
  keyPath?: string
}

export interface PeerTransportHandle extends PeerTransport {
  /** 丢弃缓存的连接（连接被改/删后调用；测试也用）。 */
  invalidate(peerId?: string): void
}

export function createPeerTransport(
  db: Db,
  options: PeerTransportOptions = {},
): PeerTransportHandle {
  const secret: SecretBoxOptions | undefined =
    options.keyPath === undefined ? undefined : { keyPath: options.keyPath }
  const clients = new Map<string, { client: PeerClient; stamp: string }>()

  const clientFor = async (peerId: string): Promise<PeerClient> => {
    const connection = getConnection(db, peerId)
    if (connection === undefined) {
      throw new HubError('NOT_FOUND', `跨机连接不存在：${peerId}`, { peerId })
    }
    if (!connection.enabled) {
      throw new HubError('CONFIG_INVALID', `跨机连接已停用：${connection.displayName}`, { peerId })
    }
    const cached = clients.get(peerId)
    if (cached !== undefined && cached.stamp === connection.updatedAt) return cached.client

    const token = connectionToken(db, peerId, secret)
    const client = await connectRemoteAgent({
      url: connection.url,
      ...(token === undefined ? {} : { token }),
      ...(connection.trustMode === 'pinned' &&
      connection.trustPem !== undefined &&
      connection.certFingerprint !== undefined
        ? { pinned: { chainPem: connection.trustPem, fingerprint: connection.certFingerprint } }
        : {}),
    })
    clients.set(peerId, { client, stamp: connection.updatedAt })
    return client
  }

  return {
    async send(peerId: string, input: PeerSendInput): Promise<PeerSendResult> {
      try {
        const client = await clientFor(peerId)
        return await client.send({
          text: input.text,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        })
      } catch (error) {
        clients.delete(peerId)
        markConnectionChecked(db, peerId, { ok: false, error: messageOf(error) })
        throw error
      }
    },
    async get(peerId: string, taskId: string): Promise<PeerTaskView> {
      const client = await clientFor(peerId)
      return client.get(taskId)
    },
    async cancel(peerId: string, taskId: string): Promise<void> {
      const client = await clientFor(peerId)
      await client.cancel(taskId)
    },
    invalidate(peerId?: string): void {
      if (peerId === undefined) clients.clear()
      else clients.delete(peerId)
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
