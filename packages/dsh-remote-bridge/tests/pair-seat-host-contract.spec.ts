import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PAIR_FALLBACK_SLOT } from '../src/client/pair-entry-seat.tsx'

const require = createRequire(import.meta.url)

function sourceOf(packageName: string, relativePath: string): string {
  const packageJson = require.resolve(packageName + '/package.json')
  return readFileSync(join(dirname(packageJson), relativePath), 'utf8')
}

describe('host stable hooks for the account-row pair seat', () => {
  it('operator keeps the data-slot wrappers and launcher attributes the sidebar seat anchors on', () => {
    // Given the installed official DSH client packages that render the sidebar footer
    const sidebarSlots = sourceOf('@deepseek-ai/dsh-client-ui-sidebar', 'src/client/contract/slots.ts')
    const sidebarRoot = sourceOf('@deepseek-ai/dsh-client-ui-sidebar', 'src/client/SidebarRoot.tsx')
    const settingsIndex = sourceOf('@deepseek-ai/dsh-client-ui-settings-general', 'src/client/index.ts')
    const accountMenu = sourceOf('@deepseek-ai/dsh-client-ui-settings-account', 'src/client/AccountMenu.tsx')
    const appFrame = sourceOf('@deepseek-ai/dsh-client-ui-layout', 'src/client/AppFrame.tsx')
    const renderer = sourceOf('@deepseek-ai/dsh-client-ui-renderer', 'src/client/scoped-slots.tsx')

    // When the host hooks the pair seat reads are inspected
    // Then the slot declarations, slot renderers and collapse attributes behind the seat are all still present
    expect(PAIR_FALLBACK_SLOT).toBe('sidebar.footer.action')
    expect(sidebarSlots).toContain("'sidebar.settings': { kind: 'single'; scope: 'root'; owner: SidebarSettingsOwnerProps }")
    expect(sidebarSlots).toContain("'sidebar.footer.action': { kind: 'list'; scope: 'root'; owner: SidebarFooterActionOwnerProps }")
    expect(sidebarRoot).toContain("renderSlot('sidebar.settings', { wide })")
    expect(sidebarRoot).toContain("renderSlot('sidebar.footer.action', { wide })")
    expect(settingsIndex).toContain("'settings.launcher': { kind: 'single', scope: 'root' }")
    expect(accountMenu).toContain('data-collapsed={!wide}')
    expect(appFrame).toContain('data-sidebar-collapsed={sidebarCollapsed || undefined}')
    expect(renderer).toContain('data-slot={slotKey}')
  })
})
