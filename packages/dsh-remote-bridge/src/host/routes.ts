// Mint bootstrap tokens only behind the loopback socket and Host-header gate; each token is one-shot and short-lived.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { loopbackDenialOf } from '../core/loopback.ts'
import { isLanOrigin } from '../core/pair-address.ts'
import { PAIR_TOKEN_PATH, WS_PATH } from '../core/protocol.ts'
import { buildStandalonePairingUrl } from '../core/standalone.ts'
import type { PairingService } from '../core/pairing.ts'
import { discoverPairOrigin, type PairOriginFacts } from './pair-origin.ts'
import { directCandidates } from './route-catalog.ts'

export interface StandalonePairTokenFacts {
  readonly active: boolean
  readonly ready: boolean
  readonly publicOrigin?: string
  readonly routeId?: string
  readonly pin?: string
}

export interface PairTokenRouteDeps {
  readonly pairing: PairingService
  readonly log: (message: string) => void
  readonly realtime?: () => string | undefined
  readonly lan?: () => { address: string; port: number } | undefined
  readonly pairOrigin?: () => PairOriginFacts | undefined
  readonly onPairTokenIssued?: () => void
  readonly standalone?: () => StandalonePairTokenFacts | undefined
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  })
  res.end(text)
}

const DIAL_SCHEME: Readonly<Record<string, string>> = { 'https://': 'wss://', 'http://': 'ws://' }

export function pairingDialUrlOf(origin: string, token: string, options: { readonly fragmentToken?: boolean } = {}): string {
  const base = origin.replace(/\/+$/, '')
  let dial = base
  for (const [scheme, socket] of Object.entries(DIAL_SCHEME)) {
    if (base.startsWith(scheme)) {
      dial = socket + base.slice(scheme.length)
      break
    }
  }
  return options.fragmentToken === true
    ? dial + WS_PATH + '#token=' + token
    : dial + WS_PATH + '?token=' + token
}

export function makePairTokenHandler(deps: PairTokenRouteDeps): WebRoute['handler'] {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const denial = loopbackDenialOf(req)
    if (denial !== undefined) {
      writeJson(res, 403, { ok: false, error: 'forbidden', reason: denial })
      return
    }
    if ((req.method ?? 'GET') !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    const standalone = deps.standalone?.()
    if (standalone !== undefined && standalone.active) {
      if (!standalone.ready || standalone.publicOrigin === undefined || standalone.routeId === undefined) {
        deps.log('standalone pairing withheld until connector is attached and lease is valid')
        writeJson(res, 200, {
          ok: true,
          token: '',
          expiresAt: 0,
          relayProvider: 'standalone-v1',
          ...(standalone.publicOrigin === undefined ? {} : { standaloneOrigin: standalone.publicOrigin }),
          standaloneReady: false,
        })
        return
      }
      deps.onPairTokenIssued?.()
      const ticket = deps.pairing.issueToken()
      const lan = directCandidates(deps.lan?.(), '')[0]
      const standaloneUrl = buildStandalonePairingUrl({
        publicOrigin: standalone.publicOrigin,
        token: ticket.value,
        routeId: standalone.routeId,
        ...(standalone.pin === undefined ? {} : { pin: standalone.pin }),
        ...(lan === undefined ? {} : { lan: lan.origin }),
      })
      if (standaloneUrl === undefined) {
        deps.log('standalone pairing withheld because the pairing payload failed validation')
        writeJson(res, 200, {
          ok: true,
          token: '',
          expiresAt: 0,
          relayProvider: 'standalone-v1',
          standaloneOrigin: standalone.publicOrigin,
          standaloneReady: false,
        })
        return
      }
      deps.log('standalone pairing code issued for phone: standalone')
      writeJson(res, 200, {
        token: ticket.value,
        expiresAt: ticket.expiresAt,
        origin: standalone.publicOrigin,
        originSource: 'realtime',
        pairingUrl: standaloneUrl,
        relayProvider: 'standalone-v1',
        standaloneOrigin: standalone.publicOrigin,
        standaloneReady: true,
      })
      return
    }
    deps.onPairTokenIssued?.()
    const ticket = deps.pairing.issueToken()
    const host = req.headers.host ?? '127.0.0.1'
    const url = `ws://${host}${WS_PATH}?token=${ticket.value}`
    const discovered = (deps.pairOrigin ?? (() => discoverPairOrigin({
      ...(deps.realtime === undefined ? {} : { realtime: deps.realtime }),
      ...(deps.lan === undefined ? {} : { lan: deps.lan }),
    })))()
    const onLan = discovered !== undefined && isLanOrigin(discovered.origin, discovered.source)
    // Loopback and LAN links keep ?token= for share-sheet clients without an Authorization header; public origins use the fragment so no intermediary receives it.
    // Only a live, private listener may accompany a public origin. The hint never goes on the HTTP request line.
    const primary = discovered === undefined
      ? undefined
      : pairingDialUrlOf(discovered.origin, ticket.value, { fragmentToken: !onLan })
    const lan = !onLan && primary?.startsWith('wss://') ? directCandidates(deps.lan?.(), '')[0] : undefined
    const pairingUrl = primary !== undefined && lan !== undefined
      ? primary + '&lan=' + encodeURIComponent(lan.origin)
      : primary
    // Never log a public hostname or LAN literal beside the one-shot token.






    const phone = discovered === undefined ? '' : ` (phone: ${onLan ? 'lan' : 'public'})`
    deps.log(`pair a device with ${url}${phone}`)
    writeJson(res, 200, {
      token: ticket.value,
      expiresAt: ticket.expiresAt,
      url,
      ...(discovered === undefined ? {} : { origin: discovered.origin, originSource: discovered.source }),
      ...(pairingUrl === undefined ? {} : { pairingUrl }),
    })
  }
}


export function makePairTokenRoute(deps: PairTokenRouteDeps): WebRoute {
  // This route enforces its own loopback and Host fence without a browser session cookie.

  return {
    kind: 'exact',
    path: PAIR_TOKEN_PATH,
    auth: 'anonymous',
    handler: makePairTokenHandler(deps),
  }
}
