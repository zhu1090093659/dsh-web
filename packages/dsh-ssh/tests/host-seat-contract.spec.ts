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

describe('host stable hooks for local sidebar metadata and hero submit', () => {
  it('operator keeps the row structure, primary button position and attachment markup the ssh shims rely on', () => {
    // Given the installed official DSH packages that render sidebar rows and the hero composer
    const rows = sourceOf('@deepseek-ai/dsh-client-ui-workspace', 'src/client/rows/Rows.tsx')
    const inputBar = sourceOf('@deepseek-ai/dsh-client-ui-conversation', 'src/client/skeleton/InputBar.tsx')
    const attachments = sourceOf('@deepseek-ai/dsh-client-ui-attachment', 'src/client/ComposerAttachments.tsx')
    const meta = readFileSync(resolve(process.cwd(), 'src/client/remote-projects/sidebar-session-meta.ts'), 'utf8')
    const heroSubmit = readFileSync(resolve(process.cwd(), 'src/client/remote-projects/hero-submit.ts'), 'utf8')

    // When the host hooks the ssh shims read are inspected
    // Then rows keep stable keys with the title after the leading slot, workspace labels precede actions, and the composer keeps its card, last-button primary and sibling attachment buttons
    const sessionRowStart = rows.indexOf('data-row-key={`session:${node.id}`}')
    const sessionTitleStart = rows.indexOf('<MarqueeText', sessionRowStart)
    expect(sessionRowStart).toBeGreaterThan(-1)
    expect(sessionTitleStart).toBeGreaterThan(sessionRowStart)
    expect(rows.slice(sessionRowStart, sessionTitleStart)).toContain('className={css.slot}')
    expect(rows).toContain('data-row-key={`workspace:${group.key}`}')
    expect(rows.indexOf('className={css.projectText}')).toBeLessThan(rows.indexOf('className={css.rowActions}'))

    const dockStart = inputBar.indexOf('data-composer-dock')
    const lastButtonStart = inputBar.lastIndexOf('<button', dockStart)
    const lastButton = inputBar.slice(lastButtonStart, inputBar.indexOf('</button>', lastButtonStart))
    expect(inputBar).toContain('data-composer-card')
    expect(lastButton).toContain('primaryLabel')

    expect(attachments).toContain('className={css.imageItem}')
    expect(attachments).toContain('className={css.thumbnail}')
    expect(attachments).toContain('className={css.remove}')
    expect(attachments.indexOf('className={css.thumbnail}')).toBeLessThan(attachments.indexOf('className={css.remove}'))
    expect(attachments.slice(attachments.indexOf('className={css.imageItem}'), attachments.indexOf('className={css.remove}'))).toContain('<img')

    expect(meta).not.toMatch(/(_sessionRow|_projectRow|_projectText|_title)/)
    expect(heroSubmit).not.toMatch(/(_primary|_thumbnail|_remove|class\*=)/)
  })
})
