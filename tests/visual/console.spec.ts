import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'

/* Page-level screenshots are local-only (VISUAL_SNAPSHOTS=1). Everything
   time-relative is pinned regardless: the clock is fixed, the mocked threads
   are completed (no polling, no ticking loading line) and motion is reduced,
   so a diff means the layout or colours actually changed. */
const FIXED_NOW = new Date('2026-01-01T12:00:00Z')

const task = {
  id: 'task1',
  goalId: 'g1',
  title: 'Fix the login redirect loop',
  status: 'running',
  description: 'RequireSession redirects before the cookie is readable.',
  createdAt: '2026-01-01T11:56:00Z',
}
const approval = {
  id: 'ap1',
  taskId: 'task1',
  executionId: 'exe1',
  reason: 'Push the fix to origin',
  resource: 'git push origin fix/auth-redirect-loop',
  status: 'pending',
  riskLevel: 'high',
}
const thread = {
  id: 't1',
  title: 'Fix login redirect loop',
  status: 'completed',
  worktree: '/Users/me/project',
  permissionMode: 'workspace-write',
  runSettings: { agents: [] },
  createdAt: '2026-01-01T11:50:00Z',
  updatedAt: '2026-01-01T11:58:00Z',
}
const conversations = [
  { ...thread, messageCount: 5, lastMessage: 'Pushed and verified' },
  {
    id: 't2',
    title: 'Rotate the staging bearer token',
    status: 'completed',
    worktree: '/Users/me/project',
    permissionMode: 'workspace-write',
    createdAt: '2026-01-01T09:00:00Z',
    updatedAt: '2026-01-01T10:00:00Z',
    messageCount: 4,
    lastMessage: 'Token rotated and verified',
  },
]
const messages = [
  {
    id: 'm1',
    threadId: 't1',
    seq: 1,
    turnSeq: 1,
    role: 'user',
    kind: 'text',
    content: 'Fix the login redirect loop',
    createdAt: '2026-01-01T11:51:00Z',
    finalizedAt: '2026-01-01T11:51:00Z',
  },
  {
    id: 'm2',
    threadId: 't1',
    seq: 2,
    turnSeq: 1,
    role: 'assistant',
    kind: 'thought',
    content: 'Cookie is read before the jar sync; move the read after sync.',
    createdAt: '2026-01-01T11:52:00Z',
    finalizedAt: '2026-01-01T11:52:00Z',
  },
  {
    id: 'm3',
    threadId: 't1',
    runId: 'r1',
    seq: 3,
    turnSeq: 1,
    role: 'assistant',
    kind: 'tool',
    content: 'agent_start',
    agentName: 'dsh',
    status: 'ok',
    detail: JSON.stringify({ runId: 'r1', status: 'succeeded' }),
    createdAt: '2026-01-01T11:53:00Z',
    finalizedAt: '2026-01-01T11:54:00Z',
  },
  {
    id: 'm4',
    threadId: 't1',
    seq: 4,
    turnSeq: 1,
    role: 'assistant',
    kind: 'notice',
    content: '已派给 dsh，改动 2 个文件。',
    createdAt: '2026-01-01T11:55:00Z',
    finalizedAt: '2026-01-01T11:55:00Z',
  },
  {
    id: 'm5',
    threadId: 't1',
    seq: 5,
    turnSeq: 1,
    role: 'assistant',
    kind: 'text',
    content: 'Fixed the cookie read order; /dashboard now redirects correctly.',
    createdAt: '2026-01-01T11:58:00Z',
    finalizedAt: '2026-01-01T11:58:00Z',
  },
]

async function mockApi(page: Page): Promise<void> {
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/events/stream') return route.abort()
    if (path === '/api/v1/settings/model')
      return route.fulfill({
        json: {
          ok: true,
          model: {
            agentDir: '~/.hubagent/pi-agent',
            providerId: 'deepseek',
            providerName: 'DeepSeek',
            modelId: 'deepseek-chat',
            baseUrl: 'https://api.deepseek.com/v1',
            api: 'openai-completions',
            apiKeySet: true,
            apiKeyKind: 'literal',
            apiKeyHint: '…wxyz',
            thinkingLevel: 'medium',
          },
          providers: [
            {
              providerId: 'deepseek',
              name: 'DeepSeek',
              modelId: 'deepseek-chat',
              modelIds: ['deepseek-chat'],
              api: 'openai-completions',
              baseUrl: 'https://api.deepseek.com/v1',
              apiKeySet: true,
              apiKeyKind: 'literal',
              apiKeyHint: '…wxyz',
              contextWindow: 128000,
              maxTokens: 8192,
              thinkingLevel: 'medium',
              isDefault: true,
            },
            {
              providerId: 'local-proxy',
              name: 'Local proxy',
              modelId: 'qwen2.5-coder:7b',
              modelIds: ['qwen2.5-coder:7b'],
              api: 'openai-completions',
              baseUrl: 'http://127.0.0.1:11434/v1',
              apiKeySet: false,
              apiKeyKind: 'none',
              isDefault: false,
            },
          ],
          catalog: {
            recommended: [
              {
                id: 'deepseek',
                name: 'DeepSeek',
                baseUrl: 'https://api.deepseek.com/v1',
                envVar: 'DEEPSEEK_API_KEY',
                envPresent: false,
                source: 'pi-builtin',
                configured: true,
                configuredSource: 'stored',
                modelCount: 2,
                modelSource: 'pi-catalog',
              },
            ],
            more: [],
          },
        },
      })
    if (path === '/api/v1/models/available')
      return route.fulfill({ json: { ok: true, providers: [] } })
    if (path === '/api/v1/chat/threads')
      return route.fulfill({ json: { ok: true, threads: conversations } })
    if (path === '/api/v1/jobs') return route.fulfill({ json: { ok: true, jobs: [] } })
    if (path === '/api/v1/jobs/stream') return route.abort()
    if (path === '/api/v1/chat/threads/t1')
      return route.fulfill({ json: { ok: true, thread, messages } })
    if (path === '/api/v1/tasks') return route.fulfill({ json: { ok: true, tasks: [task] } })
    if (path === '/api/v1/tasks/task1')
      return route.fulfill({
        json: {
          ok: true,
          task,
          subtasks: [
            {
              id: 's1',
              title: 'Reproduce the redirect with a session cookie',
              status: 'completed',
              required: true,
            },
            {
              id: 's2',
              title: 'Move the cookie read after jar sync',
              status: 'running',
              required: true,
            },
          ],
          executions: [
            {
              id: 'exe1',
              status: 'running',
              attempt: 2,
              evidence: {
                branch: 'fix/auth-redirect-loop',
                commitSha: '9f2c41ad8123',
                diffstat:
                  ' src/auth/session.ts | 14 +++++++++-----\n src/auth/cookie.ts  |  8 ++++----\n 2 files changed, 14 insertions(+), 8 deletions(-)',
                diff: [
                  'diff --git a/src/auth/session.ts b/src/auth/session.ts',
                  '@@ -12,7 +12,9 @@ export async function requireSession()',
                  '   const jar = await cookieJar()',
                  '-  const session = readSession(jar)',
                  '+  const synced = await jar.sync()',
                  '+  const session = readSession(synced)',
                  '   if (session === undefined) {',
                ].join('\n'),
              },
            },
          ],
          verifications: [
            {
              id: 'ver1',
              executionId: 'exe1',
              verdict: 'passed',
              checks: [
                {
                  checkId: 'c1',
                  kind: 'unit',
                  passed: true,
                  command: 'pnpm vitest run auth --reporter=dot',
                  exitCode: 0,
                },
              ],
            },
          ],
          approvals: [approval],
        },
      })
    if (path === '/api/v1/tasks/task1/decisions')
      return route.fulfill({
        json: {
          ok: true,
          decisions: [
            {
              id: 'd1',
              type: 'retry',
              rationale: 'First attempt hit a flaky fixture; retried with a frozen clock.',
              decidedAt: '2026-01-01T11:54:00Z',
            },
          ],
        },
      })
    if (path === '/api/v1/agents') return route.fulfill({ json: { ok: true, agents: [] } })
    if (path === '/api/v1/agents/activity')
      return route.fulfill({
        json: {
          ok: true,
          asOf: '2026-01-01T12:00:00Z',
          agents: [
            { id: 'a1', name: 'Claude Code', status: 'online' },
            { id: 'a2', name: 'dsh', status: 'online' },
          ],
          runs: [
            {
              id: 'r1',
              agentId: 'a1',
              agentName: 'Claude Code',
              threadId: 't1',
              threadTitle: 'Fix login redirect',
              status: 'running',
              label: 'Fix the login redirect loop',
              startedAt: '2026-01-01T11:56:00Z',
            },
            {
              id: 'r2',
              agentId: 'a2',
              agentName: 'dsh',
              threadId: 't2',
              threadTitle: 'Cookie jar',
              status: 'succeeded',
              label: 'Move the cookie read after jar sync',
              startedAt: '2026-01-01T11:40:00Z',
              endedAt: '2026-01-01T11:48:00Z',
            },
          ],
        },
      })
    if (path === '/api/v1/agents/scan')
      return route.fulfill({
        json: {
          ok: true,
          version: 1,
          scannedAt: '2026-01-01T11:00:00Z',
          problems: [],
          agents: [
            {
              catalogId: 'dsh',
              label: 'DeepSeek Harness',
              name: 'dsh',
              variants: [
                {
                  id: 'desktop',
                  label: 'Desktop',
                  command: 'ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app" --profile acp',
                  source: '/Applications/DeepSeek Harness.app',
                  allowedWrite: [],
                  missingRequires: [],
                  adoptable: true,
                },
              ],
              chosenVariant: 'desktop',
              registered: true,
              agentStatus: 'online',
            },
          ],
        },
      })
    if (path === '/api/v1/approvals')
      return route.fulfill({ json: { ok: true, approvals: [approval] } })
    if (path === '/api/v1/a2a/status')
      return route.fulfill({
        json: {
          ok: true,
          status: {
            running: true,
            enabled: true,
            url: 'https://192.168.1.20:7789/a2a',
            host: '0.0.0.0',
            port: 7789,
            tls: {
              configured: true,
              requireClientCert: false,
              certificate: {
                subject: 'CN=192.168.1.20',
                validTo: '2027-01-01T00:00:00Z',
                fingerprint: '9f2c41ad8123',
              },
            },
            authorizedPeers: 1,
          },
        },
      })
    if (path === '/api/v1/a2a/remotes')
      return route.fulfill({
        json: {
          ok: true,
          remotes: [
            {
              id: 'r1',
              displayName: 'Studio Mac',
              url: 'https://192.168.1.20:7789',
              source: 'ui',
              enabled: true,
              trustMode: 'pinned',
              certFingerprint: '9f2c41ad8123',
              status: 'ok',
              lastCheckedAt: '2026-01-01T11:59:00Z',
              lastOkAt: '2026-01-01T11:59:00Z',
            },
            {
              id: 'r2',
              displayName: 'Office iMac',
              url: 'https://10.0.0.7:7789',
              source: 'ui',
              enabled: true,
              trustMode: 'pinned',
              certFingerprint: '71aa02bc9d10',
              status: 'unreachable',
              lastCheckedAt: '2026-01-01T11:58:00Z',
              lastError: 'A2A_UNREACHABLE',
            },
          ],
        },
      })
    if (path === '/api/v1/a2a/peers')
      return route.fulfill({
        json: {
          ok: true,
          peers: [
            {
              id: 'p1',
              displayName: 'A machine',
              status: 'trusted',
              createdAt: '2025-11-28T09:00:00Z',
              lastSeenAt: '2026-01-01T11:58:00Z',
            },
          ],
        },
      })
    if (path === '/api/v1/a2a/inbound-settings')
      return route.fulfill({
        json: {
          ok: true,
          settings: {
            agentName: '',
            repoRoot: '/Users/me/project',
            commands: [],
            workspaceMode: 'repo',
            networkMode: 'deny',
            allowedDomains: [],
            secretsMode: 'deny',
            maxWorkspaceBytes: 67108864,
          },
        },
      })
    return route.fulfill({ json: { ok: true } })
  })
}

const cases = [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'phone', width: 390, height: 844 },
] as const

const pages = [
  { name: 'chat', path: '/chat/t1' },
  { name: 'settings', path: '/settings' },
  { name: 'registry', path: '/registry' },
  /* 调度台是 DOM + CSS，位置由固定时钟推出，像素比对是确定的。 */
  { name: 'agents', path: '/agents' },
] as const

const themes = ['light', 'dark'] as const

for (const theme of themes) {
  for (const item of cases) {
    for (const target of pages) {
      test(`${target.name} ${theme} ${item.name}`, async ({ page }) => {
        await page.clock.setFixedTime(FIXED_NOW)
        await page.setViewportSize({ width: item.width, height: item.height })
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await page.addInitScript((value) => {
          localStorage.setItem('hubagent_token', 'visual-token')
          localStorage.setItem('hubagent.theme', value)
          localStorage.setItem('hubagent.locale', 'en-US')
        }, theme)
        await mockApi(page)

        await page.goto(target.path)
        /* 设置是覆盖在当前页上的全局弹框，底层页面也有自己的 h1：取第一个即可。 */
        await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
        await page.evaluate(() => document.fonts.ready)

        await expect(page).toHaveScreenshot(`${target.name}-${theme}-${item.name}.png`, {
          animations: 'disabled',
          threshold: 0.05,
          maxDiffPixelRatio: 0.002,
        })
      })
    }
  }
}

for (const target of pages) {
  test(`${target.name} has no critical or serious axe violations`, async ({ page }) => {
    await page.clock.setFixedTime(FIXED_NOW)
    await page.addInitScript(() => {
      localStorage.setItem('hubagent_token', 'visual-token')
      localStorage.setItem('hubagent.locale', 'en-US')
    })
    await mockApi(page)
    await page.goto(target.path)
    /* 设置是覆盖在当前页上的全局弹框，底层页面也有自己的 h1：取第一个即可。 */
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()

    const results = await new AxeBuilder({ page }).analyze()
    const blocking = results.violations.filter(
      (violation) => violation.impact === 'critical' || violation.impact === 'serious',
    )

    expect(
      blocking.map((violation) => `${violation.id}: ${violation.help}`),
      JSON.stringify(blocking, null, 2),
    ).toEqual([])
  })
}
