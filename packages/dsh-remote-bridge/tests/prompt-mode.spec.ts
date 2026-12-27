import { describe, expect, it } from 'vitest'
import { busyEnterBehavior } from '../src/core/prompt-mode.ts'

describe('busyEnterBehavior', () => {
  it('user follows the DSH ui-conversation busy-enter setting', () => {
    // Given settings exposed by get, describe, or a nested section read
    // When the bridge resolves the busy-enter behavior
    // Then the explicit steer choice is honored in every form
    expect(busyEnterBehavior({ get: () => ({ busyEnter: 'steer' }) })).toBe('steer')
    expect(busyEnterBehavior({ describe: () => [{ ns: 'ui-conversation', value: { busyEnter: 'steer' } }] })).toBe('steer')
    expect(busyEnterBehavior({ get: () => ({ get: () => ({ busyEnter: 'steer' }) }) })).toBe('steer')
  })

  it('user falls back to queue when the busy-enter setting is absent, old, or invalid', () => {
    // Given a missing, queue-valued, or invalid busy-enter setting
    // When the bridge resolves the busy-enter behavior
    // Then queue remains the safe default
    expect(busyEnterBehavior(undefined)).toBe('queue')
    expect(busyEnterBehavior({})).toBe('queue')
    expect(busyEnterBehavior({ get: () => ({ busyEnter: 'queue' }) })).toBe('queue')
    expect(busyEnterBehavior({ get: () => ({ busyEnter: 'other' }) })).toBe('queue')
  })
})
