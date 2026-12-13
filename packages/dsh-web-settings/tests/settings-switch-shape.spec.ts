import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), '../../shared/client/settings/settings-card.module.css'), 'utf8')

const declarations = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? ''
}

describe('settings switch corner shape', () => {
  it('user sees both the track and thumb as round under the theme superellipse', () => {
    // Given the theme applies a global superellipse corner-shape
    // When the settings switch is rendered
    // Then both its rail and dot opt back into round corners
    expect(declarations('.toggleTrack')).toContain('corner-shape: round')
    expect(declarations('.toggleThumb')).toContain('corner-shape: round')
  })
})