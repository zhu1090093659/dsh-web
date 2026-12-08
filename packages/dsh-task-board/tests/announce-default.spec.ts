// The Host builds the settings page from volatile Config fields and commits their references in place.
import { describe, expect, it } from 'vitest'
import { Config, readConfigField } from '../src/index.ts'

const CARD_FIELDS = ['enabled', 'announceToAgent', 'preventIdleSleep', 'maxSubtaskDepth'] as const

const DEPLOYMENT_FIELDS = ['trustedProxyHosts', 'proxyTokenEnv', 'sessionDefaultPermission'] as const

function configField(field: string): { meta?: { volatile?: boolean } } | undefined {
  const dict: Record<string, { meta?: { volatile?: boolean } }> = Config.dict ?? {}
  return dict[field]
}

describe('announcement default (issue #839)', () => {
  it('resolves announceToAgent to false by default', () => {
    const value = Config({})
    expect(readConfigField(value.announceToAgent, true)).toBe(false)
    expect(readConfigField(value.enabled, false)).toBe(true)
    expect(readConfigField(value.maxSubtaskDepth, 0)).toBe(1)
  })

  it('keeps an explicit true override', () => {
    const value = Config({ announceToAgent: true })
    expect(readConfigField(value.announceToAgent, false)).toBe(true)
  })

  it('admin sees every field the settings card edits served as live-editable', () => {
    // Given the Config schema the Host serves as this profile entry's settings page
    // When the schema node of each card field is read
    // Then every one of them is volatile, which is what a settings write is fenced on
    for (const field of CARD_FIELDS) {
      expect(configField(field)?.meta?.volatile, field).toBe(true)
    }
  })

  it('admin sees the deployment-level fields stay outside the settings page', () => {
    // Given the same schema
    // When the proxy and permission fields are read
    // Then they are ordinary fields: editing one reloads the row instead of being written live
    for (const field of DEPLOYMENT_FIELDS) {
      expect(configField(field)?.meta?.volatile, field).toBeUndefined()
    }
  })
})
