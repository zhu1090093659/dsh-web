/**
 * The Worker needs a registered tunnel URL to proxy a stable quick-tunnel
 * subdomain.
 */
import { describe, expect, it } from 'vitest'
import {
  createRelayAnnouncer,
  createRelayHalfSwitch,
  leaseConnectorSeams,
  livePublicOriginOf,
  relayAnnounceTargetOf,
  type RelayAnnouncer,
} from '../src/index.ts'
import type { RelayClaim } from '../src/host/relay-control.ts'
import { RelayConnectorPair } from '../src/host/relay-connector.ts'
import { RELAY_REGISTER_URL, RELAY_UNREGISTER_URL, RelayRegistrar, type RelayIdentity } from '../src/host/relay-registry.ts'
import { discoverPairOrigin } from '../src/host/pair-origin.ts'

const IDENTITY: RelayIdentity = { id: 'abc123', secret: 'secret' }

const TUNNEL = 'https://warm-river-42.trycloudflare.com'

const HOSTNAME = 'abc123.dsh-market.com'

const BRIDGED_CLAIM: RelayClaim = {
  mode: 'bridge',
  hostname: HOSTNAME,
  bridge: { endpoint: 'http://127.0.0.1:1/relay/bridge', instance: 'abc123', credential: 'lease-secret' },
}

interface FakeCall {
  url: string
  method: string
  target: string | undefined
}

function flush(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve) })
}

function recordingFetch(outcome: 'ok' | 'fail'): { fetchFn: typeof fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = []
  const fetchFn = async (input: unknown, init?: { method?: string; body?: unknown }): Promise<unknown> => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { target?: string } : {}
    calls.push({ url: String(input), method: init?.method ?? 'GET', target: body.target })
    if (outcome === 'fail') return { ok: false, status: 500, json: async () => ({ error: 'boom' }) }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  return { fetchFn: fetchFn as unknown as typeof fetch, calls }
}

function announcerOver(outcome: 'ok' | 'fail'): { announcer: RelayAnnouncer; calls: FakeCall[] } {
  const fake = recordingFetch(outcome)
  const announcer = createRelayAnnouncer({
    identity: () => ({ ...IDENTITY }),
    registrar: (identity, onState) => new RelayRegistrar(identity, onState, {
      fetchFn: fake.fetchFn,
      timerFn: () => ({ unref: () => undefined } as unknown as NodeJS.Timeout),
    }),
  })
  return { announcer, calls: fake.calls }
}

describe('快速隧道的注册行', () => {
  it('operator: 隧道 running 时注册一次，重复的 running 事件不再注册', async () => {
    // Given a quick plan over a real registrar with a recording Worker
    const { announcer, calls } = announcerOver('ok')
    // When the tunnel reports its URL twice
    announcer.sync({ relay: true, mode: 'quick', url: TUNNEL })
    announcer.sync({ relay: true, mode: 'quick', url: TUNNEL })
    await flush()
    // Then the Worker saw exactly one registration, naming that URL
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(RELAY_REGISTER_URL)
    expect(calls[0]?.target).toBe(TUNNEL)
    expect(announcer.registered).toBe(TUNNEL)
    announcer.dispose()
  })

  it('operator: relay 关掉时不注册，从开到关会撤掉那行', async () => {
    // Given a row whose relay toggle is off
    const { announcer, calls } = announcerOver('ok')
    // When a running quick tunnel is reported
    announcer.sync({ relay: false, mode: 'quick', url: TUNNEL })
    await flush()
    // Then nothing is registered at all
    expect(calls).toEqual([])
    announcer.sync({ relay: true, mode: 'quick', url: TUNNEL })
    await flush()
    expect(calls.map(call => call.url)).toEqual([RELAY_REGISTER_URL])
    announcer.sync({ relay: false, mode: 'quick', url: TUNNEL })
    await flush()
    expect(calls.map(call => call.url)).toEqual([RELAY_REGISTER_URL, RELAY_UNREGISTER_URL])
    expect(announcer.registered).toBeUndefined()
    announcer.dispose()
  })

  it('operator: 只有快速隧道计划才写这行，命名隧道与关着的隧道都不写', () => {
    // Given four tunnel states
    // When each is asked what it should register
    const decisions = [
      relayAnnounceTargetOf({ relay: true, mode: 'quick', url: TUNNEL }),
      relayAnnounceTargetOf({ relay: true, mode: 'named', url: TUNNEL }),
      relayAnnounceTargetOf({ relay: true, mode: 'off', url: undefined }),
      relayAnnounceTargetOf({ relay: false, mode: 'quick', url: TUNNEL }),
    ]
    // Then only the running quick tunnel has a target
    expect(decisions).toEqual([TUNNEL, undefined, undefined, undefined])
  })
})

describe('二维码的地址取用顺序', () => {
  it('operator: 租约是 quick 而注册还没成功时，二维码退回隧道 URL 而不是空子域名', async () => {
    // Given a quick lease and a Worker that refuses the registration
    const { announcer } = announcerOver('fail')
    announcer.sync({ relay: true, mode: 'quick', url: TUNNEL })
    await flush()
    // Then nothing landed in the registry
    expect(announcer.registered).toBeUndefined()
    // When the pairing origin is computed from that state
    const facts = discoverPairOrigin({
      realtime: () => livePublicOriginOf({
        lease: { mode: 'quick', hostname: HOSTNAME },
        registered: announcer.registered,
        tunnel: { phase: 'running', url: TUNNEL },
      }),
    })
    expect(facts).toEqual({ origin: TUNNEL, source: 'realtime' })
    announcer.dispose()
  })

  it('operator: 租约是 bridge 或 named 时稳定子域名照旧优先', () => {
    // Given leases whose own transport serves the hostname
    // When the origin is computed with a running tunnel behind them
    // Then the stable subdomain is what the QR carries
    expect(livePublicOriginOf({
      lease: { mode: 'bridge', hostname: HOSTNAME },
      registered: undefined,
      tunnel: { phase: 'running', url: TUNNEL },
    })).toBe('https://' + HOSTNAME)
    expect(livePublicOriginOf({
      lease: { mode: 'named', hostname: HOSTNAME },
      registered: undefined,
      tunnel: { phase: 'running', url: TUNNEL },
    })).toBe('https://' + HOSTNAME)
    expect(livePublicOriginOf({
      lease: { mode: 'quick', hostname: HOSTNAME },
      registered: TUNNEL,
      tunnel: { phase: 'running', url: TUNNEL },
    })).toBe('https://' + HOSTNAME)
  })

  it('operator: 没有租约时用隧道 URL，什么都没起时什么都不给', () => {
    // Given no accepted lease
    // When the tunnel is running, and then not running
    // When the tunnel is running, and then not running
    expect(livePublicOriginOf({ lease: undefined, registered: undefined, tunnel: { phase: 'running', url: TUNNEL } }))
      .toBe(TUNNEL)
    expect(livePublicOriginOf({ lease: undefined, registered: undefined, tunnel: { phase: 'stopped' } }))
      .toBeUndefined()
    expect(livePublicOriginOf({ lease: undefined, registered: undefined, tunnel: undefined })).toBeUndefined()
  })
})
describe('relay 关掉与卸载是两件事', () => {
  it('operator: 关掉 relay 时恰好释放租约一次，并在释放之后关掉连接器', async () => {
    // Given a running relay half: one accepted bridged lease beside its registry row
    const events: string[] = []
    const { announcer, calls } = announcerOver('ok')
    announcer.sync({ relay: true, mode: 'quick', url: TUNNEL })
    await flush()
    const pair = new RelayConnectorPair(IDENTITY, {
      claim: async () => ({ ok: true, claim: BRIDGED_CLAIM }),
      release: async () => { events.push('release') },
      ...leaseConnectorSeams({
        plan: () => ({ mode: 'off' }),
        startNamed: () => { events.push('named') },
        startBridge: () => { events.push('start') },
        stopBridge: () => { events.push('dispose') },
      }),
    })
    await pair.start({ port: 41000 })
    expect(events).toEqual(['start'])
    const half = createRelayHalfSwitch({ announcer, pair: () => pair })
    // When the relay is switched off twice
    half.off()
    await flush()
    half.off()
    await flush()
    // Then the lease was released exactly once, after the connector came up and
    expect(events.filter(name => name === 'release')).toHaveLength(1)
    expect(events.indexOf('release')).toBeGreaterThan(events.indexOf('start'))
    expect(events.indexOf('dispose')).toBeGreaterThan(events.indexOf('release'))
    expect(calls.map(call => call.url)).toEqual([RELAY_REGISTER_URL, RELAY_UNREGISTER_URL])
    expect(announcer.registered).toBeUndefined()
  })

  it('operator: 卸载不释放租约，也不撤注册行', async () => {
    // Given the same running half
    const events: string[] = []
    const { announcer, calls } = announcerOver('ok')
    announcer.sync({ relay: true, mode: 'quick', url: TUNNEL })
    await flush()
    const pair = new RelayConnectorPair(IDENTITY, {
      claim: async () => ({ ok: true, claim: BRIDGED_CLAIM }),
      release: async () => { events.push('release') },
      ...leaseConnectorSeams({
        plan: () => ({ mode: 'off' }),
        startNamed: () => undefined,
        startBridge: () => undefined,
      }),
    })
    await pair.start({ port: 41000 })
    const half = createRelayHalfSwitch({ announcer, pair: () => pair })
    // When the plugin unmounts
    half.dispose()
    await flush()
    // Then neither the lease nor the registry row is touched: both are the phone's
    expect(events).toEqual([])
    expect(calls.map(call => call.url)).toEqual([RELAY_REGISTER_URL])
  })
})
