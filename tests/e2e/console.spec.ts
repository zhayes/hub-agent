import { expect, test } from '@playwright/test'
import { nowIso, openApp, textMessage, thread } from './support'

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

test('streamed message is appended without polling', async ({ page }) => {
  await openApp(page, {
    thread: thread({ status: 'active' }),
    messages: [textMessage('m1', 'user', 'Please continue', 1, 1)],
    chatStream: [
      {
        event: 'message',
        data: { message: textMessage('m-live', 'assistant', 'Pushed over the stream', 1, 2) },
      },
      { event: 'status', data: { status: 'completed' } },
    ],
  })

  await expect(page.getByText('Pushed over the stream')).toBeVisible()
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
