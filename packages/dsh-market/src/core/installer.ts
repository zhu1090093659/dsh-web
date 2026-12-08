
import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { withIdentityEncoding } from '../http.ts'

export const MARKET_ORIGIN = 'https://dsh-market.com'

export const PROVENANCE_FILENAME = 'dsh-market.provenance.json'

/**
 * Install provenance: proof that the on-disk bytes are exactly what the
 * official market served. files maps each manifest-relative path to its
 * lowercase hex sha256.
 */
export interface InstallProvenance {
  version: 1
  source: typeof MARKET_ORIGIN
  kind: MarketKind
  id: string
  installedAt: string
  assetVersion?: string
  files: Record<string, string>
}

export const MANIFEST_MAX_BYTES = 1024 * 1024

/**
 * Max files one asset may declare. Frame-sequence (frames2d) pets are
 * per-frame image sets that legitimately run past a thousand files (issue
 * #1578), so the cap must clear the largest published asset; installer.test.ts
 * pins the exact value and scripts/market-build rejects any catalog entry that
 * crosses it, so content and installer policy cannot drift apart.
 */
export const MAX_FILES_PER_ASSET = 2000

export const FILE_MAX_BYTES = 200 * 1024 * 1024

/**
 * Per-attempt timeout (ms). 120 s rather than the old 30 s: the published
 * manifest alone is ~190 KiB and measured 68.5 s on a direct connection, so a
 * 30 s budget made a correct download look like a hang (issue #1941).
 */
export const FETCH_TIMEOUT_MS = 120_000

export const DEFAULT_INSTALL_RETRIES = 2

export const RETRY_BASE_DELAY_MS = 500

export type MarketKind = 'skin' | 'pet' | 'preset'

const KIND_DIR: Record<MarketKind, string> = {
  skin: 'skins',
  pet: 'pets',
  preset: 'agent-presets',
}

const KIND_MANIFEST: Record<MarketKind, string> = {
  skin: 'skins',
  pet: 'pets',
  preset: 'presets',
}

/** Asset id rule per kind: presets must match the official preset directory rule. */
const KIND_ID_RE: Record<MarketKind, RegExp> = {
  skin: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  pet: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  preset: /^[a-z0-9][a-z0-9-]*$/,
}

export interface MarketManifestItem {
  id: string
  files?: string[]
  [key: string]: unknown
}

export interface MarketManifest {
  items: MarketManifestItem[]
  [key: string]: unknown
}

export interface DownloadPlanEntry {
  rel: string
  url: string
}

const SAFE_REL_RE = /^[A-Za-z0-9._][A-Za-z0-9._\-/]{0,199}$/

export function isSafeRel(rel: string): boolean {
  if (typeof rel !== 'string' || !SAFE_REL_RE.test(rel)) return false
  if (rel.includes('..') || rel.includes('//') || rel.startsWith('/') || rel.endsWith('/')) return false
  return !rel.split('/').some((seg) => seg === '.' || seg === '')
}

export function assetBase(kind: MarketKind, id: string): string {
  return `${MARKET_ORIGIN}/assets/${KIND_MANIFEST[kind]}/${encodeURIComponent(id)}/`
}

export function planDownload(kind: MarketKind, id: string, files: readonly string[]): DownloadPlanEntry[] {
  if (!id || !KIND_ID_RE[kind].test(id)) {
    throw new Error(`invalid asset id: ${id}`)
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(`asset ${id} declares no files`)
  }
  if (files.length > MAX_FILES_PER_ASSET) {
    throw new Error(`asset ${id} declares too many files (${files.length}, max ${MAX_FILES_PER_ASSET})`)
  }
  const base = assetBase(kind, id)
  const plan: DownloadPlanEntry[] = []
  const seen = new Set<string>()
  for (const rel of files) {
    if (!isSafeRel(rel)) throw new Error(`unsafe manifest path: ${rel}`)
    if (seen.has(rel)) throw new Error(`duplicate manifest path: ${rel}`)
    seen.add(rel)
    plan.push({ rel, url: base + rel.split('/').map(encodeURIComponent).join('/') })
  }
  return plan
}

export function targetDir(dshHome: string, kind: MarketKind, id: string): string {
  return join(dshHome, KIND_DIR[kind], id)
}

export interface InstallOptions {
  dshHome: string
  force?: boolean
  fetchImpl?: typeof fetch
  manifestMaxBytes?: number
  fileMaxBytes?: number
  fetchTimeoutMs?: number
  retries?: number
  retryDelayMs?: number
}

export interface InstallResult {
  ok: true
  kind: MarketKind
  id: string
  files: number
  dest: string
}

export class MarketInstallError extends Error {
  readonly code: 'manifest' | 'download' | 'conflict' | 'write' | 'blocked'
  constructor(code: 'manifest' | 'download' | 'conflict' | 'write' | 'blocked', message: string) {
    super(message)
    this.code = code
  }
}

function isAbortError(err: unknown): boolean {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined
  return name === 'AbortError' || name === 'TimeoutError'
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/**
 * Whether a response is a Cloudflare managed challenge instead of the asset.
 * A proxy in front of dsh-market.com answers the origin's JSON with an HTML
 * challenge page (403 or 503, `cf-mitigated: challenge`, the origin's usual
 * `server: cloudflare`), which no retry can clear: the user has to switch
 * network or disable the proxy (issue #1941).
 */
function isCloudflareChallenge(res: Response): boolean {
  if (res.headers.get('cf-mitigated') === 'challenge') return true
  const server = res.headers.get('server') ?? ''
  return (res.status === 403 || res.status === 503) && server.toLowerCase().includes('cloudflare')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Fetch one manifest or asset URL with a hard per-attempt timeout and
 * exponential backoff. Timeouts, transport failures and transient HTTP
 * statuses are retried; a Cloudflare challenge and an ordinary 4xx are
 * terminal on the first answer, because repeating them only wastes the user's
 * time. The last attempt always throws a typed MarketInstallError.
 * @param url - the absolute URL to fetch.
 * @param fetchImpl - the fetch implementation (host fetch, or a test seam).
 * @param code - the error code an exhausted request reports.
 * @param what - the human name of the thing being fetched, used in messages.
 * @param timeoutMs - the per-attempt timeout.
 * @param retries - extra attempts after the first.
 * @param baseDelayMs - base delay of the backoff.
 * @returns the successful response.
 */
async function fetchAsset(
  url: string,
  fetchImpl: typeof fetch,
  code: 'manifest' | 'download',
  what: string,
  timeoutMs: number,
  retries: number,
  baseDelayMs: number,
): Promise<Response> {
  const attempts = Math.max(1, Math.floor(retries) + 1)
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= attempts
    // The host's built-in fetch loses content-encoding decompression once npm
    // undici loads; withIdentityEncoding keeps the market origin from
    // compressing at all (full rationale in shared/host/http.ts).
    let res: Response
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one request per attempt is the point of this loop.
      res = await fetchImpl(url, withIdentityEncoding({ signal: AbortSignal.timeout(timeoutMs) }))
    } catch (err) {
      if (isAbortError(err)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the backoff between retries is the point of this loop.
        if (!last) { await sleep(baseDelayMs * 3 ** (attempt - 1)); continue }
        throw new MarketInstallError(code, `${what} timed out after ${timeoutMs}ms (${attempt} attempt(s)): ${url}`)
      }
      // A transport failure (DNS, reset, TLS) is transient in practice; reserve
      // the retry budget for it instead of failing the whole install at once.
      // oxlint-disable-next-line eslint/no-await-in-loop -- the backoff between retries is the point of this loop.
      if (!last) { await sleep(baseDelayMs * 3 ** (attempt - 1)); continue }
      throw err
    }
    if (res.ok) return res
    if (isCloudflareChallenge(res)) {
      throw new MarketInstallError(
        'blocked',
        `Cloudflare challenge intercepted ${url} (HTTP ${res.status}): switch network or disable the proxy, then retry`,
      )
    }
    if (!last && isRetryableStatus(res.status)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the backoff between retries is the point of this loop.
      await sleep(baseDelayMs * 3 ** (attempt - 1))
      continue
    }
    throw new MarketInstallError(code, `${what} failed: ${res.status}`)
  }
}

/**
 * Read a response body capped at maxBytes: a Content-Length pre-check when
 * present, then a streaming count that cancels the body (and throws) once the
 * cap is crossed, so an unannounced oversized body never fully buffers.
 */
async function readBodyLimited(
  res: Response,
  maxBytes: number,
  code: 'manifest' | 'download',
  what: string,
  timeoutMs: number,
): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new MarketInstallError(code, `${what} exceeds ${maxBytes} bytes (content-length: ${declared})`)
  }
  const body = res.body
  if (body === null) {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new MarketInstallError(code, `${what} exceeds ${maxBytes} bytes (received: ${buf.byteLength})`)
    }
    return buf
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        throw new MarketInstallError(code, `${what} exceeds ${maxBytes} bytes (received: ${total})`)
      }
      chunks.push(value)
    }
  } catch (err) {
    if (isAbortError(err)) {
      throw new MarketInstallError(code, `read timed out after ${timeoutMs}ms: ${what}`)
    }
    throw err
  } finally {
    try { await reader.cancel() } catch {  }
  }
  return Buffer.concat(chunks, total)
}

async function fetchManifest(
  kind: MarketKind,
  fetchImpl: typeof fetch,
  maxBytes: number,
  timeoutMs: number,
  retries: number,
  baseDelayMs: number,
): Promise<MarketManifest> {
  const url = `${MARKET_ORIGIN}/manifest/${KIND_MANIFEST[kind]}.json`
  const res = await fetchAsset(url, fetchImpl, 'manifest', 'manifest fetch', timeoutMs, retries, baseDelayMs)
  const text = await readBodyLimited(res, maxBytes, 'manifest', `manifest ${url}`, timeoutMs)
  const data = JSON.parse(text.toString('utf8')) as MarketManifest
  if (!data || !Array.isArray(data.items)) throw new MarketInstallError('manifest', 'manifest shape invalid')
  return data
}

/**
 * Install one market asset into its DSH home directory (atomic, replace
 * with force). Throws MarketInstallError on any failure; an existing
 * directory is left untouched unless force is true and all files arrived.
 */
export async function installAsset(
  kind: MarketKind,
  id: string,
  options: InstallOptions,
): Promise<InstallResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const manifestMaxBytes = options.manifestMaxBytes ?? MANIFEST_MAX_BYTES
  const fileMaxBytes = options.fileMaxBytes ?? FILE_MAX_BYTES
  const fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS
  const retries = options.retries ?? DEFAULT_INSTALL_RETRIES
  const retryDelayMs = options.retryDelayMs ?? RETRY_BASE_DELAY_MS
  const manifest = await fetchManifest(kind, fetchImpl, manifestMaxBytes, fetchTimeoutMs, retries, retryDelayMs)
  const item = manifest.items.find((entry) => entry.id === id)
  if (!item) throw new MarketInstallError('manifest', `asset not in manifest: ${id}`)
  const plan = planDownload(kind, id, item.files ?? [])

  const dest = targetDir(options.dshHome, kind, id)
  let exists = false
  try {
    statSync(dest)
    exists = true
  } catch {
    exists = false
  }
  if (exists && options.force !== true) {
    throw new MarketInstallError('conflict', `destination already exists: ${dest}`)
  }

  // Staging lives in the destination's own parent with a dot prefix: one
  // volume (so the rename stays atomic) while scanners that list entries by
  // name never see a half-finished asset next to a real one (issue #1952).
  const tmp = join(
    dirname(dest),
    '.' + basename(dest) + '.install-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
  )
  try {
    mkdirSync(tmp, { recursive: true })
    const hashList: string[] = Array.from({ length: plan.length }, () => '')
    const createdDirs = new Set<string>()
    const concurrency = Math.min(12, Math.max(1, plan.length))
    let nextIndex = 0
    let failed = false
    let firstError: unknown
    const worker = async (): Promise<void> => {
      for (;;) {
        if (failed) return
        const index = nextIndex
        nextIndex += 1
        if (index >= plan.length) return
        const entry = plan[index]!
        try {
          const res = await fetchAsset(entry.url, fetchImpl, 'download', entry.url, fetchTimeoutMs, retries, retryDelayMs)
          if (failed) {
            await res.body?.cancel().catch(() => undefined)
            return
          }
          const buf = await readBodyLimited(res, fileMaxBytes, 'download', entry.url, fetchTimeoutMs)
          if (failed) return
          const segments = entry.rel.split('/')
          const target = join(tmp, ...segments)
          if (segments.length > 1) {
            const dirPath = join(tmp, ...segments.slice(0, -1))
            if (!createdDirs.has(dirPath)) {
              await mkdir(dirPath, { recursive: true })
              createdDirs.add(dirPath)
            }
          }
          if (failed) return
          await writeFile(target, buf)
          hashList[index] = createHash('sha256').update(buf).digest('hex')
        } catch (err) {
          if (!failed) {
            failed = true
            firstError = err
          }
          return
        }
      }
    }
    // Drain every worker before cleanup so in-flight writes cannot recreate tmp or trigger Windows EBUSY on rmSync.
    await Promise.allSettled(Array.from({ length: concurrency }, () => worker()))
    if (failed) throw firstError
    const hashes: Record<string, string> = {}
    for (let i = 0; i < plan.length; i += 1) {
      hashes[plan[i]!.rel] = hashList[i]!
    }
    const provenance: InstallProvenance = {
      version: 1,
      source: MARKET_ORIGIN,
      kind,
      id,
      installedAt: new Date().toISOString(),
      ...(typeof item.version === 'string' && item.version !== '' ? { assetVersion: item.version } : {}),
      files: hashes,
    }
    writeFileSync(join(tmp, PROVENANCE_FILENAME), JSON.stringify(provenance, null, 2) + '\n')
    if (exists) {
      rmSync(dest, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
    try {
      renameSync(tmp, dest)
    } catch {
      // Yield the event loop briefly for Windows handle release instead of busy-spinning.
      await new Promise<void>((resolve) => { setTimeout(resolve, 50) })
      renameSync(tmp, dest)
    }
  } catch (err) {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) } catch {  }
    if (err instanceof MarketInstallError) throw err
    throw new MarketInstallError('write', err instanceof Error ? err.message : String(err))
  }

  return { ok: true, kind, id, files: plan.length, dest }
}