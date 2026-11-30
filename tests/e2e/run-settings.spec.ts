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

  /* 选中的 Agent 变成叠在按钮上的徽标（字母徽标），而不是漏斗。 */
  await expect(page.getByRole('button', { name: 'Dispatch to' }).getByText('CO')).toBeVisible()

  /* 「恢复全部」把范围清空。 */
  await picker.getByRole('button', { name: 'Allow every agent' }).click()
  await expect.poll(() => patches.length).toBe(2)
  expect(patches[1]).toEqual({ runSettings: { agents: [] } })
})

test('a passing run can export its patch', async ({ page }) => {
  const iso = new Date().toISOString()
  const task = {
    id: 'task1',
    goalId: 'g1',
    title: 'Fix login redirect loop',
    status: 'completed',
    description: '',
    createdAt: iso,
  }
  const detail = {
    ok: true,
    task,
    subtasks: [],
    executions: [
      {
        id: 'exe1',
        taskId: 'task1',
        status: 'completed',
        attempt: 1,
        agentId: 'a1',
        evidence: {
          branch: 'hubagent/exe1',
          diffstat: ' src/a.ts | 3 +-\n 1 file changed, 2 insertions(+), 1 deletion(-)',
          changedFiles: ['src/a.ts'],
          diff: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n',
        },
      },
    ],
    verifications: [
      {
        id: 'v1',
        executionId: 'exe1',
        verdict: 'pass',
        checks: [
          { checkId: 'c1', kind: 'command', passed: true, command: 'pnpm test:unit', exitCode: 0 },
        ],
      },
    ],
    approvals: [],
  }
  let delivered: unknown
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === '/api/v1/events/stream') return route.abort()
    if (path === '/api/v1/tasks') return route.fulfill({ json: { ok: true, tasks: [task] } })
    if (path === '/api/v1/agents') return route.fulfill({ json: { ok: true, agents } })
    if (path === '/api/v1/approvals') return route.fulfill({ json: { ok: true, approvals: [] } })
    if (path === '/api/v1/tasks/task1/deliver') {
      const body = request.postDataJSON() as { mode: string }
      delivered = body.mode
      return route.fulfill({
        json: {
          ok: true,
          delivery: {
            mode: 'patch-export',
            branch: 'hubagent/exe1',
            patchRef: '/home/u/.hubagent/artifacts/task1.patch',
            files: 1,
            added: 2,
            removed: 1,
          },
        },
      })
    }
    if (path === '/api/v1/tasks/task1') return route.fulfill({ json: detail })
    if (path === '/api/v1/tasks/task1/decisions')
      return route.fulfill({ json: { ok: true, decisions: [] } })
    if (path === '/api/v1/chat/threads') return route.fulfill({ json: { ok: true, threads: [] } })
    return route.fulfill({ status: 404, json: { code: 'NOT_FOUND' } })
  })

  await page.goto('/tasks/task1')
  await expect(page.getByText('Verification passed', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Export patch' }).click()
  await expect(page.getByText(/Saved to .*task1\.patch/)).toBeVisible()
  expect(delivered).toBe('patch-export')
})
