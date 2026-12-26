import { compareReleaseVersions, isReleaseVersion } from '../core/update.ts'
import { buildAggregatedUpdateNotes, inReleaseInterval, type UsageUpdateNotesResult } from '../core/update-notes.ts'
import { withIdentityEncoding } from './http.ts'

export const GITHUB_RELEASES_NOTES_URL = 'https://api.github.com/repos/zhu1090093659/dsh-web/releases?per_page=50'
export const NPM_PACKUMENT_URL = 'https://registry.npmjs.org/@linxin666%2Fdsh-web-all'
export const JSDELIVR_RELEASE_NOTE_BASE = 'https://cdn.jsdelivr.net/gh/zhu1090093659/dsh-web@dev/docs/release-notes/'
export const RAW_RELEASE_NOTE_BASE = 'https://raw.githubusercontent.com/zhu1090093659/dsh-web/dev/docs/release-notes/'
export const NOTES_CACHE_MS = 30 * 60 * 1000

const NOTES_TIMEOUT_MS = 8_000
const GITHUB_MAX_BYTES = 8 * 1024 * 1024
const PACKUMENT_MAX_BYTES = 8 * 1024 * 1024
const NOTE_FILE_MAX_BYTES = 256 * 1024
const MAX_FALLBACK_VERSIONS = 30
const FETCH_CONCURRENCY = 4

async function discardBody(response: Response): Promise<void> {
  if (response.body !== null) await response.body.cancel().catch(() => {})
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string | undefined> {
  const contentLength = Number(response.headers.get('content-length') ?? '0')
  if (!response.ok || (Number.isFinite(contentLength) && contentLength > maxBytes)) {
    await discardBody(response)
    return undefined
  }
  if (response.body === null) return undefined
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } catch {
    await reader.cancel().catch(() => {})
    return undefined
  }
}

interface NotesSourceData {
  notes: Array<{ version: string; markdown: string }>
  expectedVersions: string[]
}

function sortedDescending(versions: Iterable<string>): string[] {
  return [...new Set(versions)].sort((a, b) => compareReleaseVersions(b, a) ?? 0)
}

export interface UsageReleaseNotesLoaderOptions {
  fetchImpl?: typeof fetch
  now?: () => number
  cacheMs?: number
}

export function createUsageReleaseNotesLoader(
  options: UsageReleaseNotesLoaderOptions = {},
): (current: string, latest: string | null) => Promise<UsageUpdateNotesResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const cacheMs = options.cacheMs ?? NOTES_CACHE_MS
  const cache = new Map<string, { at: number; value: UsageUpdateNotesResult }>()
  const inflight = new Map<string, Promise<UsageUpdateNotesResult>>()

  const fetchText = async (url: string, headers: Record<string, string>, maxBytes: number): Promise<string | undefined> => {
    try {
      const response = await fetchImpl(url, withIdentityEncoding({
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(NOTES_TIMEOUT_MS),
      }))
      return await readBoundedText(response, maxBytes)
    } catch {
      return undefined
    }
  }

  const fromGithub = async (current: string, latest: string): Promise<NotesSourceData | undefined> => {
    const text = await fetchText(GITHUB_RELEASES_NOTES_URL, {
      'user-agent': 'dsh-usage',
      accept: 'application/vnd.github+json',
    }, GITHUB_MAX_BYTES)
    if (text === undefined) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return undefined
    }
    if (!Array.isArray(parsed)) return undefined
    const inRangeTags: string[] = []
    const bodyByVersion = new Map<string, string>()
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') continue
      const release = item as { tag_name?: unknown; draft?: unknown; body?: unknown }
      if (release.draft === true || typeof release.tag_name !== 'string') continue
      const version = release.tag_name.startsWith('v') ? release.tag_name.slice(1) : release.tag_name
      if (!isReleaseVersion(version) || !inReleaseInterval(current, latest, version)) continue
      inRangeTags.push(version)
      if (typeof release.body === 'string' && release.body.trim() !== '') bodyByVersion.set(version, release.body)
    }
    const notes = sortedDescending(inRangeTags)
      .filter(version => bodyByVersion.has(version))
      .map(version => ({ version, markdown: bodyByVersion.get(version)! }))
    if (notes.length === 0) return undefined
    const expectedVersions = sortedDescending([...inRangeTags, latest])
    return { notes, expectedVersions }
  }

  const fetchNoteFile = async (version: string): Promise<{ version: string; markdown: string } | undefined> => {
    const fileName = `v${version}.md`
    const cdn = await fetchText(`${JSDELIVR_RELEASE_NOTE_BASE}${fileName}`, { accept: 'text/plain, text/markdown, */*' }, NOTE_FILE_MAX_BYTES)
    if (cdn !== undefined && cdn.trim() !== '') return { version, markdown: cdn }
    const raw = await fetchText(`${RAW_RELEASE_NOTE_BASE}${fileName}`, { accept: 'text/plain, text/markdown, */*' }, NOTE_FILE_MAX_BYTES)
    if (raw !== undefined && raw.trim() !== '') return { version, markdown: raw }
    return undefined
  }

  const fromFallback = async (current: string, latest: string): Promise<NotesSourceData | undefined> => {
    const packText = await fetchText(NPM_PACKUMENT_URL, { accept: 'application/vnd.npm.install-v1+json' }, PACKUMENT_MAX_BYTES)
    let versionsInRange: string[] | undefined
    if (packText !== undefined) {
      try {
        const pack = JSON.parse(packText) as { versions?: unknown }
        if (pack !== null && typeof pack === 'object' && pack.versions !== null && typeof pack.versions === 'object') {
          versionsInRange = Object.keys(pack.versions as Record<string, unknown>)
            .filter(version => inReleaseInterval(current, latest, version))
        }
      } catch {
      }
    }
    const expectedVersions = versionsInRange !== undefined
      ? sortedDescending([...versionsInRange, latest]).slice(0, MAX_FALLBACK_VERSIONS)
      : [latest]
    const results = new Map<string, { version: string; markdown: string }>()
    let cursor = 0
    const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, expectedVersions.length) }, async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        const version = expectedVersions[index]
        if (version === undefined) return
        const note = await fetchNoteFile(version)
        if (note !== undefined) results.set(version, note)
      }
    })
    await Promise.all(workers)
    const notes = expectedVersions
      .filter(version => results.has(version))
      .map(version => results.get(version)!)
    if (notes.length === 0) return undefined
    return { notes, expectedVersions }
  }

  return async (current: string, latest: string | null): Promise<UsageUpdateNotesResult> => {
    if (latest === null || !isReleaseVersion(current) || !isReleaseVersion(latest) || (compareReleaseVersions(current, latest) ?? 0) >= 0) {
      return { ok: true, ...buildAggregatedUpdateNotes({ current, latest, notes: [] }) }
    }
    const key = `${current}->${latest}`
    const hit = cache.get(key)
    if (hit !== undefined && now() - hit.at < cacheMs) return hit.value
    const existing = inflight.get(key)
    if (existing !== undefined) return existing
    const run = (async (): Promise<UsageUpdateNotesResult> => {
      const primary = await fromGithub(current, latest)
      const data = primary ?? await fromFallback(current, latest)
      if (data === undefined) {
        return { ok: false, error: 'release notes are temporarily unavailable from all sources' }
      }
      return {
        ok: true,
        ...buildAggregatedUpdateNotes({
          current,
          latest,
          notes: data.notes,
          expectedVersions: data.expectedVersions,
          maxVersions: MAX_FALLBACK_VERSIONS,
        }),
      }
    })()
    inflight.set(key, run)
    try {
      const result = await run
      if (result.ok) cache.set(key, { at: now(), value: result })
      return result
    } finally {
      if (inflight.get(key) === run) inflight.delete(key)
    }
  }
}
