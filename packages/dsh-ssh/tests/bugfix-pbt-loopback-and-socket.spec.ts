import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { projectsStreamSocketUrl, terminalSocketUrl } from '../src/client/api.ts'
import { connectionAdmits, type HostConnectionService } from '../src/connection-trust.ts'
import { isForwardedLoopbackRequest, isLoopbackRequest, isProxiedRequest } from '../src/loopback.ts'
import { SSH_API } from '../src/protocol.ts'

const FORWARD_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'forwarded', 'x-real-ip', 'true-client-ip'] as const
const MALFORMED_HOSTS = ['', 'bad host', 'user@host:22', 'host/path', 'host?x=1', 'host#frag'] as const

function requestOf(remoteAddress: string, headers: Record<string, string | undefined>): IncomingMessage {
  return { socket: { remoteAddress }, headers } as unknown as IncomingMessage
}

function loopbackAddress(rng: Prng): string {
  const kind = rng.int(0, 2)
  if (kind === 0) return `127.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`
  if (kind === 1) return '::1'
  return `::ffff:127.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`
}

function otherAddress(rng: Prng): string {
  const first = rng.pick([10, 100, 192, 198, 203])
  return `${first}.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`
}

function loopbackHostHeader(rng: Prng): string {
  const host = rng.pick([
    'localhost',
    '127.0.0.1',
    `127.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(0, 255)}`,
    '[::1]',
  ])
  return `${host}:${rng.int(1, 65535)}`
}

function otherHostHeader(rng: Prng): string {
  return `${rng.pick(['example.com', '10.0.0.5', '192.168.1.9'])}:${rng.int(1, 65535)}`
}

describe('ssh loopback fence and host connection admission properties', () => {
  it('operator behind any forwarding header is refused the loopback route even on a loopback socket', () => {
    // Given every forwarding header with arbitrary values over a loopback socket and Host
    const gen = {
      generate(rng: Prng) {
        return {
          header: rng.pick(FORWARD_HEADERS),
          value: rng.pick(['', '127.0.0.1', '203.0.113.9, 127.0.0.1', 'untrusted-proxy']),
        }
      },
    }
    // When asking whether the request is loopback and whether it is forwarded loopback
    const report = forAll(gen, ({ header, value }) => {
      const headers: Record<string, string> = { host: '127.0.0.1:8099' }
      headers[header] = value
      const request = requestOf('127.0.0.1', headers)
      // Then it is classified as proxied, never as a trusted loopback request
      expect(isProxiedRequest(request)).toBe(true)
      expect(isLoopbackRequest(request)).toBe(false)
      expect(isForwardedLoopbackRequest(request)).toBe(true)
    }, { seed: 0x5b201, runs: 120 })
    expect(report.passed).toBe(120)
  })

  it('operator with arbitrary socket, Host, proxy, origin and cross-site markers gets the exact loopback verdict', () => {
    // Given arbitrary combinations of socket address, Host header, forwarding marker and browser markers
    const gen = {
      generate(rng: Prng) {
        const socketKind = rng.pick(['loopback', 'other'] as const)
        const hostKind = rng.pick(['loopback', 'other', 'malformed'] as const)
        const proxied = rng.bool()
        const crossSite = rng.bool()
        const originMode = rng.pick([0, 1, 2, 3] as const)
        const hostHeader = hostKind === 'loopback'
          ? loopbackHostHeader(rng)
          : hostKind === 'other'
            ? otherHostHeader(rng)
            : rng.pick(MALFORMED_HOSTS)
        const headers: Record<string, string> = {
          host: hostHeader,
          'sec-fetch-site': crossSite ? 'cross-site' : 'same-origin',
        }
        if (proxied) headers[rng.pick(FORWARD_HEADERS)] = '203.0.113.9'
        if (originMode === 1) headers.origin = `http://${hostHeader}`
        else if (originMode === 2) headers.origin = 'http://evil.example'
        else if (originMode === 3) headers.origin = 'not a url'
        return {
          address: socketKind === 'loopback' ? loopbackAddress(rng) : otherAddress(rng),
          headers,
          socketLoopback: socketKind === 'loopback',
          hostLoopback: hostKind === 'loopback',
          proxied,
          crossSite,
          originOk: originMode === 0 || originMode === 1,
        }
      },
    }
    // When evaluating the loopback fence against the model
    const report = forAll(gen, ({ address, headers, socketLoopback, hostLoopback, proxied, crossSite, originOk }) => {
      const request = requestOf(address, headers)
      const expectedLoopback = socketLoopback && !proxied && hostLoopback && !crossSite && originOk
      const expectedForwarded = proxied && socketLoopback && hostLoopback
      // Then only a direct loopback request with a loopback Host, no proxy, no cross-site marker and same-origin passes
      expect(isProxiedRequest(request)).toBe(proxied)
      expect(isLoopbackRequest(request)).toBe(expectedLoopback)
      expect(isForwardedLoopbackRequest(request)).toBe(expectedForwarded)
    }, { seed: 0x5b202, runs: 500 })
    expect(report.passed).toBe(500)
  })
})

describe('ssh host connection admission properties', () => {
  it('operator whose connection service is missing, throwing, rejecting or peerless is denied admission', () => {
    // Given arbitrary connection service states and admission shapes
    const gen = {
      generate(rng: Prng) {
        const mode = rng.pick(['undefined', 'missing-admit', 'throws', 'returns'] as const)
        return {
          mode,
          hasPeerProp: rng.bool(),
          peerUndefined: rng.bool(),
          hasRejectionProp: rng.bool(),
          rejectionUndefined: rng.bool(),
        }
      },
    }
    const request = requestOf('127.0.0.1', { host: '127.0.0.1:8099' })
    // When asking the host connection service to admit the request
    const report = forAll(gen, ({ mode, hasPeerProp, peerUndefined, hasRejectionProp, rejectionUndefined }) => {
      let connection: HostConnectionService | undefined
      let expected = false
      if (mode === 'missing-admit') {
        connection = {}
      } else if (mode === 'throws') {
        connection = { admit: () => { throw new Error('admission unavailable') } }
      } else if (mode === 'returns') {
        const admission: Record<string, unknown> = {}
        if (hasPeerProp) admission.peer = peerUndefined ? undefined : { id: 'peer-1' }
        if (hasRejectionProp) admission.rejection = rejectionUndefined ? undefined : { reason: 'denied' }
        connection = { admit: () => admission }
        expected = hasPeerProp && !peerUndefined && !(hasRejectionProp && !rejectionUndefined)
      }
      // Then admission fails closed unless a concrete peer with no rejection is returned
      expect(connectionAdmits(connection, request)).toBe(expected)
    }, { seed: 0x5b203, runs: 300 })
    expect(report.passed).toBe(300)
  })
})

describe('ssh socket URL origin boundary properties', () => {
  const WEB_PROTOCOLS = new Set(['http:', 'https:', 'blob:', 'data:', 'about:', 'filesystem:'])
  const BASES = [
    undefined,
    '',
    'not a url',
    'ftp://shell.local',
    'ws://shell.local',
    'http://user:pass@shell.local',
    'https://shell.local:8443',
    'http://shell.local/app?x=1',
  ] as const

  function expectedSocket(kind: 'terminal' | 'projects', location: { protocol: string; host: string }, search: string, base: string | undefined): string | undefined {
    const path = kind === 'terminal' ? SSH_API.terminal : SSH_API.projectsStream
    if (WEB_PROTOCOLS.has(location.protocol)) {
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
      return `${scheme}://${location.host}${path}${kind === 'terminal' ? search : ''}`
    }
    if (base === undefined || base === '') return undefined
    let url: URL
    try {
      url = new URL(base)
    } catch {
      return undefined
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.username !== '' || url.password !== '') return undefined
    if (url.host === '') return undefined
    const scheme = url.protocol === 'https:' ? 'wss' : 'ws'
    return `${scheme}://${url.host}${path}${kind === 'terminal' ? search : ''}`
  }

  it('operator opening a terminal or projects stream resolves same-origin on web pages and only a valid shell Host on app pages', () => {
    // Given arbitrary web or application page locations, search strings and published stream bases
    const gen = {
      generate(rng: Prng) {
        const web = rng.bool()
        const location = web
          ? { protocol: rng.pick(['http:', 'https:']), host: rng.pick(['example.com:8099', '127.0.0.1:3000', 'localhost:80']) }
          : { protocol: rng.pick(['dsh-app:', 'file:']), host: rng.pick(['app', '']) }
        const search = rng.pick(['', '?session=abc', '?session=abc&cols=80&rows=24'])
        return { location, search, base: rng.pick(BASES) }
      },
    }
    // When building both socket URLs
    const report = forAll(gen, ({ location, search, base }) => {
      const terminal = terminalSocketUrl(location, search, base)
      const projects = projectsStreamSocketUrl(location, base)
      const expectedTerminal = expectedSocket('terminal', location, search, base)
      const expectedProjects = expectedSocket('projects', location, '', base)
      // Then neither may carry credentials or switch to a non-http base
      expect(terminal).toBe(expectedTerminal)
      expect(projects).toBe(expectedProjects)
      if (terminal !== undefined) {
        const parsed = new URL(terminal)
        expect(['ws:', 'wss:']).toContain(parsed.protocol)
        expect(parsed.username).toBe('')
        expect(parsed.password).toBe('')
        expect(parsed.pathname).toBe(SSH_API.terminal)
      }
    }, { seed: 0x5b204, runs: 400 })
    expect(report.passed).toBe(400)
  })
})