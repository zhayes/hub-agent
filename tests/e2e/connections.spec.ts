import { expect, type Page, test } from '@playwright/test'

/**
 * 跨机连接分区的交互（PLAN-A2A-CONNECTIONS §6.3）。
 *
 * 全部走路由 mock：不依赖真的 daemon，也不做任何真实网络探测。
 */

const initialRemotes = [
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
]

const initialPeers = [
  {
    id: 'p1',
    displayName: 'A machine',
    status: 'trusted',
    createdAt: '2025-11-28T09:00:00Z',
    lastSeenAt: '2026-01-01T11:58:00Z',
  },
]

async function mockApi(page: Page): Promise<void> {
  const state = {
    remotes: [...initialRemotes],
    peers: [...initialPeers],
  }

  await page.route('**/api/v1/**', (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const method = route.request().method()

    if (path === '/api/v1/events/stream') return route.abort()
    if (path === '/api/v1/tasks') return route.fulfill({ json: { ok: true, tasks: [] } })
    if (path === '/api/v1/chat/threads')
      return route.fulfill({ json: { ok: true, threads: [] } })
    if (path === '/api/v1/approvals')
      return route.fulfill({ json: { ok: true, approvals: [] } })
    if (path === '/api/v1/agents')
      return route.fulfill({ json: { ok: true, agents: [{ name: 'claude', status: 'online' }] } })
    if (path === '/api/v1/settings/model')
      return route.fulfill({ json: { ok: true, model: {}, providers: [] } })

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
            authorizedPeers: state.peers.length,
          },
        },
      })
    if (path === '/api/v1/a2a/remotes')
      return route.fulfill({ json: { ok: true, remotes: state.remotes } })
    if (path === '/api/v1/a2a/peers')
      return route.fulfill({ json: { ok: true, peers: state.peers } })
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

    if (path === '/api/v1/a2a/remotes/probe') {
      const body = route.request().postDataJSON() as { address?: string }
      const address = body.address ?? ''
      if (address.includes('192.168.1.20')) {
        return route.fulfill({
          json: {
            ok: true,
            probe: {
              ok: true,
              address,
              url: 'https://192.168.1.20:7789',
              tls: {
                systemTrusted: false,
                fingerprint: '9f2c41ad8123',
                subject: 'CN=192.168.1.20',
                issuer: 'CN=192.168.1.20',
                validTo: '2027-01-01T00:00:00Z',
              },
              card: {
                name: 'Studio Mac',
                version: '0.4.0',
                streaming: true,
                protocolVersion: '1.0',
                protocolBinding: 'JSONRPC',
                skillCount: 0,
              },
            },
          },
        })
      }
      return route.fulfill({
        json: {
          ok: false,
          probe: {
            ok: false,
            address,
            url: address,
            error: { code: 'A2A_UNREACHABLE', message: '连接超时' },
          },
        },
      })
    }

    if (path === '/api/v1/a2a/remotes/r1/check') {
      return route.fulfill({
        json: {
          ok: true,
          result: { ok: true, status: 'ok', durationMs: 12 },
          remotes: state.remotes,
        },
      })
    }

    if (method === 'DELETE' && path === '/api/v1/a2a/remotes/r1') {
      state.remotes = state.remotes.filter((item) => item.id !== 'r1')
      return route.fulfill({ json: { ok: true, remotes: state.remotes } })
    }
    if (method === 'DELETE' && path === '/api/v1/a2a/peers/p1') {
      state.peers = []
      return route.fulfill({ json: { ok: true, peers: state.peers } })
    }

    if (method === 'POST' && path === '/api/v1/a2a/remotes') {
      return route.fulfill({
        json: {
          ok: true,
          remote: {
            id: 'r3',
            displayName: 'Studio Mac',
            url: 'https://192.168.1.20:7789',
            source: 'ui',
            enabled: true,
            trustMode: 'pinned',
            certFingerprint: '9f2c41ad8123',
            status: 'ok',
          },
        },
      })
    }

    return route.fulfill({ json: { ok: true } })
  })
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('hubagent_token', 'e2e-token')
    localStorage.setItem('hubagent.locale', 'zh-CN')
  })
  await mockApi(page)
})

test('连接分区显示可委托的机器与本机接收状态', async ({ page }) => {
  await page.goto('/settings/connections')

  await expect(page.getByRole('heading', { name: '可以委托的机器' })).toBeVisible()
  await expect(page.getByText('Studio Mac').first()).toBeVisible()
  await expect(page.getByText('Office iMac').first()).toBeVisible()

  await expect(page.getByRole('heading', { name: '本机接收委托' })).toBeVisible()
  await expect(page.getByText('已开启').first()).toBeVisible()
  await expect(page.getByText('A machine')).toBeVisible()
  await expect(page.getByText('已授权 1 台机器')).toBeVisible()
})

test('添加弹框：不可达就地报错，令牌缺失时不能提交', async ({ page }) => {
  await page.goto('/settings/connections')
  await page.getByRole('button', { name: '添加连接' }).first().click()

  const dialog = page.getByRole('dialog', { name: '添加连接' })
  await dialog.getByLabel('地址').fill('10.0.0.9:7789')
  await dialog.getByRole('button', { name: '检查对端' }).click()

  await expect(dialog.getByText('连接超时')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '添加', exact: true })).toBeDisabled()
})

test('添加弹框：不受信证书必须核对指纹后才允许添加', async ({ page }) => {
  await page.goto('/settings/connections')
  await page.getByRole('button', { name: '添加连接' }).first().click()

  const dialog = page.getByRole('dialog', { name: '添加连接' })
  await dialog.getByLabel('地址').fill('192.168.1.20:7789')
  await dialog.getByRole('button', { name: '检查对端' }).click()

  await expect(dialog.getByText('9f2c41ad8123')).toBeVisible()
  await dialog.getByLabel('访问令牌').fill('token-from-peer')

  const submit = dialog.getByRole('button', { name: '添加', exact: true })
  await expect(submit).toBeDisabled()

  await dialog.getByLabel('我已核对这串指纹').check()
  await expect(submit).toBeEnabled()
})

test('撤销授权与移除连接都要二次确认', async ({ page }) => {
  await page.goto('/settings/connections')

  await page.getByRole('button', { name: '移除' }).first().click()
  const removeDialog = page.getByRole('dialog', { name: '移除这条连接？' })
  await expect(removeDialog).toBeVisible()
  await removeDialog.getByRole('button', { name: '取消' }).click()
  await expect(page.getByText('Studio Mac').first()).toBeVisible()

  await page.getByRole('button', { name: '撤销' }).click()
  const revokeDialog = page.getByRole('dialog', { name: '撤销这个授权？' })
  await expect(revokeDialog).toBeVisible()
  await revokeDialog.getByRole('button', { name: '确认' }).click()

  await expect(page.getByText('A machine')).toHaveCount(0)
})

test('接收设置：工作区与准入策略可切换并保存', async ({ page }) => {
  let saved: Record<string, unknown> | undefined
  await page.route('**/api/v1/a2a/inbound-settings', (route) => {
    if (route.request().method() === 'PUT') {
      saved = route.request().postDataJSON() as Record<string, unknown>
      return route.fulfill({ json: { ok: true, settings: saved } })
    }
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
  })

  await page.goto('/settings/connections')
  await page.getByRole('button', { name: '设置', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '本机接收什么' })
  await expect(dialog).toBeVisible()

  /* 默认仓库模式：仓库目录可见；切到快照后它就该消失。 */
  await expect(dialog.getByLabel('仓库目录')).toBeVisible()
  await dialog.getByLabel('工作区', { exact: true }).selectOption('snapshot')
  await expect(dialog.getByLabel('仓库目录')).toHaveCount(0)

  await dialog.getByLabel('工作区上限（MiB）').fill('128')
  await dialog.getByRole('button', { name: '保存' }).click()

  await expect
    .poll(() => saved)
    .toEqual(
      expect.objectContaining({
        workspaceMode: 'snapshot',
        maxWorkspaceBytes: 134217728,
      }),
    )
})

test('添加弹框：可以直接选择出站工作区模式并在创建时提交', async ({ page }) => {
  const bodies: Array<Record<string, unknown>> = []
  /* 只拦 POST：GET 列表继续交给 beforeEach 里的总体打桩。 */
  await page.route(/\/api\/v1\/a2a\/remotes$/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    bodies.push(route.request().postDataJSON() as Record<string, unknown>)
    return route.fulfill({
      json: {
        ok: true,
        remote: {
          id: 'r3',
          displayName: 'Studio Mac',
          url: 'https://192.168.1.20:7789',
          source: 'ui',
          enabled: true,
          workspaceMode: 'snapshot',
          trustMode: 'pinned',
          certFingerprint: '9f2c41ad8123',
          status: 'ok',
        },
      },
    })
  })

  await page.goto('/settings/connections')
  await page.getByRole('button', { name: '添加连接' }).first().click()

  const dialog = page.getByRole('dialog', { name: '添加连接' })
  await dialog.getByLabel('地址').fill('192.168.1.20:7789')
  await dialog.getByRole('button', { name: '检查对端' }).click()
  await dialog.getByLabel('访问令牌').fill('token-from-peer')
  await dialog.getByLabel('我已核对这串指纹').check()

  /* 新建时就能选，不用先建一次再进去改。 */
  await dialog.getByLabel('工作区', { exact: true }).selectOption('snapshot')
  await dialog.getByRole('button', { name: '添加', exact: true }).click()

  await expect.poll(() => bodies.length).toBe(1)
  expect(bodies[0]?.['workspaceMode']).toBe('snapshot')
})
