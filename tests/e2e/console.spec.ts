import { expect, test } from '@playwright/test'
import { job, nowIso, openApp, textMessage, thread } from './support'

/**
 * 控制台 e2e（runs-first 之后）。
 *
 * 只断言当前真实存在的形态：聊天主路径（历史 + 流式追加）、侧栏会话、
 * 输入框、设置页。任务/审批页与 run dock 已删除，不再作为导航目标。
 */

test('chat renders history and the conversation lives in the sidebar', async ({ page }) => {
  await openApp(page, {
    thread: thread({ title: 'Fix login redirect loop' }),
    messages: [
      textMessage('m1', 'user', 'Fix the login redirect loop', 1, 1),
      textMessage('m2', 'assistant', 'Done: fixed the redirect loop', 1, 2),
    ],
  })

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fix login redirect loop')
  await expect(page.getByText('Fix the login redirect loop').first()).toBeVisible()
  await expect(page.getByText('Done: fixed the redirect loop')).toBeVisible()

  const sidebar = page.getByRole('complementary')
  await expect(sidebar.getByRole('button', { name: /Fix login redirect loop/ })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Conversations' })).toHaveCount(0)
})

test('a dispatched run reads as dispatch then result, with steps folded', async ({ page }) => {
  const runId = 'run-1'
  const step = (
    id: string,
    kind: 'tool' | 'text',
    content: string,
    seq: number,
    extra: Record<string, unknown> = {},
  ) => ({
    ...textMessage(id, 'assistant', content, 1, seq),
    kind,
    runId,
    agentName: 'dsh',
    ...extra,
  })

  await openApp(page, {
    thread: thread({ status: 'completed' }),
    messages: [
      textMessage('m1', 'user', 'Fix the parser', 1, 1),
      /* lane 头 = 该 run 的第一条消息（派活卡），后续才是步骤。 */
      step('m2', 'tool', '交给 dsh', 2, { status: 'ok' }),
      step('m3', 'tool', 'Run the parser tests', 3, {
        status: 'ok',
        detail: JSON.stringify({ command: 'pnpm test parser' }),
      }),
      step('m4', 'text', 'Parser fixed: the duplicate token is gone.', 4),
      textMessage('m5', 'assistant', 'All done.', 1, 5),
    ],
  })

  /* 过程区默认收起：先只有折叠头（状态 + 步数 + 用时），细节不外露。 */
  await expect(page.getByText('Parser fixed: the duplicate token is gone.')).toHaveCount(0)
  const process = page.getByRole('button', { name: /3 steps/ })
  await expect(process).toHaveAttribute('aria-expanded', 'false')

  await process.click()

  /* 展开后：派活 lane + 它自己的结果（结果摘要在 lane 头里）。 */
  await expect(page.getByText('Parser fixed: the duplicate token is gone.')).toBeVisible()

  /* 步骤（工具行）仍折叠在 lane 里：lane 也默认收起。 */
  await expect(page.getByText('pnpm test parser')).toHaveCount(0)
  const lane = page.getByRole('button').filter({ hasText: 'dsh' }).first()
  await expect(lane).toHaveAttribute('aria-expanded', 'false')

  await lane.click()

  /* 第二层：lane 展开后是步骤行（工具 / 输出）。 */
  const toolRow = page.getByText('Run the parser tests')
  await expect(toolRow).toBeVisible()

  /* 第三层：命令在步骤行自己的 <details> 里。 */
  await expect(page.getByText('pnpm test parser')).toBeHidden()
  await toolRow.click()
  await expect(page.getByText('pnpm test parser')).toBeVisible()
})

test('load earlier prepends the older turn and then hides the button', async ({ page }) => {
  await openApp(page, {
    thread: thread({ status: 'completed' }),
    messages: [
      textMessage('m1', 'user', 'Latest question', 1, 5),
      textMessage('m2', 'assistant', 'Latest answer', 1, 6),
    ],
    hasMore: true,
    oldestSeq: 5,
  })

  const earlier = page.getByRole('button', { name: 'Load earlier messages' })
  await expect(earlier).toBeVisible()

  /* 只有「加载更早」那个请求走这份假响应；其余交给 openApp 的默认 mock。 */
  await page.route('**/api/v1/chat/threads/t1*', async (route) => {
    const url = new URL(route.request().url())
    if (route.request().method() === 'GET' && url.searchParams.get('beforeSeq') === '5') {
      return route.fulfill({
        json: {
          ok: true,
          thread: thread({ status: 'completed' }),
          messages: [textMessage('m0', 'user', 'Earlier question', 0, 1)],
          hasMore: false,
          oldestSeq: 1,
        },
      })
    }
    return route.fallback()
  })

  await earlier.click()

  await expect(page.getByText('Earlier question')).toBeVisible()
  await expect(earlier).toHaveCount(0)
})

test('answering an ask shows the answer on its card instead of echoing a new turn', async ({
  page,
}) => {
  const chosen = '改成工作区里的配置'
  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [
      textMessage('m1', 'user', '重启后还没加载', 1, 1),
      { ...textMessage('m2', 'assistant', '先确认一下', 1, 2), kind: 'thought' },
      {
        ...textMessage('m3', 'assistant', '你要我改哪个配置文件？', 1, 3),
        kind: 'ask_user',
        status: 'pending',
        detail: JSON.stringify({ options: ['改成 ~/.dsh/config.yaml', chosen] }),
      },
    ],
    holdStream: true,
  })

  const option = page.getByRole('button', { name: chosen })
  await expect(option).toBeVisible()
  await option.click()

  /* 回答记在卡片上，且是完整一句（不截断）。 */
  await expect(page.getByText('Your answer')).toBeVisible()
  await expect(page.getByText(chosen)).toHaveCount(1)

  /* 不再把这句话当成一条新的「我的提问」发出去，也不该出现初始化动画。 */
  await expect(page.getByText('Working…')).toHaveCount(0)
})

test('a thread driven by a running job keeps its stream open after the turn ends', async ({
  page,
}) => {
  await openApp(page, {
    /* 回合已收尾（tick 之间 thread 就是 completed），但 job 还在推这条会话。 */
    thread: thread({ status: 'completed' }),
    jobs: [job({ status: 'running' })],
    messages: [
      textMessage('m1', 'user', 'ship it', 1, 1),
      textMessage('m2', 'assistant', 'On it.', 1, 2),
    ],
  })

  /*
   * 关键证明：首帧 `status: completed` 到达后流没有被主动关闭，
   * 所以 EventSource 会自己重连；重连后的响应里有新消息，它才可能出现。
   * 若客户端在 completed 时 closeStream()，这里永远等不到。
   */
  const body = [
    'event: status\ndata: {"status":"completed"}\n\n',
    `event: message\ndata: ${JSON.stringify(
      textMessage('m3', 'assistant', 'Agent finished step 1', 2, 3),
    )}\n\n`,
  ].join('')
  await page.route('**/api/v1/chat/threads/t1/stream*', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      body,
    }),
  )

  await expect(page.getByText('Agent finished step 1')).toBeVisible({ timeout: 20_000 })
  /* 界面把「job 在跑」当忙：输框位置是停止按钮。 */
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible()
})

test('sidebar follows thread summaries from the event stream, without polling the list', async ({
  page,
}) => {
  const listRequests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/chat/threads') listRequests.push(request.url())
  })

  const summary = { ...thread({ title: 'Old title' }), messageCount: 2 }
  await openApp(page, {
    thread: thread({ title: 'Old title' }),
    messages: [textMessage('m1', 'user', 'hi', 1, 1)],
    threads: [summary],
    eventStream: [
      { event: 'snapshot', data: { jobs: [], threads: [summary] } },
      { event: 'thread', data: { ...summary, title: 'Streamed title', updatedAt: nowIso() } },
    ],
  })

  const sidebar = page.getByRole('complementary')
  await expect(sidebar.getByRole('button', { name: /Streamed title/ })).toBeVisible()

  /* 摘要靠流增量，不该再打列表接口（首屏那一次除外）。 */
  expect(listRequests).toHaveLength(1)
})

test('a running thread keeps its spinner mounted across summary updates', async ({ page }) => {
  const summary = { ...thread({ title: 'Old title', status: 'active' }), messageCount: 3 }
  await openApp(page, {
    thread: thread({ title: 'Old title', status: 'active' }),
    messages: [textMessage('m1', 'user', 'hi', 1, 1)],
    threads: [summary],
    holdStream: true,
  })

  const sidebar = page.getByRole('complementary')
  await expect(sidebar.getByRole('button', { name: /Old title/ })).toBeVisible()

  /* 在转圈元素上做个记号：行若被重建，记号就没了（动画也会跳回开头）。 */
  const spinner = sidebar.locator('.animate-spin').first()
  await expect(spinner).toBeVisible()
  await spinner.evaluate((element) => {
    ;(element as HTMLElement & { __kept?: boolean }).__kept = true
  })

  /* 重连时推一份「状态不变、标题变了」的摘要：内容要更新，但行不该重建。 */
  await page.route('**/api/v1/jobs/stream*', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      body: [
        `event: snapshot\ndata: ${JSON.stringify({ jobs: [], threads: [summary] })}\n\n`,
        `event: thread\ndata: ${JSON.stringify({
          ...summary,
          title: 'New title',
          updatedAt: nowIso(),
        })}\n\n`,
      ].join(''),
    }),
  )

  await expect(sidebar.getByRole('button', { name: /New title/ })).toBeVisible({
    timeout: 20_000,
  })
  const kept = await spinner.evaluate(
    (element) => (element as HTMLElement & { __kept?: boolean }).__kept === true,
  )
  expect(kept).toBe(true)
})

test('a running step keeps its spinner mounted across streamed updates', async ({ page }) => {
  const viaRun = (id: string, content: string, seq: number, extra: Record<string, unknown>) => ({
    ...textMessage(id, 'assistant', content, 1, seq),
    kind: 'tool',
    runId: 'run-1',
    agentName: 'codex',
    status: 'running',
    ...extra,
  })
  /* 第一条同 runId 的消息是 lane 头（派活卡），后续才是步骤。 */
  const head = viaRun('m2', '交给 codex', 2, { status: 'ok' })
  const running = viaRun('m3', 'Write', 3, {})

  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [textMessage('m1', 'user', 'go', 1, 1), head, running],
    chatStream: [{ event: 'status', data: { status: 'active' } }],
  })

  /* 过程和 lane 都默认收起：两层展开后才能看到步骤行。 */
  await page.getByRole('button', { name: /2 steps/ }).click()
  await page.getByRole('button').filter({ hasText: 'codex' }).first().click()

  const log = page.getByRole('log')
  const spinner = log.locator('.animate-spin').first()
  await expect(spinner).toBeVisible()
  await spinner.evaluate((element) => {
    ;(element as HTMLElement & { __kept?: boolean }).__kept = true
  })

  /* 重连时推一条「状态不变、正文变了」的更新：文本要变，转圈元素不能重建。 */
  await page.route('**/api/v1/chat/threads/t1/stream*', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      body: [
        'event: status\ndata: {"status":"active"}\n\n',
        `event: message.update\ndata: ${JSON.stringify({
          ...running,
          content: 'Write main.tsx',
        })}\n\n`,
      ].join(''),
    }),
  )

  await expect(page.getByText('Write main.tsx')).toBeVisible({ timeout: 20_000 })
  const kept = await spinner.evaluate(
    (element) => (element as HTMLElement & { __kept?: boolean }).__kept === true,
  )
  expect(kept).toBe(true)
})

test('streaming appends reuse the already-rendered markdown blocks', async ({ page }) => {
  const answer = {
    ...textMessage('m2', 'assistant', 'First paragraph.\n\nSecond paragraph.', 1, 2),
    finalizedAt: undefined,
  }

  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [textMessage('m1', 'user', 'go', 1, 1), answer],
    chatStream: [{ event: 'status', data: { status: 'active' } }],
  })

  /* 在第一段上打记号：若整篇被重画，这个节点就没了。 */
  const first = page.getByText('First paragraph.')
  await expect(first).toBeVisible()
  await first.evaluate((element) => {
    ;(element as HTMLElement & { __kept?: boolean }).__kept = true
  })

  await page.route('**/api/v1/chat/threads/t1/stream*', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      body: [
        'event: status\ndata: {"status":"active"}\n\n',
        `event: message.update\ndata: ${JSON.stringify({
          ...answer,
          content: 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.',
        })}\n\n`,
      ].join(''),
    }),
  )

  await expect(page.getByText('Third paragraph.')).toBeVisible({ timeout: 20_000 })
  const kept = await first.evaluate(
    (element) => (element as HTMLElement & { __kept?: boolean }).__kept === true,
  )
  expect(kept).toBe(true)
})

test('long answer options wrap inside their button instead of overflowing', async ({ page }) => {
  const longOption =
    '你确认 dsh 是否有多个实例 / 是否用了非默认配置目录（比如 --config 参数或 DSH_CONFIG 环境变量），可能改的文件不是运行中进程读的那个'

  await openApp(page, {
    thread: thread({ status: 'completed' }),
    messages: [
      textMessage('m1', 'user', '重启后还没加载', 1, 1),
      {
        ...textMessage('m2', 'assistant', '你想怎么定位？', 1, 2),
        kind: 'ask_user',
        detail: JSON.stringify({ options: ['A. 把配置路径发我', longOption] }),
      },
    ],
  })

  const option = page.getByRole('button', { name: longOption })
  await expect(option).toBeVisible()

  const box = await option.evaluate((element) => ({
    overflow: element.scrollWidth > element.clientWidth + 1,
    height: element.clientHeight,
  }))
  /* 文字不能横向溢出按钮；且必须真的换到多行（单行高度 ≈ 32）。 */
  expect(box.overflow).toBe(false)
  expect(box.height).toBeGreaterThan(36)
})

test('permission can be changed while a turn is running', async ({ page }) => {
  const patches: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().includes('/api/v1/chat/threads/t1')) {
      patches.push(request.postData() ?? '')
    }
  })

  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [textMessage('m1', 'user', 'long task', 1, 1)],
    holdStream: true,
  })

  const select = page.getByRole('combobox', { name: 'Permission' })
  await expect(select).toBeEnabled()
  await select.selectOption('full')

  await expect.poll(() => patches.length).toBe(1)
  expect(patches[0]).toContain('"permissionMode":"full"')
})

test('streamed message is appended without polling', async ({ page }) => {
  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [textMessage('m1', 'user', 'Please continue', 1, 1)],
    chatStream: [
      /* 与真实服务端一致：`message` 帧的 data 是消息本体，不是 `{ message }`。 */
      {
        event: 'message',
        data: textMessage('m-live', 'assistant', 'Pushed over the stream', 1, 2),
      },
      { event: 'status', data: { status: 'completed' } },
    ],
  })

  await expect(page.getByText('Pushed over the stream')).toBeVisible()
})

test('a user message that arrives over the stream gets its own bubble', async ({ page }) => {
  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [textMessage('m1', 'user', 'first question', 1, 1)],
    chatStream: [
      { event: 'message', data: textMessage('m2', 'user', 'second question', 2, 2) },
      { event: 'status', data: { status: 'completed' } },
    ],
  })

  /* 用户消息不会被就地更新，只能靠 `message` 帧到达——这一帧丢了就是“发了不显示”。 */
  await expect(page.getByText('second question')).toBeVisible()
})

test('composer accepts input and keeps the draft', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await openApp(page, {
    thread: thread({ worktree: '/tmp/demo' }),
    messages: [textMessage('m1', 'user', 'hello', 1, 1)],
  })

  const composer = page.getByRole('textbox', { name: /Describe the task/ })
  await composer.click()
  await page.keyboard.type('tighten the parser')
  await expect(composer).toHaveValue('tighten the parser')
})

test('settings is a route and theme can be switched', async ({ page }) => {
  await openApp(page, {
    messages: [textMessage('m1', 'user', 'hello', 1, 1)],
  })

  await page.getByRole('button', { name: 'Settings' }).first().click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()

  const before = await page.locator('meta[name="color-scheme"]').getAttribute('content')
  await page.getByRole('button', { name: 'Dark' }).click()
  const after = await page.locator('meta[name="color-scheme"]').getAttribute('content')
  expect(after).not.toBe(before)
})

test('stopping a running turn resets the composer to Send', async ({ page }) => {
  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [textMessage('m1', 'user', 'long task', 1, 1)],
    holdStream: true,
  })

  const stop = page.getByRole('button', { name: 'Stop' })
  await expect(stop).toBeVisible()

  const cancelled = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().includes('/cancel'),
  )
  await stop.click()
  await cancelled

  /* 取消后立刻回到 Send，不靠服务端下一帧。 */
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0)
})

test('IME composition Enter does not send; a plain Enter does', async ({ page }) => {
  const posts: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/messages'))
      posts.push(request.url())
  })

  await openApp(page, {
    thread: thread({ worktree: '/tmp/demo' }),
    messages: [textMessage('m1', 'user', 'hello', 1, 1)],
  })

  const composer = page.getByRole('textbox', { name: /Describe the task/ })
  await composer.click()
  await page.keyboard.type('hello')

  /* 模拟中文输入法选字：Enter 的 isComposing 为 true。 */
  await composer.evaluate((element) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    })
    Object.defineProperty(event, 'isComposing', { value: true })
    element.dispatchEvent(event)
  })
  await page.waitForTimeout(300)
  expect(posts).toHaveLength(0)

  await composer.press('Enter')
  await expect.poll(() => posts.length).toBe(1)
})

test('blocked job is counted in the document title and shown in the task strip', async ({
  page,
}) => {
  const blockedAt = nowIso()
  await openApp(page, {
    thread: thread({ status: 'completed' }),
    messages: [textMessage('m1', 'user', 'nightly', 1, 1)],
    jobs: [
      {
        id: 'job1',
        prompt: 'Nightly refactor',
        projectId: 'p1',
        threadId: 't1',
        status: 'blocked',
        blockedReason: 'needs_human: 需要人工确认',
        budget: { maxRuns: 30, maxWallClockSec: 28800, maxParallel: 5 },
        requireVerify: true,
        plan: [{ id: 'p1', title: 'Write tests' }],
        createdAt: blockedAt,
        startedAt: blockedAt,
      },
    ],
  })

  await expect(page).toHaveTitle(/^\(1\) HubAgent/)
  const strip = page.getByRole('region', { name: 'Background jobs' })
  await expect(strip).toBeVisible()
  await expect(strip.getByText('blocked')).toBeVisible()
  await expect(strip.getByText('needs_human: 需要人工确认')).toBeVisible()
})
