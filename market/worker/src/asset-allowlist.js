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

async function loadIds(env) {
  const now = Date.now()
  if (cache.ids !== null && cache.source === env.ASSETS && now - cache.at < TTL_MS) return cache.ids
  const ids = new Set()
  for (const [kind, path] of Object.entries(MANIFEST_BY_KIND)) {
    const res = await env.ASSETS.fetch(new URL(path, 'https://dsh-market.com/')).catch(() => null)
    if (!res || res.status !== 200) return null
    const manifest = await res.json().catch(() => null)
    if (!manifest || !Array.isArray(manifest.items)) return null
    for (const item of manifest.items) {
      if (item && typeof item.id === 'string' && item.id) ids.add(kind + '\n' + item.id)
    }
  }
  cache = { at: now, ids, source: env.ASSETS }
  return ids
}

export async function isKnownAsset(env, kind, assetId) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return true
  const ids = await loadIds(env)
  if (ids === null) return true
  return ids.has(kind + '\n' + assetId)
}
