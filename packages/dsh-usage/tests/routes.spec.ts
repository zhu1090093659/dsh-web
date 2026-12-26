import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { emptyTotals, type UsageDayView, type UsageOverviewView } from '../src/core/types.ts'
import { isUsageAllowed } from '../src/host/access.ts'
import type { UsageService } from '../src/host/usage-service.ts'
import { makeUsageDayRoute, makeUsageOverviewRoute, makeUsagePartnerRoute, makeUsageRefreshRoute, makeUsageUpdateRoute, USAGE_API_PREFIX } from '../src/host/routes.ts'


const HOST_CTX = { get: () => undefined } as never



const OVERVIEW: UsageOverviewView = {
  updatedAt: 1,
  providers: [],
  current: { source: 'default' },
  usage: { today: { date: '2026-08-29', totals: emptyTotals(), providers: [] }, days: [] },
}

const DAY: UsageDayView = {
  date: '2026-08-28',
  totals: { ...emptyTotals(), inputTokens: 120, outputTokens: 30, calls: 2 },
  providers: [{ provider: 'deepseek', totals: { ...emptyTotals(), inputTokens: 120, outputTokens: 30, calls: 2 }, models: [] }],
}

function stubService(overrides: Partial<Pick<UsageService, 'overview' | 'day' | 'refresh'>> = {}): UsageService {
  return { overview: () => OVERVIEW, day: () => DAY, refresh: async () => {}, ...overrides } as unknown as UsageService
}

let server: Server
let port: number
let refreshes = 0
let updateLoads = 0

beforeAll(async () => {
  refreshes = 0
  updateLoads = 0
  const routes: WebRoute[] = [
    makeUsagePartnerRoute(HOST_CTX, undefined, async () => ({ show: true, remainingMs: 1234 })),
    makeUsageUpdateRoute(HOST_CTX, undefined, async () => { updateLoads += 1; return { current: '0.4.34', latest: '0.5.0' } }),
    makeUsageOverviewRoute(HOST_CTX, stubService()),
    makeUsageDayRoute(HOST_CTX, stubService()),
    makeUsageRefreshRoute(HOST_CTX, stubService({ refresh: async () => { refreshes += 1 } })),
  ]
  server = createServer((req, res) => {
    const pathname = (req.url ?? '').split('?')[0]!
    const route = routes.find((entry) => entry.kind === 'exact' && entry.path === pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void route.handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const url = (path: string) => `http://127.0.0.1:${port}${path}`

describe('usage routes', () => {
  it('operator gets the host-resolved partner window without caching', async () => {
    // Given a host that resolved an active partner campaign
    // When the browser reads the same-origin partner route
    const res = await fetch(url(USAGE_API_PREFIX + '/partner'))
    // Then it receives the visibility and remaining time without a cache
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ show: true, remainingMs: 1234 })
  })

  it('operator gets the newer family release without caching', async () => {
    // Given a host that resolved a newer dsh-web release
    // When the browser reads the update route
    const res = await fetch(url(USAGE_API_PREFIX + '/update'))
    // Then it receives the release reminder payload without a cache
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ current: '0.4.34', latest: '0.5.0' })
  })

  it('operator gets no registry call when the update route rejects cross-site input', async () => {
    // Given an update route that has already served its happy path
    const loads = updateLoads
    // When a cross-site request attempts to read it
    const res = await fetch(url(USAGE_API_PREFIX + '/update'), { headers: { 'sec-fetch-site': 'cross-site' } })
    // Then access is refused before the host can call npm
    expect(res.status).toBe(403)
    expect(updateLoads).toBe(loads)
  })

  it('serves the overview with family JSON headers and no-store', async () => {
    const res = await fetch(url(USAGE_API_PREFIX + '/overview'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual(OVERVIEW)
  })

  it('user gets one retained day served for a date query', async () => {
    // Given a loopback request for a day the ledger recorded
    const res = await fetch(url(USAGE_API_PREFIX + '/day?date=2026-08-28'))
    // When the day route answers
    // Then the day's per-provider totals come back under the day envelope, uncached
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ ok: true, day: DAY })
  })

  it('operator gets 400 for a date query that is not a real local day', async () => {
    // Given date queries that are a rollover, free text, and missing
    const queries = ['?date=2026-02-30', '?date=yesterday', '']
    // When the day route answers each
    const statuses = await Promise.all(queries.map(async (query) => (await fetch(url(USAGE_API_PREFIX + '/day' + query))).status))
    // Then all three are refused instead of folding into a bogus day bucket
    expect(statuses).toEqual([400, 400, 400])
  })

  it('answers 405 when the refresh endpoint is not POSTed', async () => {
    const res = await fetch(url(USAGE_API_PREFIX + '/refresh'))
    expect(res.status).toBe(405)
    expect(refreshes).toBe(0)
  })

  it('operator refuses a non-loopback request for the partner window', async () => {
    // Given a non-loopback request without an admitted connection
    const state = { status: 0, body: '' }
    const res = {
      writeHead: (status: number) => { state.status = status },
      end: (body?: string) => { state.body = body ?? '' },
    } as unknown as ServerResponse
    const request = { method: 'GET', socket: { remoteAddress: '192.168.1.9' }, headers: { host: '192.168.1.9:3080' } } as unknown as IncomingMessage
    // When the partner route handles the request
    await makeUsagePartnerRoute(HOST_CTX).handler(request, res)
    // Then it refuses access instead of contacting the remote campaign
    expect(state.status).toBe(403)
    expect(state.body).toContain('loopback-only')
  })


  it('forces one probe cycle and answers with the fresh overview', async () => {
    const res = await fetch(url(USAGE_API_PREFIX + '/refresh'), { method: 'POST' })
    expect(res.status).toBe(200)
    expect(refreshes).toBe(1)
    expect(await res.json()).toEqual(OVERVIEW)
  })

  it('answers 500 when the refresh cycle fails', async () => {
    const routes = [makeUsageRefreshRoute(HOST_CTX, stubService({ refresh: async () => { throw new Error('probe boom') } }))]
    const state = { status: 0, body: '' }
    const res = {
      writeHead: (status: number) => { state.status = status },
      end: (body?: string) => { state.body = body ?? '' },
    } as unknown as ServerResponse
    await routes[0]!.handler({ method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080' } } as unknown as IncomingMessage, res)
    expect(state.status).toBe(500)
    expect(JSON.parse(state.body)).toEqual({ ok: false, error: 'probe boom' })
  })

  it('fences non-loopback clients out of both endpoints', () => {
    const probe = () => {
      const state = { status: 0, body: '' }
      return {
        res: {
          writeHead: (code: number) => { state.status = code },
          end: (chunk?: string) => { state.body = chunk ?? '' },
        },
        state,
      }
    }
    const lanRequest = { method: 'GET', socket: { remoteAddress: '192.168.1.9' }, headers: { host: '192.168.1.9:3080' } }

    const overview = probe()
    void makeUsageOverviewRoute(HOST_CTX, stubService()).handler(lanRequest as never, overview.res as never)
    expect(overview.state.status).toBe(403)
    expect(overview.state.body).toContain('loopback-only')

    const refresh = probe()
    void makeUsageRefreshRoute(HOST_CTX, stubService()).handler({ ...lanRequest, method: 'POST' } as never, refresh.res as never)
    expect(refresh.state.status).toBe(403)

    const day = probe()
    void makeUsageDayRoute(HOST_CTX, stubService()).handler({ ...lanRequest, url: '/api/dsh-usage/day?date=2026-08-28' } as never, day.res as never)
    expect(day.state.status).toBe(403)
    expect(day.state.body).toContain('loopback-only')
  })

  it('operator using only an obsolete paired-device service is refused', () => {
    const state = { status: 0, body: '' }
    const res = {
      writeHead: (code: number) => { state.status = code },
      end: (chunk?: string) => { state.body = chunk ?? '' },
    }
    const legacyCtx = { get: () => ({ isPairedDevice: () => true }) } as never
    const request = { method: 'GET', socket: { remoteAddress: '192.168.1.9' }, headers: { host: '192.168.1.9:3080' } }
    void makeUsageOverviewRoute(legacyCtx, stubService()).handler(request as never, res as never)
    expect(state.status).toBe(403)
    expect(state.body).toContain('loopback-only')
  })

  it('user reaches the usage API through an authenticated reverse proxy connection', () => {
    // Given a non-loopback browser request and a captured connection that admits it
    const state = { status: 0, body: '' }
    const res = {
      writeHead: (code: number) => { state.status = code },
      end: (chunk?: string) => { state.body = chunk ?? '' },
    }
    const request = { method: 'GET', socket: { remoteAddress: '172.19.0.1' }, headers: { host: 'dsh6.example.com:8443' } }
    // When the overview route answers
    void makeUsageOverviewRoute(HOST_CTX, stubService(), () => ({ admit: () => ({ peer: {} }) }))
      .handler(request as never, res as never)
    // Then the usage data is served instead of the loopback-only refusal
    expect(state.status).toBe(200)
    expect(JSON.parse(state.body)).toEqual(OVERVIEW)
  })

  it('operator keeps non-loopback requests refused when connection admission is absent, declining, or broken', () => {
    // Given a non-loopback request and connection readers that are absent, rejecting, or throwing
    const request = { method: 'GET', socket: { remoteAddress: '172.19.0.1' }, headers: { host: 'dsh6.example.com:8443' } }
    const statuses = [
      () => undefined,
      () => ({ admit: () => ({ rejection: 401 }) }),
      () => ({ admit: () => { throw new Error('missing connection.authentication inject') } }),
    ].map((reader) => {
      // When each reader evaluates the request
      const state = { status: 0 }
      const res = { writeHead: (code: number) => { state.status = code }, end: () => {} }
      void makeUsageOverviewRoute(HOST_CTX, stubService(), reader).handler(request as never, res as never)
      return state.status
    })
    // Then every fallback keeps the request out
    expect(statuses).toEqual([403, 403, 403])
  })

  it('operator refuses a cross-site request even when connection admission accepts it', () => {
    // Given a cross-site request that the connection would admit
    const state = { status: 0 }
    const res = { writeHead: (code: number) => { state.status = code }, end: () => {} }
    const request = {
      method: 'GET',
      socket: { remoteAddress: '172.19.0.1' },
      headers: { host: 'dsh6.example.com:8443', 'sec-fetch-site': 'cross-site' },
    }
    // When the overview route answers
    void makeUsageOverviewRoute(HOST_CTX, stubService(), () => ({ admit: () => ({ peer: {} }) }))
      .handler(request as never, res as never)
    // Then the explicit cross-site refusal wins
    expect(state.status).toBe(403)
  })

  it('user keeps direct loopback and paired access when no connection is captured', () => {
    // Given a LAN request, a loopback request, and readers that decline or admit
    const lan = { method: 'GET', socket: { remoteAddress: '192.168.1.9' }, headers: { host: '192.168.1.9:3080' } }
    const loopback = { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080' } }
    // When the access decision falls back from connection admission
    // Then loopback stays open and a LAN request needs an admitted connection
    expect(isUsageAllowed(HOST_CTX, lan as never)).toBe(false)
    expect(isUsageAllowed(HOST_CTX, lan as never, () => ({ admit: () => ({ rejection: 403 }) }))).toBe(false)
    expect(isUsageAllowed(HOST_CTX, lan as never, () => ({ admit: () => ({ peer: {} }) }))).toBe(true)
    expect(isUsageAllowed(HOST_CTX, loopback as never)).toBe(true)
  })

  it('fences cross-site browser requests even from a loopback socket', () => {
    const state = { status: 0, body: '' }
    const res = {
      writeHead: (code: number) => { state.status = code },
      end: (chunk?: string) => { state.body = chunk ?? '' },
    }
    const request = {
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' },
    }
    void makeUsageOverviewRoute(HOST_CTX, stubService()).handler(request as never, res as never)
    expect(state.status).toBe(403)
  })
})

describe('overview window query routing', () => {
  async function callOverview(
    service: UsageService,
    url: string,
    remoteAddress = '127.0.0.1',
  ): Promise<{ status: number; body: string }> {
    const state = { status: 0, body: '' }
    const res = {
      writeHead: (status: number) => { state.status = status },
      end: (chunk?: string) => { state.body = chunk ?? '' },
    } as unknown as ServerResponse
    const req = { method: 'GET', url, socket: { remoteAddress }, headers: { host: '127.0.0.1:3080' } } as unknown as IncomingMessage
    await makeUsageOverviewRoute(HOST_CTX, service).handler(req, res)
    return state
  }

  it('operator overview without window query params calls overview without arguments', async () => {
    // Given a recording service behind the overview route
    const calls: unknown[] = []
    const service = {
      overview: (...args: unknown[]) => {
        calls.push(args)
        return OVERVIEW
      },
    } as unknown as UsageService
    // When requesting /overview and /overview?from&to absent
    const bare = await callOverview(service, USAGE_API_PREFIX + '/overview')
    const otherQuery = await callOverview(service, USAGE_API_PREFIX + '/overview?foo=bar')
    // Then overview is invoked with zero arguments and answers 200 with the original overview
    expect(bare.status).toBe(200)
    expect(otherQuery.status).toBe(200)
    expect(JSON.parse(bare.body)).toEqual(OVERVIEW)
    expect(calls).toEqual([[], []])
  })

  it('user overview with valid from and to query params receives service window aggregation', async () => {
    // Given a service returning a window overview when range arguments arrive
    const calls: unknown[] = []
    const windowView = { from: '2026-08-26', to: '2026-08-28', totals: emptyTotals(), providers: [], daily: [] }
    const withWindow: UsageOverviewView = { ...OVERVIEW, usage: { ...OVERVIEW.usage, window: windowView } }
    const service = {
      overview: (range?: { from: string; to: string }) => {
        calls.push(range)
        return range === undefined ? OVERVIEW : withWindow
      },
    } as unknown as UsageService
    // When requesting valid from and to query parameters
    const res = await callOverview(service, USAGE_API_PREFIX + '/overview?from=2026-08-26&to=2026-08-28')
    // Then the service receives exactly that range and the route returns its window overview with no-store
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual(withWindow)
    expect(calls).toEqual([{ from: '2026-08-26', to: '2026-08-28' }])
  })

  it('user overview with partial malformed or reversed from and to receives 400 without calling service', async () => {
    // Given queries missing one endpoint, carrying invalid calendar days, or reversed
    const queries = [
      '?from=2026-08-26',
      '?to=2026-08-28',
      '?from=2026-02-30&to=2026-08-28',
      '?from=2026-08-26&to=2026-02-30',
      '?from=2026-08-29&to=2026-08-28',
      '?from=yesterday&to=today',
      '?from=&to=',
    ]
    const calls: unknown[] = []
    const service = {
      overview: (...args: unknown[]) => {
        calls.push(args)
        return OVERVIEW
      },
    } as unknown as UsageService
    // When each query reaches the overview route
    const results = await Promise.all(queries.map((query) => callOverview(service, USAGE_API_PREFIX + '/overview' + query)))
    // Then every response is 400 with the documented error and the service is never invoked
    expect(results.map((row) => row.status)).toEqual([400, 400, 400, 400, 400, 400, 400])
    expect(JSON.parse(results[0]!.body)).toEqual({ ok: false, error: 'from and to must be YYYY-MM-DD dates with from <= to' })
    expect(calls).toEqual([])
  })

  it('operator overview route keeps the 403 access fence ahead of window query validation', async () => {
    // Given non-loopback and cross-site requests carrying window queries
    const calls: unknown[] = []
    const service = {
      overview: (...args: unknown[]) => {
        calls.push(args)
        return OVERVIEW
      },
    } as unknown as UsageService
    const state = { status: 0 }
    const res = { writeHead: (code: number) => { state.status = code }, end: () => {} } as unknown as ServerResponse
    const crossSite = {
      method: 'GET',
      url: USAGE_API_PREFIX + '/overview?from=bad&to=bad',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' },
    } as unknown as IncomingMessage
    // When those requests hit the route
    const lan = await callOverview(service, USAGE_API_PREFIX + '/overview?from=2026-08-26&to=2026-08-28', '192.168.1.9')
    await makeUsageOverviewRoute(HOST_CTX, service).handler(crossSite, res)
    // Then access is refused before range parsing or service aggregation
    expect(lan.status).toBe(403)
    expect(state.status).toBe(403)
    expect(calls).toEqual([])
  })
})

