import { expect, test } from '@playwright/test'
import { openApp } from './support'

/**
 * 设置 → 跨机连接：入站监听状态、入站授权、出站连接。
 * 只断言真实接口形态（`/api/v1/a2a/status|peers|connections`）。
 */
const at = '2026-01-01T00:00:00.000Z'

test('shows listener state, inbound peers and outbound connections', async ({ page }) => {
  await openApp(page, {
    path: '/settings/connections',
    a2a: {
      status: {
        running: true,
        enabled: true,
        url: 'http://127.0.0.1:7789/a2a',
        host: '127.0.0.1',
        port: 7789,
        tls: { configured: false, requireClientCert: false },
        peers: 1,
      },
      peers: [
        {
          id: 'p1',
          displayName: 'Studio Mac',
          status: 'trusted',
          createdAt: at,
          certFingerprints: [],
        },
      ],
      connections: [
        {
          id: 'c1',
          displayName: 'Office iMac',
          url: 'http://10.0.0.7:7789',
          enabled: true,
          trustMode: 'system',
          hasToken: true,
          createdAt: at,
          updatedAt: at,
        },
      ],
    },
  })

  await expect(page.getByRole('heading', { name: 'Listener' })).toBeVisible()
  await expect(page.getByText('Listening')).toBeVisible()
  await expect(page.getByText('http://127.0.0.1:7789/a2a')).toBeVisible()

  await expect(page.getByRole('heading', { name: 'Inbound peers' })).toBeVisible()
  await expect(page.getByText('Studio Mac')).toBeVisible()

  await expect(page.getByRole('heading', { name: 'Outbound connections' })).toBeVisible()
  await expect(page.getByText('Office iMac')).toBeVisible()

  /* 出站 token 永不回显。 */
  await expect(page.getByText('peer-token-once')).toHaveCount(0)
})

test('authorizing a peer reveals its token exactly once', async ({ page }) => {
  await openApp(page, {
    path: '/settings/connections',
    a2a: { peers: [], connections: [] },
  })

  await expect(page.getByText('No peers authorized yet.')).toBeVisible()

  await page.getByRole('textbox', { name: 'Name' }).first().fill('New peer')
  await page.getByRole('button', { name: 'Add' }).first().click()

  await expect(page.getByText('peer-token-once')).toBeVisible()
  await expect(page.getByText(/shown only once/)).toBeVisible()
})
