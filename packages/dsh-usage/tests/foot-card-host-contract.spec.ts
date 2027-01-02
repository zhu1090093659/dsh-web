/** @vitest-environment node */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)

function sourceOf(packageName: string, relativePath: string): string {
  const packageJson = require.resolve(packageName + '/package.json')
  return readFileSync(join(dirname(packageJson), relativePath), 'utf8')
}

describe('host stable hooks for the usage foot card seat', () => {
  it('operator keeps the sidebar settings slot wrapper and renderer data-slot emission the foot card anchors on', () => {
    // Given the installed official DSH packages that render the sidebar footer and its slot wrappers
    const sidebarSlots = sourceOf('@deepseek-ai/dsh-client-ui-sidebar', 'src/client/contract/slots.ts')
    const sidebarRoot = sourceOf('@deepseek-ai/dsh-client-ui-sidebar', 'src/client/SidebarRoot.tsx')
    const renderer = sourceOf('@deepseek-ai/dsh-client-ui-renderer', 'src/client/scoped-slots.tsx')
    const footCardMount = readFileSync(resolve(process.cwd(), 'src/client/foot-card-mount.tsx'), 'utf8')

    // When the host hooks the usage foot card seat reads are inspected
    // Then the sidebar.settings single slot renders through the data-slot wrapper and the mount keeps using only that selector
    expect(sidebarSlots).toContain("'sidebar.settings': { kind: 'single'; scope: 'root'; owner: SidebarSettingsOwnerProps }")
    expect(sidebarRoot).toContain("renderSlot('sidebar.settings', { wide })")
    expect(renderer).toContain('data-slot={slotKey}')
    expect(footCardMount).toContain('[data-slot="sidebar.settings"]')
    expect(footCardMount).not.toContain('class*=')
  })
})
