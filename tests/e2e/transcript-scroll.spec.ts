import { expect, type Page, test } from '@playwright/test'

/**
 * 滚上去读历史时，内容更新不许把视线推走。
 *
 * “更新”有四种来源，四种都会让**视线内部或上方**的高度变化：
 *   1. 末尾追加新回合（消息更新）；
 *   2. 早先回合里的文本/过程变长（`message.update`）；
 *   3. `content-visibility: auto` 的行在滚动后按真实高度重排；
 *   4. 「加载更早」把一整页插到列表顶部。
 *
 * 这里断言的是一条与实现无关的下线：**第一条可见回合的屏幕位置不变**（±2px）。
 * 用 `data-turn` 认行——它是回合 key，稳定。
 */

const TOTAL = 300
const PAGE = 100

const thread = {
  id: 't1',
  title: 'Long history',
  status: 'active',
  permissionMode: 'workspace-write',
  worktree: '/tmp/ws',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

/* 每条都够高：一行 8 句，保证列表一定滚得动。 */
const body = (index: number): string =>
  `message ${index}\n` +
  Array.from({ length: 8 }, (_, line) => `line ${line} of ${index}`).join('\n')

const all = Array.from({ length: TOTAL }, (_, index) => ({
  id: `m${index}`,
  threadId: 't1',
  role: index % 2 === 0 ? 'user' : 'assistant',
  kind: 'text',
  content: body(index),
  createdAt: new Date(Date.UTC(2026, 0, 1, 12, 0, 0) - (TOTAL - index) * 1000).toISOString(),
}))

type Probe = {
  key: string | undefined
  top: number | null
  scrollTop: number
  scrollHeight: number
}

/** 第一条可见回合相对滚动容器顶边的位置。 */
async function probe(page: Page): Promise<Probe> {
  return page.evaluate(() => {
    const el = document.querySelector('[role="log"]') as HTMLElement | null
    if (el === null) return { key: undefined, top: null, scrollTop: 0, scrollHeight: 0 }
    const top = el.getBoundingClientRect().top
    for (const row of el.querySelectorAll<HTMLElement>('[data-turn]')) {
      const box = row.getBoundingClientRect()
      if (box.bottom > top) {
        return {
          key: row.dataset.turn,
          top: Math.round(box.top - top),
          scrollTop: Math.round(el.scrollTop),
          scrollHeight: Math.round(el.scrollHeight),
        }
      }
    }
    return { key: undefined, top: null, scrollTop: Math.round(el.scrollTop), scrollHeight: 0 }
  })
}

async function emit(page: Page, type: string, payload: unknown, id?: string): Promise<void> {
  await page.evaluate(
    ([kind, data, lastId]) => {
      ;(window as unknown as { __emit: (t: string, p: unknown, i?: string) => void }).__emit(
        kind as string,
        data,
        lastId as string | undefined,
      )
    },
    [type, payload, id],
  )
}

/** 滚到中部并等惰性行按真实高度重排完（滚动后高度会继续变，所以分几步）。 */
async function scrollToMiddle(page: Page): Promise<void> {
  await page.evaluate(() => {
    const el = document.querySelector('[role="log"]') as HTMLElement | null
    if (el !== null) el.scrollTop = 2400
  })
  await page.waitForTimeout(250)
  await page.evaluate(() => {
    const el = document.querySelector('[role="log"]') as HTMLElement | null
    if (el !== null) el.scrollTop = 2600
  })
  await page.waitForTimeout(250)
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    (seed) => {
      localStorage.setItem('hubagent_token', 'e2e-token')
      localStorage.setItem('hubagent.locale', 'en-US')

      /* 假 EventSource：测试自己决定什么时候推哪条消息。 */
      const fake = class {
        url: string
        listeners: Record<string, Array<(event: unknown) => void>> = {}
        constructor(url: string) {
          this.url = url
          ;(window as unknown as { __sse: unknown }).__sse = this
        }
        addEventListener(type: string, listener: (event: unknown) => void): void {
          const list = this.listeners[type] ?? []
          list.push(listener)
          this.listeners[type] = list
        }
        close(): void {}
      }
      ;(window as unknown as { EventSource: unknown }).EventSource = fake
      ;(window as unknown as { __emit: unknown }).__emit = (
        type: string,
        payload: unknown,
        lastId?: string,
      ) => {
        const source = (
          window as unknown as {
            __sse?: { listeners: Record<string, Array<(event: unknown) => void>> }
          }
        ).__sse
        for (const listener of source?.listeners[type] ?? []) {
          listener({ data: JSON.stringify(payload), lastEventId: lastId ?? '' })
        }
      }
      ;(window as unknown as { __seed: unknown }).__seed = seed
    },
    { total: TOTAL },
  )
})

test.beforeEach(async ({ page }) => {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const json = (value: unknown): Promise<void> =>
      route.fulfill({ json: { ok: true, ...(value as object) } })

    if (path === '/api/v1/events/stream') return route.abort()
    if (path === '/api/v1/tasks') return json({ tasks: [] })
    if (path === '/api/v1/approvals') return json({ approvals: [] })
    if (path === '/api/v1/agents') return json({ agents: [] })
    if (path === '/api/v1/chat/threads')
      return json({ threads: [{ ...thread, messageCount: TOTAL }] })
    if (path === '/api/v1/chat/threads/t1') {
      /* 真分页契约：`before` 之前（含边界重叠）再给一页。 */
      const before = url.searchParams.get('before')
      const older = before === null ? all : all.filter((message) => message.createdAt < before)
      return json({ thread, messages: older.slice(-PAGE) })
    }
    return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } })
  })
})

test('a new turn does not move the place you are reading', async ({ page }) => {
  await page.goto('/chat/t1')
  await expect(page.getByRole('log').locator('article').first()).toBeVisible({ timeout: 30_000 })
  await scrollToMiddle(page)
  const before = await probe(page)
  expect(before.key, 'a turn should be visible').toBeTruthy()
  expect(before.top).not.toBeNull()
  expect(before.scrollTop, 'scrolled away from the bottom').toBeGreaterThan(200)

  /* 末尾追加一整轮（用户 + 助手），走 `message` 事件。 */
  const stamp = Date.parse('2026-01-01T12:00:00.000Z') + 1000
  await emit(page, 'message', {
    id: 'm-new-user',
    threadId: 't1',
    role: 'user',
    kind: 'text',
    content: 'a new question',
    createdAt: new Date(stamp).toISOString(),
  })
  await emit(
    page,
    'message',
    {
      id: 'm-new-assistant',
      threadId: 't1',
      role: 'assistant',
      kind: 'text',
      content: 'a new answer\n'.repeat(20),
      createdAt: new Date(stamp + 1).toISOString(),
    },
    '999',
  )

  await page.waitForTimeout(300)
  const after = await probe(page)
  expect(after.key).toBe(before.key)
  expect(Math.abs((after.top ?? 0) - (before.top ?? 0))).toBeLessThanOrEqual(2)
})

test('content growing above the viewport does not push the view', async ({ page }) => {
  await page.goto('/chat/t1')
  await expect(page.getByRole('log').locator('article').first()).toBeVisible({ timeout: 30_000 })
  await scrollToMiddle(page)
  const before = await probe(page)
  expect(before.key).toBeTruthy()

  /* 把最前面那条消息变得长得多：高度增长全在视线**上方**。 */
  const target = all[0]
  await emit(
    page,
    'message.update',
    { ...target, content: `${target.content}\n${'extra line\n'.repeat(60)}` },
    '1000',
  )
  await page.waitForTimeout(300)
  const after = await probe(page)
  expect(after.key).toBe(before.key)
  expect(Math.abs((after.top ?? 0) - (before.top ?? 0))).toBeLessThanOrEqual(2)
})

test('a row growing above the viewport does not push the view (no message update)', async ({
  page,
}) => {
  await page.goto('/chat/t1')
  await expect(page.getByRole('log').locator('article').first()).toBeVisible({ timeout: 30_000 })
  await scrollToMiddle(page)
  const before = await probe(page)
  expect(before.key).toBeTruthy()

  /*
   * 只改 DOM，不动消息：模拟“图/表重排、跳过渲染的行按真实高度回来”。
   * 这类高度变化不会经过 messages 信号，只有盯布局的机制能兜住。
   */
  await page.evaluate(() => {
    const el = document.querySelector('[role="log"]') as HTMLElement | null
    const rows = el?.querySelectorAll<HTMLElement>('[data-turn]')
    const first = rows?.[0]
    first?.appendChild(document.createElement('div'))
    const grown = first?.lastElementChild as HTMLElement | null
    if (grown !== null) grown.style.height = '600px'
  })
  await page.waitForTimeout(300)
  const after = await probe(page)
  expect(after.key).toBe(before.key)
  expect(Math.abs((after.top ?? 0) - (before.top ?? 0))).toBeLessThanOrEqual(2)
})

test('loading older messages keeps the reading position', async ({ page }) => {
  await page.goto('/chat/t1')
  await expect(page.getByRole('log').locator('article').first()).toBeVisible({ timeout: 30_000 })
  await scrollToMiddle(page)
  const before = await probe(page)
  expect(before.key).toBeTruthy()

  /* 不用 Playwright 的 click：它会先把按钮滚进视口（按钮在列表顶部），把视线挪走。 */
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((entry) =>
      entry.textContent?.includes('Load older messages'),
    )
    button?.click()
  })
  await page.waitForTimeout(500)
  const after = await probe(page)
  expect(after.key).toBe(before.key)
  expect(Math.abs((after.top ?? 0) - (before.top ?? 0))).toBeLessThanOrEqual(2)
})
