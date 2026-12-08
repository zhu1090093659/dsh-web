/**
 * Manifest-derived allowlist for anonymous writes: client-asserted asset ids
 * must name a served asset or scripted ids pollute the public stats. If the
 * ASSETS binding is unreadable, writes stay available rather than breaking
 * likes and installs service-wide.
 */

const MANIFEST_BY_KIND = {
  skin: '/manifest/skins.json',
  pet: '/manifest/pets.json',
  plugin: '/manifest/plugins.json',
  preset: '/manifest/presets.json',
}

const TTL_MS = 5 * 60 * 1000

/** Per-isolate cache keyed to the ASSETS binding identity, so a swapped binding never reuses a stale set. */
let cache = { at: 0, ids: null, source: null }
let inflight = null

async function fetchAllowlist(assets) {
  const entries = Object.entries(MANIFEST_BY_KIND)
  const manifests = await Promise.all(entries.map(async ([kind, path]) => {
    const res = await assets.fetch(new URL(path, 'https://dsh-market.com/')).catch(() => null)
    if (!res || res.status !== 200) return null
    const manifest = await res.json().catch(() => null)
    if (!manifest || !Array.isArray(manifest.items)) return null
    return [kind, manifest.items]
  }))
  const ids = new Set()
  for (const row of manifests) {
    if (row === null) return null
    const [kind, items] = row
    for (const item of items) {
      if (item && typeof item.id === 'string' && item.id) ids.add(kind + '\n' + item.id)
    }
  }
  return ids
}

async function loadIds(env) {
  const now = Date.now()
  if (cache.ids !== null && cache.source === env.ASSETS && now >= cache.at && now - cache.at < TTL_MS) return cache.ids
  if (inflight !== null && inflight.source === env.ASSETS) return inflight.promise
  const source = env.ASSETS
  const promise = fetchAllowlist(source).then((ids) => {
    if (ids !== null) cache = { at: Date.now(), ids, source }
    return ids
  }).finally(() => {
    if (inflight !== null && inflight.source === source) inflight = null
  })
  inflight = { source, promise }
  return promise
}

export async function isKnownAsset(env, kind, assetId) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return true
  const ids = await loadIds(env)
  if (ids === null) return true
  return ids.has(kind + '\n' + assetId)
}
