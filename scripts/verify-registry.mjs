#!/usr/bin/env node
/**
 * Assert published family versions resolve from npm with matching dist-tags,
 * tarball integrity and content coverage before the release smoke and GitHub Release.
 *
 * Per package and sweep, this gate verifies:
 *   1. Packument dist-tags.latest is valid semver and is not older than the
 *      target version (a newer concurrent release is accepted; an older tag
 *      on the feed is a stale-feed failure).
 *   2. Version document `<registry>/<name>/<version>` answers 200 and reports
 *      the expected name and version.
 *   3. `dist.tarball` bytes (fetched with Cache-Control: no-cache) match SRI
 *      `dist.integrity` (digest byte length checked against algorithm) and
 *      `dist.shasum` when present, and byte count matches Content-Length.
 *   4. Tar entries cover `dist.unpackedSize` and `dist.fileCount` without
 *      running past archive end, embedded package/package.json matches name
 *      and version, and dsh.bundle.patch (when declared) exists in the tarball.
 * With `legacy` enabled (default in the CLI), the frozen legacy aggregate feed
 * (`@linxin666/dsh-web-ui-all`) is checked at its own dist-tags.latest for tag,
 * integrity, coverage, manifest identity and dsh.migrate.to metadata.
 *
 * Usage:
 *   node scripts/verify-registry.mjs <x.y.z|vX.Y.Z> [--registry URL]
 *     [--attempts N] [--delay-ms M] [--timeout-ms M]
 *
 * Defaults: registry.npmjs.org, 60 attempts, 30s between attempts (~30 min),
 * 15s per request. Exit 0 when every check passes, 1 on verification failure,
 * 2 on usage errors.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import semver from 'semver'
import { walkFamilyPackages } from './lib/family-packages.mjs'
import { CURRENT_NAME, LEGACY_NAME } from './publish-legacy-aggregate.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')

export const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
export const DEFAULT_ATTEMPTS = 60
export const DEFAULT_DELAY_MS = 30_000
export const DEFAULT_TIMEOUT_MS = 15_000
export const SWEEP_CONCURRENCY = 4
export const DEFAULT_LEGACY_CHECK = Object.freeze({ name: LEGACY_NAME, migrateTo: CURRENT_NAME })

const SRI_DIGEST_BYTES = Object.freeze({ sha512: 64, sha384: 48, sha256: 32, sha1: 20 })
const NO_CACHE_HEADERS = Object.freeze({ 'Cache-Control': 'no-cache', Pragma: 'no-cache' })

export function packumentUrl(name, registry = DEFAULT_REGISTRY) {
  return registry.replace(/[/]+$/, '') + '/' + encodeURIComponent(name)
}

export function versionDocUrl(name, version, registry = DEFAULT_REGISTRY) {
  return registry.replace(/[/]+$/, '') + '/' + encodeURIComponent(name) + '/' + version
}

export function missingVersions(results) {
  return results.filter(result => result.ok !== true).map(result => result.name)
}

function parseSri(integrity) {
  if (typeof integrity !== 'string' || integrity.trim() === '') {
    return { ok: false, reason: 'missing dist.integrity' }
  }
  const tokens = integrity.trim().split(/\s+/)
  for (const token of tokens) {
    const dash = token.indexOf('-')
    if (dash <= 0) continue
    const alg = token.slice(0, dash)
    if (!Object.hasOwn(SRI_DIGEST_BYTES, alg)) continue
    const b64 = token.slice(dash + 1)
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      return { ok: false, reason: 'dist.integrity is not canonical base64: ' + alg }
    }
    const digest = Buffer.from(b64, 'base64')
    if (digest.length !== SRI_DIGEST_BYTES[alg] || digest.toString('base64') !== b64) {
      return { ok: false, reason: 'dist.integrity ' + alg + ' digest is ' + digest.length + ' bytes, expected ' + SRI_DIGEST_BYTES[alg] }
    }
    return { ok: true, alg, b64 }
  }
  return { ok: false, reason: 'dist.integrity has no supported hash algorithm' }
}

function tarString(buf, start, end) {
  return buf.subarray(start, end).toString('utf8').replace(/\0.*$/s, '').trim()
}

function tarSize(header) {
  if ((header[124] & 0x80) !== 0) {
    let value = 0n
    for (let i = 1; i < 12; i += 1) value = (value << 8n) | BigInt(header[124 + i])
    return Number(value)
  }
  const raw = tarString(header, 124, 136)
  if (raw === '') return 0
  if (!/^[0-7]+$/.test(raw)) return NaN
  return Number.parseInt(raw, 8)
}

export function inspectTarGz(bytes) {
  let raw
  try {
    raw = gunzipSync(bytes)
  } catch (error) {
    return { ok: false, reason: 'tarball gunzip failed: ' + (error instanceof Error ? error.message : String(error)) }
  }
  let offset = 0
  let files = 0
  let unpackedSize = 0
  let manifest = null
  const paths = new Set()
  let rootPrefix = ''
  let dirEntries = 0
  const overrideTypes = new Set(['x', 'g', 'L', 'K'])
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const size = tarSize(header)
    if (!Number.isSafeInteger(size) || size < 0) {
      return { ok: false, reason: 'tar header has invalid size at offset ' + offset }
    }
    const type = header[156]
    const nextOffset = offset + 512 + Math.ceil(size / 512) * 512
    if (nextOffset > raw.length) {
      return { ok: false, reason: 'tar entry extends past archive end (short coverage): declares ' + size + ' bytes, archive holds ' + (raw.length - offset - 512) + ' payload bytes' }
    }
    if (!overrideTypes.has(String.fromCharCode(type))) {
      const namePart = tarString(header, 0, 100)
      const prefix = tarString(header, 345, 500)
      let entryName = prefix === '' ? namePart : prefix + '/' + namePart
      if (entryName.startsWith('./')) entryName = entryName.slice(2)
      if (type === 0 || type === 48) {
        files += 1
        unpackedSize += size
        paths.add(entryName)
        if (entryName === 'package.json' || (entryName.endsWith('/package.json') && entryName.split('/').length === 2)) {
          rootPrefix = entryName === 'package.json' ? '' : entryName.slice(0, entryName.length - 'package.json'.length)
          try {
            manifest = JSON.parse(raw.subarray(offset + 512, offset + 512 + size).toString('utf8'))
          } catch (error) {
            return { ok: false, reason: 'embedded package.json is invalid JSON: ' + (error instanceof Error ? error.message : String(error)) }
          }
        }
      } else if (type === 53 || type === 5) {
        dirEntries += 1
      }
    }
    offset = nextOffset
  }
  if (manifest === null || typeof manifest !== 'object') {
    return { ok: false, reason: 'tarball lacks a root package.json entry' }
  }
  return { ok: true, files, dirEntries, unpackedSize, manifest, paths, rootPrefix }
}

export function verifyTarballBytes({ name, version, bytes, dist, expectedMigrateTo }) {
  if (dist === null || typeof dist !== 'object') {
    return { ok: false, reason: 'version document lacks dist metadata' }
  }
  const sri = parseSri(dist.integrity)
  if (!sri.ok) return sri
  const actualB64 = createHash(sri.alg).update(bytes).digest('base64')
  if (actualB64 !== sri.b64) {
    return { ok: false, reason: 'tarball integrity mismatch (' + sri.alg + '): bytes do not match dist.integrity' }
  }
  if (typeof dist.shasum === 'string' && dist.shasum !== '') {
    const sha1 = createHash('sha1').update(bytes).digest('hex')
    if (sha1 !== dist.shasum.toLowerCase()) {
      return { ok: false, reason: 'tarball shasum mismatch (sha1): bytes do not match dist.shasum' }
    }
  }
  const tar = inspectTarGz(bytes)
  if (!tar.ok) return tar
  if (typeof dist.unpackedSize === 'number' && tar.unpackedSize !== dist.unpackedSize) {
    return { ok: false, reason: 'tarball coverage mismatch: entries cover ' + tar.unpackedSize + ' bytes, dist.unpackedSize says ' + dist.unpackedSize }
  }
  // pnpm-packed metadata counts files, whereas npm packing a prebuilt tar
  // can also count explicit directory entries (legacy 0.3.6 has 9 files,
  // 2 dirs and fileCount 11); unpackedSize byte sum is exact in both.
  if (typeof dist.fileCount === 'number'
    && (tar.files > dist.fileCount || tar.files + tar.dirEntries < dist.fileCount)) {
    return { ok: false, reason: 'tarball entry count mismatch: ' + tar.files + ' files and ' + tar.dirEntries + ' dirs, dist.fileCount says ' + dist.fileCount }
  }
  if (tar.manifest.name !== name) {
    return { ok: false, reason: 'tarball manifest name ' + JSON.stringify(tar.manifest.name) + ' does not match expected ' + name }
  }
  if (tar.manifest.version !== version) {
    return { ok: false, reason: 'tarball manifest version ' + JSON.stringify(tar.manifest.version) + ' does not match expected ' + version }
  }
  if (expectedMigrateTo !== undefined && tar.manifest.dsh?.migrate?.to !== expectedMigrateTo) {
    return { ok: false, reason: 'tarball dsh.migrate.to is ' + JSON.stringify(tar.manifest.dsh?.migrate?.to) + ', expected ' + expectedMigrateTo }
  }
  const patch = tar.manifest.dsh?.bundle?.patch
  if (typeof patch === 'string' && patch !== '') {
    const cleanPatch = patch.startsWith('./') ? patch.slice(2) : patch
    const patchPath = tar.rootPrefix + cleanPatch
    if (!tar.paths.has(patchPath)) {
      return { ok: false, reason: 'tarball lacks declared bundle patch ' + patch }
    }
  }
  return { ok: true, reason: '' }
}

async function readResponseJson(res) {
  if (typeof res.json === 'function') return res.json()
  return JSON.parse(await res.text())
}

async function fetchTextOrIgnore(res) {
  try {
    if (typeof res.text === 'function') await res.text()
  } catch {
    return undefined
  }
  return undefined
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function fetchLatestTag({ name, registry = DEFAULT_REGISTRY, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch }) {
  try {
    const res = await fetchImpl(packumentUrl(name, registry), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: NO_CACHE_HEADERS,
    })
    if (!res.ok) {
      await fetchTextOrIgnore(res)
      return { ok: false, status: res.status, latest: '', reason: 'packument HTTP ' + res.status }
    }
    const data = await readResponseJson(res)
    const latest = data?.['dist-tags']?.latest
    if (typeof latest !== 'string' || !semver.valid(latest)) {
      return { ok: false, status: res.status, latest: typeof latest === 'string' ? latest : '', reason: 'packument dist-tags.latest is missing or not semver: ' + JSON.stringify(latest ?? null) }
    }
    return { ok: true, status: res.status, latest, reason: '' }
  } catch (error) {
    return { ok: false, status: 0, latest: '', reason: errorMessage(error) }
  }
}

export async function checkVersionAndTarball({
  name,
  version,
  registry = DEFAULT_REGISTRY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  expectedMigrateTo,
}) {
  try {
    const docRes = await fetchImpl(versionDocUrl(name, version, registry), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: NO_CACHE_HEADERS,
    })
    if (!docRes.ok) {
      await fetchTextOrIgnore(docRes)
      return { ok: false, status: docRes.status, reason: 'HTTP ' + docRes.status }
    }
    const doc = await readResponseJson(docRes)
    if (doc?.name !== name || doc?.version !== version) {
      return { ok: false, status: docRes.status, reason: 'version document identity ' + JSON.stringify([doc?.name ?? null, doc?.version ?? null]) + ' does not match ' + name + '@' + version }
    }
    const tarballUrl = doc?.dist?.tarball
    if (typeof tarballUrl !== 'string' || !/^https?:[/][/]/.test(tarballUrl)) {
      return { ok: false, status: docRes.status, reason: 'version document lacks a valid dist.tarball URL' }
    }
    const tarRes = await fetchImpl(tarballUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: NO_CACHE_HEADERS,
    })
    if (!tarRes.ok) {
      await fetchTextOrIgnore(tarRes)
      return { ok: false, status: tarRes.status, reason: 'tarball HTTP ' + tarRes.status }
    }
    const bytes = typeof tarRes.arrayBuffer === 'function'
      ? Buffer.from(await tarRes.arrayBuffer())
      : Buffer.from(await tarRes.text())
    const contentLength = typeof tarRes.headers?.get === 'function' ? tarRes.headers.get('content-length') : null
    if (contentLength !== null && contentLength !== undefined && /^[0-9]+$/.test(String(contentLength).trim())) {
      const declared = Number(String(contentLength).trim())
      if (declared !== bytes.length) {
        return { ok: false, status: tarRes.status, reason: 'tarball body is ' + bytes.length + ' bytes, Content-Length says ' + declared }
      }
    }
    const check = verifyTarballBytes({ name, version, bytes, dist: doc.dist, expectedMigrateTo })
    if (!check.ok) return { ok: false, status: tarRes.status, reason: check.reason }
    return { ok: true, status: tarRes.status, reason: '' }
  } catch (error) {
    return { ok: false, status: 0, reason: errorMessage(error) }
  }
}

async function probePackage({ name, version, registry, timeoutMs, fetchImpl }) {
  const tag = await fetchLatestTag({ name, registry, timeoutMs, fetchImpl })
  if (!tag.ok) return { name, ok: false, status: tag.status, reason: tag.reason, latest: tag.latest }
  if (semver.valid(version) && semver.lt(tag.latest, version)) {
    return {
      name,
      ok: false,
      status: tag.status,
      latest: tag.latest,
      reason: 'stale feed: dist-tags.latest ' + tag.latest + ' is older than release ' + version,
    }
  }
  const check = await checkVersionAndTarball({ name, version, registry, timeoutMs, fetchImpl })
  return { name, ok: check.ok, status: check.status, reason: check.reason, latest: tag.latest }
}

async function probeLegacy({ legacy, registry, timeoutMs, fetchImpl }) {
  const tag = await fetchLatestTag({ name: legacy.name, registry, timeoutMs, fetchImpl })
  if (!tag.ok) return { name: legacy.name, ok: false, status: tag.status, reason: tag.reason, latest: tag.latest, legacy: true }
  const check = await checkVersionAndTarball({
    name: legacy.name,
    version: tag.latest,
    registry,
    timeoutMs,
    fetchImpl,
    expectedMigrateTo: legacy.migrateTo,
  })
  return { name: legacy.name, ok: check.ok, status: check.status, reason: check.reason, latest: tag.latest, legacy: true }
}

export async function sweepOnce({
  packages,
  version,
  registry = DEFAULT_REGISTRY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  legacy = null,
}) {
  const jobs = packages.map(name => () => probePackage({ name, version, registry, timeoutMs, fetchImpl }))
  if (legacy !== null && legacy !== undefined) {
    jobs.push(() => probeLegacy({ legacy, registry, timeoutMs, fetchImpl }))
  }
  const results = Array.from({ length: jobs.length })
  for (let start = 0; start < jobs.length; start += SWEEP_CONCURRENCY) {
    const end = Math.min(start + SWEEP_CONCURRENCY, jobs.length)
    const batch = await Promise.all(jobs.slice(start, end).map(job => job()))
    for (let i = 0; i < batch.length; i += 1) results[start + i] = batch[i]
  }
  return results
}

export async function assertPublished({
  packages,
  version,
  registry = DEFAULT_REGISTRY,
  attempts = DEFAULT_ATTEMPTS,
  delayMs = DEFAULT_DELAY_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  legacy = null,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = () => {},
}) {
  let results = []
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    results = await sweepOnce({ packages, version, registry, timeoutMs, fetchImpl, legacy })
    const missing = missingVersions(results)
    if (missing.length === 0) {
      log('[verify-registry] attempt ' + attempt + ': all ' + results.length + ' package targets pass dist-tags, integrity and coverage checks')
      return results
    }
    log('[verify-registry] attempt ' + attempt + '/' + attempts + ': ' + missing.length + ' failing ('
      + results.filter(result => result.ok !== true).map(result => result.name + ' ' + result.reason).join(', ') + ')')
    if (attempt < attempts) await sleep(delayMs)
  }
  return results
}

export function familyPackages(root = REPO_ROOT) {
  const out = []
  for (const { pkgPath } of walkFamilyPackages(root)) {
    let pkg
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    } catch {
      continue
    }
    if (pkg.private === true || typeof pkg.name !== 'string') continue
    out.push({ name: pkg.name, pkgPath })
  }
  return out
}

function parseArgs(argv) {
  const options = { version: '', registry: DEFAULT_REGISTRY, attempts: DEFAULT_ATTEMPTS, delayMs: DEFAULT_DELAY_MS, timeoutMs: DEFAULT_TIMEOUT_MS }
  const rest = [...argv]
  const value = flag => {
    const index = rest.indexOf(flag)
    if (index === -1) return undefined
    const raw = rest[index + 1]
    rest.splice(index, 2)
    return raw
  }
  const registry = value('--registry')
  const attempts = value('--attempts')
  const delayMs = value('--delay-ms')
  const timeoutMs = value('--timeout-ms')
  if (registry !== undefined) options.registry = registry
  if (attempts !== undefined) options.attempts = Number(attempts)
  if (delayMs !== undefined) options.delayMs = Number(delayMs)
  if (timeoutMs !== undefined) options.timeoutMs = Number(timeoutMs)
  options.version = rest[0] ?? ''
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const match = /^v?([0-9]+[.][0-9]+[.][0-9]+)$/.exec(options.version)
  if (match === null) {
    console.error('usage: node scripts/verify-registry.mjs <x.y.z | vX.Y.Z> [--registry URL] [--attempts N] [--delay-ms M] [--timeout-ms M]')
    process.exit(2)
  }
  if (!Number.isInteger(options.attempts) || options.attempts < 1
    || !Number.isInteger(options.delayMs) || options.delayMs < 0
    || !Number.isInteger(options.timeoutMs) || options.timeoutMs < 1) {
    console.error('usage: attempts >= 1, delay-ms >= 0, timeout-ms >= 1')
    process.exit(2)
  }
  const version = match[1]
  const packages = familyPackages()
  if (packages.length === 0) {
    console.error('no publishable family package found under packages/')
    process.exit(1)
  }
  const results = await assertPublished({
    packages: packages.map(pkg => pkg.name),
    version,
    registry: options.registry,
    attempts: options.attempts,
    delayMs: options.delayMs,
    timeoutMs: options.timeoutMs,
    legacy: DEFAULT_LEGACY_CHECK,
    log: message => console.log(message),
  })
  const byName = new Map(results.filter(result => result.legacy !== true).map(result => [result.name, result]))
  let failed = false
  for (const pkg of packages) {
    const result = byName.get(pkg.name)
    if (result !== undefined && result.ok === true) continue
    failed = true
    console.error('::error file=' + pkg.pkgPath + '::' + pkg.name + '@' + version + ' failed registry verification on ' + options.registry
      + ' (' + (result === undefined ? 'not probed' : result.reason) + ')')
  }
  const legacyResult = results.find(result => result.legacy === true)
  if (legacyResult !== undefined && legacyResult.ok !== true) {
    failed = true
    console.error('::error::legacy aggregate ' + legacyResult.name + ' (dist-tags.latest ' + (legacyResult.latest || 'unresolved') + ') failed registry verification on ' + options.registry + ': ' + legacyResult.reason)
  }
  if (failed) {
    console.error('[verify-registry] FAILED: registry dist-tags, tarball integrity or content coverage did not verify at ' + version)
    console.error('[verify-registry] A publish the registry has staged but not yet promoted reads as a miss for'
      + ' longer than this window. Confirm before assuming a lost publish: a re-publish of the same version answers'
      + ' HTTP 409 "Cannot publish over previously staged version", and the version document starts answering 200'
      + ' once promotion lands. Do not re-push the release tag; if the version resolves later, complete the skipped'
      + ' mount smoke and GitHub Release for the existing tag instead.')
    process.exit(1)
  }
  console.log('[verify-registry] all ' + packages.length + ' family packages at ' + version + ' (dist-tags.latest, tarball integrity, coverage) and legacy '
    + DEFAULT_LEGACY_CHECK.name + '@' + (legacyResult?.latest ?? '') + ' verified on ' + options.registry)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error('::error::verify-registry crashed: ' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  })
}
