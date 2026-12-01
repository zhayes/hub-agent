/**
 * 出站 A2A 客户端（远端 run 的传输层）。
 *
 * 与旧版的三点差异：
 *   1. 不走 Task 状态机，只返回「wire 状态 + 末尾文本 + 交付物」，由 `runs/executor-peer` 对账；
 *   2. `get` 把消息/交付物拼成文本，Pi 用 `agent_wait` 直接拿到结果；
 *   3. 证书/mTLS 仍然复用 `a2a/mtls.ts`（令牌只放 Authorization 头，不改全局 fetch）。
 */
import type { AgentCard, Task } from '@a2a-js/sdk'
import {
  ClientFactory,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from '@a2a-js/sdk/client'
import type { PeerSendResult, PeerTaskView } from '../runs/executor-peer'
import { createMutualTlsFetch, createPinnedFetch, type MutualTlsMaterial } from './mtls'

export interface RemoteAgentOptions {
  /** 对端地址（origin 或带路径；`createFromUrl` 会去取 well-known 卡片）。 */
  url: string
  /** Peer token；只放在 Authorization 头里。mTLS 模式可省略。 */
  token?: string
  /** 测试可注入的 fetch；默认全局 fetch。传了 `tls` / `pinned` 时忽略。 */
  fetchImpl?: typeof fetch
  /** 出站 mTLS 材料（客户端证书）。 */
  tls?: MutualTlsMaterial
  /** 固定证书（TOFU），与 `tls` 互斥。 */
  pinned?: { chainPem: string; fingerprint: string; serverName?: string }
}

export interface PeerSendPartInput {
  kind: 'workspace'
  filename: string
  mediaType: string
  data: Uint8Array
}

export interface PeerClient {
  card(): Promise<AgentCard>
  /** 非阻塞发送：只拿到 taskId 与当前状态，之后用 `get` 对账。 */
  send(input: {
    text: string
    messageId?: string
    parts?: readonly PeerSendPartInput[]
    metadata?: Readonly<Record<string, unknown>>
  }): Promise<PeerSendResult>
  get(taskId: string): Promise<PeerTaskView>
  cancel(taskId: string): Promise<void>
}

/**
 * 建连。协议版本由 SDK 按卡片里的 `AgentInterface.protocolVersion` 自动发，
 * 不手写 `A2A-Version`（手写会与卡片不一致）。
 */
export async function connectRemoteAgent(options: RemoteAgentOptions): Promise<PeerClient> {
  const baseFetch: typeof fetch =
    options.pinned !== undefined
      ? createPinnedFetch(options.pinned)
      : options.tls !== undefined
        ? createMutualTlsFetch(options.tls)
        : (options.fetchImpl ?? fetch)
  const token = options.token
  const authedFetch: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers)
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`)
    return baseFetch(input, { ...init, headers })
  }

  const factory = new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: authedFetch })],
    clientConfig: { polling: true },
    cardResolver: new DefaultAgentCardResolver({ fetchImpl: authedFetch }),
  })
  const client = await factory.createFromUrl(options.url)

  return {
    card: () => client.getAgentCard(),
    async send({ text, messageId, parts, metadata }) {
      const result = await client.sendMessage({
        tenant: '',
        message: {
          messageId: messageId ?? `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          role: 1 /* ROLE_USER */,
          contextId: '',
          taskId: '',
          parts: [
            {
              content: { $case: 'text', value: text },
              metadata: undefined,
              filename: '',
              mediaType: 'text/plain',
            },
            ...(parts ?? []).map((part) => ({
              content: { $case: 'raw' as const, value: Buffer.from(part.data) },
              metadata: { kind: part.kind },
              filename: part.filename,
              mediaType: part.mediaType,
            })),
          ],
          extensions: [],
          referenceTaskIds: [],
          metadata: metadata ?? {},
        },
        configuration: undefined,
        metadata: {},
      })

      /* 对端可能选择只回 Message（不建 Task），那样没有可对账的 taskId。 */
      const task = isTask(result) ? result : undefined
      if (task === undefined) {
        throw new Error('对端没有创建 Task（返回了纯 Message），无法按任务对账')
      }
      return {
        taskId: task.id,
        contextId: task.contextId,
        state: task.status?.state ?? 0,
      }
    },
    async get(taskId) {
      const task = await client.getTask({ tenant: '', id: taskId, historyLength: 0 })
      return {
        state: task.status?.state ?? 0,
        ...(textOfMessage(task) === undefined ? {} : { message: textOfMessage(task) }),
        ...(artifactTexts(task).length === 0 ? {} : { artifacts: artifactTexts(task) }),
      }
    },
    async cancel(taskId) {
      await client.cancelTask({ tenant: '', id: taskId, metadata: {} })
    },
  }
}

function isTask(value: unknown): value is Task {
  return typeof value === 'object' && value !== null && 'status' in value
}

/** 末尾状态消息的文本（对端把结论放在这里）。 */
function textOfMessage(task: Task): string | undefined {
  const message = task.status?.message
  if (message === undefined) return undefined
  const text = collectParts(message.parts)
  return text === '' ? undefined : text
}

/** 交付物文本（多段按行拼接）。 */
function artifactTexts(task: Task): string[] {
  const out: string[] = []
  for (const artifact of task.artifacts ?? []) {
    const text = collectParts(artifact.parts)
    if (text !== '') out.push(text)
  }
  return out
}

function collectParts(
  parts: ReadonlyArray<{ content?: { $case?: string; value?: unknown } }> | undefined,
): string {
  if (parts === undefined) return ''
  const texts: string[] = []
  for (const part of parts) {
    if (part.content?.$case === 'text' && typeof part.content.value === 'string') {
      texts.push(part.content.value)
    }
  }
  return texts.join('\n').trim()
}
