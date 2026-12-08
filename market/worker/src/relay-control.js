/**
 * Relay control plane: named-tunnel leases beside the quick-tunnel registry.
 * Additive, so unclaimed instances keep their quick tunnel.
 *
 * Trust: claims use the same secret hash, constant-time compare and rate
 * buckets as registrations. The account token never leaves the Worker; the
 * per-instance tunnel token is returned once and never logged.
 *
 * Account budget: 1200 calls/300s for the whole account. This isolate latches
 * a cooldown on 429 and stops dialling before its own half is spent.
 */

import {
  ID_RE,
  REGISTER_MAX_PER_ID,
  REGISTER_MAX_PER_IP,
  REGISTER_WINDOW_MS,
  SECRET_RE,
  json,
  retryAfterMsOf,
  sha256Hex,
  timingSafeEqualStr,
} from './relay.js'

const TUNNEL_NAME_PREFIX = 'dsh-relay-'
const RELAY_ZONE_SUFFIX = '.dsh-market.com'
const TUNNEL_TARGET_SUFFIX = '.cfargotunnel.com'
/** Remote-managed tunnels require a rule that matches everything else. */
const CATCH_ALL_SERVICE = 'http_status:404'
/** Rows not seen for this long are recovered by the cron GC (as the registry). */
export const LEASE_TTL_MS = 90 * 24 * 60 * 60 * 1000
/** How soon a caller should retry a claim that lost its upstream. */
export const CF_RETRY_AFTER_MS = 5_000
// Account calls are refused for the rest of Cloudflare's 300s window, so a
// shorter retry hint would only return into the same spent budget.
export const CF_RATE_LIMIT_RETRY_AFTER_MS = 300_000
/** The status the account API answers with when that budget is spent (10500). */
const CF_TOO_MANY_REQUESTS = 429
// How long this isolate stops dialling after a 429: long enough not to re-spend
// the window, short enough to recover. Callers are told to wait the full window.
export const CF_API_COOLDOWN_MS = 60_000
// Rows one cron tick settles; each costs up to three account calls, so an
// unbounded loop would keep spending a spent budget.
export const LEASE_PRUNE_MAX_PER_TICK = 25
// How long a converged lease answers a claim without dialling: ten minutes
// covers a restart interval and still re-converges daily.
export const LEASE_CONVERGED_TTL_MS = 10 * 60 * 1000
// Connector-token cache window. A rotation is an operator action, so one call
// per lease per day is enough; a stale token fails and the client re-claims.
export const LEASE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
// This Worker's share of the account budget: half of Cloudflare's 1200/300s,
// leaving the rest to the CLI, dashboard and other account callers. Spending
// the whole account window would block every caller.
export const CF_API_BUDGET_MAX = 600
// The account budget window; separate from the rate-limit window. Cloudflare
// publishes it as ratelimit-policy q=1200;w=300.
export const CF_API_BUDGET_WINDOW_MS = 300 * 1000
/** The D1 bucket one window of the account budget is counted in. */
const CF_API_BUDGET_BUCKET = 'cf:api'
const CF_API_BASE = 'https://api.cloudflare.com/client/v4'
/** Where a bridge connector dials. The market apex, like the claim endpoint
 * itself: a relay hostname would route the upgrade through the data plane it
 * is trying to replace. */
export const RELAY_BRIDGE_ENDPOINT = 'wss://dsh-market.com/api/relay/bridge'
// A bridge upgrade presents the lease id and secret, the only long-lived
// credential an instance holds. It is stored hashed and compared in constant
// time; the claim reply names it rather than echoing a second copy.
export const RELAY_BRIDGE_CREDENTIAL = 'lease-secret'

export function relayTunnelName(id) {
  return TUNNEL_NAME_PREFIX + id
}

/** The relay hostname one instance owns (the phone's bookmark). */
export function relayHostname(id) {
  return id + RELAY_ZONE_SUFFIX
}

/** The proxied CNAME target that routes one hostname into its tunnel. */
export function relayDnsTarget(tunnelId) {
  return tunnelId + TUNNEL_TARGET_SUFFIX
}

// Ingress for a tunnel: the instance hostname to the claimed local port, then
// the catch-all remote-managed tunnels require. The service is loopback.
export function leaseIngress(id, port) {
  return [
    { hostname: relayHostname(id), service: 'http://127.0.0.1:' + String(port) },
    { service: CATCH_ALL_SERVICE },
  ]
}

// Which connector serves the hostname. The deployment default is bridge, whose
// Durable Object owns no account object; tunnel transports converge tunnel,
// ingress and CNAME. relay_leases.mode is the per-instance switch and rollback:
// a recorded quick/named wins, while bridge or absent follows RELAY_MODE.
export function relayModeOf(env, lease) {
  const recorded = lease !== undefined && lease !== null ? lease.mode : undefined
  if (recorded === 'quick' || recorded === 'named') return recorded
  if (env.RELAY_MODE === 'named') return 'named'
  if (env.RELAY_MODE === 'quick') return 'quick'
  return 'bridge'
}

async function readJsonBody(request) {
  try {
    const body = await request.json()
    return typeof body === 'object' && body !== null ? body : undefined
  } catch {
    return undefined
  }
}

function originPortOf(origin) {
  if (typeof origin !== 'object' || origin === null) return undefined
  const port = origin.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return port
}

// One Cloudflare failure with its upstream status. A 429 is account-wide; other
// failures belong to one row. Message text is Cloudflare's, not a contract.
export class CfApiError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'CfApiError'
    this.status = status
  }
}

export function isCfRateLimited(error) {
  return typeof error === 'object' && error !== null && error.status === CF_TOO_MANY_REQUESTS
}

/** One failure's log text: the message alone, which never carries a token. */
function errorTextOf(error) {
  return error instanceof Error ? error.message : String(error)
}

// Epoch ms when this isolate may next dial, or 0 while open. Isolate-local by
// design: two isolates may probe once each per cooldown, which costs one refused
// request and needs no shared table.
let cfApiCoolingUntil = 0

function cfApiCooling() {
  return Date.now() < cfApiCoolingUntil
}

function armCfApiCooldown() {
  cfApiCoolingUntil = Date.now() + CF_API_COOLDOWN_MS
}

// Reset the isolate gate and last 429. Tests call this between cases so one
// case's 429 cannot decide another's upstream calls.
export function resetCfApiCooldown() {
  cfApiCoolingUntil = 0
}

// Spend one account-budget unit before the fetch and return the new total. D1
// is the only state every isolate shares, and its increment serializes callers
// so two cannot pass on the same unit. Spending before the fetch counts failed
// or killed calls too; under-counting is what lets a storm through.
async function spendCfApiBudget(env) {
  const windowStart = Math.floor(Date.now() / CF_API_BUDGET_WINDOW_MS) * CF_API_BUDGET_WINDOW_MS
  const result = await env.DB.prepare(
    'INSERT INTO relay_rate_limit (bucket, window_start, count) VALUES (?1, ?2, 1) '
    + 'ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1 RETURNING count'
  ).bind(CF_API_BUDGET_BUCKET, windowStart).first()
  return Number(result && result.count)
}

// One scoped-account API call. Errors carry method, path and Cloudflare's
// message; neither the account token nor the tunnel token is ever logged.
async function cfCall(config, method, path, body) {
  // The gate sits before the request: while the budget is spent the account
  // refuses anyway, and retry traffic only keeps the window full.
  if (cfApiCooling()) {
    throw new CfApiError(CF_TOO_MANY_REQUESTS, 'cloudflare api ' + method + ' ' + path + ': cooling down after a 429, request not sent')
  }
  // The proactive half: this Worker stops at half the account window, so a claim
  // storm cannot reach the ceiling that blocks every account caller.
  if (config.env !== undefined) {
    let spent
    try {
      spent = await spendCfApiBudget(config.env)
    } catch {
      // Fail open on a D1 blip; the reactive cooldown below still catches any 429.
      spent = undefined
    }
    if (spent !== undefined && spent > CF_API_BUDGET_MAX) {
      armCfApiCooldown()
      throw new CfApiError(CF_TOO_MANY_REQUESTS, 'cloudflare api ' + method + ' ' + path + ': this worker has spent its ' + String(CF_API_BUDGET_MAX) + ' call budget for the account window, request not sent')
    }
  }
  const response = await fetch(CF_API_BASE + path, {
    method,
    headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  // A 429 is account-wide, so it is recorded before this call is graded: claim,
  // retire and cron GC all stop dialling for one cooldown.
  if (response.status === CF_TOO_MANY_REQUESTS) armCfApiCooldown()
  const payload = await response.json().catch(() => undefined)
  if (!response.ok || payload === undefined || payload.success === false) {
    const first = payload && Array.isArray(payload.errors) ? payload.errors[0] : undefined
    const detail = first && typeof first.message === 'string' ? first.message : 'HTTP ' + String(response.status)
    throw new CfApiError(response.status, 'cloudflare api ' + method + ' ' + path + ': ' + detail)
  }
  return payload.result
}

// The Cloudflare client one lease runs on. Methods return normalized values so
// an injected test double only answers these names.
export function createCloudflareRelayApi(config) {
  const account = '/accounts/' + config.accountId
  const zone = '/zones/' + config.zoneId
  return {
    async findTunnel(name) {
      const result = await cfCall(config, 'GET', account + '/cfd_tunnel?name=' + encodeURIComponent(name) + '&is_deleted=false')
      const tunnels = Array.isArray(result) ? result : []
      return tunnels.find((tunnel) => tunnel && tunnel.name === name && !tunnel.deleted_at)
    },
    async createTunnel(name) {
      return await cfCall(config, 'POST', account + '/cfd_tunnel', { name, config_src: 'cloudflare' })
    },
    async putTunnelConfiguration(tunnelId, ingress) {
      return await cfCall(config, 'PUT', account + '/cfd_tunnel/' + tunnelId + '/configurations', { config: { ingress } })
    },
    async getTunnelToken(tunnelId) {
      const result = await cfCall(config, 'GET', account + '/cfd_tunnel/' + tunnelId + '/token')
      return typeof result === 'string' ? result : result && result.token
    },
    async findDnsRecord(name) {
      const result = await cfCall(config, 'GET', zone + '/dns_records?type=CNAME&name=' + encodeURIComponent(name))
      const records = Array.isArray(result) ? result : []
      return records.find((record) => record && record.name === name)
    },
    async createDnsRecord(record) {
      return await cfCall(config, 'POST', zone + '/dns_records', record)
    },
    async updateDnsRecord(recordId, record) {
      return await cfCall(config, 'PUT', zone + '/dns_records/' + recordId, record)
    },
    async deleteDnsRecord(recordId) {
      return await cfCall(config, 'DELETE', zone + '/dns_records/' + recordId)
    },
    async deleteTunnel(tunnelId) {
      return await cfCall(config, 'DELETE', account + '/cfd_tunnel/' + tunnelId)
    },
  }
}

// The client for one environment: an injected double wins, otherwise missing
// secrets mean 503 rather than inventing resources.
export function relayApiOf(env) {
  if (env.CF_RELAY_API !== undefined) return env.CF_RELAY_API
  const token = env.CF_API_TOKEN
  const accountId = env.CF_ACCOUNT_ID
  const zoneId = env.CF_ZONE_ID
  if (typeof token !== 'string' || token === '') return undefined
  if (typeof accountId !== 'string' || accountId === '') return undefined
  if (typeof zoneId !== 'string' || zoneId === '') return undefined
  return createCloudflareRelayApi({ token, accountId, zoneId, env })
}

async function leaseOf(env, id) {
  return await env.DB.prepare(
    'SELECT secret_hash, tunnel_id, hostname, state, mode, origin_port, converged_at, token_cache, token_at FROM relay_leases WHERE id = ?1'
  ).bind(id).first()
}

function windowOf(bucket) {
  return { bucket, windowStart: Math.floor(Date.now() / REGISTER_WINDOW_MS) * REGISTER_WINDOW_MS }
}

function spendStatement(env, window) {
  return env.DB.prepare(
    'INSERT INTO relay_rate_limit (bucket, window_start, count) VALUES (?1, ?2, 1) ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1'
  ).bind(window.bucket, window.windowStart)
}

async function spentOf(env, windows) {
  const results = await env.DB.batch(windows.map((window) =>
    env.DB.prepare('SELECT count FROM relay_rate_limit WHERE bucket = ?1 AND window_start = ?2').bind(window.bucket, window.windowStart)))
  return windows.map((_, index) => {
    const rows = results[index] && results[index].results
    return Number(rows && rows[0] && rows[0].count) || 0
  })
}

// Converge the three account pieces by name, so a claim that died halfway
// finds what it created instead of duplicating it. A token cached on the row is
// reused rather than read again.
async function convergeLease(api, id, port, cachedToken) {
  const name = relayTunnelName(id)
  let tunnel = await api.findTunnel(name)
  if (tunnel === undefined) tunnel = await api.createTunnel(name)
  // Grade the account-derived tunnel id here: D1 would reject an undefined
  // binding and turn a malformed answer into a silent 503.
  const tunnelId = tunnel !== undefined && tunnel !== null && typeof tunnel.id === 'string' && tunnel.id !== '' ? tunnel.id : undefined
  if (tunnelId === undefined) throw new Error('the tunnel endpoint returned no id')
  await api.putTunnelConfiguration(tunnelId, leaseIngress(id, port))
  const hostname = relayHostname(id)
  const target = relayDnsTarget(tunnelId)
  const record = await api.findDnsRecord(hostname)
  if (record === undefined) {
    await api.createDnsRecord({ type: 'CNAME', name: hostname, content: target, proxied: true })
  } else if (record.content !== target || record.proxied !== true) {
    await api.updateDnsRecord(record.id, { type: 'CNAME', name: hostname, content: target, proxied: true })
  }
  if (cachedToken !== undefined) return { tunnelId, hostname, target, token: cachedToken.token, tokenAt: cachedToken.tokenAt }
  const token = await api.getTunnelToken(tunnelId)
  if (typeof token !== 'string' || token === '') throw new Error('the tunnel token endpoint returned no token')
  // tokenAt records this read so a later claim inside LEASE_TOKEN_TTL_MS reuses the token.
  return { tunnelId, hostname, target, token, tokenAt: Date.now() }
}

function epochOf(value) {
  const epoch = typeof value === 'string' ? Number(value) : value
  return typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : 0
}

// Rebuild the account pieces from the lease row. The CNAME target is derived
// from the tunnel id, so a stored copy cannot drift.
function cachedLease(row) {
  return {
    tunnelId: row.tunnel_id,
    hostname: row.hostname,
    target: relayDnsTarget(row.tunnel_id),
    token: row.token_cache,
    // Carry the token's clock so a row upsert does not renew a cached token.
    tokenAt: row.token_at,
  }
}

// Whether the row already describes the account: active, a tunnel id, this
// id's hostname, the same port, and a convergence inside LEASE_CONVERGED_TTL_MS.
// Any mismatch must re-converge; the TTL bounds how long the row is trusted.
// id is passed rather than read off a partial row, so a missing field cannot
// disable the path.
function isCachedConvergence(row, id, port) {
  if (row === undefined || row === null) return false
  if (row.state !== 'active') return false
  if (typeof row.tunnel_id !== 'string' || row.tunnel_id === '') return false
  if (row.hostname !== relayHostname(id)) return false
  if (Number(row.origin_port) !== port) return false
  const convergedAt = epochOf(row.converged_at)
  return convergedAt > 0 && Date.now() - convergedAt <= LEASE_CONVERGED_TTL_MS
}

// Whether the cached connector token is still returned. Its own longer clock
// trades one account call per lease per day for detecting a rotated token.
function isCachedToken(row) {
  if (row === undefined || row === null) return false
  if (typeof row.token_cache !== 'string' || row.token_cache === '') return false
  const tokenAt = epochOf(row.token_at)
  return tokenAt > 0 && Date.now() - tokenAt <= LEASE_TOKEN_TTL_MS
}

// A bridged lease keeps the hostname and owns no account object: no tunnel id,
// CNAME target or token, and the cron GC uses that to reclaim it. Every field
// is explicit because D1 rejects undefined bindings.
function bridgedLease(id) {
  return { tunnelId: '', hostname: relayHostname(id), target: null, token: null, tokenAt: null }
}

// Remove the public source in DNS-then-tunnel order, so the hostname never
// resolves to a tunnel that is already gone.
async function removeLeaseSource(api, id, tunnelId) {
  const record = await api.findDnsRecord(relayHostname(id))
  if (record !== undefined) await api.deleteDnsRecord(record.id)
  if (typeof tunnelId === 'string' && tunnelId !== '') await api.deleteTunnel(tunnelId)
}

async function spendWindows(env, windows) {
  try {
    await env.DB.batch(windows.map((window) => spendStatement(env, window)))
  } catch { /* best-effort: the limit is a guard, not a ledger */ }
}

function cfUnavailable(detail) {
  if (detail !== undefined) console.warn('relay control: ' + detail)
  return json({ ok: false, error: 'cf-api-unavailable', retryAfterMs: CF_RETRY_AFTER_MS }, 502)
}

// 502 for a failed account half. A spent budget has its own code and longer
// hint, so callers do not retry into the spent window.
function cfFailure(error, detail) {
  if (!isCfRateLimited(error)) return cfUnavailable(detail)
  console.warn('relay control: ' + detail + ' (account request budget spent)')
  return json({ ok: false, error: 'cf-api-rate-limited', retryAfterMs: CF_RATE_LIMIT_RETRY_AFTER_MS }, 502)
}

// Claim one lease. Tunnel transports find/create the tunnel, converge ingress
// and CNAME, and read the connector token; bridge converges nothing. The row is
// upserted last, so a failure leaves no half-written lease. A converged row with
// a cached token answers with zero account calls.
export async function handleRelayClaim(request, env) {
  if (request.method !== 'PUT') return json({ ok: false, error: 'method-not-allowed' }, 405)
  const body = await readJsonBody(request)
  if (body === undefined) return json({ ok: false, error: 'invalid-json' }, 400)
  const id = typeof body.id === 'string' ? body.id : ''
  const secret = typeof body.secret === 'string' ? body.secret : ''
  const port = originPortOf(body.origin)
  if (!ID_RE.test(id) || !SECRET_RE.test(secret) || port === undefined) return json({ ok: false, error: 'invalid-params' }, 400)
  // Fail closed before anything is created or written: an unconfigured Worker
  // must neither touch the account nor leave a lease row behind.
  const api = relayApiOf(env)
  if (api === undefined) return json({ ok: false, error: 'cf-api-unconfigured' }, 503)

  const secretHash = await sha256Hex(secret)
  let existing
  try {
    existing = await leaseOf(env, id)
  } catch {
    return json({ ok: false, error: 'storage-unavailable' }, 503)
  }
  if (existing) {
    if (!timingSafeEqualStr(existing.secret_hash, secretHash)) return json({ ok: false, error: 'auth-failed' }, 403)
  } else {
    // First claim: the caller must present the same secret twice, exactly as
    // the registry endpoint requires, so an id cannot be squatted by a guess.
    if (body.register === false) return json({ ok: false, error: 'unknown-id' }, 404)
    if (!SECRET_RE.test(body.new_secret || '') || body.new_secret !== secret) {
      return json({ ok: false, error: 'invalid-params' }, 400)
    }
  }

  // The registry and the lease share both windows: alternating between the two
  // endpoints must not buy a second budget.
  const ip = request.headers.get('cf-connecting-ip') || 'unknown'
  const perIp = windowOf('ip:' + ip)
  const perId = windowOf('id:' + id)
  let spent
  try {
    spent = await spentOf(env, [perIp, perId])
  } catch {
    return json({ ok: false, error: 'storage-unavailable' }, 503)
  }
  if (spent[0] >= REGISTER_MAX_PER_IP || spent[1] >= REGISTER_MAX_PER_ID) {
    // The refusal names the window; retryAfterMs is additive, so earlier fields and
    // their types stay unchanged.
    return json({ ok: false, error: 'rate-limited', retryAfterMs: retryAfterMsOf(perId.windowStart) }, 429)
  }

  // The row's mode decides the account half and is read before anything is
  // created; a bridged instance owns no account object.
  const mode = relayModeOf(env, existing)

  const now = Date.now()
  let lease
  let reusedConvergence = false
  try {
    if (mode === 'bridge') {
      lease = bridgedLease(id)
    } else if (isCachedConvergence(existing, id, port)) {
      reusedConvergence = true
      // Steady state: the row already describes the account, so the claim costs no
      // account call instead of the previous four.
      lease = cachedLease(existing)
      if (!isCachedToken(existing)) {
        // Convergence is fresh but the token aged out: refresh one credential instead
        // of rewriting the tunnel configuration.
        const token = await api.getTunnelToken(lease.tunnelId)
        if (typeof token !== 'string' || token === '') throw new Error('the tunnel token endpoint returned no token')
        lease = { ...lease, token, tokenAt: Date.now() }
      }
    } else {
      // A still-fresh token is reused when convergence is rewritten; a token this
      // caller already has is not worth another call.
      lease = await convergeLease(api, id, port, isCachedToken(existing) ? { token: existing.token_cache, tokenAt: existing.token_at } : undefined)
    }
  } catch (error) {
    // The attempt still costs a window: a caller holding a valid secret must
    // not be able to loop upstream failures at the account API for free.
    await spendWindows(env, [perIp, perId])
    return cfFailure(error, 'claim convergence failed for ' + id + ': ' + errorTextOf(error))
  }

  const pluginVersion = typeof body.plugin === 'object' && body.plugin !== null && typeof body.plugin.version === 'string'
    ? body.plugin.version
    : null
  // Preserve existing.converged_at on cache hits so periodic claims cannot defer re-convergence forever.
  const convergedAt = mode === 'bridge' ? null : (reusedConvergence ? existing.converged_at : now)
  // The token clock comes from the path that produced it; a cache-hit claim
  // carries the stamp it read.
  const tokenAt = lease.tokenAt ?? null
  const writeStmt = env.DB.prepare(
    // Conditional UPSERT preserves mode and rejects concurrent secret_hash takeover atomically.
    'INSERT INTO relay_leases (id, secret_hash, tunnel_id, hostname, origin_port, plugin_version, state, created_at, last_seen_at, converged_at, token_cache, token_at, mode) '
    + 'VALUES (?1, ?2, ?3, ?4, ?5, ?6, \'active\', ?7, ?7, ?8, ?9, ?10, ?11) '
    + 'ON CONFLICT(id) DO UPDATE SET tunnel_id = excluded.tunnel_id, hostname = excluded.hostname, '
    + 'origin_port = excluded.origin_port, plugin_version = excluded.plugin_version, state = \'active\', last_seen_at = excluded.last_seen_at, '
    + 'converged_at = excluded.converged_at, token_cache = excluded.token_cache, token_at = excluded.token_at '
    + 'WHERE relay_leases.secret_hash = excluded.secret_hash',
  ).bind(id, secretHash, lease.tunnelId, lease.hostname, port, pluginVersion, now, convergedAt, lease.token, tokenAt, mode)
  let batchResults
  try {
    batchResults = await env.DB.batch([
      spendStatement(env, perIp),
      spendStatement(env, perId),
      writeStmt,
    ])
  } catch {
    return json({ ok: false, error: 'storage-unavailable' }, 503)
  }
  const writeMeta = Array.isArray(batchResults) ? batchResults[2]?.meta : undefined
  if (writeMeta && typeof writeMeta.changes === 'number' && writeMeta.changes === 0) {
    return json({ ok: false, error: 'auth-failed' }, 403)
  }
  // Bridged claims omit both tunnel fields; callers read the hostname and bridge
  // grant and must tolerate their absence.
  const tunnelHalf = mode === 'bridge' ? {} : { tunnel: { id: lease.tunnelId, token: lease.token } }
  const dnsHalf = mode === 'bridge' ? {} : { dns: { target: lease.target } }
  return json({
    // Return the row's mode so a flip reaches the plugin on its next claim without
    // a redeploy; the upsert above never writes it.
    mode,
    ...tunnelHalf,
    hostname: lease.hostname,
    ...dnsHalf,
    // Everything a bridge connector needs to dial; no secret travels here.
    bridge: {
      endpoint: RELAY_BRIDGE_ENDPOINT,
      instance: id,
      credential: RELAY_BRIDGE_CREDENTIAL,
    },
  })
}

async function authenticatedLease(env, id, secret) {
  let lease
  try {
    lease = await leaseOf(env, id)
  } catch {
    return { status: 503, body: { ok: false, error: 'storage-unavailable' } }
  }
  // An unknown id answers like a wrong secret: the endpoint is not an
  // existence oracle for other instances' hostnames.
  if (!lease || !timingSafeEqualStr(lease.secret_hash, await sha256Hex(secret))) {
    return { status: 403, body: { ok: false, error: 'auth-failed' } }
  }
  return { status: 200, lease }
}

// Release marks the row and touches nothing in the account, so re-enabling is a
// claim that creates nothing.
export async function handleRelayRelease(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method-not-allowed' }, 405)
  const body = await readJsonBody(request)
  if (body === undefined) return json({ ok: false, error: 'invalid-json' }, 400)
  const id = typeof body.id === 'string' ? body.id : ''
  const secret = typeof body.secret === 'string' ? body.secret : ''
  if (!ID_RE.test(id) || !SECRET_RE.test(secret)) return json({ ok: false, error: 'invalid-params' }, 400)
  const auth = await authenticatedLease(env, id, secret)
  if (auth.status !== 200) return json(auth.body, auth.status)
  try {
    await env.DB.prepare('UPDATE relay_leases SET state = \'released\', released_at = ?2 WHERE id = ?1').bind(id, Date.now()).run()
  } catch {
    return json({ ok: false, error: 'storage-unavailable' }, 503)
  }
  return json({ ok: true })
}

// Retire is the only path that removes a relay source: DNS, tunnel, then row;
// retries converge because removing an absent record is not an error.
export async function handleRelayRetire(request, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'method-not-allowed' }, 405)
  const body = await readJsonBody(request)
  if (body === undefined) return json({ ok: false, error: 'invalid-json' }, 400)
  const id = typeof body.id === 'string' ? body.id : ''
  const secret = typeof body.secret === 'string' ? body.secret : ''
  if (!ID_RE.test(id) || !SECRET_RE.test(secret)) return json({ ok: false, error: 'invalid-params' }, 400)
  const auth = await authenticatedLease(env, id, secret)
  if (auth.status !== 200) return json(auth.body, auth.status)
  const api = relayApiOf(env)
  if (api === undefined) return json({ ok: false, error: 'cf-api-unconfigured' }, 503)
  try {
    await removeLeaseSource(api, id, auth.lease.tunnel_id)
  } catch (error) {
    return cfFailure(error, 'retire failed for ' + id + ': ' + errorTextOf(error))
  }
  try {
    await env.DB.prepare('DELETE FROM relay_leases WHERE id = ?1').bind(id).run()
  } catch {
    return json({ ok: false, error: 'storage-unavailable' }, 503)
  }
  return json({ ok: true })
}

// Cron GC settles leases unseen for 90 days in retire order, at most
// LEASE_PRUNE_MAX_PER_TICK. A spent account budget ends the tick at once; a
// cooled account skips the query too. A tunnel that cannot be removed leaves
// its row in place, and an unconfigured Worker settles only rows with no
// account resource.
export async function pruneRelayLeases(env) {
  // The gate is the tick's answer, same as a 429 mid-tick: nothing can be removed.
  if (cfApiCooling()) {
    console.warn('relay control: lease GC skipped, the account request budget is cooling down')
    return { pruned: 0, rateLimited: true }
  }
  let stale
  try {
    stale = await env.DB.prepare('SELECT id, tunnel_id FROM relay_leases WHERE last_seen_at < ?1 LIMIT ?2')
      .bind(Date.now() - LEASE_TTL_MS, LEASE_PRUNE_MAX_PER_TICK).all()
  } catch {
    return { pruned: 0, rateLimited: false }
  }
  const rows = stale && Array.isArray(stale.results) ? stale.results : []
  if (rows.length === 0) return { pruned: 0, rateLimited: false }
  const api = relayApiOf(env)
  let pruned = 0
  let rateLimited = false
  for (const row of rows) {
    const tunnelId = typeof row.tunnel_id === 'string' ? row.tunnel_id : ''
    try {
      if (tunnelId === '') {
        await env.DB.prepare('DELETE FROM relay_leases WHERE id = ?1').bind(row.id).run()
        pruned += 1
        continue
      }
      if (api === undefined) continue
      await removeLeaseSource(api, row.id, tunnelId)
      await env.DB.prepare('DELETE FROM relay_leases WHERE id = ?1').bind(row.id).run()
      pruned += 1
    } catch (error) {
      // A spent budget is account-wide, so the tick ends and this row keeps its
      // tunnel id like the rows behind it.
      if (isCfRateLimited(error)) {
        rateLimited = true
        console.warn('relay control: lease GC stopped at ' + row.id + ' with the account request budget spent: ' + errorTextOf(error))
        break
      }
      // Any other failure belongs to this row; it keeps its tunnel id for the next tick.
    }
  }
  return { pruned, rateLimited }
}
