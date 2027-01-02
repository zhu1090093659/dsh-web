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

describe('host stable hooks for the compat pane and row shims', () => {
  it('operator keeps the layout slot wrappers, row keys and context-menu markers the compat shim anchors on', () => {
    // Given the installed official DSH packages that render the shell columns and sidebar rows
    const appFrame = sourceOf('@deepseek-ai/dsh-client-ui-layout', 'src/client/AppFrame.tsx')
    const renderer = sourceOf('@deepseek-ai/dsh-client-ui-renderer', 'src/client/scoped-slots.tsx')
    const rows = sourceOf('@deepseek-ai/dsh-client-ui-workspace', 'src/client/rows/Rows.tsx')
    const contextMenuButton = sourceOf('@deepseek-ai/dsh-client-ui-context-menu', 'src/client/Button.tsx')
    const compat = readFileSync(resolve(process.cwd(), 'src/client/index.ts'), 'utf8')

    // When the host hooks the compat shim reads are inspected
    // Then the slot wrappers, row keys, context-menu marker and renderer data-slot anchor are all still present
    expect(appFrame).toContain("renderSlot('sidebar', {")
    expect(appFrame).toContain("renderSlot('main', {}, { entryKey:")
    expect(appFrame).toContain("renderSlot('rightbar', {")
    expect(appFrame).toContain('data-rightbar-col')
    expect(renderer).toContain('data-slot={slotKey}')
    expect(rows).toContain('`workspace:${group.key}`')
    expect(rows).toContain('`session:${node.id}`')
    expect(contextMenuButton).toContain("'data-context-menu-trigger': ''")
    expect(compat).not.toContain('class*=')
  })
})
