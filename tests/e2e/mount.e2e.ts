/** Verifies the packed aggregate mounts in a real `dsh web` instance without retired-plugin DOM or crash markers. */
import { test, expect } from '@playwright/test'

const BASE_URL = process.env.DSH_E2E_URL
if (!BASE_URL) {
  throw new Error('DSH_E2E_URL is not set — boot a DSH web instance with the aggregate bundle mounted and point this lane at it (see scripts/e2e-mount.sh)')
}

const CRASH_STRIP_PATTERNS = [/^dsh-archive-manager:/, /^\[dsh-archive-manager\]/]

test('family bundle boots without a bundled right panel or crash markers', async ({ page }) => {
  const pageErrors: string[] = []
  const pluginConsoleErrors: string[] = []
  page.on('pageerror', (error) => { pageErrors.push(error.message) })
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (/dsh-better-sidebar|archive-manager/.test(text)) pluginConsoleErrors.push(text)
  })

  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' })

  // Fail before the frame wait when a tokenless URL renders the browser-auth gate.
  await expect(page.getByText(/dsh web authentication required/u)).toHaveCount(0, { timeout: 5_000 })

  await page.waitForSelector('[data-dsh-frame]', { state: 'attached', timeout: 30_000 })

  const bootEntryIds = await page.evaluate(() => {
    const boot = (window as unknown as { __DSH_BOOT__?: { entries?: { id?: unknown }[] } }).__DSH_BOOT__
    if (!boot || !Array.isArray(boot.entries)) throw new Error('window.__DSH_BOOT__.entries missing')
    return boot.entries.map((entry) => String(entry.id))
  })
  expect(bootEntryIds.filter((id) => id.startsWith('@linxin666/')).length, 'mounted family client entries').toBeGreaterThan(0)
  expect(new Set(bootEntryIds).size, 'duplicate __DSH_BOOT__ entry ids').toBe(bootEntryIds.length)

  await expect(page.locator('[data-dsh-better-sidebar]')).toHaveCount(0)

  await expect(page.locator('[data-dsh-archive-manager]')).toHaveCount(0)

  for (const pattern of CRASH_STRIP_PATTERNS) {
    await expect(page.getByText(pattern)).toHaveCount(0)
  }
  expect(pageErrors, 'page errors').toEqual([])
  expect(pluginConsoleErrors, 'plugin console errors').toEqual([])
})
