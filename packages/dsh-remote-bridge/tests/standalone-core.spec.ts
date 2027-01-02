import { describe, expect, it } from 'vitest'
import type { IncomingMessage } from 'node:http'
import {
  STANDALONE_CLAIM_PATH, STANDALONE_CONNECTOR_PATH, STANDALONE_HEALTH_PATH, STANDALONE_PROVIDER, STANDALONE_RELEASE_PATH,
  buildStandalonePairingUrl, canonicalStandaloneOrigin, expectedStandaloneConnectorEndpoint,
  isCanonicalStandaloneOrigin, isStandaloneIpOrigin, parseStandaloneInvite, parseStandalonePairingUrl,
  standaloneAuthorityOf, verifyStandaloneClaimResponse, verifyStandaloneHealthResponse,
} from '../src/core/standalone.ts'
import { sameOriginLoopbackDenialOf } from '../src/core/loopback.ts'

const NOW_SEC = 1_900_000_000
const INSTANCE_ID = '0123456789abcdef0123456789abcdef'
const INVITE = 'I'.repeat(43)
const ROUTE_ID = 'R'.repeat(22)
const PIN = 'P'.repeat(43)

function makeInvite(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    relay: STANDALONE_PROVIDER,
    publicOrigin: 'wss://relay.example.org:8848',
    instanceId: INSTANCE_ID,
    invite: INVITE,
    expiresAt: NOW_SEC + 600,
    ...overrides,
  }
}

function fakeReq(init: { remoteAddress?: string; host?: string; headers?: Record<string, string | string[] | undefined>; method?: string }): IncomingMessage {
  return {
    method: init.method ?? 'GET',
    socket: { remoteAddress: init.remoteAddress ?? '127.0.0.1' },
    headers: { host: init.host ?? '127.0.0.1:3080', ...init.headers },
  } as unknown as IncomingMessage
}

function validClaimBody(origin = 'wss://relay.example.org:8848'): Record<string, unknown> {
  const authority = new URL(origin).host
  return {
    mode: 'bridge',
    instanceId: INSTANCE_ID,
    publicOrigin: origin,
    routeId: ROUTE_ID,
    expiresAt: NOW_SEC + 86_400,
    bridge: { endpoint: 'wss://' + authority + '/__relay/connector', instance: 'abcdefghijklmnop', credential: 'lease-secret' },
  }
}

describe('standalone public origin and invite contracts', () => {
  it('user normalizes valid origins and recognizes only byte-exact canonical forms', () => {
    // Given canonical and non-canonical spellings of valid standalone origins
    const cases: Array<[string, string, boolean]> = [
      ['wss://relay.example.org:8848', 'wss://relay.example.org:8848', true],
      ['wss://relay.example.org', 'wss://relay.example.org', true],
      ['wss://relay.example.org:443', 'wss://relay.example.org', false],
      ['wss://Relay.Example.org:8848', 'wss://relay.example.org:8848', false],
      ['wss://203.0.113.10:8848', 'wss://203.0.113.10:8848', true],
      ['wss://[2001:db8::1]:8443', 'wss://[2001:db8::1]:8443', true],
      ['wss://[2001:0DB8::1]:443', 'wss://[2001:db8::1]', false],
      ['wss://xn--bcher-kva.example.org', 'wss://xn--bcher-kva.example.org', true],
    ]
    // When canonicalizing and testing strict canonical membership
    const canonicals = cases.map(([input]) => canonicalStandaloneOrigin(input))
    const strict = cases.map(([input]) => isCanonicalStandaloneOrigin(input))
    // Then canonical targets and strict flags match the frozen origin rules
    expect(canonicals).toEqual(cases.map(([, expected]) => expected))
    expect(strict).toEqual(cases.map(([, , flag]) => flag))
    expect(isStandaloneIpOrigin('wss://203.0.113.10:8848')).toBe(true)
    expect(isStandaloneIpOrigin('wss://[2001:db8::1]')).toBe(true)
    expect(isStandaloneIpOrigin('wss://relay.example.org')).toBe(false)
    expect(isStandaloneIpOrigin('not a url')).toBe(false)
    expect(standaloneAuthorityOf('wss://[2001:db8::1]:8443')).toBe('[2001:db8::1]:8443')
    expect(expectedStandaloneConnectorEndpoint('wss://relay.example.org:8848')).toBe('wss://relay.example.org:8848' + STANDALONE_CONNECTOR_PATH)
    expect([STANDALONE_HEALTH_PATH, STANDALONE_CLAIM_PATH, STANDALONE_RELEASE_PATH]).toEqual(['/healthz', '/v1/relay/claim', '/v1/relay/release'])
  })

  it('user rejects loopback unspecified mapped zone wildcard official and malformed origins exhaustively', () => {
    // Given forbidden origin shapes from protocol section 46.1 plus non-canonical tricks
    const forbidden = [
      'ws://relay.example.org:8848',
      'https://relay.example.org',
      'wss://127.0.0.1:8848',
      'wss://127.0.0.1',
      'wss://127.1:8848',
      'wss://[::1]:8848',
      'wss://0.0.0.0:8848',
      'wss://[::]:8848',
      'wss://[::ffff:203.0.113.1]:8848',
      'wss://[fe80::1]:8848',
      'wss://[fe80::1%25eth0]:8848',
      'wss://[ff02::1]:8848',
      'wss://224.0.0.1:8848',
      'wss://*.example.org',
      'wss://relay.*.example.org',
      'wss://dsh-market.com',
      'wss://a.dsh-market.com',
      'wss://relay.chatwithai.icu',
      'wss://x.relay.chatwithai.icu',
      'wss://localhost:8848',
      'wss://x.localhost',
      'wss://printer.local',
      'wss://relay',
      'wss://relay.example.org.',
      'wss://host.123',
      'wss://user@relay.example.org',
      'wss://user:pw@relay.example.org',
      'wss://relay.example.org/ios/v1',
      'wss://relay.example.org/',
      'wss://relay.example.org?x=1',
      'wss://relay.example.org#frag',
      'wss://relay.example.org:0',
      'wss://relay.example.org:65536',
      'wss://relay.example.org:0443',
      'wss://relay.example.org:',
      'wss://relay.example.org:abc',
      'wss://relay.example.org:8848:9000',
      'wss://[2001:db8::1]extra:8848',
      'wss://[2001:db8::1',
      'wss://::1:8848',
      'wss://bücher.example.org',
      ' wss://relay.example.org',
      'wss://relay.example.org ',
      'wss://relay\\.example.org',
      'wss://' + 'a'.repeat(60) + '.' + 'b'.repeat(60) + '.' + 'c'.repeat(60) + '.' + 'd'.repeat(60) + '.' + 'e'.repeat(60) + '.org',
      'not a url',
      '',
    ]
    // When canonicalizing every forbidden candidate and non-string values
    const results = forbidden.map(value => canonicalStandaloneOrigin(value))
    // Then none yields a standalone origin and strict checks all refuse
    expect(results.every(value => value === undefined)).toBe(true)
    expect(forbidden.every(value => !isCanonicalStandaloneOrigin(value))).toBe(true)
    expect(canonicalStandaloneOrigin(undefined)).toBeUndefined()
    expect(canonicalStandaloneOrigin(123)).toBeUndefined()
    expect(canonicalStandaloneOrigin(null)).toBeUndefined()
    const overByteCap = 'wss://' + 'a'.repeat(295) + '.org'
    expect(overByteCap.length > 300).toBe(true)
    expect(canonicalStandaloneOrigin(overByteCap)).toBeUndefined()
  })

  it('user validates one-line invite JSON fields size expiry and IP-only pin binding', () => {
    // Given a valid invite line plus targeted mutations
    const base = makeInvite()
    const good = parseStandaloneInvite(JSON.stringify(base), NOW_SEC)
    const withPinIp = parseStandaloneInvite(JSON.stringify(makeInvite({ publicOrigin: 'wss://203.0.113.10:8848', pin: PIN })), NOW_SEC)
    const dnsWithPin = parseStandaloneInvite(JSON.stringify(makeInvite({ pin: PIN })), NOW_SEC)
    // When parsing valid and mutated invite payloads
    const wrongOrigin = parseStandaloneInvite(JSON.stringify(makeInvite({ publicOrigin: 'wss://relay.example.org:443' })), NOW_SEC)
    const expired = parseStandaloneInvite(JSON.stringify(makeInvite({ expiresAt: NOW_SEC })), NOW_SEC)
    const badInstance = parseStandaloneInvite(JSON.stringify(makeInvite({ instanceId: INSTANCE_ID.toUpperCase() })), NOW_SEC)
    const badInvite = parseStandaloneInvite(JSON.stringify(makeInvite({ invite: 'short' })), NOW_SEC)
    const extraField = parseStandaloneInvite(JSON.stringify({ ...base, grant: '' }), NOW_SEC)
    const newlineInside = parseStandaloneInvite(JSON.stringify(base) + '\n{}', NOW_SEC)
    const oversized = parseStandaloneInvite('{"relay":"standalone-v1","pad":"' + 'a'.repeat(2048) + '"}', NOW_SEC)
    const floatExpiry = parseStandaloneInvite(JSON.stringify(makeInvite({ expiresAt: NOW_SEC + 0.5 })), NOW_SEC)
    const badPinFormat = parseStandaloneInvite(JSON.stringify(makeInvite({ publicOrigin: 'wss://203.0.113.10', pin: 'short' })), NOW_SEC)
    const unknownRelay = parseStandaloneInvite(JSON.stringify(makeInvite({ relay: 'standalone-v2' })), NOW_SEC)
    // Then valid inputs pass without secrets echoed and invalid shapes return precise refusal codes
    expect(good.ok).toBe(true)
    expect(withPinIp.ok).toBe(true)
    expect(good.ok && good.invite.pin === undefined).toBe(true)
    expect(dnsWithPin).toEqual({ ok: false, code: 'pin-origin' })
    expect(wrongOrigin).toEqual({ ok: false, code: 'invalid-origin' })
    expect(expired).toEqual({ ok: false, code: 'invite-expired' })
    expect(badInstance).toEqual({ ok: false, code: 'invalid-invite' })
    expect(badInvite).toEqual({ ok: false, code: 'invalid-invite' })
    expect(extraField).toEqual({ ok: false, code: 'invalid-invite' })
    expect(newlineInside).toEqual({ ok: false, code: 'invalid-invite' })
    expect(oversized).toEqual({ ok: false, code: 'invalid-invite' })
    expect(floatExpiry).toEqual({ ok: false, code: 'invalid-invite' })
    expect(badPinFormat).toEqual({ ok: false, code: 'invalid-invite' })
    expect(unknownRelay).toEqual({ ok: false, code: 'invalid-invite' })
    expect(parseStandaloneInvite('not json', NOW_SEC).ok).toBe(false)
    expect(parseStandaloneInvite('', NOW_SEC).ok).toBe(false)
    expect(parseStandaloneInvite(null, NOW_SEC).ok).toBe(false)
    expect(parseStandaloneInvite([1], NOW_SEC).ok).toBe(false)
    expect(parseStandaloneInvite(JSON.stringify(base), NOW_SEC).ok).toBe(true)
    expect(parseStandaloneInvite(base, NOW_SEC).ok).toBe(true)
  })

  it('user verifies health and claim responses strictly against instance origin route bridge and expiry', () => {
    // Given matching health and claim responses
    const expected = { instanceId: INSTANCE_ID, publicOrigin: 'wss://relay.example.org:8848', id: 'abcdefghijklmnop', routeId: ROUTE_ID, nowSec: NOW_SEC }
    const healthExpected = { instanceId: INSTANCE_ID, publicOrigin: 'wss://relay.example.org:8848' }
    // When checking valid bodies and each tampered field
    const goodClaim = verifyStandaloneClaimResponse(validClaimBody(), expected)
    const mutations: Array<[Record<string, unknown>, string]> = [
      [{ ...validClaimBody(), instanceId: 'f'.repeat(32) }, 'identity-mismatch'],
      [{ ...validClaimBody(), publicOrigin: 'wss://other.example.org:8848' }, 'origin-mismatch'],
      [{ ...validClaimBody(), routeId: 'short' }, 'invalid-response'],
      [{ ...validClaimBody(), routeId: 'Z'.repeat(22) }, 'route-mismatch'],
      [{ ...validClaimBody(), expiresAt: NOW_SEC }, 'expiry-invalid'],
      [{ ...validClaimBody(), expiresAt: NOW_SEC + 26 * 3600 }, 'expiry-invalid'],
      [{ ...validClaimBody(), expiresAt: NOW_SEC + 10.5 }, 'expiry-invalid'],
      [{ ...validClaimBody(), mode: 'named' }, 'invalid-response'],
      [{ ...validClaimBody(), bridge: { endpoint: 'wss://evil.example.org/__relay/connector', instance: 'abcdefghijklmnop', credential: 'lease-secret' } }, 'origin-mismatch'],
      [{ ...validClaimBody(), bridge: { endpoint: 'wss://relay.example.org:8848/__relay/connector?x=1', instance: 'abcdefghijklmnop', credential: 'lease-secret' } }, 'origin-mismatch'],
      [{ ...validClaimBody(), bridge: { endpoint: 'ws://relay.example.org:8848/__relay/connector', instance: 'abcdefghijklmnop', credential: 'lease-secret' } }, 'origin-mismatch'],
      [{ ...validClaimBody(), bridge: { endpoint: 'wss://relay.example.org:8848/__relay/connector', instance: 'other-instance', credential: 'lease-secret' } }, 'origin-mismatch'],
      [{ ...validClaimBody(), bridge: { endpoint: 'wss://relay.example.org:8848/__relay/connector', instance: 'abcdefghijklmnop', credential: 'bearer' } }, 'origin-mismatch'],
      [{ ...validClaimBody(), bridge: null }, 'invalid-response'],
    ]
    const outcomes = mutations.map(([body]) => verifyStandaloneClaimResponse(body, expected))
    // Then all valid checks pass and every mutation is refused with its specific code
    expect(verifyStandaloneHealthResponse({ ok: true, relay: 'standalone-v1', instanceId: INSTANCE_ID, publicOrigin: 'wss://relay.example.org:8848' }, healthExpected)).toBe(true)
    expect(verifyStandaloneHealthResponse({ ok: true, relay: 'standalone-v1', instanceId: 'f'.repeat(32), publicOrigin: 'wss://relay.example.org:8848' }, healthExpected)).toBe(false)
    expect(verifyStandaloneHealthResponse({ ok: false, relay: 'standalone-v1', instanceId: INSTANCE_ID, publicOrigin: 'wss://relay.example.org:8848' }, healthExpected)).toBe(false)
    expect(verifyStandaloneHealthResponse('x', healthExpected)).toBe(false)
    expect(verifyStandaloneHealthResponse(null, healthExpected)).toBe(false)
    expect(goodClaim.ok).toBe(true)
    expect(goodClaim.ok && goodClaim.claim.bridge.endpoint).toBe('wss://relay.example.org:8848/__relay/connector')
    expect(outcomes.map(outcome => outcome.ok ? 'ok' : outcome.code)).toEqual(mutations.map(([, code]) => code))
    expect(verifyStandaloneClaimResponse(null, expected).ok).toBe(false)
  })

  it('user round-trips standalone pairing fragment and refuses duplicate orphan query or version drift', () => {
    // Given DNS and pinned IP QR builder inputs
    const dnsUrl = buildStandalonePairingUrl({ publicOrigin: 'wss://relay.example.org:8848', token: 'tok_123-abc', routeId: ROUTE_ID })
    const lan = 'ws://192.168.1.20:38080'
    const ipUrl = buildStandalonePairingUrl({ publicOrigin: 'wss://203.0.113.10:8848', token: 'tok_123-abc', routeId: ROUTE_ID, pin: PIN, lan })
    // When parsing generated URLs and tampered URL shapes
    const tampered = [
      dnsUrl!.replace('&route=', '&relay=standalone-v1&route='),
      dnsUrl!.replace('&route=', '&token=other&route='),
      dnsUrl!.replace('#token=', '?token=evil#token='),
      dnsUrl!.replace('#', '#foo=bar&'),
      dnsUrl!.replace('relay=standalone-v1', 'relay=standalone-v2'),
      dnsUrl!.replace('&route=' + ROUTE_ID, ''),
      dnsUrl!.replace('relay=standalone-v1&', ''),
      'wss://relay.example.org:8848/ios/v1#pin=' + PIN,
      ipUrl! + '&pin=' + PIN,
      'wss://relay.example.org:8848/ios/v1#token=a&relay=standalone-v1&route=' + ROUTE_ID + '&pin=' + PIN,
      dnsUrl! + '#x=1',
      'wss://relay.example.org:8848/ios/v1#token=a=b&relay=standalone-v1&route=' + ROUTE_ID,
      'wss://relay.example.org:8848/ios/v1#token=&relay=standalone-v1&route=' + ROUTE_ID,
      'wss://relay.example.org:8848/ios/v1?x=1#token=a&relay=standalone-v1&route=' + ROUTE_ID,
      'wss://relay.example.org:8848/ios/v1#token=a&relay=standalone-v1&route=' + ROUTE_ID + '&lan=ws%3A%2F%2F192.168.1.20%3A80%2Fpath',
      'wss://relay.example.org:8848/ios/v1#token=a&relay=standalone-v1&route=' + ROUTE_ID + '&lan=ws%3A%2F%2F%2F',
    ]
    // Then clean QR strings round-trip exactly and every malformed URL is rejected
    expect(dnsUrl).toBe('wss://relay.example.org:8848/ios/v1#token=tok_123-abc&relay=standalone-v1&route=' + ROUTE_ID)
    expect(dnsUrl!.startsWith('wss://relay.example.org:8848/ios/v1#token=')).toBe(true)
    expect(parseStandalonePairingUrl(dnsUrl!)).toEqual({ publicOrigin: 'wss://relay.example.org:8848', token: 'tok_123-abc', routeId: ROUTE_ID })
    expect(parseStandalonePairingUrl(ipUrl!)).toEqual({ publicOrigin: 'wss://203.0.113.10:8848', token: 'tok_123-abc', routeId: ROUTE_ID, pin: PIN, lan })
    expect(tampered.every(url => parseStandalonePairingUrl(url) === undefined)).toBe(true)
    expect(buildStandalonePairingUrl({ publicOrigin: 'wss://relay.example.org:8848', token: 'bad&token', routeId: ROUTE_ID })).toBeUndefined()
    expect(buildStandalonePairingUrl({ publicOrigin: 'wss://relay.example.org:8848', token: 'a'.repeat(1025), routeId: ROUTE_ID })).toBeUndefined()
    expect(buildStandalonePairingUrl({ publicOrigin: 'wss://relay.example.org:8848', token: 'abc', routeId: 'short' })).toBeUndefined()
    expect(buildStandalonePairingUrl({ publicOrigin: 'wss://relay.example.org:8848', token: 'abc', routeId: ROUTE_ID, pin: PIN })).toBeUndefined()
    expect(buildStandalonePairingUrl({ publicOrigin: 'wss://127.0.0.1', token: 'abc', routeId: ROUTE_ID })).toBeUndefined()
    expect(buildStandalonePairingUrl({ publicOrigin: 'wss://relay.example.org:8848', token: 'abc', routeId: ROUTE_ID, lan: 'ws://192.168.1.1:80?x=1' })).toBeUndefined()
    expect(buildStandalonePairingUrl({ publicOrigin: 'wss://relay.example.org:8848', token: 'abc', routeId: ROUTE_ID, lan: 'not-a-url' })).toBeUndefined()
    expect(parseStandalonePairingUrl('ws://relay.example.org/ios/v1#token=a')).toBeUndefined()
    expect(parseStandalonePairingUrl('wss://relay.example.org/ios/v1#')).toBeUndefined()
    expect(parseStandalonePairingUrl('')).toBeUndefined()
  })

  it('operator enforces loopback socket host proxy header and same-origin browser markers together', () => {
    // Given local management requests varying one fence dimension at a time
    const base = { remoteAddress: '127.0.0.1', host: '127.0.0.1:3080' }
    const good = [
      fakeReq(base),
      fakeReq({ ...base, headers: { origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' } }),
      fakeReq({ ...base, headers: { 'sec-fetch-site': 'none' } }),
      fakeReq({ remoteAddress: '::1', host: 'localhost:3080', headers: { origin: 'https://localhost:3080' } }),
      fakeReq({ remoteAddress: '::ffff:127.0.0.1', host: '[::1]:3080' }),
    ]
    const bad = [
      fakeReq({ ...base, remoteAddress: '192.168.1.9' }),
      fakeReq({ ...base, host: 'evil.example.com:3080' }),
      fakeReq({ ...base, headers: { 'x-forwarded-for': '127.0.0.1' } }),
      fakeReq({ ...base, headers: { forwarded: 'for=127.0.0.1' } }),
      fakeReq({ ...base, headers: { 'cf-connecting-ip': '1.2.3.4' } }),
      fakeReq({ ...base, headers: { 'x-real-ip': '127.0.0.1' } }),
      fakeReq({ ...base, headers: { 'true-client-ip': '1.2.3.4' } }),
      fakeReq({ ...base, headers: { 'sec-fetch-site': 'cross-site' } }),
      fakeReq({ ...base, headers: { 'sec-fetch-site': 'same-site' } }),
      fakeReq({ ...base, headers: { 'sec-fetch-site': 'cross-site', origin: 'http://127.0.0.1:3080' } }),
      fakeReq({ ...base, headers: { origin: 'http://localhost:3080' } }),
      fakeReq({ ...base, headers: { origin: 'null' } }),
      fakeReq({ ...base, headers: { origin: '' } }),
      fakeReq({ ...base, headers: { origin: 'ftp://127.0.0.1:3080' } }),
      fakeReq({ ...base, headers: { origin: 'http://[broken' } }),
      fakeReq({ ...base, headers: { 'sec-fetch-site': 'same-origin', origin: 'http://other.localhost:3080' } }),
    ]
    // When evaluating the combined loopback same-origin denial helper
    const goodResults = good.map(req => sameOriginLoopbackDenialOf(req))
    const badResults = bad.map(req => sameOriginLoopbackDenialOf(req))
    // Then only genuine loopback same-origin requests pass
    expect(goodResults).toEqual([undefined, undefined, undefined, undefined, undefined])
    expect(badResults.every(value => typeof value === 'string')).toBe(true)
  })
})
