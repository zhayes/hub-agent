import type { Page, Route } from '@playwright/test'

/** 所有 e2e 共用的假 token 与最小数据工厂。 */
export const TOKEN = 'e2e-token'

export function nowIso(): string {
  return new Date().toISOString()
}

export function thread(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 't1',
    title: 'Fix login redirect loop',
    status: 'completed',
    worktree: '/tmp/demo',
    permissionMode: 'workspace-write',
    runSettings: { agents: [] },
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...overrides,
  }
}

export function textMessage(
  id: string,
  role: 'user' | 'assistant',
  content: string,
  turnSeq = 1,
  seq = 1,
): Record<string, unknown> {
  return {
    id,
    threadId: 't1',
    seq,
    turnSeq,
    role,
    kind: 'text',
    content,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    finalizedAt: nowIso(),
  }
}

export function job(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'job1',
    prompt: 'Nightly refactor',
    projectId: 'p1',
    threadId: 't1',
    status: 'running',
    budget: { maxRuns: 30, maxWallClockSec: 28800, maxParallel: 5 },
    requireVerify: true,
    plan: [
      { id: 'p1', title: 'Write tests' },
      { id: 'p2', title: 'Run lint' },
    ],
    createdAt: nowIso(),
    startedAt: nowIso(),
    ...overrides,
  }
}

export function run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'r1',
    threadId: 't1',
    jobId: 'job1',
    stepSeq: 1,
    agentId: 'ag1',
    agentName: 'dsh',
    planItem: 'p1',
    status: 'succeeded',
    changedFiles: ['src/a.ts'],
    startedAt: nowIso(),
    ...overrides,
  }
}

interface Frame {
  event?: string
  data: unknown
  id?: string
}

/** 把预置帧一次性回给 EventSource；客户端按 id 去重，重连也安全。 */
function sse(route: Route, frames: readonly Frame[]): Promise<void> {
  const body = frames
    .map(
      (frame) =>
        `${frame.id === undefined ? '' : `id: ${frame.id}\n`}${
          frame.event === undefined ? '' : `event: ${frame.event}\n`
        }data: ${JSON.stringify(frame.data)}\n\n`,
    )
    .join('')
  return route.fulfill({
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
    body,
  })
}

export interface Mocks {
  thread?: Record<string, unknown>
  messages?: readonly Record<string, unknown>[]
  threads?: readonly Record<string, unknown>[]
  jobs?: readonly Record<string, unknown>[]
  runs?: readonly Record<string, unknown>[]
  agents?: readonly Record<string, unknown>[]
  /** 会话流：`status` 帧用于结束连接，避免无限重连。 */
  chatStream?: readonly Frame[]
  /** 控制台事件流（jobs/thread）；不给就发一份默认快照。 */
  eventStream?: readonly Frame[]
  /** 跨机连接页的数据。 */
  a2a?: {
    status?: Record<string, unknown>
    peers?: readonly Record<string, unknown>[]
    connections?: readonly Record<string, unknown>[]
  }
  /** 历史分页：是否还有更早的消息（服务端 `hasMore`）。 */
  hasMore?: boolean
  /** 本页最早一条的 seq（服务端 `oldestSeq`）。 */
  oldestSeq?: number
}

export interface OpenOptions extends Mocks {
  path?: string
  /** 让会话 SSE 一直挂着（不返回），用来模拟「回合还在跑、连接未断」。 */
  holdStream?: boolean
}

/**
 * 打开页面并接管 `/api/v1/**`。
 *
 * 只 mock 当前前端真正会打的端点；遇到未知端点返回 404（而不是让请求打到真 daemon）。
 */
export async function openApp(page: Page, options: OpenOptions = {}): Promise<void> {
  const currentThread = options.thread ?? thread()
  const threadId = String(currentThread.id)
  const jobs = options.jobs ?? []
  /* 列表接口与事件流的快照必须一致：客户端可能任一边先到。 */
  const summaries = options.threads ?? [{ ...currentThread, messageCount: 2 }]

  await page.addInitScript((token) => {
    localStorage.setItem('hubagent_token', token)
    localStorage.setItem('hubagent.locale', 'en-US')
  }, TOKEN)

  await page.route('**/api/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()

    if (path === '/api/v1/health') return route.fulfill({ json: { ok: true } })
    if (path === '/api/v1/jobs/stream') {
      return sse(
        route,
        options.eventStream ?? [{ event: 'snapshot', data: { jobs, threads: summaries } }],
      )
    }
    if (path === `/api/v1/chat/threads/${threadId}/stream`) {
      if (options.holdStream === true) return new Promise<void>(() => {})
      return sse(route, options.chatStream ?? [{ event: 'status', data: { status: 'completed' } }])
    }
    if (path === '/api/v1/agents' && method === 'GET') {
      return route.fulfill({ json: { ok: true, agents: options.agents ?? [] } })
    }
    if (path === '/api/v1/agents/activity') {
      return route.fulfill({ json: { ok: true, agents: [] } })
    }
    if (path === '/api/v1/chat/threads' && method === 'GET') {
      return route.fulfill({ json: { ok: true, threads: summaries } })
    }
    if (path === '/api/v1/jobs' && method === 'GET') {
      return route.fulfill({ json: { ok: true, jobs } })
    }
    if (path.startsWith('/api/v1/jobs/') && path.endsWith('/runs')) {
      return route.fulfill({ json: { ok: true, runs: options.runs ?? [] } })
    }
    if (path.startsWith('/api/v1/jobs/') && method === 'GET') {
      const id = path.slice('/api/v1/jobs/'.length)
      const found = jobs.find((item) => String(item.id) === id) ?? jobs[0]
      return found === undefined
        ? route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } })
        : route.fulfill({ json: { ok: true, job: found } })
    }
    if (path === `/api/v1/chat/threads/${threadId}/cancel` && method === 'POST') {
      return route.fulfill({ json: { ok: true, cancelled: true } })
    }
    if (path === `/api/v1/chat/threads/${threadId}/resume` && method === 'POST') {
      return route.fulfill({
        json: { ok: true, thread: currentThread, messages: options.messages ?? [] },
      })
    }
    if (path === `/api/v1/chat/threads/${threadId}/answers` && method === 'POST') {
      /* 回答只会回填空的问题卡：mock 里把对应行改成 answered，其余原样返回。 */
      const body = request.postDataJSON() as { messageId?: string; answer?: string } | undefined
      const answered = (options.messages ?? []).map((message) =>
        message.id !== body?.messageId
          ? message
          : {
              ...message,
              status: 'ok',
              detail: JSON.stringify({
                ...(JSON.parse(String(message.detail ?? '{}')) as Record<string, unknown>),
                answer: body?.answer,
              }),
            },
      )
      return route.fulfill({
        json: { ok: true, thread: currentThread, messages: answered },
      })
    }
    if (path === `/api/v1/chat/threads/${threadId}/messages` && method === 'POST') {
      return route.fulfill({
        json: { ok: true, thread: currentThread, messages: options.messages ?? [] },
      })
    }
    if (path === `/api/v1/chat/threads/${threadId}` && method === 'PATCH') {
      return route.fulfill({ json: { ok: true, thread: currentThread } })
    }
    if (path === `/api/v1/chat/threads/${threadId}` && method === 'GET') {
      return route.fulfill({
        json: {
          ok: true,
          thread: currentThread,
          messages: options.messages ?? [],
          ...(options.hasMore === undefined ? {} : { hasMore: options.hasMore }),
          ...(options.oldestSeq === undefined ? {} : { oldestSeq: options.oldestSeq }),
        },
      })
    }
    if (path === '/api/v1/settings/model') {
      return route.fulfill({
        json: {
          ok: true,
          providers: [],
          catalog: { recommended: [], more: [] },
        },
      })
    }
    if (path === '/api/v1/models/available') {
      return route.fulfill({ json: { ok: true, providers: [] } })
    }
    if (path === '/api/v1/a2a/status') {
      return route.fulfill({
        json: {
          ok: true,
          status: options.a2a?.status ?? {
            running: true,
            enabled: true,
            displayName: 'e2e',
            url: 'http://127.0.0.1:7789/a2a',
            host: '127.0.0.1',
            port: 7789,
            tls: { configured: false, requireClientCert: false },
            peers: 0,
          },
        },
      })
    }
    if (path === '/api/v1/a2a/peers' && method === 'GET') {
      return route.fulfill({ json: { ok: true, peers: options.a2a?.peers ?? [] } })
    }
    if (path === '/api/v1/a2a/peers' && method === 'POST') {
      return route.fulfill({
        json: {
          ok: true,
          peer: {
            id: 'peer-new',
            displayName: 'New peer',
            status: 'trusted',
            certFingerprints: [],
          },
          token: 'peer-token-once',
        },
      })
    }
    if (path.startsWith('/api/v1/a2a/peers/') && method === 'DELETE') {
      return route.fulfill({ json: { ok: true, peers: [] } })
    }
    if (path === '/api/v1/a2a/connections' && method === 'GET') {
      return route.fulfill({ json: { ok: true, connections: options.a2a?.connections ?? [] } })
    }
    if (path === '/api/v1/a2a/connections' && method === 'POST') {
      return route.fulfill({
        json: {
          ok: true,
          connection: {
            id: 'conn-new',
            displayName: 'B',
            url: 'http://127.0.0.1:7789',
            enabled: true,
            hasToken: true,
          },
        },
      })
    }
    if (path.startsWith('/api/v1/a2a/connections/') && method === 'PATCH') {
      return route.fulfill({ json: { ok: true, connection: {} } })
    }
    if (path.startsWith('/api/v1/a2a/connections/') && method === 'DELETE') {
      return route.fulfill({ json: { ok: true, connections: [] } })
    }
    return route.fulfill({ status: 404, json: { ok: false, code: 'NOT_FOUND' } })
  })

  await page.goto(options.path ?? `/chat/${threadId}`)
}
