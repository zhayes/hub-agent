import { expect, test } from '@playwright/test'
import { job, nowIso, openApp, run, textMessage, thread } from './support'

/**
 * 后台任务派单：同一会话上有 job 时，输入框上方固定一条任务条。
 * 只读：状态、清单进度、行内 agent 与改动文件数。
 */
test('a running job shows its plan and progress in the task strip', async ({ page }) => {
  const startedAt = nowIso()
  await openApp(page, {
    thread: thread({ status: 'completed' }),
    messages: [textMessage('m1', 'user', 'nightly refactor', 1, 1)],
    jobs: [job({ status: 'running', startedAt })],
    runs: [run({ planItem: 'p1', status: 'succeeded', agentName: 'dsh', changedFiles: ['a.ts'] })],
  })

  const strip = page.getByRole('region', { name: 'Background jobs' })
  await expect(strip).toBeVisible()

  /* 状态词 + 进度 + 清单项（默认展开）。 */
  await expect(strip.getByText('running', { exact: true })).toBeVisible()
  await expect(strip.getByText('1/2')).toBeVisible()
  await expect(strip.getByText('Write tests')).toBeVisible()
  await expect(strip.getByText('Run lint')).toBeVisible()
  await expect(strip.getByText('dsh')).toBeVisible()
})

test('a done job lists all items as completed', async ({ page }) => {
  const at = nowIso()
  await openApp(page, {
    thread: thread({ status: 'completed' }),
    messages: [textMessage('m1', 'user', 'nightly refactor', 1, 1)],
    jobs: [job({ status: 'done', startedAt: at, endedAt: at })],
    runs: [
      run({ id: 'r1', planItem: 'p1', status: 'succeeded', stepSeq: 1 }),
      run({ id: 'r2', planItem: 'p2', status: 'succeeded', stepSeq: 2 }),
    ],
  })

  const strip = page.getByRole('region', { name: 'Background jobs' })
  await expect(strip.getByText('2/2')).toBeVisible()
})
