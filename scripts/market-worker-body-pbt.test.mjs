import test from 'node:test'
import assert from 'node:assert/strict'
import { readJsonCapped } from '../market/worker/src/body.js'
import { isKnownAsset } from '../market/worker/src/asset-allowlist.js'

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let z = state
    z = Math.imul(z ^ (z >>> 15), z | 1)
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
    return ((z ^ (z >>> 14)) >>> 0) / 0x100000000
  }
}

const CHARS = ['a', 'Z', 'é', 'Ж', '中', '文', '€', '\u{1D11E}']

test('readJsonCapped enforces exact UTF-8 byte bounds across 1/2/3/4-byte characters even when Content-Length lies', async () => {
  const rand = mulberry32(0xb0d701)
  for (let i = 0; i < 200; i += 1) {
    const len = Math.floor(rand() * 32)
    let value = ''
    for (let j = 0; j < len; j += 1) value += CHARS[Math.floor(rand() * CHARS.length)]
    const body = JSON.stringify({ v: value })
    const byteLength = Buffer.byteLength(body, 'utf8')
    const maxBytes = Math.max(1, byteLength + Math.floor(rand() * 11) - 5)
    // Intentionally under-report Content-Length to ensure post-read byte enforcement cannot be bypassed.
    const fakeReq = {
      headers: new Headers(rand() < 0.5 ? { 'content-length': '1' } : {}),
      async text() { return body },
    }
    const res = await readJsonCapped(fakeReq, maxBytes)
    if (byteLength > maxBytes) {
      assert.deepEqual(res, { ok: false, error: 'payload-too-large' }, `expected reject for byteLength=${byteLength} > maxBytes=${maxBytes}`)
    } else {
      assert.equal(res.ok, true)
      assert.deepEqual(res.value, { v: value })
    }
  }
})

test('isKnownAsset deduplicates concurrent cold manifest fetches and validates membership', async () => {
  let calls = 0
  const ASSETS = {
    async fetch(url) {
      calls += 1
      await Promise.resolve()
      const kind = String(url).includes('skins') ? 'skin-a'
        : String(url).includes('pets') ? 'pet-a'
          : String(url).includes('plugins') ? 'plugin-a'
            : 'preset-a'
      return new Response(JSON.stringify({ items: [{ id: kind }] }), { status: 200 })
    },
  }
  const env = { ASSETS }
  const results = await Promise.all([
    isKnownAsset(env, 'skin', 'skin-a'),
    isKnownAsset(env, 'skin', 'missing'),
    isKnownAsset(env, 'pet', 'pet-a'),
    isKnownAsset(env, 'plugin', 'plugin-a'),
    isKnownAsset(env, 'preset', 'preset-a'),
    isKnownAsset(env, 'preset', 'forged'),
    isKnownAsset(env, 'skin', 'skin-a'),
    isKnownAsset(env, 'pet', 'unknown'),
  ])
  assert.deepEqual(results, [true, false, true, true, true, false, true, false])
  // Exactly 4 manifest fetches (one per kind) instead of 8 * 4 = 32.
  assert.equal(calls, 4)
})
