import { expect, test } from '@playwright/test'
import { nowIso, openApp, textMessage, thread } from './support'

/**
 * 失败后换模型：失败行直接给「Retry」（等价于 resume：Pi 会看到结构化错误码，
 * 自己换 provider/model 再派活）。
 */
test('a failed run shows the structured error and offers Retry', async ({ page }) => {
  const at = nowIso()
  await openApp(page, {
    thread: thread({ status: 'completed' }),
    messages: [
      textMessage('m1', 'user', 'refactor the parser', 1, 1),
      {
        id: 'm2',
        threadId: 't1',
        seq: 2,
        turnSeq: 1,
        role: 'assistant',
        kind: 'error',
        content: 'provider_quota: insufficient balance (request_id: req-42)',
        createdAt: at,
        updatedAt: at,
        finalizedAt: at,
      },
    ],
  })

  await expect(
    page.getByText('provider_quota: insufficient balance (request_id: req-42)'),
  ).toBeVisible()

  const retry = page.getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()

  const resumed = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().includes('/resume'),
  )
  await retry.click()
  await resumed
})
