import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readdirSync, lstatSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makePairTokenHandler, makePairTokenRoute } from '../src/host/routes.ts'
import {
  STANDALONE_CANCEL_PATH, STANDALONE_CONFIRM_PATH, STANDALONE_STAGE_PATH, STANDALONE_STATUS_PATH, STANDALONE_UNBIND_PATH,
  makeStandaloneManagementRoutes, StandaloneRelayManager, } from '../src/host/standalone-relay.ts'
import type { StandaloneRelayManagerOptions } from '../src/host/standalone-relay.ts'
import { PairingService } from '../src/core/pairing.ts'
import { PAIR_TOKEN_PATH } from '../src/core/protocol.ts'
import { parseStandalonePairingUrl } from '../src/core/standalone.ts'
import { readPairToken } from '../src/client/pair-token.ts'

class CountingPairing extends PairingService {
  issued = 0
  override issueToken() { this.issued += 1; return super.issueToken() }
}

interface RawReply { status: number; headers: http.IncomingHttpHeaders; text: string }

function rawHttp(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string; chunked?: boolean }): Promise<RawReply> {
  return new Promise(resolve => {
    const req = http.request({
      host: '127.0.0.1', port, path: opts.path, method: opts.method ?? 'GET',
      headers: opts.headers ?? {},
      ...(opts.chunked ? { setHost: true } : {}),
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => { chunks.push(Buffer.from(c)) })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', () => resolve({ status: 0, headers: {}, text: '' }))
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

function removeLeafTree(target: string): void {
  const st = lstatSync(target, { throwIfNoEntry: false })
  if (st === undefined) return
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const entry of readdirSync(target)) removeLeafTree(join(target, entry))
    rmdirSync(target)
    return
  }
  unlinkSync(target)
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

const ORIGIN = 'wss://relay.example.org:8848'
const IP_ORIGIN = 'wss://203.0.113.10:8848'
const INSTANCE = '0123456789abcdef0123456789abcdef'
const INVITE_SECRET = 'V'.repeat(43)

interface ManagerHarness {
  readonly manager: StandaloneRelayManager
  readonly home: string
  readonly secret: () => string | undefined
  readonly leases: Map<string, { id: string; secret: string }>
}

function makeManager(extra: Partial<StandaloneRelayManagerOptions> = {}): ManagerHarness {
  const home = mkdtempSync(join(tmpdir(), 'whale-standalone-routes-'))
  const leases = new Map<string, { id: string; secret: string }>()
  let latestSecret: string | undefined
  const requestJson: NonNullable<StandaloneRelayManagerOptions['requestJson']> = async (req) => {
    if (req.path === '/healthz') return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: INSTANCE, publicOrigin: req.publicOrigin } }
    if (req.path === '/v1/relay/claim') {
      const body = JSON.parse(String(req.body)) as { id: string; secret: string }
      latestSecret = body.secret
      leases.set(body.id, { id: body.id, secret: body.secret })
      return {
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: INSTANCE, publicOrigin: req.publicOrigin, routeId: 'R'.repeat(22),
          expiresAt: Math.floor(Date.now() / 1000) + 86_400,
          bridge: { endpoint: req.publicOrigin + '/__relay/connector', instance: body.id, credential: 'lease-secret' },
        },
      }
    }
    if (req.path === '/v1/relay/release') {
      const body = JSON.parse(String(req.body)) as { id: string }
      leases.delete(body.id)
      return { ok: true, status: 200, body: { ok: true } }
    }
    return { ok: false, status: 404, error: 'unknown-route' }
  }
  const manager = new StandaloneRelayManager({
    profile: 'default', home, requestJson, gatePort: () => 43999,
    connectorFactory: (o) => ({
      state: { state: 'idle' },
      start() { (this as { state: unknown }).state = { state: 'connected', instance: o.id }; o.onState?.({ state: 'connected', instance: o.id }) },
      stop() {},
    }),
    ...extra,
  })
  cleanups.push(async () => { manager.dispose(); removeLeafTree(home) })
  return { manager, home, secret: () => latestSecret, leases }
}

async function startRouteServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<number> {
  const sockets = new Set<import('node:net').Socket>()
  const server = http.createServer(handler)
  server.on('connection', s => { sockets.add(s); s.on('close', () => { sockets.delete(s) }) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanups.push(async () => {
    for (const s of sockets) s.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  return (server.address() as AddressInfo).port
}

type RouteItem = ReturnType<typeof makePairTokenRoute>
function mountRoutes(routes: readonly RouteItem[]) {
  return startRouteServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]
    const route = routes.find(r => r.path === path)
    if (route === undefined) { res.writeHead(404); res.end(); return }
    route.handler(req, res)
  })
}

describe('standalone local management HTTP routes', () => {
  it('operator marks all five routes anonymous exact and fences them with loopback same-origin checks', async () => {
    // Given five registered routes and an active HTTP listener
    const h = makeManager()
    const routes = makeStandaloneManagementRoutes(h.manager)
    const port = await mountRoutes(routes)
    // When inspecting route metadata and sending requests with hostile Origin, Sec-Fetch-Site, Host and forwarding headers
    expect(routes.map(r => r.path)).toEqual([STANDALONE_STATUS_PATH, STANDALONE_STAGE_PATH, STANDALONE_CONFIRM_PATH, STANDALONE_CANCEL_PATH, STANDALONE_UNBIND_PATH])
    expect(routes.every(r => r.auth === 'anonymous' && r.kind === 'exact')).toBe(true)
    const badOrigin = await rawHttp(port, { path: STANDALONE_STATUS_PATH, headers: { origin: 'https://evil.example.com' } })
    const nullOrigin = await rawHttp(port, { path: STANDALONE_STATUS_PATH, headers: { origin: 'null' } })
    const crossSite = await rawHttp(port, { path: STANDALONE_STATUS_PATH, headers: { 'sec-fetch-site': 'cross-site' } })
    const sameSite = await rawHttp(port, { path: STANDALONE_STATUS_PATH, headers: { 'sec-fetch-site': 'same-site' } })
    const nonLoopHost = await rawHttp(port, { path: STANDALONE_STATUS_PATH, headers: { host: 'relay.example.org' } })
    const proxied = await rawHttp(port, { path: STANDALONE_STATUS_PATH, headers: { 'x-forwarded-for': '8.8.8.8' } })
    const sameOriginOk = await rawHttp(port, { path: STANDALONE_STATUS_PATH, headers: { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' } })
    // Then hostile contexts get 403 without body leaks while matching same-origin passes with no-store
    for (const reply of [badOrigin, nullOrigin, crossSite, sameSite, nonLoopHost, proxied]) {
      expect(reply.status).toBe(403)
      expect(JSON.parse(reply.text)).toEqual({ ok: false, code: 'forbidden' })
    }
    expect(sameOriginOk.status).toBe(200)
    expect(sameOriginOk.headers['cache-control']).toBe('no-store')
    expect(sameOriginOk.headers['content-type']).toContain('application/json')
  })

  it('user routes stage confirm cancel unbind end-to-end without ever returning lease secrets or invites in JSON', async () => {
    // Given a live management server backed by a real StandaloneRelayManager with scripted HTTPS transport
    const h = makeManager()
    const port = await mountRoutes(makeStandaloneManagementRoutes(h.manager))
    const invite = JSON.stringify({ relay: 'standalone-v1', publicOrigin: ORIGIN, instanceId: INSTANCE, invite: INVITE_SECRET, expiresAt: Math.floor(Date.now() / 1000) + 600 })
    // When running stage, confirm, cancel and unbind over real loopback HTTP JSON
    const stageRes = await rawHttp(port, {
      method: 'POST', path: STANDALONE_STAGE_PATH, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ publicOrigin: ORIGIN, invite }),
    })
    const leaseSecret = h.secret() ?? ''
    const confirmRes = await rawHttp(port, {
      method: 'POST', path: STANDALONE_CONFIRM_PATH, headers: { 'content-type': 'application/json' }, body: '{}',
    })
    const unbindRes = await rawHttp(port, {
      method: 'POST', path: STANDALONE_UNBIND_PATH, headers: { 'content-type': 'application/json' }, body: '{}',
    })
    const cancelRes = await rawHttp(port, {
      method: 'POST', path: STANDALONE_CANCEL_PATH, headers: { 'content-type': 'application/json' }, body: '{}',
    })
    // Then all return 200 and no response or status payload ever contains lease secret or invite secret
    expect(stageRes.status).toBe(200)
    expect(JSON.parse(stageRes.text).ok).toBe(true)
    expect(JSON.parse(stageRes.text).state.staged.attached).toBe(true)
    expect(confirmRes.status).toBe(200)
    expect(JSON.parse(confirmRes.text).state.active.provider).toBeUndefined()
    expect(JSON.parse(confirmRes.text).state.provider).toBe('standalone-v1')
    expect(unbindRes.status).toBe(200)
    expect(JSON.parse(unbindRes.text).released).toBe(true)
    expect(cancelRes.status).toBe(200)
    expect(stageRes.text).not.toContain('"routeId"')
    expect(JSON.parse(confirmRes.text).state.active.routeId).toBe('R'.repeat(22))
    for (const r of [stageRes, confirmRes, unbindRes, cancelRes]) {
      expect(r.text).not.toContain(INVITE_SECRET)
      expect(r.text).not.toContain(leaseSecret)
      expect(r.text).not.toContain('"secret"')
    }
  })

  it('operator rejects wrong methods non-JSON content types oversized bodies invalid JSON and unknown keys', async () => {
    // Given a live management server
    const h = makeManager()
    const port = await mountRoutes(makeStandaloneManagementRoutes(h.manager))
    // When sending malformed or out-of-contract requests
    const getStage = await rawHttp(port, { path: STANDALONE_STAGE_PATH })
    const postStatus = await rawHttp(port, { method: 'POST', path: STANDALONE_STATUS_PATH })
    const textPlain = await rawHttp(port, { method: 'POST', path: STANDALONE_CONFIRM_PATH, headers: { 'content-type': 'text/plain' }, body: '{}' })
    const tooLargeDeclared = await rawHttp(port, {
      method: 'POST', path: STANDALONE_CONFIRM_PATH, headers: { 'content-type': 'application/json', 'content-length': '9000' }, body: 'a'.repeat(9000),
    })
    const tooLargeChunked = await rawHttp(port, {
      method: 'POST', path: STANDALONE_CONFIRM_PATH, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pad: 'x'.repeat(9000) }), chunked: true,
    })
    const badJson = await rawHttp(port, { method: 'POST', path: STANDALONE_CONFIRM_PATH, headers: { 'content-type': 'application/json' }, body: '{' })
    const arrayBody = await rawHttp(port, { method: 'POST', path: STANDALONE_CONFIRM_PATH, headers: { 'content-type': 'application/json' }, body: '[]' })
    const extraKey = await rawHttp(port, { method: 'POST', path: STANDALONE_CONFIRM_PATH, headers: { 'content-type': 'application/json' }, body: '{"secret":"x"}' })
    const badOriginKey = await rawHttp(port, {
      method: 'POST', path: STANDALONE_STAGE_PATH, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publicOrigin: '', invite: 'x' }),
    })
    // Then statuses and static codes match the fence contract and manager state is untouched
    expect(getStage.status).toBe(405)
    expect(getStage.headers.allow).toBe('POST')
    expect(postStatus.status).toBe(405)
    expect(postStatus.headers.allow).toBe('GET')
    expect(textPlain.status).toBe(415)
    expect(tooLargeDeclared.status).toBe(413)
    expect(tooLargeDeclared.text).toContain('body-too-large')
    if (tooLargeChunked.status !== 0) expect(tooLargeChunked.status).toBe(413)
    expect(badJson.status).toBe(400)
    expect(badJson.text).toContain('invalid-json')
    expect(arrayBody.status).toBe(400)
    expect(extraKey.status).toBe(400)
    expect(extraKey.text).toContain('invalid-params')
    expect(badOriginKey.status).toBe(400)
    expect(badOriginKey.text).toContain('invalidOrigin')
    expect(h.manager.status().pending).toBeUndefined()
    expect(h.manager.status().staged).toBeUndefined()
  })
})

describe('pair token route standalone branch', () => {
  async function pairTokenRequest(deps: Parameters<typeof makePairTokenHandler>[0]) {
    const route = makePairTokenRoute(deps)
    const port = await mountRoutes([route])
    const reply = await rawHttp(port, { path: PAIR_TOKEN_PATH })
    return { reply, json: JSON.parse(reply.text) as Record<string, unknown> }
  }

  it('user withholds pairing token and URL completely when standalone is active but connector is not ready', async () => {
    // Given active standalone facts whose lease is not attached yet
    const pairing = new CountingPairing()
    const logs: string[] = []
    let woken = 0
    // When the pairing panel asks for a pairing code
    const { reply, json } = await pairTokenRequest({
      pairing, log: m => { logs.push(m) },
      onPairTokenIssued: () => { woken += 1 },
      standalone: () => ({ active: true, ready: false, publicOrigin: ORIGIN, routeId: 'R'.repeat(22) }),
    })
    // Then no token is minted, no url/pairingUrl/origin key is returned, and logs carry no origin or token
    expect(reply.status).toBe(200)
    expect(pairing.issued).toBe(0)
    expect(woken).toBe(0)
    expect(json).toEqual({ ok: true, token: '', expiresAt: 0, relayProvider: 'standalone-v1', standaloneOrigin: ORIGIN, standaloneReady: false })
    expect('url' in json).toBe(false)
    expect('pairingUrl' in json).toBe(false)
    expect('origin' in json).toBe(false)
    const logText = logs.join('\n')
    expect(logText).not.toContain('token=')
    expect(logText).not.toContain('relay.example.org')
    expect(logText).not.toContain(ORIGIN)
    // And readPairToken client parser accepts the unready state without a usable pairing URL
    const parsed = await readPairToken({
      fetchImpl: async () => ({ ok: reply.status === 200, status: reply.status, json: async () => json }),
    })
    expect(parsed.kind).toBe('ok')
    if (parsed.kind === 'ok') {
      expect(parsed.token).toBe('')
      expect(parsed.pairingUrl).toBeNull()
      expect(parsed.standaloneReady).toBe(false)
    }
  })

  it('user issues standalone fragment pairing URL with route pin and lan hint without leaking token to logs', async () => {
    // Given an active attached standalone lease on a pure IP entry with pin and a LAN hint
    const pairing = new CountingPairing()
    const logs: string[] = []
    const pin = 'P'.repeat(43)
    const routeId = 'R'.repeat(22)
    // When requesting the pairing token over loopback HTTP
    const { reply, json } = await pairTokenRequest({
      pairing, log: m => { logs.push(m) },
      lan: () => ({ address: '192.168.1.50', port: 3080 }),
      standalone: () => ({ active: true, ready: true, publicOrigin: IP_ORIGIN, routeId, pin }),
    })
    // Then pairingUrl parses as exact standalone fragment URL with pin and lan and token never appears in logs
    expect(reply.status).toBe(200)
    expect(pairing.issued).toBe(1)
    expect(json.relayProvider).toBe('standalone-v1')
    expect(json.standaloneReady).toBe(true)
    expect('url' in json).toBe(false)
    const parsedUrl = parseStandalonePairingUrl(String(json.pairingUrl))
    expect(parsedUrl !== undefined).toBe(true)
    expect(parsedUrl?.publicOrigin).toBe(IP_ORIGIN)
    expect(parsedUrl?.routeId).toBe(routeId)
    expect(parsedUrl?.pin).toBe(pin)
    expect(parsedUrl?.lan).toContain('192.168.1.50')
    expect(parsedUrl?.token).toBe(json.token)
    const logText = logs.join('\n')
    expect(logText).not.toContain(String(json.token))
    expect(logText).not.toContain('token=')
    expect(logText).not.toContain(IP_ORIGIN)
    expect(logText).not.toContain(String(json.pairingUrl))
    // And readPairToken client parser surfaces the standalone fields
    const parsed = await readPairToken({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => json }),
    })
    expect(parsed.kind).toBe('ok')
    if (parsed.kind === 'ok') {
      expect(parsed.pairingUrl).toBe(json.pairingUrl)
      expect(parsed.relayProvider).toBe('standalone-v1')
    }
  })

  it('user keeps official pairing response unchanged when standalone is not active', async () => {
    // Given standalone provider inactive on an ordinary loopback pairing request
    const pairing = new CountingPairing()
    const logs: string[] = []
    // When requesting a pairing token with inactive standalone facts
    const { reply, json } = await pairTokenRequest({
      pairing, log: m => { logs.push(m) },
      standalone: () => ({ active: false, ready: false }),
    })
    // Then official token and ws url with ?token= are returned exactly as before
    expect(reply.status).toBe(200)
    expect(pairing.issued).toBe(1)
    expect(String(json.url)).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/ios\/v1\?token=/)
    expect(json.relayProvider).toBeUndefined()
    expect(String(json.url)).toContain('?token=')
  })
})
