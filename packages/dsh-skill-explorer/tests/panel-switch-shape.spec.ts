import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), 'src/client/panel/panel.module.css'), 'utf8')

const declarations = (selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? ''
}

describe('skill panel switch corner shape', () => {
  it('user sees both the track and thumb as round under the theme superellipse', () => {
    // Given the theme applies a global superellipse corner-shape
    // When the skill panel switch is rendered
    // Then both its rail and dot opt back into round corners
    expect(declarations('.switchTrack')).toContain('corner-shape: round')
    expect(declarations('.switchThumb')).toContain('corner-shape: round')
  })
})