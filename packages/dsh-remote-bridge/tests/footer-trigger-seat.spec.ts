/**
 * The shell has no test viewport, so placement is asserted from the stylesheet
 * contract instead of measured layout.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/panel.module.css', import.meta.url), 'utf8')

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(css)
  if (match === null) throw new Error(selector + ' rule not found in panel.module.css')
  return match[1] ?? ''
}

describe('sidebar footer seat placement', () => {
  it('operator: the wide seat puts the trigger on its trailing edge, the rail stack keeps leading', () => {
    // Given the trigger's base rule, which the 56px rail column reads
    const base = ruleBody('.trigger')
    // Then the rail keeps leading its centered stack...
    expect(base).toContain('order: -1')
    expect(base).not.toContain('margin-inline-start')

    const wide = ruleBody(".trigger[data-wide='wide']")
    // When the seat lays its occupants out as a row
    expect(wide).toContain('order: 1')
    expect(wide).toContain('margin-inline-start: auto')
  })
})
