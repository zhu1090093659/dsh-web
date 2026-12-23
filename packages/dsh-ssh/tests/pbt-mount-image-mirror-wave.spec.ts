import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import * as vm from 'node:vm'
import { isDeepStrictEqual } from 'node:util'
import * as zlib from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { arb, createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { mountOnce } from '../src/mount-once.ts'
import { agentsHome, dshHome, expandHome, resolveAgentsHome, resolveDshHome } from '../src/dsh-home.ts'
import { RemoteSessionMirror } from '../src/remote-projects/mirror.ts'
import type { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import {
  buildImageReadStdin,
  decodeFramedEnvelope,
  type RemoteImageReadInput,
  type RemoteImageReadOutput,
} from '../src/remote-projects/remote-scripts.ts'
import { installMirrorPromptInterception } from '../src/client/remote-projects/mirror-prompt.ts'
import { installMirrorSessionActions } from '../src/client/remote-projects/mirror-session-actions.ts'
import {
  activeArchiveFailure,
  toRpcError,
  toWorkspaceArchiveError,
} from '../src/client/remote-projects/session-action-utils.ts'
import type { RemoteProjectsApi, RemoteProjectsController } from '../src/client/remote-projects/controller.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ssh-pbt-mim-'))
  tempDirs.push(dir)
  return dir
}

function oracleMatches(got: unknown, expected: unknown): boolean {
  return isDeepStrictEqual(got, expected)
}

function weightedOneOf<T>(spec: ReadonlyArray<readonly [Arbitrary<T>, number]>): Arbitrary<T> {
  const branches: Array<Arbitrary<T>> = []
  for (const [item, weight] of spec) for (let i = 0; i < weight; i++) branches.push(item)
  return arb.oneOf(...branches)
}

function edgeTextArb(extra: readonly string[] = []): Arbitrary<string> {
  const faces = [
    '', '   ', '-1', '-c', '--', '0', '0x10', '2e3', '\n', '\r\n', '\\', '"', '\t',
    '\u{4e2d}\u{6587}', '\u{1F600}', '\u{1F680}', 'a/b', '~/x', 'x'.repeat(260), ...extra,
  ]
  const alpha = ['a', 'b', ' ', '-', '_', '/', '.', ':', '\n', '"', '\u{4e2d}', '0'].join('')
  return weightedOneOf([
    [arb.constantFrom(...faces), 5],
    [arb.string(alpha, 0, 48), 2],
  ])
}

function refJoin(parts: readonly string[]): string {
  const nonEmpty = parts.filter(x => x !== '')
  const joined = nonEmpty.join('/')
  const isAbs = joined.startsWith('/')
  const st: string[] = []
  for (const s of joined.split('/')) {
    if (s === '' || s === '.') continue
    if (s === '..') {
      if (st.length > 0 && st[st.length - 1] !== '..') st.pop()
      else if (!isAbs) st.push(s)
    } else st.push(s)
  }
  let out = (isAbs ? '/' : '') + st.join('/')
  if (out === '') out = '.'
  const last = nonEmpty[nonEmpty.length - 1] ?? ''
  if (last.endsWith('/') && out !== '/' && !out.endsWith('/')) out += '/'
  return out
}

interface InlinePartRecipe {
  mode: number
  prefix: string
  kind: string
  len: number
  wrap: boolean
}

function partRecipeArb(): Arbitrary<InlinePartRecipe> {
  return arb.record({
    mode: weightedOneOf([[arb.integer(0, 7), 4], [arb.integer(0, 7), 1]]),
    prefix: arb.constantFrom('data:image/png;base64,', 'DATA:image/png;base64,', 'DaTa:image/jpeg;base64,', 'data:application/octet-stream;base64,', 'DATA:', '', 'data:,image/png,') as Arbitrary<string>,
    kind: arb.constantFrom('png', 'jpeg', 'gif87', 'gif89', 'webp', 'bad', 'shortpng'),
    len: weightedOneOf([[arb.constantFrom(8, 11, 12, 16, 64, 65535, 65536, 65537, 70000), 3], [arb.integer(1, 200), 1]]),
    wrap: arb.boolean(),
  })
}

function buildPartFromRecipe(r: InlinePartRecipe): unknown {
  if (r.mode === 7) {
    const raw = makeImageBytes('png', 16).toString('base64')
    return { image_url: { url: '' }, url: 'data:image/png;base64,' + raw }
  }
  let b64 = makeImageBytes(r.kind, r.len).toString('base64')
  if (r.wrap) {
    const chunks: string[] = []
    for (let i = 0; i < b64.length; i += 61) chunks.push(b64.slice(i, i + 61))
    b64 = chunks.join(' \n')
  }
  const text = r.prefix + b64
  switch (r.mode) {
    case 0: return { data: text }
    case 1: return { data: '', source: { data: text } }
    case 2: return { source: { data: text } }
    case 3: return { image_url: { url: text } }
    case 4: return { image_url: text }
    case 5: return { url: text }
    default: return { data: '', source: { data: '' }, image_url: { url: '' } }
  }
}

interface InlineEventSpec {
  seq: number
  layout: number
  parts: InlinePartRecipe[]
}

function inlineEventsArb(): Arbitrary<InlineEventSpec[]> {
  return arb.array(arb.record({
    seq: arb.integer(0, 4),
    layout: arb.integer(0, 4),
    parts: arb.array(partRecipeArb(), 0, 4),
  }), 1, 7)
}

function buildInlineJsonl(events: readonly InlineEventSpec[]): string {
  const lines: string[] = [JSON.stringify({ type: 'session', version: 4, id: 'sess-img' })]
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    const parts = e.parts.map(buildPartFromRecipe)
    const data = e.layout === 0 ? { content: parts }
      : e.layout === 1 ? { message: { content: parts } }
        : e.layout === 2 ? { content: [], message: { content: parts } }
          : e.layout === 3 ? { content: 'not-array', message: { content: parts } }
            : { content: parts, message: { content: [] } }
    if (i % 3 === 1) lines.push('  ', '{"unterminated":')
    if (i % 4 === 2) lines.push('null', '42')
    lines.push(JSON.stringify({ type: 'user/message', seq: e.seq, time: 1700000000000 + i, data }))
  }
  return lines.join('\n') + '\n'
}

function refScriptDshHome(inputHome: string | undefined, envHome: string | undefined, home: string): string {
  const chosen = inputHome || envHome || '~/.dsh'
  return refScriptExpandHome(chosen, home)
}

function lookupFakeKind(fs: FakeFs, absResolved: string): { kind: 'missing' | 'dir' | 'file'; entry?: { data: Buffer; statSize?: number } } {
  const canon = path.resolve(process.cwd(), absResolved)
  const entry = fs.files.get(canon)
  if (entry !== undefined) return { kind: 'file', entry }
  if (fs.dirs.has(canon)) return { kind: 'dir' }
  return { kind: 'missing' }
}

function refNonInlineImage(input: RemoteImageReadInput, fs: FakeFs, envHome: string | undefined): ExpectedImage {
  const maxBytes = refMaxBytes(input.maxBytes)
  if (input.source === 'path') {
    const rawPath = String(input.path || '')
    if (!refRasterExt(rawPath)) return imgError(400, 'unsupported image extension')
    const expanded = refScriptExpandHome(rawPath, fs.home)
    const resolved = path.isAbsolute(expanded)
      ? expanded
      : input.cwd ? path.resolve(refScriptExpandHome(String(input.cwd), fs.home), expanded) : null
    if (resolved === null) return imgError(400, 'cwd required for relative image path')
    const found = lookupFakeKind(fs, resolved)
    return refReadBufferFile(found.kind, found.entry, maxBytes)
  }
  if (input.source === 'attachment') {
    const rawId = String(input.attachmentId || '')
    if (!refValidAttachmentId(rawId)) return imgError(400, 'invalid attachmentId')
    const hex = rawId.slice(7)
    const dsh = refScriptDshHome(input.dshHome, envHome, fs.home)
    const objPath = refJoin([dsh, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex])
    const found = lookupFakeKind(fs, objPath)
    return refReadBufferFile(found.kind, found.entry, maxBytes)
  }
  return imgError(400, 'unsupported image source')
}
interface WsFileSpec {
  name: string
  kind: string
  viaLinkOutside: boolean
}

interface WsSpec {
  name: string
  hasSessionDir: boolean
  files: WsFileSpec[]
}

function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const item of items) {
    const k = keyOf(item)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out
}

function workspacesArb(): Arbitrary<WsSpec[]> {
  const fileArb: Arbitrary<WsFileSpec> = arb.record({
    name: arb.constantFrom('session.v4.jsonl', 'session.v10.jsonl', 'session.v2.jsonl', 'session.jsonl', 'session.v6.jsonl.zstd', 'notes.txt', 'session.vx.jsonl', 'other.jsonl'),
    kind: arb.constantFrom('png', 'jpeg', 'gif89', 'webp', 'bad'),
    viaLinkOutside: arb.constantFrom(false, false, false, true),
  })
  const wsArb: Arbitrary<WsSpec> = arb.record({
    name: arb.constantFrom('ws-b', 'ws-a', '.hidden-ws', 'ws-c', '-ws', 'ws-d'),
    hasSessionDir: arb.boolean(),
    files: arb.map(arb.array(fileArb, 0, 4), list => uniqueBy(list, f => f.name)),
  })
  return arb.map(arb.array(wsArb, 1, 5), list => uniqueBy(list, w => w.name))
}

const K16_SID = 'sess-k16'

function buildSessionFileText(kind: string): string {
  const b64 = makeImageBytes(kind, 32).toString('base64')
  return JSON.stringify({ type: 'session', version: 4, id: K16_SID }) + '\n'
    + JSON.stringify({ seq: 3, data: { content: [{ data: 'data:image/png;base64,' + b64 }] } }) + '\n'
}

function outsidePathFor(rootReal: string, wsName: string, fileName: string): string {
  void rootReal
  return refJoin(['/outside-escape', wsName, fileName])
}

function buildWorkspaceFs(dsh: string, home: string, workspaces: readonly WsSpec[]): FakeFs {
  const fs = newFakeFs(process.cwd(), home)
  const rootReal = path.resolve(process.cwd(), refJoin([dsh, 'sessions']))
  addFakeDir(fs, rootReal)
  for (const ws of workspaces) {
    const wsDir = refJoin([rootReal, ws.name])
    addFakeDir(fs, wsDir)
    if (!ws.hasSessionDir) continue
    const sDir = refJoin([wsDir, K16_SID])
    addFakeDir(fs, sDir)
    for (const f of ws.files) {
      const text = Buffer.from(buildSessionFileText(f.kind), 'utf8')
      const zstdSync = (zlib as unknown as { zstdCompressSync: (b: Buffer) => Buffer }).zstdCompressSync
      const bytes = f.name.endsWith('.zstd') ? zstdSync(text) : text
      const target = refJoin([sDir, f.name])
      const canonTarget = path.resolve(process.cwd(), target)
      addFakeFile(fs, target, bytes)
      if (f.viaLinkOutside) {
        const outside = outsidePathFor(rootReal, ws.name, f.name)
        addFakeFile(fs, outside, bytes)
        fs.files.delete(canonTarget)
        fs.links.set(canonTarget, path.resolve(process.cwd(), outside))
      }
    }
  }
  return fs
}

// Oracle: workspace order, hidden skip, filename priority and symlink containment
function refInlineFindExpected(dsh: string, workspaces: readonly WsSpec[], maxBytesInput: unknown): ExpectedImage {
  const rootReal = path.resolve(process.cwd(), refJoin([dsh, 'sessions']))
  const names = workspaces.map(w => w.name).filter(n => !n.startsWith('.')).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
  for (const name of names) {
    const ws = workspaces.find(w => w.name === name)
    if (ws === undefined || !ws.hasSessionDir) continue
    const candidates = ws.files.map(f => f.name).filter(refIsJsonlName).sort((a, b) => a < b ? 1 : a > b ? -1 : 0)
    for (const fileName of candidates) {
      const file = ws.files.find(f => f.name === fileName)
      if (file === undefined) continue
      const insidePath = refJoin([rootReal, ws.name, K16_SID, fileName])
      const realCand = file.viaLinkOutside ? outsidePathFor(rootReal, ws.name, fileName) : insidePath
      if (!refIsInside(rootReal, realCand)) continue
      return refInlineFromText(buildSessionFileText(file.kind), 3, 0, refMaxBytes(maxBytesInput))
    }
  }
  return imgError(404, 'session not found')
}

interface FakeFs {
  cwd: string
  home: string
  files: Map<string, { data: Buffer; statSize?: number }>
  dirs: Set<string>
  links: Map<string, string>
}

function newFakeFs(cwd: string, home: string): FakeFs {
  void cwd
  const realCwd = process.cwd()
  const fs: FakeFs = { cwd: realCwd, home, files: new Map(), dirs: new Set(['/']), links: new Map() }
  fs.dirs.add(realCwd)
  return fs
}

function addFakeDir(fs: FakeFs, rawPath: string): void {
  let cur = path.resolve(fs.cwd, rawPath)
  while (!fs.dirs.has(cur)) {
    fs.dirs.add(cur)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
}

function addFakeFile(fs: FakeFs, rawPath: string, data: Buffer, statSize?: number): string {
  const p = path.resolve(fs.cwd, rawPath)
  addFakeDir(fs, path.dirname(p))
  fs.files.set(p, statSize === undefined ? { data } : { data, statSize })
  return p
}

function fakeRealpath(fs: FakeFs, rawPath: string): string {
  let cur = path.resolve(fs.cwd, String(rawPath))
  for (let hop = 0; hop < 16; hop++) {
    const link = fs.links.get(cur)
    if (link !== undefined) {
      cur = path.resolve(fs.cwd, link)
      continue
    }
    if (fs.files.has(cur) || fs.dirs.has(cur)) return cur
    throw new Error('ENOENT: ' + cur)
  }
  throw new Error('ELOOP')
}

function runImageScript(input: RemoteImageReadInput, fs: FakeFs, env: Record<string, string | undefined>): RemoteImageReadOutput {
  let written = ''
  const fsApi = {
    realpathSync: (p: string): string => fakeRealpath(fs, p),
    readdirSync: (p: string): string[] => {
      const r = fakeRealpath(fs, p)
      if (!fs.dirs.has(r)) throw new Error('ENOTDIR: ' + r)
      const prefix = r.endsWith(path.sep) ? r : r + path.sep
      const names = new Set<string>()
      const collect = (full: string): void => {
        if (!full.startsWith(prefix)) return
        const rest = full.slice(prefix.length)
        if (rest !== '' && !rest.includes(path.sep)) names.add(rest)
      }
      for (const d of fs.dirs) collect(d)
      for (const f of fs.files.keys()) collect(f)
      for (const l of fs.links.keys()) collect(l)
      return [...names]
    },
    statSync: (p: string) => {
      const r = fakeRealpath(fs, p)
      const entry = fs.files.get(r)
      if (entry !== undefined) return { isFile: () => true, size: entry.statSize ?? entry.data.byteLength }
      return { isFile: () => false, size: 4096 }
    },
    readFileSync: (p: string): Buffer => {
      const entry = fs.files.get(fakeRealpath(fs, p))
      if (entry === undefined) throw new Error('EISDIR')
      return entry.data
    },
  }
  const sandbox = {
    Buffer,
    process: {
      env,
      cwd: () => fs.cwd,
      stdout: {
        write: (chunk: string) => {
          written += String(chunk)
          return true
        },
      },
    },
    require: (id: string): unknown => {
      if (id === 'node:fs') return fsApi
      if (id === 'node:path') return path
      if (id === 'node:os') return { homedir: () => fs.home }
      if (id === 'node:zlib') return zlib
      if (id === 'node:child_process') return { spawnSync: () => ({ status: 1, stdout: Buffer.alloc(0) }) }
      throw new Error('unexpected module ' + id)
    },
  }
  vm.runInNewContext(buildImageReadStdin(input), sandbox, { timeout: 2000 })
  return decodeFramedEnvelope<RemoteImageReadOutput>(Buffer.from(written, 'utf8')).payload
}

// Oracle: script expandHome, maxBytes clamp and raster magic-byte sniffing
function refScriptExpandHome(p: string, home: string): string {
  if (p === '') return p
  if (p === '~') return home
  if (p.startsWith('~/')) return path.join(home, p.slice(2))
  return p
}

function refMaxBytes(inputMax: unknown): number {
  const raw = Number((inputMax as number | undefined) || 12 * 1024 * 1024)
  if (raw > 12 * 1024 * 1024) return 12 * 1024 * 1024
  if (raw < 64 * 1024) return 64 * 1024
  return raw
}

function refDetectMime(buf: Buffer): string | null {
  if (buf.length < 12) return null
  const b = Array.from(buf)
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 13 && b[5] === 10 && b[6] === 26 && b[7] === 10) return 'image/png'
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'image/jpeg'
  const s = (start: number, len: number): string => Array.from({ length: len }, (_, i) => String.fromCharCode((b[start + i] ?? 0) & 0x7f)).join('')
  if (s(0, 6) === 'GIF87a' || s(0, 6) === 'GIF89a') return 'image/gif'
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'image/webp'
  return null
}

type ExpectedImage = RemoteImageReadOutput
function imgError(status: number, error: string): ExpectedImage {
  return { ok: false, status, error }
}
function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
}

// Oracle: inline session content part lookup, data URI strip and decode checks
function refInlineFromText(text: string, seqInput: unknown, idxInput: unknown, maxBytes: number): ExpectedImage {
  const targetSeq = Number(seqInput)
  const targetIdx = Number(idxInput)
  let b64: string | null = null
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let ev: unknown
    try { ev = JSON.parse(trimmed) } catch { continue }
    if (!ev || (ev as { seq?: unknown }).seq !== targetSeq) continue
    const dataObj = asObj(asObj(ev)?.data) ?? {}
    const msgContent = asObj(dataObj.message)?.content
    const content: unknown[] | null = Array.isArray(dataObj.content)
      ? dataObj.content
      : Array.isArray(msgContent) ? msgContent as unknown[] : null
    if (content === null || !(targetIdx >= 0) || targetIdx >= content.length) break
    const part = asObj(content[targetIdx])
    if (part === undefined) break
    const srcObj = asObj(part.source)
    const iuObj = asObj(part.image_url)
    const candA = typeof part.data === 'string' ? part.data : ''
    const candB = srcObj !== undefined && typeof srcObj.data === 'string' ? srcObj.data : ''
    let candC: string | null = null
    if (iuObj !== undefined && typeof iuObj.url === 'string') candC = iuObj.url
    else if (typeof part.image_url === 'string') candC = part.image_url
    else if (typeof part.url === 'string') candC = part.url
    const rawData = candA || candB || candC
    if (typeof rawData === 'string' && rawData !== '') {
      const isData = rawData.slice(0, 5).toLowerCase() === 'data:'
      const comma = isData ? rawData.indexOf(',') : -1
      b64 = comma >= 0 ? rawData.slice(comma + 1) : rawData
    }
    break
  }
  if (!b64) return imgError(404, 'inline image not found')
  const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64')
  if (buf.length > maxBytes) return imgError(413, 'image exceeds size limit')
  const mime = refDetectMime(buf)
  if (!mime) return imgError(415, 'unsupported non-raster image content')
  return { ok: true, mediaType: mime, bytes: buf.length, base64: buf.toString('base64') }
}

function refReadBufferFile(kind: 'missing' | 'dir' | 'file', entry: { data: Buffer; statSize?: number } | undefined, maxBytes: number): ExpectedImage {
  if (kind !== 'file' || entry === undefined) return imgError(404, 'image not found')
  const size = entry.statSize === undefined ? entry.data.byteLength : entry.statSize
  if (size <= 0) return imgError(415, 'image file is empty')
  if (size > maxBytes) return imgError(413, 'image exceeds size limit')
  const mime = refDetectMime(entry.data)
  if (!mime) return imgError(415, 'unsupported non-raster image content')
  return { ok: true, mediaType: mime, bytes: entry.data.byteLength, base64: entry.data.toString('base64') }
}
function refValidAttachmentId(id: string): boolean {
  if (id.length !== 71 || !id.startsWith('sha256:')) return false
  for (let i = 7; i < 71; i++) {
    const c = id.charCodeAt(i)
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false
  }
  return true
}

function refRasterExt(p: string): boolean {
  const l = p.toLowerCase()
  return l.endsWith('.png') || l.endsWith('.jpg') || l.endsWith('.jpeg') || l.endsWith('.webp') || l.endsWith('.gif')
}

function refIsJsonlName(name: string): boolean {
  if (name.endsWith('.jsonl')) return true
  let stem = name
  if (stem.endsWith('.zstd')) stem = stem.slice(0, -5)
  if (!stem.endsWith('.jsonl')) return false
  const prefix = 'session.v'
  if (!stem.startsWith(prefix)) return false
  const digits = stem.slice(prefix.length, -6)
  if (digits === '') return false
  for (let i = 0; i < digits.length; i++) {
    const code = digits.charCodeAt(i)
    if (code < 48 || code > 57) return false
  }
  return true
}

function refIsInside(parent: string, child: string): boolean {
  const pSeg = parent.split('/').filter(Boolean)
  const cSeg = child.split('/').filter(Boolean)
  if (cSeg.length <= pSeg.length) return false
  return pSeg.every((seg, i) => cSeg[i] === seg)
}

function makeImageBytes(kind: string, len: number): Buffer {
  const ascii = (s: string): number[] => Array.from(s, ch => ch.charCodeAt(0))
  const headers: Record<string, number[]> = {
    png: [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10],
    jpeg: [255, 216, 255, 224],
    gif87: ascii('GIF87a'),
    gif89: ascii('GIF89a'),
    webp: [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
    bad: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    shortpng: [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10],
  }
  const header = headers[kind] ?? headers.bad!
  const size = kind === 'shortpng' ? 8 : Math.max(len, header.length)
  const buf = Buffer.alloc(size)
  for (let i = 0; i < size; i++) buf[i] = (i * 37 + 11) & 0xff
  for (let i = 0; i < header.length; i++) buf[i] = header[i]!
  return buf
}
const MOUNTED_KEY = Symbol.for('dsh-web.mounted-plugins')
const WAITERS_KEY = Symbol.for('dsh-web.mounted-plugins.waiters')
const K17_PKG_A = 'pbt-k17-pkg-a'
const K17_PKG_B = 'pbt-k17-pkg-b'

interface K17LogEntry {
  kind: string
  pkg: string
  tag?: string
  threw?: boolean
  ok?: boolean
}

type K17Op =
  | { kind: 'mount'; pkg: number; ctx: number; tag: string; throws: boolean }
  | { kind: 'dispose'; ctx: number }
  | { kind: 'flush' }

class K17FakeCtx {
  disposed = false
  disposers: Array<() => void> = []
  readonly hasEffect: boolean
  readonly immediate: boolean
  readonly effect?: (cb: () => unknown) => void

  constructor(readonly id: number) {
    this.hasEffect = id % 4 !== 0
    this.immediate = id % 4 === 1
    if (this.hasEffect) {
      this.effect = (cb: () => unknown): void => {
        const d = cb()
        if (typeof d !== 'function') return
        const fn = d as () => void
        if (this.immediate || this.disposed) {
          fn()
          return
        }
        this.disposers.push(fn)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const list = this.disposers.splice(0)
    for (let i = list.length - 1; i >= 0; i--) list[i]!()
  }
}

interface ModelWaiter {
  alive: boolean
  pkg: string
  ctxId: number
  tag: string
  throws: boolean
}

interface K17Model {
  mounted: Set<string>
  waiters: Map<string, ModelWaiter[]>
  microtasks: Array<() => void>
  log: K17LogEntry[]
  contextDisposers: Array<Array<() => void>>
  contextDisposed: boolean[]
}

function newK17Model(): K17Model {
  return { mounted: new Set(), waiters: new Map(), microtasks: [], log: [], contextDisposers: Array.from({ length: 8 }, () => []), contextDisposed: Array.from({ length: 8 }, () => false) }
}


// Oracle: reference model for single-holder Set and queued fiber replay protocol
function modelRelease(m: K17Model, pkg: string, h: { released: boolean }): void {
  if (h.released) return
  h.released = true
  m.mounted.delete(pkg)
  const q = m.waiters.get(pkg)
  if (q === undefined) return
  m.waiters.delete(pkg)
  for (const w of q.splice(0)) {
    m.microtasks.push(() => {
      if (w.alive) modelMount(m, w.ctxId, w.pkg, w.tag, w.throws, false)
    })
  }
}

function modelMount(m: K17Model, ctxId: number, pkg: string, tag: string, throws: boolean, fromCaller: boolean): void {
  const hasEffect = ctxId % 4 !== 0
  const immediate = ctxId % 4 === 1
  if (m.mounted.has(pkg)) {
    let queue = m.waiters.get(pkg)
    if (queue === undefined) {
      queue = []
      m.waiters.set(pkg, queue)
    }
    const w: ModelWaiter = { alive: true, pkg, ctxId, tag, throws }
    queue.push(w)
    if (hasEffect) {
      const cleanup = (): void => {
        w.alive = false
        const idx = queue.indexOf(w)
        if (idx >= 0) queue.splice(idx, 1)
      }
      if (immediate || m.contextDisposed[ctxId]) cleanup()
      else m.contextDisposers[ctxId]!.push(cleanup)
    }
    if (fromCaller) m.log.push({ kind: 'outcome', pkg, tag, ok: true })
    return
  }
  m.mounted.add(pkg)
  const h = { released: false }
  const release = (): void => modelRelease(m, pkg, h)
  if (hasEffect) {
    if (immediate || m.contextDisposed[ctxId]) release()
    else m.contextDisposers[ctxId]!.push(release)
  }
  m.log.push({ kind: 'fn', pkg, tag, threw: throws })
  if (throws) release()
  if (fromCaller) m.log.push({ kind: 'outcome', pkg, tag, ok: !throws })
}

function modelDisposeCtx(m: K17Model, ctxId: number): void {
  if (m.contextDisposed[ctxId]) return
  m.contextDisposed[ctxId] = true
  const list = m.contextDisposers[ctxId]!.splice(0)
  for (let i = list.length - 1; i >= 0; i--) list[i]!()
}

function modelFlush(m: K17Model): void {
  while (m.microtasks.length > 0) {
    const task = m.microtasks.shift()!
    task()
  }
}

function k17OpsArb(): Arbitrary<K17Op[]> {
  const rawArb = arb.record({ kind: arb.constantFrom('mount', 'mount', 'dispose', 'flush'), pkg: arb.integer(0, 1), ctx: arb.integer(0, 7), tag: edgeTextArb(['t0', 't1', '-1']), rawThrows: arb.boolean() })
  const opArb: Arbitrary<K17Op> = arb.map(rawArb, (r): K17Op => {
    if (r.kind === 'mount') return { kind: 'mount', pkg: r.pkg, ctx: r.ctx, tag: r.tag, throws: r.ctx % 4 === 0 ? true : r.rawThrows }
    if (r.kind === 'dispose') return { kind: 'dispose', ctx: r.ctx }
    return { kind: 'flush' }
  })
  return arb.array(opArb, 4, 24)
}


interface MirrorRawEvent {
  type: string
  seq: number
  time: number
  data: unknown
  surfaceOp?: unknown
  ignorable?: boolean
}

interface MirrorRawLog {
  header: Record<string, unknown>
  events: MirrorRawEvent[]
  fileVersion: string
}

function makeRawEvent(type: string, seq: number, data: unknown, extra: { surfaceOp?: unknown; ignorable?: boolean } = {}): MirrorRawEvent {
  const ev: MirrorRawEvent = { type, seq, time: 1700000000000 + seq, data }
  if (extra.surfaceOp !== undefined) ev.surfaceOp = extra.surfaceOp
  if (extra.ignorable !== undefined) ev.ignorable = extra.ignorable
  return ev
}

function makeMirrorManager() {
  const logs = new Map<string, MirrorRawLog>()
  const turnCalls: Array<Record<string, unknown>> = []
  const setLog = (alias: string, sessionId: string, headerExtra: Record<string, unknown>, events: MirrorRawEvent[]): void => {
    logs.set(alias + '\0' + sessionId, {
      header: { type: 'session', version: 4, id: sessionId, createdAt: 1700000000000, cwd: '/srv/proj', ...headerExtra },
      events: events.map(e => ({ ...e })),
      fileVersion: 'v1',
    })
  }
  const manager = {
    async readSessionRawMirror(alias: string, sessionId: string, opts: { previousFileVersion?: string; afterSeq?: number } = {}) {
      const log = logs.get(alias + '\0' + sessionId)
      if (log === undefined) throw new Error('remote session not found: ' + sessionId)
      if (opts.previousFileVersion !== undefined && opts.previousFileVersion === log.fileVersion && opts.afterSeq !== undefined) {
        return { unchanged: true, fileVersion: log.fileVersion }
      }
      const afterSeq = opts.afterSeq ?? -1
      return {
        unchanged: false,
        fileVersion: log.fileVersion,
        headerLine: JSON.stringify(log.header),
        eventLines: log.events.filter(e => e.seq > afterSeq).map(e => JSON.stringify(e)),
      }
    },
    runRemoteTurn(params: Record<string, unknown>, send: (frame: Record<string, unknown>) => void): Promise<void> {
      turnCalls.push(params)
      send({ type: 'turn_started', requestId: params.requestId, runId: 'run-' + turnCalls.length })
      return Promise.resolve()
    },
    cancelTurn: (): boolean => true,
    cancelRemoteSession: async (): Promise<void> => {},
    promptRemoteSubagent: async (): Promise<void> => {},
    interruptRemoteSubagent: async (): Promise<void> => {},
  }
  return { logs, setLog, turnCalls, manager }
}

interface FakeMirrorData {
  header: Record<string, unknown>
  entries: Array<{ type: string; seq: number; data: unknown }>
  nextSeq: number
  flush(): Promise<void>
  close(): Promise<void>
}

class FakeMirrorSession {
  readonly id: string
  readonly header: Record<string, unknown>
  constructor(readonly data: FakeMirrorData) {
    this.id = String(data.header.id)
    this.header = data.header
  }
  get log(): ReadonlyArray<{ type: string; seq: number }> { return this.data.entries }
  get seq(): number { return this.data.nextSeq }
  append(inputs: ReadonlyArray<readonly [string, unknown, unknown?]>): Array<{ seq: number }> {
    const out: Array<{ seq: number }> = []
    for (const input of inputs) {
      const seq = this.data.nextSeq
      this.data.nextSeq += 1
      this.data.entries.push({ type: input[0], seq, data: input[1] })
      out.push({ seq })
    }
    return out
  }
}

function makeMirrorHost() {
  const persisted = new Map<string, FakeMirrorData>()
  const live = new Map<string, FakeMirrorSession>()
  const statusEvents: Array<{ localId: string; running: boolean }> = []
  const makeData = (header: Record<string, unknown>): FakeMirrorData => ({
    header: { ...header }, entries: [], nextSeq: 0,
    flush: async () => {}, close: async () => {},
  })
  const sessionData = {
    create: async (header: Record<string, unknown>) => {
      const data = makeData(header)
      persisted.set(String(header.id), data)
      return data
    },
    open: async (id: string) => {
      const data = persisted.get(id)
      if (data === undefined) throw new Error('session data not found ' + id)
      return data
    },
  }
  const sessions = {
    prepare: (data: FakeMirrorData): FakeMirrorSession => new FakeMirrorSession(data),
    enter: (s: FakeMirrorSession): (() => void) => {
      live.set(s.id, s)
      return () => { if (live.get(s.id) === s) live.delete(s.id) }
    },
    announce: (s: FakeMirrorSession): void => { void s }
  }

  const ctx = {
    get: (name: string): unknown => name === 'sessionData' ? sessionData : name === 'sessions' ? sessions : undefined,
    emit: (name: string, ...args: unknown[]): void => {
      if (name === 'api-session/status') statusEvents.push({ localId: String(args[0]), running: args[1] === true })
    },
    logger: { warn: (): void => {} },
  }
  return { ctx, statusEvents, persisted, live }
}

function newMirror(manager: ReturnType<typeof makeMirrorManager>, host: ReturnType<typeof makeMirrorHost>, registryPath: string): RemoteSessionMirror {
  return new RemoteSessionMirror({
    manager: manager.manager as unknown as RemoteProjectsManager,
    ctx: host.ctx,
    pollMs: 0,
    registryPath,
  })
}

function refAliasHash8(alias: string): string {
  return createHash('sha256').update(alias).digest('hex').slice(0, 8)
}

function expectedMirrorLocalId(alias: string, remoteId: string): string {
  return remoteId + '-' + refAliasHash8(alias)
}

interface TargetsScenarioOpts {
  aliasA: string
  aliasB: string
  sharedRemote: string
  onlyBRemote: string
  catalogEvents: MirrorRawEvent[]
  order: number[]
}

// Oracle: (alias, remoteId) mapping model using <remoteId>-<aliasHash8> localId contract
async function runMirrorTargetsScenario(o: TargetsScenarioOpts, registryPath: string): Promise<{ got: unknown; exp: unknown }> {
  const mgr = makeMirrorManager()
  const host = makeMirrorHost()
  mgr.setLog(o.aliasA, o.sharedRemote, {}, o.catalogEvents)
  mgr.setLog(o.aliasB, o.sharedRemote, {}, [])
  mgr.setLog(o.aliasB, o.onlyBRemote, {}, [])
  const childIds: string[] = []
  for (const ev of o.catalogEvents) {
    const cid = asObj(ev.data)?.childId
    const trimmed = typeof cid === 'string' ? cid.trim() : ''
    if (trimmed !== '') childIds.push(trimmed)
  }
  const uniqChildren = [...new Set(childIds)]
  for (const c of uniqChildren) mgr.setLog(o.aliasA, c, {}, [])
  const model = new Map<string, { localId: string; alias: string; remoteId: string }>()
  const mirror = newMirror(mgr, host, registryPath)
  const byLocalId = (a: { localId: string }, b: { localId: string }): number => a.localId < b.localId ? -1 : a.localId > b.localId ? 1 : 0
  const snapshot = (m: RemoteSessionMirror) => {
    const targets = m.targets().slice().sort(byLocalId)
    const queries: Array<[string, string]> = [
      [o.aliasA, o.sharedRemote], [o.aliasB, o.sharedRemote], [o.aliasB, o.onlyBRemote], ['absent-alias', o.sharedRemote],
      ...uniqChildren.map(c => [o.aliasA, c] as [string, string]),
      ...uniqChildren.map(c => [o.aliasB, c] as [string, string]),
    ]
    const lookups = queries.map(([alias, remoteId]) => ({ key: alias + '|' + remoteId, value: m.localIdForRemote(alias, remoteId) ?? null }))
    return { targets, lookups }
  }
  const expectedSnapshot = () => {
    const expTargets = [...model.values()].slice().sort(byLocalId)
    const queries: Array<[string, string]> = [
      [o.aliasA, o.sharedRemote], [o.aliasB, o.sharedRemote], [o.aliasB, o.onlyBRemote], ['absent-alias', o.sharedRemote],
      ...uniqChildren.map(c => [o.aliasA, c] as [string, string]),
      ...uniqChildren.map(c => [o.aliasB, c] as [string, string]),
    ]
    const lookups = queries.map(([alias, remoteId]) => ({ key: alias + '|' + remoteId, value: model.get(alias + '\0' + remoteId)?.localId ?? null }))
    return { targets: expTargets, lookups }
  }
  const addModel = (alias: string, remoteId: string): void => {
    model.set(alias + '\0' + remoteId, { localId: expectedMirrorLocalId(alias, remoteId), alias, remoteId })
  }
  try {
    let firstGot: unknown
    let firstExp: unknown
    for (const step of o.order) {
      if (step === 0) {
        await mirror.openMirror(o.aliasA, o.sharedRemote)
        addModel(o.aliasA, o.sharedRemote)
        for (const c of uniqChildren) addModel(o.aliasA, c)
      }
      if (step === 1) {
        await mirror.openMirror(o.aliasB, o.sharedRemote)
        addModel(o.aliasB, o.sharedRemote)
      }
      if (step === 2) {
        await mirror.openMirror(o.aliasB, o.onlyBRemote)
        addModel(o.aliasB, o.onlyBRemote)
      }
      expect(oracleMatches(snapshot(mirror), expectedSnapshot())).toBe(true)
      if (o.order[o.order.length - 1] === step) {
        firstGot = snapshot(mirror)
        firstExp = expectedSnapshot()
      }
    }
    mirror.dispose()
    const host2 = makeMirrorHost()
    const mirror2 = newMirror(mgr, host2, registryPath)
    try {
      return { got: { first: firstGot, reloaded: snapshot(mirror2) }, exp: { first: firstExp, reloaded: expectedSnapshot() } }
    } finally { mirror2.dispose() }
  } finally { mirror.dispose() }
}


// Oracle: titleOf spec (last non-empty trimmed session/title only; cached reopen omits title)
function refMirrorTitle(events: readonly MirrorRawEvent[]): string | undefined {
  let title: string | undefined
  const sorted = events.slice().sort((a, b) => a.seq - b.seq)
  for (const ev of sorted) {
    if (ev.type !== 'session/title') continue
    const data = asObj(ev.data)
    if (data === undefined || typeof data.title !== 'string') continue
    const trimmed = data.title.trim()
    if (trimmed !== '') title = trimmed
  }
  return title
}

async function runTitleScenario(alias: string, sessionId: string, events: MirrorRawEvent[], registryPath: string) {
  const mgr = makeMirrorManager()
  const host = makeMirrorHost()
  mgr.setLog(alias, sessionId, {}, events)
  const mirror = newMirror(mgr, host, registryPath)
  const cleanAlias = alias.trim()
  const expectedLocalId = expectedMirrorLocalId(cleanAlias, sessionId)
  const title = refMirrorTitle(events)
  const exp1 = { sessionId: expectedLocalId, hasTitle: title !== undefined, title: title ?? null }
  const exp2 = { sessionId: expectedLocalId, hasTitle: false, title: null }
  try {
    const r1 = await mirror.openMirror(alias, sessionId)
    const got1 = { sessionId: r1.sessionId, hasTitle: Object.hasOwn(r1, 'title'), title: r1.title ?? null }
    const r2 = await mirror.openMirror(alias, sessionId)
    const got2 = { sessionId: r2.sessionId, hasTitle: Object.hasOwn(r2, 'title'), title: r2.title ?? null }
    return { got1, exp1, got2, exp2 }
  } finally { mirror.dispose() }
}


// Oracle: runningAfter boolean fold including ignorable events, emitted only on running changes
function refRunningFold(events: readonly MirrorRawEvent[], initial: boolean): boolean {
  let running = initial
  const sorted = events.slice().sort((a, b) => a.seq - b.seq)
  for (const ev of sorted) {
    if (ev.type === 'turn/start') running = true
    else if (ev.type === 'turn/end') running = false
  }
  return running
}

function buildRunningEvent(kind: number, seq: number, ignorable: boolean): MirrorRawEvent {
  const extra = ignorable ? { ignorable: true as const } : {}
  if (kind === 0) return makeRawEvent('turn/start', seq, {}, extra)
  if (kind === 1) return makeRawEvent('turn/end', seq, {}, extra)
  if (kind === 2) return makeRawEvent('session/title', seq, { title: 't' }, extra)
  if (kind === 3) return makeRawEvent('user/message', seq, { content: 'body' }, { ...extra, surfaceOp: 'append' })
  return makeRawEvent('tick', seq, { value: seq }, extra)
}

async function runRunningScenario(batches: MirrorRawEvent[][], alias: string, sessionId: string, registryPath: string) {
  const mgr = makeMirrorManager()
  const host = makeMirrorHost()
  mgr.setLog(alias, sessionId, {}, batches[0] ?? [])
  const mirror = newMirror(mgr, host, registryPath)
  const localId = expectedMirrorLocalId(alias.trim(), sessionId)
  const expEmits: Array<{ localId: string; running: boolean }> = []
  let running = false
  const applyRefBatch = (evs: MirrorRawEvent[]): void => {
    const next = refRunningFold(evs, running)
    if (next !== running) expEmits.push({ localId, running: next })
    running = next
  }
  try {
    applyRefBatch(batches[0] ?? [])
    await mirror.openMirror(alias, sessionId)
    expect(oracleMatches(host.statusEvents, expEmits)).toBe(true)
    for (let b = 1; b < batches.length; b++) {
      const batch = batches[b]!
      const log = mgr.logs.get(alias + '\0' + sessionId)!
      for (const ev of batch) log.events.push({ ...ev })
      if (batch.length > 0) log.fileVersion = 'v' + b + '-' + log.events.length
      applyRefBatch(batch)
      await mirror.syncNow()
      expect(oracleMatches(host.statusEvents, expEmits)).toBe(true)
    }
    const got = { emits: host.statusEvents.map(e => ({ ...e })), error: mirror.errorFor(localId) ?? null }
    return { got, exp: { emits: expEmits, error: null } }
  } finally { mirror.dispose() }
}


function hasNulCrLf(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0 || code === 10 || code === 13) return true
  }
  return false
}

// Oracle: createMirror validation contract (disposed first, trimmed alias, trimmed absolute cwd)
function refCreateMirrorError(disposedFirst: boolean, alias: string, cwd: unknown): string | null {
  if (disposedFirst) return 'remote session mirror is disposed'
  if (alias.trim() === '') return 'alias is required'
  const cleanCwd = typeof cwd === 'string' ? cwd.trim() : ''
  if (cleanCwd === '' || !cleanCwd.startsWith('/') || hasNulCrLf(cleanCwd)) return 'remote cwd must be an absolute path'
  return null
}


const turnTokenArb = arb.constantFrom<unknown>('p1', 'm1', 'eff-high', '', '   ', 42, null, undefined, '-x', '0x1')

function rawTurnSpecArb() {
  return arb.record({
    typeIdx: weightedOneOf([[arb.integer(0, 4), 5], [arb.constantFrom(5), 1]]),
    p: turnTokenArb, m: turnTokenArb, e: turnTokenArb, perm: turnTokenArb, mode: turnTokenArb, ap: turnTokenArb,
    headerKind: arb.integer(0, 3),
  })
}

function buildTurnOptEvent(s: ReturnType<typeof rawTurnSpecArb> extends Arbitrary<infer T> ? T : never, seq: number): MirrorRawEvent {
  if (s.typeIdx === 0) return makeRawEvent('model/selection', seq, { provider: s.p, model: s.m, reasoningEffort: s.e })
  if (s.typeIdx === 1) {
    const data = s.headerKind === 0 ? { header: { config: { provider: s.p, model: s.m, reasoningEffort: s.e } } }
      : s.headerKind === 1 ? { header: { config: 'bad' } }
        : s.headerKind === 2 ? { header: null } : { config: { provider: s.p, model: s.m } }
    return makeRawEvent('request/header', seq, data)
  }
  if (s.typeIdx === 2) return makeRawEvent('permission/preset', seq, { preset: s.perm })
  if (s.typeIdx === 3) return makeRawEvent('sandbox/mode', seq, { mode: s.mode })
  if (s.typeIdx === 4) return makeRawEvent('agent-preset/selected', seq, { agentPreset: s.ap })
  return makeRawEvent('user/message', seq, { content: 'hi', provider: s.p, model: s.m }, { surfaceOp: 'append' })
}

// Oracle: turn options precedence across model/selection, request/header.config and permission modes
function refExtractTurnOptions(events: readonly MirrorRawEvent[], headerAgentPreset: unknown): Record<string, string> {
  const opts: Record<string, string> = {}
  if (typeof headerAgentPreset === 'string' && headerAgentPreset !== '') opts.agentPreset = headerAgentPreset
  const put = (key: string, val: unknown): void => {
    if (typeof val === 'string' && val !== '') opts[key] = val
  }
  const sorted = events.slice().sort((a, b) => a.seq - b.seq)
  for (const ev of sorted) {
    const data = asObj(ev.data)
    if (data === undefined) continue
    if (ev.type === 'model/selection') {
      put('provider', data.provider)
      put('model', data.model)
      put('reasoningEffort', data.reasoningEffort)
    } else if (ev.type === 'request/header') {
      const config = asObj(asObj(data.header)?.config)
      if (config !== undefined) {
        put('provider', config.provider)
        put('model', config.model)
        put('reasoningEffort', config.reasoningEffort)
      }
    } else if (ev.type === 'permission/preset') {
      put('permissionMode', data.preset)
    } else if (ev.type === 'sandbox/mode') {
      if (typeof data.mode === 'string' && data.mode !== '' && opts.permissionMode === undefined) opts.permissionMode = data.mode
    } else if (ev.type === 'agent-preset/selected') {
      put('agentPreset', data.agentPreset)
    }
  }
  return opts
}

function pickTurnOptionKeys(params: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of ['provider', 'model', 'reasoningEffort', 'permissionMode', 'agentPreset']) {
    if (params[k] !== undefined) out[k] = params[k] as string
  }
  return out
}

async function runExtractTurnScenario(events: MirrorRawEvent[], headerAgentPreset: unknown, modeReq: string, promptText: string, registryPath: string) {
  const mgr = makeMirrorManager()
  const host = makeMirrorHost()
  mgr.setLog('dev-opt', 'sess-opt', headerAgentPreset === undefined ? {} : { agentPreset: headerAgentPreset }, events)
  const mirror = newMirror(mgr, host, registryPath)
  try {
    const opened = await mirror.openMirror('dev-opt', 'sess-opt')
    const res = await mirror.promptMirror(opened.sessionId, { requestId: 'req-1', mode: modeReq, content: [{ type: 'text', text: promptText }] })
    const params = mgr.turnCalls[0] ?? {}
    const got = {
      opts: pickTurnOptionKeys(params),
      res,
      turnCalls: mgr.turnCalls.length,
      prompt: params.prompt, mode: params.mode, cwd: params.cwd, alias: params.alias, sessionId: params.sessionId,
    }
    const exp = {
      opts: refExtractTurnOptions(events, headerAgentPreset),
      res: { accepted: true }, turnCalls: 1, prompt: promptText,
      mode: modeReq === 'steer' ? 'steer' : 'queue', cwd: '/srv/proj', alias: 'dev-opt', sessionId: 'sess-opt',
    }
    return { got, exp }
  } finally { mirror.dispose() }
}


const BS_CHAR = String.fromCharCode(92)

// Oracle: dsh-home tilde expansion and user root resolution rules
function refExpandHomeDsh(p: string, home: string): string {
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~' + BS_CHAR)) return home.startsWith('/') ? path.posix.join(home, p.slice(2)) : path.join(home, p.slice(2))
  return p
}

function refResolveUserHome(envVal: string | undefined, defaultDir: string, home: string): string {
  const isPosix = home.startsWith('/')
  const j = isPosix ? path.posix.join : path.join
  const isAbs = isPosix ? path.posix.isAbsolute : path.isAbsolute
  if (envVal !== undefined && envVal.trim() !== '') {
    const expanded = refExpandHomeDsh(envVal.trim(), home)
    return isAbs(expanded) ? expanded : j(process.cwd(), expanded)
  }
  return j(home, defaultDir)
}


interface PromptOpSpec {
  method: number
  req: unknown
}

function makePlanError(kind: number): unknown {
  if (kind === 0) return new Error('mirror session is not open')
  if (kind === 1) return new Error('MIRROR SESSION IS NOT valid')
  if (kind === 2) return new Error('mirror session is busy')
  if (kind === 3) return 'mirror session is not open string'
  if (kind === 4) return new Error('network timeout')
  return { message: 'mirror session is not open' }
}

function refErrText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function refNotMirrorMsg(msg: string): boolean {
  const lower = msg.toLowerCase()
  return lower.includes('mirror session is not')
}

interface PromptPlanItem { ok: boolean; errKind: number }

// Oracle: mirror prompt/cancel routing and not-a-mirror fallback model
function refPromptSeq(ops: readonly PromptOpSpec[], promptPlan: readonly PromptPlanItem[], cancelPlan: readonly PromptPlanItem[], cfg: { mirrors: readonly string[]; hasMirrors: boolean; withPromptApi: boolean; withCancelApi: boolean }) {
  const mirrorSet = new Set(cfg.mirrors)
  const results: unknown[] = []
  const apiCalls: unknown[] = []
  const origCalls: unknown[] = []
  let pIdx = 0
  let cIdx = 0
  const fail = (message: string) => ({ ok: false, error: { code: 'gateway/bad-request', message } })
  const okVal = () => ({ ok: true, value: { accepted: true } })
  const doPrompt = (localId: string, req: Record<string, unknown>, override?: string) => {
    if (!cfg.withPromptApi) return fail('mirror prompt is unavailable')
    const args: Record<string, unknown> = {
      localSessionId: localId, requestId: typeof req.requestId === 'string' ? req.requestId : '',
      mode: override ?? (req.mode === 'steer' ? 'steer' : 'queue'),
    }
    if (req.content !== undefined) args.content = req.content
    apiCalls.push({ fn: 'prompt', args })
    const item = promptPlan[pIdx++] ?? { ok: true, errKind: 0 }
    if (item.ok) return okVal()
    return fail(refErrText(makePlanError(item.errKind)))
  }
  const doCancel = (localId: string) => {
    if (!cfg.withCancelApi) return fail('mirror cancel is unavailable')
    apiCalls.push({ fn: 'cancel', args: { localSessionId: localId } })
    const item = cancelPlan[cIdx++] ?? { ok: true, errKind: 0 }
    if (item.ok) return okVal()
    return fail(refErrText(makePlanError(item.errKind)))
  }

  for (const op of ops) {
    const r = asObj(op.req)
    if (op.method === 0 || op.method === 1) {
      const name = op.method === 0 ? 'rs.prompt' : 'rs.cancel'
      const sid = r !== undefined && typeof r.sessionId === 'string' ? r.sessionId : ''
      if (r === undefined || !mirrorSet.has(sid)) {
        origCalls.push({ m: name, args: [op.req] })
        results.push({ ok: true, value: { via: name } })
      } else {
        results.push(op.method === 0 ? doPrompt(sid, r) : doCancel(sid))
      }
      continue
    }
    if (op.method === 2) {
      const cid = r !== undefined && typeof r.childSessionId === 'string' ? r.childSessionId : ''
      const known = mirrorSet.has(cid)
      if (r === undefined || cid === '' || (!known && !cfg.hasMirrors)) {
        origCalls.push({ m: 'sub.prompt', args: [op.req] })
        results.push({ ok: true, value: { via: 'sub.prompt' } })
        continue
      }
      const override = r.delivery === 'steer' ? 'steer' : 'queue'
      const res = doPrompt(cid, { ...r, requestId: r.requestId }, override)
      if (!known && res.ok === false && refNotMirrorMsg((res as { error: { message: string } }).error.message)) {
        origCalls.push({ m: 'sub.prompt', args: [op.req] })
        results.push({ ok: true, value: { via: 'sub.prompt' } })
      } else results.push(res)
      continue
    }
    const cid = typeof op.req === 'string' ? op.req : ''
    const known = mirrorSet.has(cid)
    if (cid === '' || (!known && !cfg.hasMirrors)) {
      origCalls.push({ m: 'sub.interrupt', args: [op.req] })
      results.push({ ok: true, value: { via: 'sub.interrupt' } })
      continue
    }
    const res = doCancel(cid)
    if (!known && res.ok === false && refNotMirrorMsg((res as { error: { message: string } }).error.message)) {
      origCalls.push({ m: 'sub.interrupt', args: [op.req] })
      results.push({ ok: true, value: { via: 'sub.interrupt' } })
    } else results.push(res)
  }
  return { results, apiCalls, origCalls }
}


function promptReqArb(): Arbitrary<unknown> {
  const idArb = arb.constantFrom<unknown>('m1', 'm2', 'child-m', 'other', '', 123, undefined)
  const recArb = arb.map(arb.record({
    id: idArb,
    rid: arb.constantFrom<unknown>('r-1', '', 42, undefined),
    mode: arb.constantFrom('steer', 'queue', 'other', undefined),
    delivery: arb.constantFrom('steer', 'queue', 'bogus', undefined),
    contentKind: arb.integer(0, 3),
  }), r => ({
    ...(r.id !== undefined ? { sessionId: r.id, childSessionId: r.id } : {}),
    ...(r.rid !== undefined ? { requestId: r.rid } : {}),
    ...(r.mode !== undefined ? { mode: r.mode } : {}),
    ...(r.delivery !== undefined ? { delivery: r.delivery } : {}),
    ...(r.contentKind === 1 ? { content: 'plain text' } : r.contentKind === 2 ? { content: [{ type: 'text', text: 'hi' }] } : r.contentKind === 3 ? { content: [] } : {}),
  }))
  return arb.oneOf(arb.constantFrom<unknown>(null, 42, 'child-m', 'm1') as Arbitrary<unknown>, recArb as Arbitrary<unknown>)
}

function promptOpsArb(): Arbitrary<PromptOpSpec[]> {
  return arb.array(arb.record({ method: arb.integer(0, 3), req: promptReqArb() }) as Arbitrary<PromptOpSpec>, 3, 14)
}

interface PromptScenarioCfg {
  mirrors: readonly string[]
  hasMirrors: boolean
  withPromptApi: boolean
  withCancelApi: boolean
}

async function runPromptInterceptScenario(ops: readonly PromptOpSpec[], promptPlan: readonly PromptPlanItem[], cancelPlan: readonly PromptPlanItem[], cfg: PromptScenarioCfg) {
  const origCalls: Array<{ m: string; args: unknown[] }> = []
  const apiCalls: Array<{ fn: string; args: Record<string, unknown> }> = []
  const results: unknown[] = []
  const mkOrig = (name: string) => (...args: unknown[]) => {
    origCalls.push({ m: name, args })
    return { ok: true, value: { via: name } }
  }
  const sessionSvc: Record<string, unknown> = { prompt: mkOrig('rs.prompt'), cancel: mkOrig('rs.cancel') }
  const subSvc: Record<string, unknown> = { prompt: mkOrig('sub.prompt'), interruptByUser: mkOrig('sub.interrupt') }
  const origFns = [sessionSvc.prompt, sessionSvc.cancel, subSvc.prompt, subSvc.interruptByUser]
  const apiObj: Record<string, unknown> = {}
  let pIdx = 0
  let cIdx = 0
  if (cfg.withPromptApi) {
    apiObj.promptMirrorSession = async (req: Record<string, unknown>) => {
      apiCalls.push({ fn: 'prompt', args: req })
      const item = promptPlan[pIdx++] ?? { ok: true, errKind: 0 }
      if (!item.ok) throw makePlanError(item.errKind)
      return { accepted: true }
    }
  }
  if (cfg.withCancelApi) {
    apiObj.cancelMirrorSession = async (req: Record<string, unknown>) => {
      apiCalls.push({ fn: 'cancel', args: req })
      const item = cancelPlan[cIdx++] ?? { ok: true, errKind: 0 }
      if (!item.ok) throw makePlanError(item.errKind)
      return { accepted: true }
    }
  }

  const mirrorSet = new Set(cfg.mirrors)
  const bridge = { isMirrorSessionId: (id: string): boolean => mirrorSet.has(id), hasMirrorSessions: (): boolean => cfg.hasMirrors }
  const inner = {
    get: (name: string): unknown => name === 'remote.session' ? sessionSvc : name === 'remote.subagents' ? subSvc : undefined,
  } as unknown as ClientContext
  const ctx = {
    inject: (_deps: readonly string[], cb: (c: ClientContext) => (() => void) | void) => {
      const d = cb(inner)
      return { dispose: () => { if (typeof d === 'function') d() } }
    },
  } as unknown as ClientContext
  const dispose = installMirrorPromptInterception(ctx, bridge, apiObj as unknown as RemoteProjectsApi)
  for (const op of ops) {
    const target = op.method === 0 ? sessionSvc.prompt : op.method === 1 ? sessionSvc.cancel : op.method === 2 ? subSvc.prompt : subSvc.interruptByUser
    results.push(await (target as (...a: unknown[]) => unknown)(op.req))
  }
  dispose()
  const after = [sessionSvc.prompt, sessionSvc.cancel, subSvc.prompt, subSvc.interruptByUser]
  const restored = origFns.every((fn, i) => after[i] === fn)
  const got = { results, apiCalls, origCalls, restored }
  return { got, exp: { ...refPromptSeq(ops, promptPlan, cancelPlan, cfg), restored: true } }
}

const errCodePool = [undefined, '', 'workspace/session-active', 'workspace/session-active', 'gateway/timeout', 42]
const errMsgPool = [undefined, '', 'busy now', '   ', 'outer message', '\u{4e2d}\u{6587}', 123]

function refIsRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function activityItemsArb(): Arbitrary<unknown> {
  const entryArb = arb.oneOf(
    arb.constantFrom<unknown>(null, 'skip-me', 7) as Arbitrary<unknown>,
    arb.map(arb.record({
      kind: arb.constantFrom<unknown>('turn', 'tool', '', undefined, 42, 'subagent'),
      itemsMode: arb.integer(0, 3),
      idVal: arb.constantFrom<unknown>('id-1', 'id-2', 99, undefined),
      labelVal: arb.constantFrom<unknown>('lbl', '', 12, undefined),
    }), r => {
      const entry: Record<string, unknown> = {}
      if (r.kind !== undefined) entry.kind = r.kind
      if (r.itemsMode === 1) entry.items = 'not-array'
      if (r.itemsMode === 2) entry.items = [null, { id: r.idVal, label: r.labelVal }, 'x', { id: 123 }]
      if (r.itemsMode === 3) entry.items = []
      return entry
    }),
  )
  return arb.map(arb.array(entryArb, 0, 4), list => list)
}

interface ErrShapeSpec {
  kind: number
  code: unknown
  msg: unknown
  rpcCode: unknown
  detailsMode: number
  activity: unknown
  altActivity: unknown
}


function errorShapeArb(): Arbitrary<unknown> {
  const specArb: Arbitrary<ErrShapeSpec> = arb.record({
    kind: arb.integer(0, 6),
    code: arb.constantFrom(...errCodePool),
    msg: arb.constantFrom(...errMsgPool),
    rpcCode: arb.constantFrom(...errCodePool),
    detailsMode: arb.integer(0, 4),
    activity: activityItemsArb(),
    altActivity: activityItemsArb(),
  })
  return arb.map(specArb, s => buildErrorShape(s))
}

function buildErrorShape(s: ErrShapeSpec): unknown {
  if (s.kind === 3) return 'plain-string-error'
  if (s.kind === 4) return null
  if (s.kind === 5) return 42
  const obj: Record<string, unknown> = s.kind === 0 || s.kind === 6 ? new Error(typeof s.msg === 'string' ? s.msg : 'base-msg') as unknown as Record<string, unknown> : {}
  if (s.code !== undefined) obj.code = s.code
  if (s.kind !== 0 && s.kind !== 6 && s.msg !== undefined) obj.message = s.msg
  const makeDetails = (act: unknown): Record<string, unknown> => ({ activity: act, sessionId: 'inner-details-id' })
  const rpcObj: Record<string, unknown> = {}
  if (s.rpcCode !== undefined) rpcObj.code = s.rpcCode
  rpcObj.message = 'rpc-inner-message'
  if (s.detailsMode === 2) obj.details = 'bad-details'
  if (s.detailsMode === 1 || s.detailsMode === 4) obj.details = makeDetails(s.activity)
  if (s.detailsMode === 3 || s.detailsMode === 4) rpcObj.details = makeDetails(s.altActivity)
  if (s.kind === 2 || s.kind === 6 || s.detailsMode === 3 || s.detailsMode === 4) obj.rpcError = rpcObj
  return obj
}


// Oracle: errorCodeOf, errorMessageOf, errorDetailsOf and activeArchiveFailure rules
function refCodeOf(e: unknown): string | undefined {
  if (!refIsRec(e)) return undefined
  if (typeof e.code === 'string' && e.code !== '') return e.code
  if (refIsRec(e.rpcError) && typeof e.rpcError.code === 'string' && e.rpcError.code !== '') return e.rpcError.code
  return undefined
}

function refMsgOf(e: unknown): string {
  if (e instanceof Error) return e.message
  if (refIsRec(e) && typeof e.message === 'string' && e.message !== '') return e.message
  return String(e)
}

function refDetailsOf(e: unknown): Record<string, unknown> | undefined {
  if (!refIsRec(e)) return undefined
  if (refIsRec(e.details)) return e.details
  if (refIsRec(e.rpcError) && refIsRec(e.rpcError.details)) return e.rpcError.details
  return undefined
}

function refActivityList(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return []
  const out: Array<Record<string, unknown>> = []
  for (const item of raw) {
    if (!refIsRec(item)) continue
    const kind = typeof item.kind === 'string' && item.kind !== '' ? item.kind : 'other'
    if (Array.isArray(item.items)) {
      const items = item.items.filter(x => refIsRec(x)).map(x => {
        const rec: Record<string, unknown> = {}
        if (typeof x.id === 'string') rec.id = x.id
        if (typeof x.label === 'string') rec.label = x.label
        return rec
      })
      out.push({ kind, items })
    } else out.push({ kind })
  }
  return out
}

function refActiveArchive(e: unknown): { activity: Array<Record<string, unknown>> } | undefined {
  if (refCodeOf(e) !== 'workspace/session-active') return undefined
  const details = refDetailsOf(e)
  const raw = details !== undefined && Array.isArray(details.activity) ? details.activity : []
  return { activity: refActivityList(raw) }
}

function refToRpcError(e: unknown): Record<string, unknown> {
  const details = refDetailsOf(e)
  return {
    code: refCodeOf(e) ?? 'gateway/internal',
    message: refMsgOf(e),
    ...(details !== undefined ? { details } : {})
  }
}

interface ArchiveProj {
  sameRef: boolean
  name: string
  message: string
  hasRpc: boolean
  rpc: { code: unknown; message: unknown; details: unknown } | null
}

function projectArchiveError(err: Error, input: unknown): ArchiveProj {
  const hasRpc = Object.hasOwn(err, 'rpcError')
  const raw = (err as Error & { rpcError?: { code?: unknown; message?: unknown; details?: unknown } }).rpcError
  return {
    sameRef: err === input,
    name: err.name,
    message: err.message,
    hasRpc,
    rpc: hasRpc && raw !== undefined ? { code: raw.code, message: raw.message, details: raw.details } : null,
  }
}

function refArchiveProj(e: unknown, sessionId: string): ArchiveProj {
  if (refCodeOf(e) !== 'workspace/session-active') {
    if (e instanceof Error) return projectArchiveError(e, e)
    return { sameRef: false, name: 'Error', message: refMsgOf(e), hasRpc: false, rpc: null }
  }
  const msg = refMsgOf(e)
  return {
    sameRef: false,
    name: 'WorkspaceArchiveError',
    message: msg,
    hasRpc: true,
    rpc: { code: 'workspace/session-active', message: msg, details: { sessionId, activity: refActiveArchive(e)?.activity ?? [] } },
  }
}

interface CtrlPlanItem {
  fail: boolean
  errKind: number
  title: string
  localSeq?: number
  hasMirrorId: boolean
  rec?: { completedTurn?: number; readTurn?: number; manualUnread?: boolean; failed?: boolean }
}

interface CtrlOpSpec {
  m: number
  a0: unknown
  a1: unknown
}

interface CtrlPlans {
  rename: CtrlPlanItem[]
  fork: CtrlPlanItem[]
  archive: CtrlPlanItem[]
  pin: CtrlPlanItem[]
  mark: CtrlPlanItem[]
}

function makeCtrlErr(kind: number): unknown {
  if (kind === 0) return Object.assign(new Error('session active detail'), { code: 'workspace/session-active', details: { activity: [{ kind: 'turn', items: [{ label: 'L' }] }] } })
  if (kind === 1) return Object.assign(new Error('missing remote'), { code: 'gateway/not-found' })
  if (kind === 2) return new Error('plain failure')
  return 'string failure'
}

function makeCtrlPlanItem(rng: Prng): CtrlPlanItem {
  return {
    fail: rng.bool(0.3),
    errKind: rng.int(0, 3),
    title: rng.pick(['New title', '']) as string,
    localSeq: rng.bool(0.5) ? rng.int(0, 50) : undefined,
    hasMirrorId: rng.bool(0.7),
    rec: rng.bool(0.8) ? { completedTurn: rng.int(0, 9), readTurn: rng.bool(0.5) ? rng.int(0, 5) : undefined, manualUnread: rng.bool() } : undefined,
  }
}


interface ActionRow { threw: boolean; value: unknown; name: string | null; msg: string | null; rpcSid: string | null }
const okRow = (value: unknown): ActionRow => ({ threw: false, value, name: null, msg: null, rpcSid: null })

// Oracle: mirror session actions interception and result/failure mapping model
function refActionsSeq(ops: readonly CtrlOpSpec[], plans: CtrlPlans, targetPairs: readonly (readonly [string, string, string])[]) {
  const targets = new Map(targetPairs.map(([l, alias, remoteId]) => [l, { alias, remoteId }]))
  const results: ActionRow[] = []
  const ctrlCalls: Array<Record<string, unknown>> = []
  const accepted: Array<Record<string, unknown>> = []
  const origCalls: Array<{ m: string; args: unknown[] }> = []
  const cursors = { rename: 0, fork: 0, archive: 0, pin: 0, mark: 0 }
  const toOriginal = (m: string, args: unknown[]) => {
    origCalls.push({ m, args })
    results.push(okRow({ via: m }))
  }
  const failRes = (errVal: unknown) => okRow({ ok: false, error: refToRpcError(errVal) })
  for (const op of ops) {
    const req = refIsRec(op.a0) ? op.a0 : undefined
    if (op.m === 0 || op.m === 1) {
      const sid = req !== undefined && typeof req.sessionId === 'string' ? req.sessionId : ''
      const target = req !== undefined && typeof req.sessionId === 'string' ? targets.get(sid) : undefined
      if (req === undefined || target === undefined) {
        toOriginal(op.m === 0 ? 'rs.rename' : 'rs.fork', [op.a0])
        continue
      }
      if (op.m === 0) {
        const title = typeof req.title === 'string' ? req.title : ''
        ctrlCalls.push({ m: 'rename', alias: target.alias, remoteId: target.remoteId, title })
        const item = plans.rename[cursors.rename++]!
        if (item.fail) results.push(failRes(makeCtrlErr(item.errKind)))
        else results.push(okRow({ ok: true, value: { title: item.title, seq: item.localSeq ?? 0 } }))
      } else {
        ctrlCalls.push({ m: 'fork', alias: target.alias, remoteId: target.remoteId, mirrorChild: true })
        const item = plans.fork[cursors.fork++]!
        if (item.fail) results.push(failRes(makeCtrlErr(item.errKind)))
        else if (item.hasMirrorId) results.push(okRow({ ok: true, value: { sessionId: 'fork-local-1' } }))
        else results.push(okRow({ ok: false, error: { code: 'gateway/internal', message: 'forked session mirror is unavailable' } }))
      }
      continue
    }

    const sidArg = typeof op.a0 === 'string' ? op.a0 : ''
    const target = targets.get(sidArg)
    if (op.m === 2) {
      if (target === undefined) {
        toOriginal('ws.archive', [op.a0, op.a1])
        continue
      }
      const stopActivity = refIsRec(op.a1) && op.a1.stopActivity === true
      ctrlCalls.push({ m: 'archive', alias: target.alias, remoteId: target.remoteId, stopActivity })
      const item = plans.archive[cursors.archive++]!
      if (!item.fail) results.push(okRow(true))
      else {
        const errVal = makeCtrlErr(item.errKind)
        if (refCodeOf(errVal) === 'workspace/session-active') results.push({ threw: true, value: null, name: 'WorkspaceArchiveError', msg: refMsgOf(errVal), rpcSid: target.remoteId })
        else {
          const thrown = errVal instanceof Error ? errVal : new Error(refMsgOf(errVal))
          results.push({ threw: true, value: null, name: thrown.name, msg: thrown.message, rpcSid: null })
        }
      }
      continue
    }
    if (op.m === 3 || op.m === 4) {
      const origName = op.m === 3 ? 'ws.pin' : 'ws.unpin'
      if (target === undefined) {
        toOriginal(origName, [op.a0])
        continue
      }
      const flag = op.m === 3
      ctrlCalls.push({ m: 'pin', alias: target.alias, remoteId: target.remoteId, flag })
      const item = plans.pin[cursors.pin++]!
      if (!item.fail) results.push(okRow(true))
      else {
        const errVal = makeCtrlErr(item.errKind)
        results.push({ threw: true, value: null, name: errVal instanceof Error ? errVal.name : '', msg: errVal instanceof Error ? errVal.message : String(errVal), rpcSid: null })
      }
      continue
    }
    if (typeof op.a0 !== 'string' || target === undefined) {
      toOriginal('st.mark', [op.a0, op.a1])
      continue
    }
    const raw = refIsRec(op.a1) ? op.a1 : {}
    const type = typeof raw.type === 'string' ? raw.type : 'read'
    const throughTurn = typeof raw.throughTurn === 'number' ? raw.throughTurn : undefined
    const kind = type === 'unread' ? 'mark-unread' : type === 'acknowledge' ? 'mark-acknowledge' : 'mark-read'
    ctrlCalls.push({ m: 'mark', alias: target.alias, remoteId: target.remoteId, kind, throughTurn: throughTurn === undefined ? null : throughTurn })
    const item = plans.mark[cursors.mark++]!
    if (item.fail) {
      results.push(failRes(makeCtrlErr(item.errKind)))
      continue
    }
    const rec = item.rec
    accepted.push({ sessionId: op.a0, completedTurn: rec?.completedTurn ?? 0, readTurn: rec?.readTurn ?? 0, manualUnread: rec?.manualUnread ?? false, failed: rec?.failed ?? false })
    results.push(okRow({ ok: true, value: undefined }))
  }
  return { results, ctrlCalls, accepted, origCalls }
}

function makeActionOp(rng: Prng): CtrlOpSpec {
  const ids: unknown[] = ['local-a', 'local-b', 'local-c', 'plain-local', '', 42, null]
  const m = rng.int(0, 5)
  if (m === 0 || m === 1) {
    const a0 = rng.bool(0.8) ? { sessionId: rng.pick(ids) as string, title: rng.pick(['T', '', 42]) } : rng.pick(['bad', null, 7])
    return { m, a0, a1: undefined }
  }
  const a1 = rng.pick([{ stopActivity: true }, { stopActivity: false }, { stopActivity: 1 }, { type: 'unread' }, { type: 'acknowledge', throughTurn: 3 }, { type: 'bogus' }, null, 'raw'])
  return { m, a0: rng.pick(ids), a1 }
}

async function runActionsScenario(ops: readonly CtrlOpSpec[], plans: CtrlPlans, targetPairs: readonly (readonly [string, string, string])[]) {
  const targets = new Map(targetPairs.map(([l, alias, remoteId]) => [l, { alias, remoteId }]))
  const origCalls: Array<{ m: string; args: unknown[] }> = []
  const ctrlCalls: Array<Record<string, unknown>> = []
  const accepted: Array<Record<string, unknown>> = []
  const results: ActionRow[] = []
  const cur = { rename: 0, fork: 0, archive: 0, pin: 0, mark: 0 }
  const mkOrig = (name: string) => (...args: unknown[]) => {
    origCalls.push({ m: name, args })
    return { via: name }
  }
  const rs = { rename: mkOrig('rs.rename'), fork: mkOrig('rs.fork') }
  const ws = { archiveSession: mkOrig('ws.archive'), pinSession: mkOrig('ws.pin'), unpinSession: mkOrig('ws.unpin') }
  const st = { mark: mkOrig('st.mark') }
  const origList = [rs.rename, rs.fork, ws.archiveSession, ws.pinSession, ws.unpinSession, st.mark]
  const services: Record<string, unknown> = {
    'remote.session': rs, workspaces: ws, 'remote.sessionStatus': st,
    'uiSession.sessionStatus': { reading: { accept: (item: unknown) => { accepted.push(item as Record<string, unknown>) }, getSnapshot: () => ({ items: {} }) } },
  }

  const controller = {
    remoteTargetForLocal: (id: string) => targets.get(id),
    renameRemoteSession: async (alias: string, remoteId: string, title: string) => {
      ctrlCalls.push({ m: 'rename', alias, remoteId, title })
      const item = plans.rename[cur.rename++]!
      if (item.fail) throw makeCtrlErr(item.errKind)
      return { title: item.title, localSeq: item.localSeq }
    },
    forkRemoteSession: async (alias: string, remoteId: string, opts: { mirrorChild?: boolean }) => {
      ctrlCalls.push({ m: 'fork', alias, remoteId, mirrorChild: opts.mirrorChild === true })
      const item = plans.fork[cur.fork++]!
      if (item.fail) throw makeCtrlErr(item.errKind)
      return item.hasMirrorId ? { localMirrorId: 'fork-local-1' } : {}
    },
    archiveRemoteSession: async (alias: string, remoteId: string, stopActivity: boolean) => {
      ctrlCalls.push({ m: 'archive', alias, remoteId, stopActivity })
      const item = plans.archive[cur.archive++]!
      if (item.fail) throw makeCtrlErr(item.errKind)
      return {}
    },
    pinRemoteSession: async (alias: string, remoteId: string, flag: boolean) => {
      ctrlCalls.push({ m: 'pin', alias, remoteId, flag })
      const item = plans.pin[cur.pin++]!
      if (item.fail) throw makeCtrlErr(item.errKind)
      return {}
    },
    markRemoteReading: async (alias: string, remoteId: string, kind: string, throughTurn?: number) => {
      ctrlCalls.push({ m: 'mark', alias, remoteId, kind, throughTurn: throughTurn === undefined ? null : throughTurn })
      const item = plans.mark[cur.mark++]!
      if (item.fail) throw makeCtrlErr(item.errKind)
      return item.rec
    },
    subscribe: () => () => {},
    getSnapshot: () => ({ devices: [] }),
    mirrorTargetsForAlias: () => [],
    setMainViewLocalSession: () => {},
  }

  const ctx = { get: (name: string): unknown => services[name] } as unknown as ClientContext
  const dispose = installMirrorSessionActions(ctx, controller as unknown as RemoteProjectsController)
  const runOne = async (op: CtrlOpSpec): Promise<void> => {
    const fn = (op.m === 0 ? rs.rename : op.m === 1 ? rs.fork : op.m === 2 ? ws.archiveSession : op.m === 3 ? ws.pinSession : op.m === 4 ? ws.unpinSession : st.mark) as (...a: unknown[]) => unknown
    const args = op.m === 2 || op.m === 5 ? [op.a0, op.a1] : [op.a0]
    try {
      const value: unknown = await fn(...args)
      results.push(okRow(value))
    } catch (e) {
      const rpc = (e as { rpcError?: { details?: { sessionId?: unknown } } } | null)?.rpcError
      const sidVal = rpc?.details?.sessionId
      results.push({ threw: true, value: null, name: e instanceof Error ? e.name : '', msg: e instanceof Error ? e.message : String(e), rpcSid: typeof sidVal === 'string' ? sidVal : null })
    }
  }
  for (const op of ops) await runOne(op)
  dispose()
  const after = [rs.rename, rs.fork, ws.archiveSession, ws.pinSession, ws.unpinSession, st.mark]
  const restored = origList.every((fn, i) => after[i] === fn)
  return { got: { results, ctrlCalls, accepted, origCalls, restored }, exp: { ...refActionsSeq(ops, plans, targetPairs), restored: true } }
}

describe('ssh mount image mirror wave pbt', () => {
  // SUT: buildImageReadStdin (source: 'inline')
  it('operator reading inline remote images matches DATA case, partIndex and raster sniffing model', () => {
    // Given weighted seq/partIndex/size boundaries and inline content fixtures executed in VM fake fs
    const seqField = weightedOneOf([
      [arb.integer(0, 4) as Arbitrary<unknown>, 5],
      [arb.constantFrom(-1, 5, 100, Number.MAX_SAFE_INTEGER) as Arbitrary<unknown>, 2],
      [arb.constantFrom('0', '0x2', '2e0', '') as Arbitrary<unknown>, 1],
    ])
    const idxField = weightedOneOf([
      [arb.integer(0, 3) as Arbitrary<unknown>, 5],
      [arb.constantFrom(-1, 1.5, Number.MAX_SAFE_INTEGER, undefined) as Arbitrary<unknown>, 2],
      [arb.constantFrom('0', '1', '0x1', '2e0') as Arbitrary<unknown>, 1],
    ])
    const maxBytesArb = weightedOneOf([
      [arb.constantFrom(0, -1, 1, 65535, 65536, 65537, 200000, 13 * 1024 * 1024, undefined) as Arbitrary<unknown>, 3],
      [arb.integer(1, 100000) as Arbitrary<unknown>, 1],
    ])
    const caseArb = arb.record({ seqField, idxField, maxBytesArb, events: inlineEventsArb() })
    const fixedHome = '/remote-dsh-home'
    const filePath = path.posix.join(fixedHome, 'sessions', 'ws-a', 'sess-img', 'session.v4.jsonl')
    // When running the remote image script on 180 generated inline session logs
    forAll(caseArb, (c) => {
      const text = buildInlineJsonl(c.events)
      const fs = newFakeFs('/work', '/home/fake-user')
      addFakeFile(fs, filePath, Buffer.from(text, 'utf8'))
      const input: RemoteImageReadInput = {
        source: 'inline', dshHome: fixedHome, sessionId: 'sess-img',
        seq: c.seqField as number, partIndex: c.idxField as number, maxBytes: c.maxBytesArb as number,
      }
      const got = runImageScript(input, fs, { DSH_HOME: '' })
      const expected = refInlineFromText(text, c.seqField, c.idxField, refMaxBytes(c.maxBytesArb))
      expect(oracleMatches(got, expected)).toBe(true)
    }, { runs: 180, seed: 0x966e501 })
    // Then concrete reference and two specific bug mutants (partIndex off-by-one, case-sensitive DATA) fail the oracle
    const pngBuf = makeImageBytes('png', 32)
    const jpgBuf = makeImageBytes('jpeg', 32)
    const concreteText = JSON.stringify({ seq: 7, data: { content: [
      { data: 'data:image/png;base64,' + pngBuf.toString('base64') },
      { data: 'DATA:image/jpeg;base64,\n' + jpgBuf.toString('base64') },
    ] } }) + '\n'
    const fs = newFakeFs('/work', '/home/fake-user')
    addFakeFile(fs, filePath, Buffer.from(concreteText, 'utf8'))
    const input: RemoteImageReadInput = { source: 'inline', dshHome: fixedHome, sessionId: 'sess-img', seq: 7, partIndex: 1 }
    const exp = refInlineFromText(concreteText, 7, 1, refMaxBytes(undefined))
    expect(oracleMatches(runImageScript(input, fs, {}), exp)).toBe(true)
    expect(exp.ok).toBe(true)
    const mutant1 = { ok: true, mediaType: 'image/png', bytes: pngBuf.length, base64: pngBuf.toString('base64') }
    const mutant2 = imgError(415, 'unsupported non-raster image content')
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  }, 30_000)
  // SUT: buildImageReadStdin (source: 'path' / 'attachment' and readBufferFile guards)
  it('operator reading path or attachment images obeys extension, cwd, hex and size cap rules', () => {
    // Given raster, non-raster, empty, directory, oversized and size-boundary files on an in-memory fake fs
    const home = '/home/att-user'
    const dshFixed = '/srv/dsh-home'
    const h1 = createHash('sha256').update('fixed-att-1').digest('hex')
    const h2 = createHash('sha256').update('fixed-att-2').digest('hex')
    const rawPathArb = arb.constantFrom(
      '', '   ', 'pic.png', './pic.png', '/img/pic.png', '/img/photo.JPG', '/img/anim.GIF', '/img/web.webp',
      '/img/bad.png', '/img/tiny.png', '/img/empty.png', '/img/big.png', '/img/mid.png', '/img/mid2.png',
      '/img/folder.png', '/img/missing.png', '/img/pic.svg', '/img/pic.png ', '/img/pic.png\n',
      '~/himg/pic.webp', '~/rel/pic.gif', '--dash.png', '-1.png',
    )
    const cwdArb = arb.constantFrom(undefined, '', '/img', '~/rel', 'rel-cwd', '   ', '-c')
    const attIdArb = arb.constantFrom('sha256:' + h1, 'sha256:' + h2, 'SHA256:' + h1, 'sha256:' + h1.toUpperCase(), 'sha256:' + h1.slice(1), ' sha256:' + h1, 'sha256:' + h1 + '\n', 'sha256:' + 'g'.repeat(64), '', '0x10', '   ')
    const maxBytesArb = arb.constantFrom(undefined, 0, -5, 1, 65535, 65536, 65537, 70000, 13 * 1024 * 1024)
    const specArb = arb.record({
      source: arb.constantFrom('path', 'attachment', 'bogus'),
      rawPath: rawPathArb, cwd: cwdArb, attId: attIdArb, maxBytes: maxBytesArb,
    })
    const buildFs = (): FakeFs => {
      const fs = newFakeFs(home, home)
      const put = (p: string, k: string, n: number, statSize?: number): void => { addFakeFile(fs, p, makeImageBytes(k, n), statSize) }
      put('/img/pic.png', 'png', 32)
      put('/img/photo.JPG', 'jpeg', 64)
      put('/img/anim.GIF', 'gif87', 16)
      put('/img/web.webp', 'webp', 20)
      put('/img/bad.png', 'bad', 32)
      put('/img/tiny.png', 'shortpng', 8)
      addFakeFile(fs, '/img/empty.png', Buffer.alloc(0))
      put('/img/big.png', 'png', 32, 13 * 1024 * 1024)
      put('/img/mid.png', 'png', 32, 65536)
      put('/img/mid2.png', 'png', 32, 65537)
      addFakeDir(fs, '/img/folder.png')
      put(path.join(home, 'himg/pic.webp'), 'webp', 20)
      put(path.join(home, 'rel/pic.gif'), 'gif89', 16)
      put(refJoin([dshFixed, 'attachments/v1/objects', h1.slice(0, 2), h1]), 'png', 48)
      put(refJoin([dshFixed, 'attachments/v1/objects', h2.slice(0, 2), h2]), 'jpeg', 48)
      return fs
    }
    // When executing 180 random path/attachment/source combinations through buildImageReadStdin
    forAll(specArb, (s) => {
      const src = s.source as RemoteImageReadInput['source']
      const input: RemoteImageReadInput = {
        source: src, dshHome: dshFixed, maxBytes: s.maxBytes,
        path: s.rawPath, cwd: s.cwd, attachmentId: s.attId,
      }
      const got = runImageScript(input, buildFs(), { DSH_HOME: '' })
      const expected = refNonInlineImage(input, buildFs(), '')
      expect(oracleMatches(got, expected)).toBe(true)
    }, { runs: 180, seed: 0x966e502 })
    // Then oracle rejects wrong status or wrong decoded bytes on a concrete valid path read
    const input: RemoteImageReadInput = { source: 'path', dshHome: dshFixed, path: 'pic.png', cwd: '/img' }
    const fs = buildFs()
    const exp = refNonInlineImage(input, fs, '')
    expect(oracleMatches(runImageScript(input, fs, {}), exp)).toBe(true)
    expect(exp.ok).toBe(true)
    const mutant1 = imgError(400, 'cwd required for relative image path')
    const mutant2 = { ok: true, mediaType: 'image/png', bytes: 8, base64: makeImageBytes('png', 32).toString('base64') }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  }, 30_000)
  // SUT: buildImageReadStdin (dshHome env fallback and findSessionFile priority)
  it('operator resolving image session files honors DSH_HOME fallback and workspace priority', () => {
    // Given weighted dshHome inputs, DSH_HOME env overrides, hidden dirs and versioned/symlinked logs
    const specArb = arb.record({
      inputHome: arb.constantFrom(undefined, '', '/picked/dsh', '~/custom-dsh', 'rel-dsh', '   '),
      envHome: arb.constantFrom(undefined, '', '/env/dsh', '~/env-dsh', '   ', 'rel-env'),
      fakeHome: arb.constantFrom('/home/alice', '/', '/srv/u'),
      maxBytes: arb.constantFrom(undefined, undefined, undefined, 65536),
      workspaces: workspacesArb(),
    })
    // When executing 160 remote inline image reads with per-run VM environment and fake fs
    forAll(specArb, (c) => {
      const dsh = refScriptDshHome(c.inputHome, c.envHome, c.fakeHome)
      const fs = buildWorkspaceFs(dsh, c.fakeHome, c.workspaces)
      const env: Record<string, string | undefined> = c.envHome === undefined ? {} : { DSH_HOME: c.envHome }
      const input: RemoteImageReadInput = {
        source: 'inline', sessionId: K16_SID, seq: 3, partIndex: 0,
        ...(c.inputHome !== undefined ? { dshHome: c.inputHome } : {}),
        ...(c.maxBytes !== undefined ? { maxBytes: c.maxBytes } : {}),
      }
      const got = runImageScript(input, fs, env)
      const expected = refInlineFindExpected(dsh, c.workspaces, c.maxBytes)
      expect(oracleMatches(got, expected)).toBe(true)
    }, { runs: 160, seed: 0x966e503 })
    // Then concrete env-fallback winner PNG rejects wrong-version mutant and pre-K16 no-env-fallback 404 mutant
    const envDsh = '/env-only-dsh'
    const cHome = '/home/concrete'
    const wsList: WsSpec[] = [{
      name: 'ws-a', hasSessionDir: true, files: [
        { name: 'session.v4.jsonl', kind: 'png', viaLinkOutside: false },
        { name: 'session.v10.jsonl', kind: 'jpeg', viaLinkOutside: false },
      ],
    }]
    const fs = buildWorkspaceFs(envDsh, cHome, wsList)
    const input: RemoteImageReadInput = { source: 'inline', sessionId: K16_SID, seq: 3, partIndex: 0 }
    const exp = refInlineFindExpected(envDsh, wsList, undefined)
    expect(oracleMatches(runImageScript(input, fs, { DSH_HOME: envDsh }), exp)).toBe(true)
    expect(exp.mediaType).toBe('image/png')
    const jpgBytes = makeImageBytes('jpeg', 32)
    const mutant1 = { ok: true, mediaType: 'image/jpeg', bytes: jpgBytes.length, base64: jpgBytes.toString('base64') }
    const mutant2 = imgError(404, 'session not found')
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  // SUT: mountOnce (src/mount-once.ts replay, mutual exclusion and fiber scope cancellation)
  it('operator replaying refused mounts across scopes keeps one live holder and drops dead waiters', async () => {
    // Given a PRNG, 8 fake fibers (plain, immediate-dispose, normal effect) and 2 package names
    const runs = 100
    const rng = createPrng(0x4d5d501)
    const seqArb = k17OpsArb()
    const g = globalThis as unknown as Record<symbol, unknown>
    const debugHolder = { text: '' }
    const runBoth = async (seq: readonly K17Op[], cleanup = true): Promise<{ got: unknown; exp: unknown; expState: { mounted: string[]; queued: number[] } }> => {
      const savedM = g[MOUNTED_KEY]
      const savedW = g[WAITERS_KEY]
      const mSet = new Set<string>()
      const wMap = new Map<string, Array<unknown>>()
      g[MOUNTED_KEY] = mSet
      g[WAITERS_KEY] = wMap
      const sutLog: K17LogEntry[] = []
      const fakeCtxs = Array.from({ length: 8 }, (_, i) => new K17FakeCtx(i))
      const m = newK17Model()
      const mkWrap = (pkg: string) => mountOnce(pkg, (_c: K17FakeCtx, tag: string, thr: boolean) => {
        sutLog.push({ kind: 'fn', pkg, tag, threw: thr })
        if (thr) throw new Error('fn failed ' + tag)
      })
      const wrapA = mkWrap(K17_PKG_A)
      const wrapB = mkWrap(K17_PKG_B)
      const snap = (): { log: K17LogEntry[]; mounted: string[]; queued: number[] } => {
        const ql = (n: string): number => {
        const q = wMap.get(n)
        return Array.isArray(q) ? q.length : 0
      }
        return { log: sutLog.map(e => ({ ...e })), mounted: [...mSet].sort(), queued: [ql(K17_PKG_A), ql(K17_PKG_B)] }
      }
      let lastStep = -1
      const expSnap = (): { log: K17LogEntry[]; mounted: string[]; queued: number[] } => ({
        log: m.log.map(e => ({ ...e })), mounted: [...m.mounted].sort(),
        queued: [m.waiters.get(K17_PKG_A)?.length ?? 0, m.waiters.get(K17_PKG_B)?.length ?? 0],
      })
      try {
        for (const op of seq) {
          lastStep += 1
          if (op.kind === 'mount') {
            const pkg = op.pkg === 0 ? K17_PKG_A : K17_PKG_B
            const wrap = op.pkg === 0 ? wrapA : wrapB
            try {
              wrap(fakeCtxs[op.ctx]!, op.tag, op.throws)
              sutLog.push({ kind: 'outcome', pkg, tag: op.tag, ok: true })
            }
            catch { sutLog.push({ kind: 'outcome', pkg, tag: op.tag, ok: false }) }
            modelMount(m, op.ctx, pkg, op.tag, op.throws, true)
          } else if (op.kind === 'dispose') {
            fakeCtxs[op.ctx]!.dispose()
            modelDisposeCtx(m, op.ctx)
          } else {
            for (let k = 0; k < 64; k++) await Promise.resolve()
            modelFlush(m)
          }
          debugHolder.text = ' step=' + lastStep + ' op=' + JSON.stringify(op) + ' got=' + JSON.stringify(snap()) + ' exp=' + JSON.stringify(expSnap())
          expect(oracleMatches(snap(), expSnap())).toBe(true)
        }
        if (cleanup) {
          for (const c of fakeCtxs) c.dispose()
          for (let i = 0; i < 8; i++) modelDisposeCtx(m, i)
          for (let k = 0; k < 64; k++) await Promise.resolve()
          modelFlush(m)
        }
        const exp = expSnap()
        return { got: snap(), exp, expState: { mounted: exp.mounted, queued: exp.queued } }
      } finally {
        if (savedM === undefined) delete g[MOUNTED_KEY]
        else g[MOUNTED_KEY] = savedM
        if (savedW === undefined) delete g[WAITERS_KEY]
        else g[WAITERS_KEY] = savedW
      }
    }
    // When driving 100 random sequences of mount, duplicate mount, scope dispose and flush
    for (let r = 0; r < runs; r++) {
      const seq = seqArb.generate(rng, 100)
      try {
        const res = await runBoth(seq)
        expect(oracleMatches(res.got, res.exp)).toBe(true)
        expect(res.expState).toEqual({ mounted: [], queued: [0, 0] })
      } catch (err) { throw new Error('k17 run ' + r + ' cause=' + String(err) + (debugHolder.text || ''), { cause: err }) }
    }
    // Then pre-K17 dropped-refused-mount and dead-waiter-replay mutants are rejected by the oracle
    const fixed: K17Op[] = [
      { kind: 'mount', pkg: 0, ctx: 2, tag: 'holder', throws: false },
      { kind: 'mount', pkg: 0, ctx: 3, tag: 'alive-wait', throws: false },
      { kind: 'mount', pkg: 0, ctx: 6, tag: 'dead-wait', throws: false },
      { kind: 'dispose', ctx: 6 },
      { kind: 'dispose', ctx: 2 },
      { kind: 'flush' },
    ]
    const fixedRes = await runBoth(fixed, false)
    expect(oracleMatches(fixedRes.got, fixedRes.exp)).toBe(true)
    const exp = fixedRes.exp as { log: K17LogEntry[]; mounted: string[]; queued: number[] }
    expect(exp.mounted.length).toBe(1)
    expect(exp.log.some(e => e.kind === 'fn' && e.tag === 'alive-wait')).toBe(true)
    const mutant1 = { log: exp.log.filter(e => !(e.kind === 'fn' && e.tag === 'alive-wait')), mounted: [], queued: [0] }
    const mutant2 = { log: [...exp.log, { kind: 'fn', pkg: K17_PKG_A, tag: 'dead-wait', threw: false }], mounted: [...exp.mounted], queued: [0] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  // SUT: RemoteSessionMirror.targets and localIdForRemote
  it('operator querying mirror targets and local ids sees alias-scoped and child mappings before and after reload', async () => {
    // Given multiple aliases sharing a remote id plus subagent catalog children and fresh registry files
    const runs = 80
    const rng = createPrng(0x5a1705)
    const dir = makeTempDir()
    const aliases = ['dev-alpha', 'dev-beta', 'dev-gamma']
    // When opening parent and child sessions in random alias order and querying a fresh reloaded registry
    for (let r = 0; r < runs; r++) {
      const ia = rng.int(0, 2)
      const aliasA = aliases[ia]!
      const aliasB = aliases[(ia + 1 + rng.int(0, 1)) % aliases.length]!
      const childCount = rng.int(1, 2)
      const pickedChildren = ['child-a', 'child-b'].slice(0, childCount)
      const catalogEvents: MirrorRawEvent[] = []
      for (const c of pickedChildren) {
        catalogEvents.push(makeRawEvent('subagent/catalog', catalogEvents.length, { childId: ' ' + c + ' ' }))
      }
      catalogEvents.push(makeRawEvent('subagent/catalog', catalogEvents.length, { childId: ' ' + pickedChildren[0] + ' ' }))
      const order = [0, 1, 2]
      for (let i = order.length - 1; i > 0; i--) {
        const j = rng.int(0, i)
        const tmp = order[i]!
        order[i] = order[j]!
        order[j] = tmp
      }
      const opts: TargetsScenarioOpts = {
        aliasA, aliasB,
        sharedRemote: 'shared-' + rng.int(0, 2),
        onlyBRemote: 'only-b-' + rng.int(0, 2),
        catalogEvents, order,
      }
      const res = await runMirrorTargetsScenario(opts, path.join(dir, 'reg-' + r + '.json'))
      expect(oracleMatches(res.got, res.exp)).toBe(true)
    }
    // Then mutants dropping per-alias target identity or reload lookup fallback fail the oracle
    const fixed: TargetsScenarioOpts = {
      aliasA: 'dev-alpha', aliasB: 'dev-beta', sharedRemote: 'shared-1', onlyBRemote: 'only-b-0',
      catalogEvents: [makeRawEvent('subagent/catalog', 0, { childId: 'child-a' })], order: [2, 0, 1],
    }
    const fres = await runMirrorTargetsScenario(fixed, path.join(dir, 'reg-fixed.json'))
    expect(oracleMatches(fres.got, fres.exp)).toBe(true)
    type TRow = { localId: string; alias: string; remoteId: string }
    type Shape = { first: { targets: TRow[] }; reloaded: { lookups: Array<{ key: string; value: string | null }> } }
    const exp = fres.exp as Shape
    const got = fres.got as Shape
    expect(exp.reloaded.lookups.some(l => l.value !== null)).toBe(true)
    const mutant1: Shape = { ...got, first: { ...got.first, targets: exp.first.targets.map(t => ({ ...t, alias: 'collapsed' })) } }
    const mutant2: Shape = { ...got, reloaded: { lookups: got.reloaded.lookups.map(l => ({ ...l, value: null })) } }
    expect(oracleMatches(mutant1, fres.exp)).toBe(false)
    expect(oracleMatches(mutant2, fres.exp)).toBe(false)
  })
  // SUT: RemoteSessionMirror.openMirror title field (private titleOf projection)
  it('operator opening mirrored sessions derives title from last non-empty trimmed session/title only', async () => {
    // Given mixed title events, blank/whitespace titles, non-record data and decoy user message text
    const runs = 80
    const rng = createPrng(0x7111e01)
    const dir = makeTempDir()
    const titleVal = arb.constantFrom<unknown>('  Alpha  ', '', '   ', 'Beta', '\nGamma\n', '\u{4e2d}\u{6587}', '\u{1F600} ok', 123, null, undefined, '  -c  ')
    const itemArb = arb.record({ typeKind: weightedOneOf([[arb.constantFrom(0, 0, 0), 3], [arb.integer(1, 3), 1]]), titleVal })
    // When opening 80 generated remote logs twice through openMirror
    for (let r = 0; r < runs; r++) {
      const items = arb.array(itemArb, 0, 8).generate(rng, 100)
      const events: MirrorRawEvent[] = items.map((it, i) => {
        if (it.typeKind === 0) return makeRawEvent('session/title', i, { title: it.titleVal })
        if (it.typeKind === 1) return makeRawEvent('session/title', i, 'not-an-object')
        if (it.typeKind === 2) return makeRawEvent('user/message', i, { content: 'user message body ' + i }, { surfaceOp: 'append' })
        return makeRawEvent('session/title', i, { title: ['array-title'] })
      })
      const res = await runTitleScenario('dev-title', 'sess-title', events, path.join(dir, 't-' + r + '.json'))
      expect(oracleMatches(res.got1, res.exp1)).toBe(true)
      expect(oracleMatches(res.got2, res.exp2)).toBe(true)
    }
    // Then oracle rejects first-title-wins and user-message-fallback mutants on a concrete title history
    const fixedEvents = [
      makeRawEvent('session/title', 0, { title: '  First Title  ' }),
      makeRawEvent('user/message', 1, { content: 'first user message' }, { surfaceOp: 'append' }),
      makeRawEvent('session/title', 2, { title: '   ' }),
      makeRawEvent('session/title', 3, { title: 'Last Title' }),
      makeRawEvent('session/title', 4, { title: '' }),
    ]
    const fixed = await runTitleScenario('dev-title', 'sess-title', fixedEvents, path.join(dir, 't-fixed.json'))
    expect(oracleMatches(fixed.got1, fixed.exp1)).toBe(true)
    expect(fixed.exp1.title).toBe('Last Title')
    const mutant1 = { ...fixed.exp1, title: 'First Title' }
    const mutant2 = { ...fixed.exp1, title: 'first user message' }
    expect(oracleMatches(mutant1, fixed.exp1)).toBe(false)
    expect(oracleMatches(mutant2, fixed.exp1)).toBe(false)
  })
  // SUT: RemoteSessionMirror runningAfter and api-session/status change emissions
  it('operator syncing turn start and end sequences tracks running state and emits only transitions', async () => {
    // Given turn/start and turn/end streams mixed with ignorable flags and non-turn events
    const runs = 80
    const rng = createPrng(0x71a5501)
    const dir = makeTempDir()
    const makeBatch = (count: number, startSeq: number): MirrorRawEvent[] => {
      const out: MirrorRawEvent[] = []
      for (let i = 0; i < count; i++) {
        const kind = rng.int(0, 5) === 0 ? rng.int(2, 4) : rng.int(0, 1)
        out.push(buildRunningEvent(kind, startSeq + i, rng.bool(0.25)))
      }
      return out
    }
    // When opening 90 initial seeds and applying 4 incremental event batches through syncNow
    for (let r = 0; r < runs; r++) {
      const batches: MirrorRawEvent[][] = []
      let seq = 0
      for (let b = 0; b < 5; b++) {
        const count = b === 0 ? rng.int(0, 8) : rng.int(0, 6)
        const batch = makeBatch(count, seq)
        seq += batch.length
        batches.push(batch)
      }
      const res = await runRunningScenario(batches, 'dev-run', 'sess-run', path.join(dir, 'r-' + r + '.json'))
      expect(oracleMatches(res.got, res.exp)).toBe(true)
    }
    // Then mutants ignoring ignorable turn/end or emitting unchanged running state fail the oracle
    const fixedBatches = [
      [buildRunningEvent(0, 0, false), buildRunningEvent(0, 1, false)],
      [buildRunningEvent(1, 2, true)],
      [buildRunningEvent(1, 3, false)],
    ]
    const fixed = await runRunningScenario(fixedBatches, 'dev-run', 'sess-run', path.join(dir, 'r-fixed.json'))
    expect(oracleMatches(fixed.got, fixed.exp)).toBe(true)
    expect(fixed.exp.emits).toHaveLength(2)
    const localId = fixed.exp.emits[0]?.localId ?? ''
    const mutant1 = { emits: [{ localId, running: true }], error: null }
    const mutant2 = { emits: [{ localId, running: true }, { localId, running: true }, { localId, running: false }, { localId, running: false }], error: null }
    expect(oracleMatches(mutant1, fixed.exp)).toBe(false)
    expect(oracleMatches(mutant2, fixed.exp)).toBe(false)
  })
  // SUT: RemoteSessionMirror.createMirror input validation and normalization
  it('operator creating mirror shells validates alias and absolute cwd with trim and control char rules', async () => {
    // Given boundary alias/cwd strings including NUL, CR/LF, surrounding whitespace and non-strings
    const runs = 80
    const rng = createPrng(0xc4ea701)
    const dir = makeTempDir()
    const nul = String.fromCharCode(0)
    const cwdPool = [
      '', '   ', '/', '/srv/proj', '  /trimmed/proj  ', 'relative/proj', './x', '~/x', '-/x', '-1',
      '\n/srv/newline\n', '/srv/inner\nline', '/srv/inner\r\nline', '/srv/tab\tpath', '/' + nul + 'x',
      '/srv/a' + nul, '0x10', '2e3', '\u{4e2d}\u{6587}', '   \r\n   ', 123, null, undefined,
    ]
    // When invoking createMirror on live or pre-disposed mirrors for 100 random inputs
    for (let r = 0; r < runs; r++) {
      const alias = edgeTextArb(['mac', '  dev-a  ', '\t']).generate(rng, 100)
      const cwd = rng.bool(0.85) ? cwdPool[rng.int(0, cwdPool.length - 1)] : '/' + rng.int(1, 999)
      const disposedFirst = rng.bool(0.15)
      const mgr = makeMirrorManager()
      const host = makeMirrorHost()
      const regPath = path.join(dir, 'c-' + r + '.json')
      const mirror = newMirror(mgr, host, regPath)
      let err: string | null = null
      let res: { sessionId: string; mirrorSessionIds: string[] } | undefined
      try {
        if (disposedFirst) mirror.dispose()
        try {
          res = await mirror.createMirror({ alias, cwd: cwd as string })
        } catch (e) { err = e instanceof Error ? e.message : String(e) }
        const expectedErr = refCreateMirrorError(disposedFirst, alias, cwd)
        expect(oracleMatches({ err }, { err: expectedErr })).toBe(true)
        if (expectedErr === null && res !== undefined) {
          const cleanAlias = alias.trim()
          const cleanCwd = (cwd as string).trim()
          const disk = JSON.parse(readFileSync(regPath, 'utf8')) as { sessions: Record<string, { alias: string; cwd: string; remoteId: string }> }
          const rec = disk.sessions[res.sessionId]
          const gotState = {
            startsWithSession: res.sessionId.startsWith('session-'),
            localForClean: mirror.localIdForRemote(cleanAlias, res.sessionId) ?? null,
            localForRaw: mirror.localIdForRemote(alias, res.sessionId) ?? null,
            diskAlias: rec?.alias, diskCwd: rec?.cwd, diskRemote: rec?.remoteId,
          }
          const expState = {
            startsWithSession: true, localForClean: res.sessionId,
            localForRaw: alias === cleanAlias ? res.sessionId : null,
            diskAlias: cleanAlias, diskCwd: cleanCwd, diskRemote: res.sessionId,
          }
          expect(oracleMatches(gotState, expState)).toBe(true)
        }
      } finally { mirror.dispose() }
    }
    // Then oracle rejects untrimmed alias persistence and false cwd rejection mutants
    const exp = { err: null, cleanAlias: 'mac', cleanCwd: '/srv/proj' }
    const mutant1 = { err: null, cleanAlias: '  mac  ', cleanCwd: '/srv/proj' }
    const mutant2 = { err: 'remote cwd must be an absolute path', cleanAlias: null, cleanCwd: null }
    expect(refCreateMirrorError(false, '  mac  ', '  /srv/proj  ')).toBe(exp.err)
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  // SUT: RemoteSessionMirror extractTurnOptions via promptMirror runRemoteTurn options
  it('operator prompting mirrored sessions forwards model and permission options with field precedence', async () => {
    // Given header agentPreset and shuffled model/selection, request/header, preset and sandbox events
    const runs = 80
    const rng = createPrng(0x70a5501)
    const dir = makeTempDir()
    const headerPresets = ['base-preset', '', undefined, 'alt-preset', ' ']
    const modes = ['steer', 'queue', 'other']
    const prompts = ['hello', '  keep spaces  ', '\u{4e2d}\u{6587}', 'p']
    // When opening 100 random event histories and prompting through promptMirror
    for (let r = 0; r < runs; r++) {
      const specs = arb.array(rawTurnSpecArb(), 0, 12).generate(rng, 100)
      const events = specs.map((s, i) => buildTurnOptEvent(s, i))
      const hp = headerPresets[rng.int(0, headerPresets.length - 1)]
      const res = await runExtractTurnScenario(events, hp, modes[rng.int(0, 2)]!, prompts[rng.int(0, 3)]!, path.join(dir, 'o-' + r + '.json'))
      expect(oracleMatches(res.got, res.exp)).toBe(true)
    }
    // Then mutants letting sandbox/mode override preset or empty model overwrite non-empty model fail
    const fixedEvents = [
      makeRawEvent('model/selection', 0, { provider: 'p1', model: 'm1' }),
      makeRawEvent('sandbox/mode', 1, { mode: 'read-only' }),
      makeRawEvent('permission/preset', 2, { preset: 'workspace-write' }),
      makeRawEvent('sandbox/mode', 3, { mode: 'danger-full-access' }),
      makeRawEvent('model/selection', 4, { model: '' }),
    ]
    const fixed = await runExtractTurnScenario(fixedEvents, undefined, 'queue', 'hi', path.join(dir, 'o-fixed.json'))
    expect(oracleMatches(fixed.got, fixed.exp)).toBe(true)
    expect(fixed.exp.opts.permissionMode).toBe('workspace-write')
    const mutant1 = { ...fixed.exp.opts, permissionMode: 'danger-full-access' }
    const mutant2 = { ...fixed.exp.opts, model: '' }
    expect(oracleMatches(mutant1, fixed.exp.opts)).toBe(false)
    expect(oracleMatches(mutant2, fixed.exp.opts)).toBe(false)
  })
  // SUT: expandHome, resolveDshHome, resolveAgentsHome
  it('operator expanding home paths and env overrides matches tilde and absolute root rules', () => {
    // Given POSIX and backslash homes, tilde variants, blank env values and relative or absolute overrides
    const homeArb = arb.constantFrom('/home/alice', '/', '/Users/bob', 'C:' + BS_CHAR + 'Users' + BS_CHAR + 'u', '/tmp/中文 home', '')
    const pArb = edgeTextArb(['~', '~/', '~' + BS_CHAR, '~' + BS_CHAR + 'sub' + BS_CHAR + 'x', '~/a//b', '~/..', '~user/x', '~/', '/abs/path'])
    const envArb = arb.constantFrom(undefined, '', '   ', '\t\n', '~', '~/dsh-home', '~' + BS_CHAR + 'win-dsh', '/abs/dsh//x/../y', 'rel/dsh', './rel2', '-dsh', '0', '0x10', '2e3', '  /trimmed/path  ')
    const specArb = arb.record({ home: homeArb, p: pArb, envDsh: envArb, envAgents: envArb })
    // When evaluating explicit-env pure resolvers for 200 random combinations
    forAll(specArb, (s) => {
      const got = {
        expand: expandHome(s.p, s.home),
        dsh: resolveDshHome({ DSH_HOME: s.envDsh }, s.home),
        agents: resolveAgentsHome({ DSH_AGENTS_HOME: s.envAgents }, s.home),
        dshBoth: resolveDshHome({ DSH_HOME: s.envDsh, DSH_AGENTS_HOME: s.envAgents }, s.home),
        agentsBoth: resolveAgentsHome({ DSH_HOME: s.envDsh, DSH_AGENTS_HOME: s.envAgents }, s.home),
        dshDefault: resolveDshHome({}, s.home),
      }
      const expected = {
        expand: refExpandHomeDsh(s.p, s.home),
        dsh: refResolveUserHome(s.envDsh, '.dsh', s.home),
        agents: refResolveUserHome(s.envAgents, '.agents', s.home),
        dshBoth: refResolveUserHome(s.envDsh, '.dsh', s.home),
        agentsBoth: refResolveUserHome(s.envAgents, '.agents', s.home),
        dshDefault: refResolveUserHome(undefined, '.dsh', s.home),
      }
      expect(oracleMatches(got, expected)).toBe(true)
    }, { runs: 200, seed: 0xd5d0101 })
    // Then oracle rejects unexpanded tilde and unanchored relative env path mutants
    const exp = { expand: refExpandHomeDsh('~/sub', '/home/alice'), dsh: refResolveUserHome('rel/dsh', '.dsh', '/home/alice') }
    const mutant1 = { ...exp, expand: '/home/alice/~/sub' }
    const mutant2 = { ...exp, dsh: 'rel/dsh' }
    expect(exp.expand).toBe('/home/alice/sub')
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  // SUT: dshHome and agentsHome live process.env readers
  it('operator reading dshHome and agentsHome from live process env restores environment cleanly', () => {
    // Given saved original DSH_HOME and DSH_AGENTS_HOME values and boundary env overrides
    const origDsh = process.env.DSH_HOME
    const origAgents = process.env.DSH_AGENTS_HOME
    const envArb = arb.constantFrom(undefined, '', '   ', '~/live-dsh', '~', '/abs/dsh//sub', 'rel/env-dsh', '0', '\n/abs/nl\n', '-1')
    const setOrDelete = (key: string, val: string | undefined): void => {
      for (const existing of Object.keys(process.env)) {
        if (existing.toLowerCase() === key.toLowerCase()) delete process.env[existing]
      }
      if (val !== undefined) process.env[key] = val
    }
    try {
      // When reading live env-backed accessors across 180 random env combinations
      forAll(arb.record({ dshEnv: envArb, agentsEnv: envArb }), (s) => {
        const prevDsh = process.env.DSH_HOME
        const prevAgents = process.env.DSH_AGENTS_HOME
        try {
          setOrDelete('DSH_HOME', s.dshEnv)
          setOrDelete('DSH_AGENTS_HOME', s.agentsEnv)
          const got = { dsh: dshHome(), agents: agentsHome() }
          const expected = {
            dsh: refResolveUserHome(s.dshEnv, '.dsh', homedir()),
            agents: refResolveUserHome(s.agentsEnv, '.agents', homedir()),
          }
          expect(oracleMatches(got, expected)).toBe(true)
        } finally {
          setOrDelete('DSH_HOME', prevDsh)
          setOrDelete('DSH_AGENTS_HOME', prevAgents)
        }
      }, { runs: 180, seed: 0xd5d0202 })
      expect(process.env.DSH_HOME).toBe(origDsh)
      expect(process.env.DSH_AGENTS_HOME).toBe(origAgents)
      // Then oracle rejects .dsh fallback confusion and unexpanded tilde mutants
      setOrDelete('DSH_HOME', '~/live-dsh')
      setOrDelete('DSH_AGENTS_HOME', undefined)
      const exp = { dsh: dshHome(), agents: agentsHome() }
      const oracleExp = { dsh: refExpandHomeDsh('~/live-dsh', homedir()), agents: refResolveUserHome(undefined, '.agents', homedir()) }
      expect(oracleMatches(exp, oracleExp)).toBe(true)
      const mutant1 = { ...exp, agents: refResolveUserHome(undefined, '.dsh', homedir()) }
      const mutant2 = { ...exp, dsh: '~/live-dsh' }
      expect(oracleMatches(mutant1, oracleExp)).toBe(false)
      expect(oracleMatches(mutant2, oracleExp)).toBe(false)
    } finally {
      setOrDelete('DSH_HOME', origDsh)
      setOrDelete('DSH_AGENTS_HOME', origAgents)
    }
  })
  // SUT: installMirrorPromptInterception (src/client/remote-projects/mirror-prompt.ts)
  it('operator intercepting prompts and cancels routes mirror ids and falls back only on not-open errors', async () => {
    // Given mixed mirror, unknown child and non-record requests plus scripted Host mirror failures
    const runs = 120
    const rng = createPrng(0x12c0de1)
    const opArb = promptOpsArb()
    // When driving 120 sequences of prompt/cancel/subagent calls and disposing the interceptor
    for (let r = 0; r < runs; r++) {
      const ops = opArb.generate(rng, 100)
      const planLen = ops.length + 2
      const promptPlan: PromptPlanItem[] = Array.from({ length: planLen }, () => ({ ok: rng.bool(0.55), errKind: rng.int(0, 5) }))
      const cancelPlan: PromptPlanItem[] = Array.from({ length: planLen }, () => ({ ok: rng.bool(0.55), errKind: rng.int(0, 5) }))
      const mirrors = ['m1', 'm2', 'child-m'].filter(() => rng.bool(0.6))
      const cfg: PromptScenarioCfg = {
        mirrors, hasMirrors: rng.bool(), withPromptApi: rng.bool(0.8), withCancelApi: rng.bool(0.8),
      }
      try {
        const res = await runPromptInterceptScenario(ops, promptPlan, cancelPlan, cfg)
        expect(oracleMatches(res.got, res.exp)).toBe(true)
        expect((res.got as { restored: boolean }).restored).toBe(true)
      } catch (err) {
        throw new Error('prompt-intercept run ' + r + ' ops=' + JSON.stringify(ops) + ' cause=' + String(err), { cause: err })
      }
    }
    // Then mutants falling back on non-mirror errors or skipping fallback on not-mirror errors fail
    const baseResult = { ok: false, error: { code: 'gateway/bad-request', message: 'mirror session is busy' } }
    const exp = { results: [baseResult], apiCalls: [{ fn: 'prompt', args: { localSessionId: 'child-x', requestId: '', mode: 'steer' } }], origCalls: [], restored: true }
    const mutant1 = { results: [{ ok: true, value: { via: 'sub.prompt' } }], apiCalls: exp.apiCalls, origCalls: [{ m: 'sub.prompt', args: [{ childSessionId: 'child-x', delivery: 'steer' }] }], restored: true }
    const mutant2 = { ...exp, results: [{ ok: true, value: { accepted: true } }] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
    const checkOps: PromptOpSpec[] = [{ method: 2, req: { childSessionId: 'child-x', delivery: 'steer' } }]
    const plan: PromptPlanItem[] = [{ ok: false, errKind: 2 }]
    const cfg: PromptScenarioCfg = { mirrors: ['m1'], hasMirrors: true, withPromptApi: true, withCancelApi: true }
    const fixed = await runPromptInterceptScenario(checkOps, plan, plan, cfg)
    expect(oracleMatches(fixed.got, fixed.exp)).toBe(true)
    expect(oracleMatches(fixed.got, exp)).toBe(true)
  })
  // SUT: toRpcError and activeArchiveFailure (src/client/remote-projects/session-action-utils.ts)
  it('operator mapping errors to rpc errors and archive activity normalizes code, message and details precedence', () => {
    // Given Error instances, plain objects, nested rpcError codes and conflicting top-level/rpc details
    const specArb = errorShapeArb()
    // When projecting 200 generated error shapes through toRpcError and activeArchiveFailure
    forAll(specArb, (e) => {
      const got = { rpc: toRpcError(e), activity: activeArchiveFailure(e) }
      const expected = { rpc: refToRpcError(e), activity: refActiveArchive(e) }
      expect(oracleMatches(got, expected)).toBe(true)
    }, { runs: 200, seed: 0x10e2001 })
    // Then mutants dropping nested rpcError code or ignoring top-level details priority fail the oracle
    const sample = {
      code: '', message: '',
      details: { activity: [{ kind: '', items: [{ id: 1, label: 'ok' }, null] }] },
      rpcError: { code: 'workspace/session-active', details: { activity: [{ kind: 'wrong-rpc' }] } },
    }
    const exp = { rpc: refToRpcError(sample), activity: refActiveArchive(sample) }
    expect(oracleMatches({ rpc: toRpcError(sample), activity: activeArchiveFailure(sample) }, exp)).toBe(true)
    expect(exp.rpc.code).toBe('workspace/session-active')
    expect(exp.rpc.message).toBe('[object Object]')
    const mutant1 = { ...exp, rpc: { ...exp.rpc, code: 'gateway/internal' } }
    const mutant2 = { rpc: exp.rpc, activity: { activity: [{ kind: 'other' }] } }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  // SUT: toWorkspaceArchiveError (src/client/remote-projects/session-action-utils.ts)
  it('operator converting archive failures builds WorkspaceArchiveError only for session-active code', () => {
    // Given mixed error shapes with workspace/session-active on outer or nested rpcError and edge sessionIds
    const specArb = errorShapeArb()
    const sidArb = arb.constantFrom('', '   ', 'sess-1', '-1', 'a' + String.fromCharCode(0) + 'b', '\u{4e2d}\u{6587}', '\n')
    // When converting 200 random error/sessionId pairs via toWorkspaceArchiveError
    forAll(arb.record({ e: specArb, sid: sidArb }), ({ e, sid }) => {
      const out = toWorkspaceArchiveError(e, sid)
      const got = projectArchiveError(out, e)
      const expected = refArchiveProj(e, sid)
      expect(oracleMatches(got, expected)).toBe(true)
    }, { runs: 200, seed: 0x10e3003 })
    // Then mutants losing WorkspaceArchiveError name or inner sessionId override fail the oracle
    const sample = { message: 'still running', details: { sessionId: 'inner-id', activity: [{ kind: 'turn', items: [] }] }, rpcError: { code: 'workspace/session-active' } }
    const exp = refArchiveProj(sample, 'outer-sid')
    const real = projectArchiveError(toWorkspaceArchiveError(sample, 'outer-sid'), sample)
    expect(oracleMatches(real, exp)).toBe(true)
    expect(exp.name).toBe('WorkspaceArchiveError')
    expect(exp.rpc).toEqual({
      code: 'workspace/session-active', message: 'still running',
      details: { sessionId: 'outer-sid', activity: [{ kind: 'turn', items: [] }] },
    })
    const mutant1: ArchiveProj = { ...exp, name: 'Error' }
    const expRpc = exp.rpc as { code: unknown; message: unknown; details: Record<string, unknown> }
    const mutant2: ArchiveProj = { ...exp, rpc: { ...expRpc, details: { ...expRpc.details, sessionId: 'inner-id' } } }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  // SUT: installMirrorSessionActions (src/client/remote-projects/mirror-session-actions.ts)
  it('operator routing session actions intercepts only mirror ids with exact kind and result mappings', async () => {
    // Given partial mirror target maps and planned remote success/failure outcomes for each action method
    const runs = 100
    const rng = createPrng(0xac71015)
    // When installing interception over fake services and running 100 mixed action sequences
    for (let r = 0; r < runs; r++) {
      const targetPairs: Array<readonly [string, string, string]> = []
      for (const id of ['local-a', 'local-b', 'local-c']) {
        if (rng.bool(0.65)) targetPairs.push([id, rng.pick(['mac', 'box']), id.replace('local', 'remote')])
      }
      const ops = Array.from({ length: 18 }, () => makeActionOp(rng))
      const plans: CtrlPlans = {
        rename: Array.from({ length: ops.length }, () => makeCtrlPlanItem(rng)),
        fork: Array.from({ length: ops.length }, () => makeCtrlPlanItem(rng)),
        archive: Array.from({ length: ops.length }, () => makeCtrlPlanItem(rng)),
        pin: Array.from({ length: ops.length }, () => makeCtrlPlanItem(rng)),
        mark: Array.from({ length: ops.length }, () => makeCtrlPlanItem(rng)),
      }
      try {
        const res = await runActionsScenario(ops, plans, targetPairs)
        expect(oracleMatches(res.got, res.exp)).toBe(true)
        expect((res.got as { restored: boolean }).restored).toBe(true)
      } catch (err) {
        throw new Error('actions run ' + r + ' ops=' + JSON.stringify(ops) + ' cause=' + String(err), { cause: err })
      }
    }
    // Then mutants mis-mapping mark kind or swallowing non-mirror passthrough fail the oracle
    const fixedOp1 = { m: 5, a0: 'local-a', a1: { type: 'unread', throughTurn: 7 } }
    const fixedOp2 = { m: 5, a0: 'plain-local', a1: { type: 'acknowledge' } }
    const item: CtrlPlanItem = { fail: false, errKind: 0, title: '', hasMirrorId: false, rec: { completedTurn: 4 } }
    const fixedPlans: CtrlPlans = { rename: [item], fork: [item], archive: [item], pin: [item], mark: [item, item] }
    const fixed = await runActionsScenario([fixedOp1, fixedOp2], fixedPlans, [['local-a', 'mac', 'remote-1']])
    expect(oracleMatches(fixed.got, fixed.exp)).toBe(true)
    type FixedShape = { results: ActionRow[]; ctrlCalls: Array<Record<string, unknown>>; origCalls: unknown[] }
    const exp = fixed.exp as FixedShape
    expect(exp.origCalls).toHaveLength(1)
    expect(exp.ctrlCalls[0]?.kind).toBe('mark-unread')
    const mutant1 = { ...exp, ctrlCalls: [{ ...exp.ctrlCalls[0]!, kind: 'mark-read' }] }
    const mutant2 = { ...exp, origCalls: [] }
    expect(oracleMatches(mutant1, fixed.exp)).toBe(false)
    expect(oracleMatches(mutant2, fixed.exp)).toBe(false)
  })
})
