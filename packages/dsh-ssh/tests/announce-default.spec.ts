




import { describe, expect, it } from 'vitest'
import { Config } from '../src/index.ts'

/** Symbol protocol the loader uses to commit volatile values; this test stands in for the loader. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

describe('announcement default (issue #839)', () => {
  it('operator gets announceToAgent false and the plugin enabled from the schema defaults', () => {

    // Given a profile entry that declares no config at all
    const value = Config({})



    // When the schema resolves it
    // Then the announcement stays off, the plugin stays on, the font defers to the CSS chain, slow authentication gets 30 s, and session metadata keeps both kinds
    expect(value.announceToAgent.get()).toBe(false)
    expect(value.enabled.get()).toBe(true)
    expect(value.terminalFontFamily.get()).toBe('')
    expect(value.connectTimeoutMs.get()).toBe(30_000)
    expect(value.showLocalDeviceName.get()).toBe(false)
    expect(value.sessionRowMeta.get()).toBe('both')
    expect(value.remoteProjectsAutoRefresh.get()).toBe(false)
    expect(value.showSidebarDeviceSelector.get()).toBe(true)
  })

  it('operator keeps an explicit true override', () => {

    // Given a profile entry that asks for the announcement
    const value = Config({ announceToAgent: true })



    // When the schema resolves it
    // Then the resolved field carries the declared value
    expect(value.announceToAgent.get()).toBe(true)
  })

  it('operator reads every settings field as a reference the Host updates in place', () => {

    // Given a resolved config and the reference protocol a settings edit commits through
    const value = Config({ terminalFontFamily: 'Fira Code' })
    const reference = value.enabled as unknown as Record<symbol, (next: boolean) => void>


    // When the Host commits a new value
    reference[VOLATILE_WRITE](false)


    // Then the same reference reports the new value and the other fields keep theirs
    expect(value.enabled.get()).toBe(false)
    expect(value.terminalFontFamily.get()).toBe('Fira Code')
  })
})
