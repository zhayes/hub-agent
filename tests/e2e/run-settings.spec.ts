import { expect, test } from '@playwright/test'

/* P8：会话能派给谁（ADR 0038：验收命令已从契约删除）+ 交付（导出补丁）。 */

const token = 'e2e-token'
const now = new Date().toISOString()

const thread = {
  id: 't1',
  title: 'Fix login redirect loop',
  goalId: 'g1',
  taskId: 'task1',
  status: 'completed',
  worktree: '/tmp/ws',
  permissionMode: 'workspace-write',
  runSettings: { agents: [] },
  createdAt: now,
  updatedAt: now,
}

const messages = [
  {
    id: 'm1',
    threadId: 't1',
    role: 'user',
    kind: 'text',
    content: 'Fix the login redirect loop',
    createdAt: now,
  },
]

const agents = [
  {
    id: 'a1',
    name: 'Claude Code',
    status: 'online',
    command: 'claude',
    networkMode: 'agent-managed',
  },
  { id: 'a2', name: 'Codex', status: 'online', command: 'codex', networkMode: 'agent-managed' },
]

test.beforeEach(async ({ page }) => {
  await page.addInitScript((value) => {
    localStorage.setItem('hubagent_token', value)
    localStorage.setItem('hubagent.locale', 'en-US')
  }, token)
})

test('the composer scopes which agents this conversation may dispatch to', async ({ page }) => {
  const patches: unknown[] = []
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === '/api/v1/events/stream') return route.abort()
    if (path === '/api/v1/tasks') return route.fulfill({ json: { ok: true, tasks: [] } })
    if (path === '/api/v1/approvals') return route.fulfill({ json: { ok: true, approvals: [] } })
    if (path === '/api/v1/jobs') return route.fulfill({ json: { ok: true, jobs: [] } })
    if (path === '/api/v1/jobs/stream') return route.abort()
    if (path === '/api/v1/agents') return route.fulfill({ json: { ok: true, agents } })
    if (path === '/api/v1/chat/threads')
      return route.fulfill({ json: { ok: true, threads: [{ ...thread, messageCount: 1 }] } })
    if (path === '/api/v1/chat/threads/t1' && request.method() === 'PATCH') {
      const body = request.postDataJSON() as { runSettings?: { agents?: string[] } }
      patches.push(body)
      return route.fulfill({
        json: { ok: true, thread: { ...thread, runSettings: body.runSettings } },
      })
    }
    if (path === '/api/v1/chat/threads/t1')
      return route.fulfill({ json: { ok: true, thread, messages } })
    return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } })
  })

  await page.goto('/chat/t1')

  /* 入口是一个图标按钮，不再是一个必须先打开的弹框。 */
  await page.getByRole('button', { name: 'Dispatch to' }).click()
  const picker = page.getByRole('dialog', { name: 'Dispatch to' })
  await expect(picker).toBeVisible()

  /* 没有验收命令这一栏了（ADR 0038）。 */
  await expect(picker.getByText(/Verification commands/)).toBeHidden()

  /* 选一个 Agent：立刻落库，没有「保存」按钮。 */
  await picker.getByRole('button', { name: /Codex/ }).click()
  await expect.poll(() => patches).toEqual([{ runSettings: { agents: ['Codex'] } }])

  /* 选中后用 aria-pressed 回显（Codex 有官方图形，不再回退首字母徽标）。 */
  await expect(picker.getByRole('button', { name: /Codex/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  /* 「允许全部」把范围清空。 */
  await picker.getByRole('button', { name: 'Allow all agents' }).click()
  await expect.poll(() => patches.length).toBe(2)
  expect(patches[1]).toEqual({ runSettings: { agents: [] } })
})
