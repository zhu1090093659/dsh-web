import { describe, expect, it } from 'vitest'
import { postStandaloneAction, readStandaloneStatus, parseStandalonePublicState } from '../src/client/standalone-api.ts'
import { bridgeWiringPlanOf, relayScheduleEnabledOf, resolveBridgeConfig } from '../src/index.ts'

function viewJson(): Record<string, unknown> {
  return { publicOrigin: 'wss://relay.example.org:8848', instanceId: 'a'.repeat(32), expiresAt: 1900000000, attached: true, leaseValid: true, routeId: 'R'.repeat(22) }
}

describe('standalone-api parsing and abort branches', () => {
  it('operator parses full and partial states and rejects malformed staged pending and active subobjects', () => {
    // Given valid and malformed raw status payloads
    // When parsing each shape
    const full = parseStandalonePublicState({
      provider: 'standalone-v1', phase: 'staged', scheduleEnabled: true, releasePending: false, writePending: true,
      active: viewJson(), staged: { ...viewJson(), routeId: undefined }, pending: { publicOrigin: 'wss://relay.example.org:8848', instanceId: 'b'.repeat(32) },
      error: 'claim', detail: 'rate-limited',
    })
    const minimal = parseStandalonePublicState({ provider: 'official', phase: 'idle', releasePending: false })
    const badPendingArr = parseStandalonePublicState({ provider: 'official', phase: 'idle', releasePending: false, pending: [] })
    const badPendingField = parseStandalonePublicState({ provider: 'official', phase: 'idle', releasePending: false, pending: { publicOrigin: 1, instanceId: 'x' } })
    const badPendingInst = parseStandalonePublicState({ provider: 'official', phase: 'idle', releasePending: false, pending: { publicOrigin: 'wss://x.example.org', instanceId: 5 } })
    const badStaged = parseStandalonePublicState({ provider: 'official', phase: 'idle', releasePending: false, staged: { attached: true } })
    const badReleasePending = parseStandalonePublicState({ provider: 'official', phase: 'idle' })
    const nonObject = parseStandalonePublicState('x')
    // Then full state maps every field, minimal defaults scheduleEnabled false and writePending false, invalid shapes return undefined
    expect(full?.writePending).toBe(true)
    expect(full?.scheduleEnabled).toBe(true)
    expect(full?.error).toBe('claim')
    expect(full?.detail).toBe('rate-limited')
    expect(full?.staged?.routeId).toBeUndefined()
    expect(full?.pending?.instanceId).toBe('b'.repeat(32))
    expect(minimal?.scheduleEnabled).toBe(false)
    expect(minimal?.writePending).toBe(false)
    expect(badPendingArr).toBeUndefined()
    expect(badPendingField).toBeUndefined()
    expect(badPendingInst).toBeUndefined()
    expect(badStaged).toBeUndefined()
    expect(badReleasePending).toBeUndefined()
    expect(nonObject).toBeUndefined()
  })

  it('operator maps pre-aborted signals non-JSON responses and missing state fields on action responses', async () => {
    // Given an already-aborted AbortController for default global fetch
    const ac = new AbortController()
    ac.abort()
    // When calling read and post with default fetch and aborted signal
    const r1 = await readStandaloneStatus({ signal: ac.signal })
    const r2 = await postStandaloneAction('stage', { invite: 'x' }, { signal: ac.signal })
    // Then both abort locally without contacting any network host and return unreachable
    expect(r1).toEqual({ kind: 'unreachable' })
    expect(r2).toEqual({ kind: 'unreachable' })

    // And scripted HTTP edge responses map according to body shape
    const nonJson403 = await postStandaloneAction('stage', {}, { fetchImpl: async () => ({ ok: false, status: 403, json: async () => { throw new Error('bad json') } }) as unknown as Response })
    const nonJson500 = await postStandaloneAction('stage', {}, { fetchImpl: async () => ({ ok: false, status: 500, json: async () => { throw new Error('bad json') } }) as unknown as Response })
    const okNoState = await postStandaloneAction('stage', {}, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) as unknown as Response })
    const okBadDetail = await postStandaloneAction('cancel', {}, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, released: false, detail: 'bad detail with spaces' }) }) as unknown as Response })
    const okStringDetail = await postStandaloneAction('unbind', {}, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, released: true, detail: 'upstream-ok' }) }) as unknown as Response })
    expect(nonJson403).toEqual({ kind: 'forbidden' })
    expect(nonJson500).toEqual({ kind: 'unreachable' })
    expect(okNoState).toEqual({ kind: 'ok' })
    expect(okBadDetail).toEqual({ kind: 'ok', released: false, detail: 'upstream' })
    expect(okStringDetail).toEqual({ kind: 'ok', released: true, detail: 'upstream-ok' })
  })
})

describe('bridge wiring plan pure branches', () => {
  it('operator computes wiring plans across tunnel autoTunnel remoteArmed and forward and schedule fallback branches', () => {
    // Given configs with varying relay autoTunnel lanBind and relaySchedule fields
    const cfgOff = resolveBridgeConfig({ relay: false, autoTunnel: true, relaySchedule: 'off' })
    const cfgOn = resolveBridgeConfig({ relay: true, autoTunnel: true, lanBind: true, relaySchedule: true })
    // When building plans with missing gatePort remoteArmed false and standalone active
    const p1 = bridgeWiringPlanOf({ config: cfgOff, gatePort: undefined, remoteArmed: false })
    const p2 = bridgeWiringPlanOf({ config: cfgOn, gatePort: undefined, remoteArmed: false })
    const cfgManual = resolveBridgeConfig({ relay: true, autoTunnel: false })
    const p3 = bridgeWiringPlanOf({ config: cfgManual, gatePort: 3333, remoteArmed: true, standaloneActive: false })
    const p4 = bridgeWiringPlanOf({ config: cfgOn, gatePort: 3333, standaloneActive: true })
    // Then plans respect gate availability, standalone override and schedule env normalization
    expect(p1.claim).toBe(false)
    expect(p1.awaitPort).toBe(true)
    expect(p2.claim).toBe(false)
    expect(p3.claim).toBe(true)
    expect(p4.tunnel).toBeUndefined()
    expect(relayScheduleEnabledOf({ relaySchedule: false }, {})).toBe(false)
    expect(relayScheduleEnabledOf({ relaySchedule: 1 }, {})).toBe(true)
    expect(relayScheduleEnabledOf({ relaySchedule: true }, { DSH_REMOTE_RELAY_SCHEDULE: '  YES  ' })).toBe(true)
    expect(relayScheduleEnabledOf({ relaySchedule: false }, { DSH_REMOTE_RELAY_SCHEDULE: '   ' })).toBe(false)
  })
})
