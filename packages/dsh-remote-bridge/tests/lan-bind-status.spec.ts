import { describe, expect, it } from 'vitest'
import { forwardPlanOf, type LanBindCapability } from '../src/host/lan-bind-plan.ts'
import { IDLE_FORWARD_STATE, type LanForwardState } from '../src/host/lan-forward.ts'
import { lanBindFrameOf, type LanBindFrameInput } from '../src/index.ts'

const NO_FIREWALL = { ok: true, managed: false } as const

const LISTENING_FORWARD: LanForwardState = {
  listening: true,
  address: '192.168.1.5',
  port: 3080,
  upstreamPort: 3080,
  error: undefined,
}

const FAILED_FORWARD: LanForwardState = {
  listening: false,
  address: '192.168.1.5',
  port: 3080,
  upstreamPort: 3080,
  error: 'EADDRINUSE: listen EADDRINUSE: address already in use 192.168.1.5:3080',
}

function inputOf(overrides: Partial<LanBindFrameInput>): LanBindFrameInput {
  return {
    profile: 'web',
    setting: undefined,
    blockHost: undefined,
    bindHost: '127.0.0.1',
    forward: IDLE_FORWARD_STATE,
    forwardReason: 'off',
    legacyBlockRemoved: false,
    port: 3080,
    wildcardSupported: false,
    candidates: ['192.168.1.5', '10.0.0.3'],
    startupHost: undefined,
    ...overrides,
  }
}

describe('the LAN edge the frame plans', () => {
  it('operator: the toggle on plans this machine first LAN address', () => {
    // Given a host whose web server stays on loopback and two interfaces
    // When the status frame is built with the toggle on
    // Then the planned listen address is the first candidate, and it is never
    const frame = lanBindFrameOf(inputOf({ setting: true }), () => NO_FIREWALL)
    expect(frame).toMatchObject({
      profile: 'web',
      setting: true,
      desiredHost: '192.168.1.5',
      supportedHosts: ['192.168.1.5', '10.0.0.3'],
      lanBlocked: false,
    })
  })

  it('operator: a machine with no LAN address reports the blocked toggle', () => {
    // Given no advertisable IPv4 address
    // When the toggle is on
    // Then nothing is planned and lanBlocked says why, so the card explains the
    const frame = lanBindFrameOf(inputOf({ setting: true, candidates: [] }), () => NO_FIREWALL)
    expect(frame).toMatchObject({ desiredHost: null, supportedHosts: [], lanBlocked: true, lanUrls: [] })
  })

  it('operator: a non-loopback --host makes the frame report the yield, not a fault', () => {
    // Given the toggle on and a --host that binds the network itself
    // When the frame is built
    // Then nothing is planned here, the reason names the yield, and the state
    const frame = lanBindFrameOf(inputOf({
      setting: true,
      startupHost: '192.168.1.5',
      bindHost: '192.168.1.5',
      forwardReason: 'host-bind',
    }), () => NO_FIREWALL)
    expect(frame).toMatchObject({ desiredHost: null, lanBlocked: false })
    expect(frame.forward).toMatchObject({ listening: false, reason: 'host-bind' })
    expect(frame.lanUrls).toEqual(['http://192.168.1.5:3080'])
  })

  it('operator: an untouched toggle plans nothing', () => {
    // Given a profile whose toggle was never flipped
    // When the status frame is built
    // Then no address is planned and the setting reads null
    const frame = lanBindFrameOf(inputOf({ setting: undefined }), () => NO_FIREWALL)
    expect(frame).toMatchObject({ setting: null, desiredHost: null, lanBlocked: false })
    expect(forwardPlanOf(undefined, undefined, { wildcardSupported: false, candidates: [] }))
      .toEqual({ host: undefined, reason: 'off' })
  })
})

describe('the frame reports the LAN edge itself', () => {
  it('operator: a listening forwarder is the address the card shows and the URL it advertises', () => {
    // Given the forwarder serving the LAN address on the server's own port
    // When the frame is built
    // Then bindHost names that address (it is what a phone dials), the local
    const frame = lanBindFrameOf(inputOf({ setting: true, forward: LISTENING_FORWARD }), () => NO_FIREWALL)
    expect(frame).toMatchObject({
      bindHost: '192.168.1.5',
      localBindHost: '127.0.0.1',
      port: 3080,
      pendingRestart: false,
    })
    expect(frame.lanUrls).toEqual(['http://192.168.1.5:3080'])
    expect(frame.forward).toEqual({
      listening: true,
      host: '192.168.1.5',
      port: 3080,
      reason: null,
      error: null,
    })
  })

  it('operator: a failed bind is reported while loopback stays the advertised address', () => {
    // Given a forwarder whose bind failed (the address is gone, the port taken)
    // When the frame is built
    // Then the error text is on the frame, nothing LAN is advertised, the card
    const frame = lanBindFrameOf(inputOf({ setting: true, forward: FAILED_FORWARD }), () => NO_FIREWALL)
    expect(frame).toMatchObject({ bindHost: '127.0.0.1', lanUrls: [], pendingRestart: false })
    expect(frame.forward).toMatchObject({
      listening: false,
      host: '192.168.1.5',
      error: 'EADDRINUSE: listen EADDRINUSE: address already in use 192.168.1.5:3080',
    })
  })

  it('operator: a removed legacy block is visible on the frame', () => {
    // Given this process removed the block a previous version wrote
    // When the frame is built
    // Then the cleanup is stated, so the card can show it (the wording lands
    const frame = lanBindFrameOf(inputOf({ legacyBlockRemoved: true }), () => NO_FIREWALL)
    expect(frame).toMatchObject({ legacyBlockRemoved: true, blockHost: null })
  })

  it('operator: the firewall summary is read with LAN on only while the edge serves', () => {
    // Given a listening forwarder and then a failed bind
    // Given a listening forwarder and then a failed bind
    // When the frame is built
    const seen: boolean[] = []
    const read = (_port: number, lanOn: boolean): typeof NO_FIREWALL => {
      seen.push(lanOn)
      return NO_FIREWALL
    }
    lanBindFrameOf(inputOf({ setting: true, forward: LISTENING_FORWARD }), read)
    lanBindFrameOf(inputOf({ setting: true, forward: FAILED_FORWARD }), read)
    expect(seen).toEqual([true, false])
  })

  it('operator: the frame keeps every field the card already reads, plus the new ones', () => {
    // Given a settled frame
    // When its fields are read back
    // Then every pre-existing name is still there and the new LAN-edge fields
    const frame = lanBindFrameOf(inputOf({ setting: true, forward: LISTENING_FORWARD }), () => NO_FIREWALL)
    expect(Object.keys(frame).sort()).toEqual([
      'bindHost',
      'blockHost',
      'desiredHost',
      'firewall',
      'forward',
      'lanBlocked',
      'lanUrls',
      'legacyBlockRemoved',
      'localBindHost',
      'pendingRestart',
      'platform',
      'port',
      'profile',
      'setting',
      'supportedHosts',
      'wildcardSupported',
    ])
    expect(frame).toMatchObject({
      profile: 'web',
      setting: true,
      blockHost: null,
      bindHost: '192.168.1.5',
      port: 3080,
      platform: process.platform,
      firewall: NO_FIREWALL,
    })
  })
})

const CAPABILITY: LanBindCapability = { wildcardSupported: false, candidates: ['192.168.1.5', '10.0.0.3'] }

describe('the frame and the planner agree', () => {
  it('operator: the planned address on the frame is the one the forwarder would bind', () => {
    // Given the same facts the frame and the sync path read
    // When both compute the LAN edge
    // Then they name the same address, so the card never explains a listener
    const plan = forwardPlanOf(true, undefined, CAPABILITY)
    const frame = lanBindFrameOf(inputOf({ setting: true, candidates: CAPABILITY.candidates }), () => NO_FIREWALL)
    expect(frame.desiredHost).toBe(plan.host)
  })
})
