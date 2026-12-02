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
}

export interface OpenOptions extends Mocks {
  path?: string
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
      return sse(route, [{ event: 'snapshot', data: { jobs } }])
    }
    if (path === `/api/v1/chat/threads/${threadId}/stream`) {
      return sse(route, options.chatStream ?? [{ event: 'status', data: { status: 'completed' } }])
    }
    if (path === '/api/v1/agents' && method === 'GET') {
      return route.fulfill({ json: { ok: true, agents: options.agents ?? [] } })
    }
    if (path === '/api/v1/agents/activity') {
      return route.fulfill({ json: { ok: true, agents: [] } })
    }
    if (path === '/api/v1/chat/threads' && method === 'GET') {
      return route.fulfill({
        json: { ok: true, threads: options.threads ?? [{ ...currentThread, messageCount: 2 }] },
      })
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
    if (path === `/api/v1/chat/threads/${threadId}/resume` && method === 'POST') {
      return route.fulfill({
        json: { ok: true, thread: currentThread, messages: options.messages ?? [] },
      })
    }
    if (path === `/api/v1/chat/threads/${threadId}` && method === 'GET') {
      return route.fulfill({
        json: { ok: true, thread: currentThread, messages: options.messages ?? [] },
      })
    }
    if (path === '/api/v1/settings/model') {
      return route.fulfill({ json: { ok: true, providers: [] } })
    }
    return route.fulfill({ status: 404, json: { ok: false, code: 'NOT_FOUND' } })
  })

  await page.goto(options.path ?? `/chat/${threadId}`)
}
