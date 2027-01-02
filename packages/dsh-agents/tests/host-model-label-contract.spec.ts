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

describe('host stable hooks for the mirror model label overlay', () => {
  it('operator keeps the official model label slot inside a menu trigger and the composer card around it', () => {
    // Given the installed official DSH packages that render the model selector and the composer
    const modelSelect = sourceOf('@deepseek-ai/dsh-client-ui-model-selection', 'src/client/ModelSelect.tsx')
    const modelSlots = sourceOf('@deepseek-ai/dsh-client-ui-model-selection', 'src/client/slots.ts')
    const renderer = sourceOf('@deepseek-ai/dsh-client-ui-renderer', 'src/client/scoped-slots.tsx')
    const inputBar = sourceOf('@deepseek-ai/dsh-client-ui-conversation', 'src/client/skeleton/InputBar.tsx')
    const triggerSource = readFileSync(resolve(process.cwd(), 'src/client/mirror-trigger-label.tsx'), 'utf8')
    const modelMenuCss = readFileSync(resolve(process.cwd(), 'src/client/model-menu.module.css'), 'utf8')

    // When the host hooks the mirror label overlay reads are inspected
    // Then the label slot sits inside the aria-haspopup menu trigger, the composer exposes its card, and no hashed class selectors remain
    expect(modelSlots).toContain("'conversation.input.model.label': {")
    expect(modelSelect).toContain("renderSlot('conversation.input.model.label',")
    expect(modelSelect).toContain('aria-haspopup="menu"')
    expect(renderer).toContain('data-slot={slotKey}')
    expect(inputBar).toContain('data-composer-card')
    expect(triggerSource).not.toContain('class*=')
    expect(triggerSource).not.toContain('triggerLabel')
    expect(modelMenuCss).not.toContain('class*=')
    expect(modelMenuCss).not.toContain('triggerEffort')
  })
})
