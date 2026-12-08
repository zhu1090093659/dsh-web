
import { readdirSync } from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { dshHome } from './dsh-home.ts'
import { isLoopbackRequest } from './loopback.ts'
import { installAsset, isSafeRel, MARKET_ORIGIN, type MarketKind } from './core/installer.ts'
import { readJsonBody, writeJson } from './http.ts'

export const MARKET_API_PREFIX = '/api/market'

function isLoopback(req: IncomingMessage): boolean {
  try { return isLoopbackRequest(req) } catch { return false }
}

export interface MakeMarketRoutesDeps {
  dshHome?: string
  fetchImpl?: typeof fetch
  now?: () => number
  /**
   * The effective install network policy, resolved per request so a settings
   * save reaches the next install (issue #1941).
   */
  installPolicy?: () => { timeoutMs?: number; retries?: number }
}

export function makeMarketRoutes(deps: MakeMarketRoutesDeps = {}): WebRoute[] {
  const home = deps.dshHome ?? dshHome()
  const fetchImpl = deps.fetchImpl ?? fetch

  const handleInstall = (kind: MarketKind) => async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopback(req)) {
      writeJson(res, 403, { ok: false, error: 'loopback-only' }, { 'cache-control': 'no-store' })
      return
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      return
    }
    // Shared lenient reader (16 KiB cap): an empty body lands on {} (legacy
    // empty-body semantics); invalid JSON and over-limit bodies also yield
    // null, so the id validator below keeps answering 400 with the same
    // { ok: false, error } envelope (the stream-error catch stays as a guard).
    let body: { id?: unknown; force?: unknown }
    try {
      body = ((await readJsonBody(req, { maxBytes: 16 * 1024 })) ?? {}) as { id?: unknown; force?: unknown }
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid-body' }, { 'cache-control': 'no-store' })
      return
    }
    const id = typeof body.id === 'string' ? body.id : ''
    if (!id || (typeof id === 'string' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id))) {
      writeJson(res, 400, { ok: false, error: 'invalid-id' }, { 'cache-control': 'no-store' })
      return
    }
    try {
      const policy = deps.installPolicy?.() ?? {}
      const result = await installAsset(kind, id, {
        dshHome: home,
        force: body.force === true,
        fetchImpl,
        ...(policy.timeoutMs === undefined ? {} : { fetchTimeoutMs: policy.timeoutMs }),
        ...(policy.retries === undefined ? {} : { retries: policy.retries }),
      })
      writeJson(res, 200, result, { 'cache-control': 'no-store' })
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'write'
      // A Cloudflare challenge is an upstream failure, not the caller's fault.
      const status = code === 'conflict' ? 409 : code === 'manifest' || code === 'blocked' ? 502 : 500
      writeJson(res, status, { ok: false, error: code, message: err instanceof Error ? err.message : String(err) }, { 'cache-control': 'no-store' })
    }
  }

  const handleInstalled = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isLoopback(req)) {
      writeJson(res, 403, { ok: false, error: 'loopback-only' }, { 'cache-control': 'no-store' })
      return
    }
    if (req.method !== 'GET') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' }, { 'cache-control': 'no-store' })
      return
    }
    const listDirs = (base: string): string[] => {
      try {
        return readdirSync(base, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map((entry) => entry.name)
          .sort()
      } catch {
        return []
      }
    }
    writeJson(res, 200, {
      skins: listDirs(path.join(home, 'skins')),
      pets: listDirs(path.join(home, 'pets')),
      presets: listDirs(path.join(home, 'agent-presets')),
    }, { 'cache-control': 'no-store' })
  }

  const installSkin = handleInstall('skin')
  const installPet = handleInstall('pet')
  const installPreset = handleInstall('preset')

  return [
    {
      kind: 'exact',
      path: `${MARKET_API_PREFIX}/installed`,
      handler: handleInstalled,
    },
    {
      kind: 'exact',
      path: `${MARKET_API_PREFIX}/install-skin`,
      handler: installSkin,
    },
    {
      kind: 'exact',
      path: `${MARKET_API_PREFIX}/install-pet`,
      handler: installPet,
    },
    {
      kind: 'exact',
      path: `${MARKET_API_PREFIX}/install-preset`,
      handler: installPreset,
    },
  ]
}

export { isSafeRel, MARKET_ORIGIN }
