import { describe, expect, it } from 'vitest'
import { Config, readConfigField } from '../src/index.ts'
import {
  DEFAULT_PARENT_DISPATCH_PRESET,
  LIANGSHEN_PRESET_ID,
  resolveParentDispatchPreset,
} from '../src/core/subtask.ts'

describe('parent-card dispatch preset configuration', () => {
  it('operator leaving the key unset sees liangshen as the live default', () => {
    // Given a row configured without the dispatch preset
    const value = Config({})
    const dict: Record<string, { meta?: { volatile?: boolean } }> = Config.dict ?? {}

    // When the row is read the way the plugin reads it
    const configured = readConfigField(value.parentDispatchPreset, 'fallback')

    // Then the default matches the historical dispatcher and the schema accepts live edits
    expect(DEFAULT_PARENT_DISPATCH_PRESET).toBe(LIANGSHEN_PRESET_ID)
    expect(configured).toBe('liangshen')
    expect(dict.parentDispatchPreset?.meta?.volatile).toBe(true)
  })

  it('operator choosing a custom preset or clearing to blank sees a normalized id', () => {
    // Given configured strings with surrounding whitespace, empty text, and absence
    const configured = Config({ parentDispatchPreset: ' custom-dispatch ' })

    // When each value is resolved for a launch
    const fromConfig = resolveParentDispatchPreset(readConfigField(configured.parentDispatchPreset, 'fallback'))
    const fromBlank = resolveParentDispatchPreset('   ')
    const fromAbsent = resolveParentDispatchPreset(undefined)

    // Then custom ids are trimmed and blank or absent values return to liangshen
    expect(fromConfig).toBe('custom-dispatch')
    expect(fromBlank).toBe('liangshen')
    expect(fromAbsent).toBe('liangshen')
  })
})
