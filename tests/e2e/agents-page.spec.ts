import { expect, test } from '@playwright/test'

/* Agent 目的地（P7）：调度台与接入是同一个页面的两个分段。 */

const token = 'e2e-token'

const AGENT = {
  id: 'a1',
  name: 'Claude Code',
  status: 'online',
}

const activity = {
  ok: true,
  asOf: new Date().toISOString(),
  agents: [AGENT],
  runs: [
    {
      id: 'r1',
      agentId: AGENT.id,
      agentName: AGENT.name,
      threadId: 't1',
      threadTitle: '修 cookie',
      status: 'running',
      label: '修复 cookie 写入顺序',
      startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    },
  ],
}

const emptyScan = {
  ok: true,
  version: 2,
  scannedAt: new Date().toISOString(),
  problems: [],
  agents: [],
}

function harness(snapshot: unknown, scan: unknown) {
  return async (route: import('@playwright/test').Route): Promise<void> => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/agents') return route.fulfill({ json: { ok: true, agents: [] } })
    if (path === '/api/v1/jobs') return route.fulfill({ json: { ok: true, jobs: [] } })
    if (path === '/api/v1/agents/activity') return route.fulfill({ json: snapshot })
    if (path === '/api/v1/agents/scan') return route.fulfill({ json: scan })
    if (path === '/api/v1/chat/threads') return route.fulfill({ json: { ok: true, threads: [] } })
    return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } })
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript((value) => {
    localStorage.setItem('hubagent_token', value)
    localStorage.setItem('hubagent.locale', 'en-US')
  }, token)
})

test('the dispatch floor stays in the center pane and onboarding lives in settings', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 820 })
  await page.route('**/api/v1/**', harness(activity, emptyScan))
  await page.goto('/agents')

  await expect(page.getByRole('heading', { name: 'Dispatch floor', exact: true })).toBeVisible()

  const access = page.locator('header').getByRole('link', { name: 'Agent access', exact: true })
  await expect(access).toBeVisible()
  await access.click()

  /* 设置是独立页面（ADR 0038）：接入一个分区就是一个地址。 */
  await expect(page).toHaveURL(/\/settings\/agents$/)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Connect' })).toBeVisible()
})

test('a running task lands on the belt with its title', async ({ page }) => {
  await page.route('**/api/v1/**', harness(activity, emptyScan))
  await page.goto('/agents')

  /* 货箱文字与读屏清单都会出现标题；断言货箱本体。 */
  await expect(page.getByText('修复 cookie 写入顺序', { exact: true }).first()).toBeVisible()
})

test('an empty floor leads straight to connecting an agent', async ({ page }) => {
  await page.route('**/api/v1/**', harness({ ...activity, agents: [], runs: [] }, emptyScan))
  await page.goto('/agents')

  await expect(page.getByText('No agents registered.')).toBeVisible()
  /* 页头与空态各有一个入口；这里点空态里那个（第二个）。 */
  await page.getByRole('link', { name: 'Agent access', exact: true }).nth(1).click()

  /* 旧地址 `/registry` 仍然是一跳别名：落到设置页的接入分区。 */
  await expect(page).toHaveURL(/\/settings\/agents$/)
  await expect(page.getByText('No connectable agents found on this machine.')).toBeVisible()
  /* 零 Agent 时给的是能执行的那一步：CLI 注册命令，不是一句“再试试”。 */
  await expect(page.getByText('hubagent agent add --name <name> --cmd "<command>"')).toBeVisible()
})
