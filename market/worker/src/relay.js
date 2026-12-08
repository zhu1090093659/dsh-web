/**
 * Stable subdomains in front of plugin-managed quick tunnels. Registrations are
 * secret-authenticated, restricted to *.trycloudflare.com and rate-limited per
 * IP and id. The proxy is read-only against D1 and forwards bytes verbatim; the
 * pairing cookie and application checks stay on the instance. Failures use the
 * frozen JSON contract; only browser navigation gets the offline page.
 */

import { readJsonCapped } from './body.js'
import { normalizeWireEncoding } from './relay-encoding.js'
import { relayFailure } from './relay-failure.js'
import {
  RATE_LIMIT_RETENTION_MS,
  REGISTER_MAX_PER_ID,
  REGISTER_MAX_PER_IP,
  REGISTER_WINDOW_MS,
  REGISTRATION_TTL_MS,
} from './relay-limits.js'

/** The frozen failure contract lives in one module both relay halves share. */
export { RELAY_FAILURE_STATUS, relayFailure } from './relay-failure.js'

/** The id/secret shape both relay paths authenticate (see relay-control.js). */
export const ID_RE = /^[a-z0-9]{16}$/
export const SECRET_RE = /^[A-Za-z0-9_-]{43}$/
/** Registration writes must name a plugin-managed quick tunnel. */
const TARGET_ORIGIN_SUFFIX = '.trycloudflare.com'
// Bridge markers shared with relay-bridge.js: one marks a missing connector for
// same-request fallback, two name the transport that served the request.
export const RELAY_BRIDGE_MARKER = 'x-relay-bridge'
export const RELAY_BRIDGE_NO_CONNECTOR = 'no-connector'
export const RELAY_TRANSPORT_HEADER = 'x-relay-transport'
export const RELAY_FALLBACK_HEADER = 'x-relay-fallback'
/** The marker the Worker's bridge door alone sets on a connector attach; the
 * proxy path strips it, so a phone cannot present itself as a connector. */
export const RELAY_BRIDGE_ATTACH_HEADER = 'x-relay-bridge-attach'
// Set only by the Worker's bridge door; the proxy strips it so a phone cannot
// present itself as a connector.
export {
  RATE_LIMIT_RETENTION_MS,
  REGISTER_MAX_PER_ID,
  REGISTER_MAX_PER_IP,
  REGISTER_WINDOW_MS,
}

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  })
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function timingSafeEqualStr(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** The `<id>` of `<id>.dsh-market.com`, else undefined. Single label on
 * purpose: Universal SSL covers exactly one subdomain level, so a two-level
 * `*.t.dsh-market.com` hostname gets no certificate and fails the TLS
 * handshake at the edge. */
export function relayIdOf(url) {
  const host = url.hostname
  const parts = host.split('.')
  if (parts.length !== 3) return undefined
  if (parts[1] !== 'dsh-market' || parts[2] !== 'com') return undefined
  const id = parts[0]
  return ID_RE.test(id) ? id : undefined
}

function isAllowedTarget(target) {
  let url
  try {
    url = new URL(target)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.username || url.password) return false
  return url.hostname.endsWith(TARGET_ORIGIN_SUFFIX) && url.hostname.length > TARGET_ORIGIN_SUFFIX.length
}

// Consume one bucket inside the caller's batch: check and mutation share a
// transaction, and a rejected request still commits the consumed window so
// retries cannot outrun it.
function rateLimitStatements(env, bucket, _max) {
  const windowStart = Math.floor(Date.now() / REGISTER_WINDOW_MS) * REGISTER_WINDOW_MS
  return {
    windowStart,
    statements: [
      env.DB.prepare('SELECT count FROM relay_rate_limit WHERE bucket = ?1 AND window_start = ?2').bind(bucket, windowStart),
      env.DB.prepare(
        'INSERT INTO relay_rate_limit (bucket, window_start, count) VALUES (?1, ?2, 1) ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1'
      ).bind(bucket, windowStart),
    ],
  }
}

export function retryAfterMsOf(windowStart) {
  return Math.max(0, windowStart + REGISTER_WINDOW_MS - Date.now())
}

/** Registration: PUT replaces the target for an existing id, POST mints one. */
export async function handleRelayRegister(request, env) {
  if (request.method !== 'PUT') return json({ ok: false, error: 'method-not-allowed' }, 405)
  const read = await readJsonCapped(request, 8192)
  if (!read.ok) return json({ ok: false, error: read.error }, read.error === 'payload-too-large' ? 413 : 400)
  const body = read.value
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'invalid-params' }, 400)
  }
  const id = typeof body.id === 'string' ? body.id : ''
  const secret = typeof body.secret === 'string' ? body.secret : ''
  const target = typeof body.target === 'string' ? body.target : ''
  if (!ID_RE.test(id) || !SECRET_RE.test(secret)) return json({ ok: false, error: 'invalid-params' }, 400)
  if (!isAllowedTarget(target)) return json({ ok: false, error: 'invalid-target' }, 400)

  const ip = request.headers.get('cf-connecting-ip') || 'unknown'
  const now = Date.now()
  const secretHash = await sha256Hex(secret)
  let existing
  try {
    existing = await env.DB.prepare('SELECT secret_hash FROM relay_registrations WHERE id = ?1').bind(id).first()
  } catch {
    // A D1 blip here used to escape the handler as a bare 500. It is the storage
    // failure the batch below reports, so it answers the same way -- including
    // the `error` spelling the plugin compares against.
    return relayFailure('relay-storage-unavailable', { legacy: 'storage-unavailable' })
  }

  if (existing) {
    if (!timingSafeEqualStr(existing.secret_hash, secretHash)) return json({ ok: false, error: 'auth-failed' }, 403)
  } else {
    if (body.register === false) return json({ ok: false, error: 'unknown-id' }, 404)
    if (!/^[A-Za-z0-9_-]{43}$/.test(body.new_secret || '') || body.new_secret !== secret) {
      return json({ ok: false, error: 'invalid-params' }, 400)
    }
  }

  const perIp = rateLimitStatements(env, 'ip:' + ip, REGISTER_MAX_PER_IP)
  const perId = rateLimitStatements(env, 'id:' + id, REGISTER_MAX_PER_ID)
  const writeStmt = env.DB.prepare(
    'INSERT INTO relay_registrations (id, secret_hash, target, registered_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?4) '
    + 'ON CONFLICT(id) DO UPDATE SET target = excluded.target, last_seen_at = excluded.last_seen_at '
    + 'WHERE relay_registrations.secret_hash = excluded.secret_hash',
  ).bind(id, secretHash, target, now)
  let batchResults
  try {
    batchResults = await env.DB.batch([perIp.statements[0], perIp.statements[1], perId.statements[1], writeStmt])
  } catch {
    return relayFailure('relay-storage-unavailable', { legacy: 'storage-unavailable' })
  }
  const writeMeta = Array.isArray(batchResults) ? batchResults[3]?.meta : undefined
  if (writeMeta && typeof writeMeta.changes === 'number' && writeMeta.changes === 0) {
    return json({ ok: false, error: 'auth-failed' }, 403)
  }
  // The batch cannot conditionally reject, so enforce the budgets after the
  // commit: over-budget writes are harmless overwrites of the same row.
  // Counts are re-read (not trusted from the batch result) to stay correct
  // under concurrent registrations.
  const counts = await env.DB.batch([
    env.DB.prepare('SELECT count FROM relay_rate_limit WHERE bucket = ?1 AND window_start = ?2').bind('ip:' + ip, perIp.windowStart),
    env.DB.prepare('SELECT count FROM relay_rate_limit WHERE bucket = ?1 AND window_start = ?2').bind('id:' + id, perId.windowStart),
  ]).catch(() => [])
  const ipCount = Number(counts[0] && counts[0].results && counts[0].results[0] && counts[0].results[0].count) || 0
  const idCount = Number(counts[1] && counts[1].results && counts[1].results[0] && counts[1].results[0].count) || 0
  // The two storage refusals above answer a frozen code too; this one is the
  // budget's, which the table also names, so it answers a code rather than a
  // bare `error`. The rest keep their pre-contract `error` shape (the table has
  // no code for them). `legacy` keeps `error` for the plugin's registration client.
  if (ipCount > REGISTER_MAX_PER_IP || idCount > REGISTER_MAX_PER_ID) {
    return relayFailure('rate-limited', { legacy: true })
  }
  return json({ ok: true })
}

export async function handleRelayUnregister(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method-not-allowed' }, 405)
  const read = await readJsonCapped(request, 8192)
  if (!read.ok) return json({ ok: false, error: read.error }, read.error === 'payload-too-large' ? 413 : 400)
  const body = read.value
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'invalid-params' }, 400)
  }
  const id = typeof body.id === 'string' ? body.id : ''
  const secret = typeof body.secret === 'string' ? body.secret : ''
  if (!ID_RE.test(id) || !SECRET_RE.test(secret)) return json({ ok: false, error: 'invalid-params' }, 400)
  const existing = await env.DB.prepare('SELECT secret_hash FROM relay_registrations WHERE id = ?1').bind(id).first().catch(() => null)
  if (!existing || !timingSafeEqualStr(existing.secret_hash, await sha256Hex(secret))) {
    return json({ ok: false, error: 'auth-failed' }, 403)
  }
  await env.DB.prepare('DELETE FROM relay_registrations WHERE id = ?1').bind(id).run().catch(() => undefined)
  return json({ ok: true })
}

// Cron GC drops stale registrations and turned-over rate-limit rows. Three
// windows of retention keep the table bounded; one batch keeps the tick to a
// single statement pair.
export async function pruneRelay(env) {
  try {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM relay_registrations WHERE last_seen_at < ?1').bind(Date.now() - REGISTRATION_TTL_MS),
      env.DB.prepare('DELETE FROM relay_rate_limit WHERE window_start < ?1').bind(Date.now() - RATE_LIMIT_RETENTION_MS),
    ])
  } catch { /* best-effort; retries on the next tick */ }
}

const OFFLINE_HTML = [
  '<!doctype html><html><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<meta name="referrer" content="no-referrer">',
  '<meta name="robots" content="noindex">',
  '<title>DSH instance offline</title></head>',
  '<body style="font-family:system-ui,sans-serif;padding:24px;max-width:32em;margin:0 auto;line-height:1.6">',
  '<p><strong>远程实例当前离线。</strong></p>',
  '<p>这台 DSH 的隧道尚未启动或地址已更换，稍等片刻后刷新本页即可；本页地址固定不变，无需重新配对。</p>',
  '<hr style="border:none;border-top:1px solid #ccc;margin:16px 0">',
  '<p><strong>This remote instance is currently offline.</strong></p>',
  '<p>The tunnel of this DSH instance is not running right now. Refresh in a moment — this page\u2019s address never changes, so no re-pairing is needed.</p>',
  '</body></html>',
].join('')

// Browser navigation for a dead id gets the offline page; data clients get JSON
// so they can branch on a code.
function offlinePage() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
    },
  })
}

function acceptsOfflinePage(request) {
  if (request.method !== 'GET') return false
  const accept = request.headers.get('accept')
  return accept !== null && accept.toLowerCase().includes('text/html')
}

// Hashed build assets get a one-year immutable max-age: their name and bytes
// move together, while the tunneled instance sends no cache headers and the
// client otherwise re-fetches the whole shell on every load. Every other path
// keeps the origin's headers.
const IMMUTABLE_ASSET_RE = /^\/assets\/(?:[\w.-]+\/)*[\w.-]+-[\w-]{8,}\.[A-Za-z0-9]+$/
const IMMUTABLE_ASSET_CACHE = 'public, max-age=31536000, immutable'

// Deliberately narrow: unhashed names under /assets/ keep the origin's headers.
export function isImmutableAssetPath(pathname) {
  return IMMUTABLE_ASSET_RE.test(pathname)
}

// Add immutable caching only to hashed build assets; all other responses pass through unchanged.
function withImmutableAssetCache(response, pathname, method) {
  if (method !== 'GET' && method !== 'HEAD') return response
  if (response.status !== 200) return response
  if (!isImmutableAssetPath(pathname)) return response
  const headers = new Headers(response.headers)
  headers.set('cache-control', IMMUTABLE_ASSET_CACHE)
  return new Response(response.body, { status: 200, statusText: response.statusText, headers })
}

// Which transport serves the instance. A missing namespace or unreadable mode
// falls back to quick, never an error: a Worker shipped before the mode
// migration must keep the fleet on quick, so only the registry read owns the
// storage error.
export async function bridgeModeOf(env, id) {
  if (env.RELAY_BRIDGE === undefined) return 'quick'
  try {
    const lease = await env.DB.prepare('SELECT mode FROM relay_leases WHERE id = ?1').bind(id).first()
    return lease && lease.mode === 'bridge' ? 'bridge' : 'quick'
  } catch {
    return 'quick'
  }
}

// Hand the request to the instance's object; undefined means it holds no
// connector and the caller falls back to quick in the same request.
async function fetchThroughBridge(request, env, id, pathname) {
  // A downstream request must never look like a connector attach: only the
  // bridge door may set that marker, so a forged one is dropped here.
  const forwarded = request.headers.has(RELAY_BRIDGE_ATTACH_HEADER)
    ? new Request(request, { headers: withoutAttachMarker(request.headers) })
    : request
  let response
  try {
    response = await env.RELAY_BRIDGE.get(env.RELAY_BRIDGE.idFromName(id)).fetch(forwarded)
  } catch (error) {
    console.warn(JSON.stringify({ relay: 'bridge-error', id, message: error instanceof Error ? error.message : String(error) }))
    return undefined
  }
  if (response.status === 409 && response.headers.get(RELAY_BRIDGE_MARKER) === RELAY_BRIDGE_NO_CONNECTOR) {
    console.warn(JSON.stringify({ relay: 'bridge-fallback', id, reason: RELAY_BRIDGE_NO_CONNECTOR }))
    return undefined
  }
  // Same immutable stamp as the quick path, for the same cache reason.
  // Identity bytes as on the quick path; the connector asks for identity, and a
  // host that ignores it is peeled here.
  return await normalizeWireEncoding(withImmutableAssetCache(response, pathname, request.method))
}

function withoutAttachMarker(headers) {
  const copy = new Headers(headers)
  copy.delete(RELAY_BRIDGE_ATTACH_HEADER)
  return copy
}

/** Mark a quick answer as the fallback of a bridge-mode request. A 101 is
 * returned untouched: its socket cannot be carried by a rebuilt Response. */
function withFallbackMark(response) {
  if (response.status === 101) return response
  const headers = new Headers(response.headers)
  headers.set(RELAY_FALLBACK_HEADER, RELAY_BRIDGE_NO_CONNECTOR)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

// Proxy to the registered quick target. Pairing cookies and application checks
// stay on the instance; only Host is rewritten because auth is Host-bound there.
// Transport is chosen before the registry read, so a bridged instance with no
// registration row still reaches its object.
export async function handleRelayProxy(request, env, id) {
  // A missing namespace or unreadable mode falls back to quick; this probe never
  // turns a working instance into a failure.
  const transport = await bridgeModeOf(env, id)
  if (transport === 'bridge') {
    const bridged = await fetchThroughBridge(request, env, id, new URL(request.url).pathname)
    if (bridged !== undefined) return bridged
    // No connector means the registry below is what a still-running quick tunnel
    // answers on.
  }

  let row
  try {
    row = await env.DB.prepare('SELECT target FROM relay_registrations WHERE id = ?1').bind(id).first()
  } catch {
    return relayFailure('relay-storage-unavailable')
  }
  if (!row) return acceptsOfflinePage(request) ? offlinePage() : relayFailure('instance-offline')

  let target
  try {
    target = new URL(request.url)
    target.protocol = 'https:'
    target.hostname = new URL(row.target).hostname
    target.port = ''
  } catch {
    return relayFailure('invalid-registration')
  }
  const headers = new Headers(request.headers)
  headers.set('host', target.host)
  headers.delete('cf-connecting-ip')
  headers.delete('cf-ipcountry')
  headers.delete('cf-ray')
  headers.delete('cf-visitor')
  headers.delete('x-forwarded-for')
  headers.delete('x-forwarded-proto')
  headers.delete('x-real-ip')
  let response
  try {
    const forwarded = new Request(target.href, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      // WebSocket upgrades ride this path in Workers (fetch upgrades when the
      // client sends an Upgrade request and the body is null).
      ...(request.headers.get('upgrade') === 'websocket' ? {} : { duplex: 'half' }),
    })
    response = await fetch(forwarded)
  } catch (error) {
    // Every throw here means the registered tunnel gave this hop no answer at
    // all, the one condition the frozen table calls `instance-offline`.
    console.warn(JSON.stringify({ relay: 'proxy-upstream-error', id, message: error instanceof Error ? error.message : String(error) }))
    return relayFailure('instance-offline', { message: 'the instance tunnel did not answer' })
  }
  const shaped = withImmutableAssetCache(response, target.pathname, request.method)
  // The origin gzips whatever accept-encoding a request carried and does not
  // always declare it, so hand on plain bytes before the edge compresses an
  // already-compressed body (issue #2030).
  return await normalizeWireEncoding(transport === 'bridge' ? withFallbackMark(shaped) : shaped)
}

export async function handleRelay(request, env) {
  const url = new URL(request.url)
  const id = relayIdOf(url)
  if (!id) return undefined
  return handleRelayProxy(request, env, id)
}
