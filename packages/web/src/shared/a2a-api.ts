/**
 * 跨机连接（A2A）客户端：与 `interfaces/http/a2a.ts` 一一对应。
 *
 * 约定：
 *   - 入站 peer 的 token 只在创建响应里出现一次，之后任何读接口都不回显；
 *   - 出站连接只回 `hasToken`，明文 token 只写不读；
 *   - 这些端点都在 `/api/v1` 的本机 Bearer 中间件下，只回环。
 */
import { request } from './api'

export interface A2aListenerStatus {
  running: boolean
  /** 配置里是否启用（配置为唯一来源；运行时可能启动失败，见 lastError）。 */
  enabled: boolean
  displayName?: string
  url?: string
  host?: string
  port?: number
  tls: { configured: boolean; requireClientCert: boolean }
  /** 已授权（trusted）的入站 peer 数。 */
  peers: number
  lastError?: string
}

export interface A2aPeer {
  id: string
  displayName: string
  status: 'trusted' | 'revoked'
  createdAt: string
  revokedAt?: string
  /** 绑定的客户端证书指纹（DER sha256 hex）；token 模式为空数组。 */
  certFingerprints: string[]
  lastSeenAt?: string
}

export interface A2aConnection {
  id: string
  displayName: string
  url: string
  enabled: boolean
  trustMode: 'system' | 'pinned'
  trustPem?: string
  certFingerprint?: string
  /** 是否配了 token；明文永不回显。 */
  hasToken: boolean
  cardJson?: string
  createdAt: string
  updatedAt: string
  lastCheckedAt?: string
  lastOkAt?: string
  lastError?: string
}

export interface A2aConnectionInput {
  displayName: string
  url: string
  token?: string
  enabled?: boolean
  trustMode?: 'system' | 'pinned'
  trustPem?: string
  certFingerprint?: string
}

export const a2aApi = {
  status: () => request<{ ok: boolean; status: A2aListenerStatus }>('/api/v1/a2a/status'),
  startListener: () =>
    request<{ ok: boolean; status: A2aListenerStatus }>('/api/v1/a2a/listener/start', {
      method: 'POST',
    }),
  stopListener: () =>
    request<{ ok: boolean; status: A2aListenerStatus }>('/api/v1/a2a/listener/stop', {
      method: 'POST',
    }),
  peers: () => request<{ ok: boolean; peers: A2aPeer[] }>('/api/v1/a2a/peers'),
  createPeer: (displayName: string) =>
    request<{ ok: boolean; peer: A2aPeer; token: string }>('/api/v1/a2a/peers', {
      method: 'POST',
      body: JSON.stringify({ displayName }),
    }),
  revokePeer: (id: string) =>
    request<{ ok: boolean; peers: A2aPeer[] }>(`/api/v1/a2a/peers/${id}`, { method: 'DELETE' }),
  connections: () =>
    request<{ ok: boolean; connections: A2aConnection[] }>('/api/v1/a2a/connections'),
  addConnection: (input: A2aConnectionInput) =>
    request<{ ok: boolean; connection: A2aConnection }>('/api/v1/a2a/connections', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  patchConnection: (id: string, patch: Partial<A2aConnectionInput>) =>
    request<{ ok: boolean; connection: A2aConnection }>(`/api/v1/a2a/connections/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  removeConnection: (id: string) =>
    request<{ ok: boolean; connections: A2aConnection[] }>(`/api/v1/a2a/connections/${id}`, {
      method: 'DELETE',
    }),
}
