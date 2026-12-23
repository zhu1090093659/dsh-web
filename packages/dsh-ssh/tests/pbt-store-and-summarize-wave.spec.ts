import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { arb, createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { resolveDshHome } from '../src/dsh-home.ts'
import type { HostPayload, SshHostEntry, SshHostSummary, SshKeyPayload, SshKeySummary } from '../src/protocol.ts'
import type { SecretVault } from '../src/secret-vault.ts'
import { expandHome, HostStore, normalizeAgentPath, sshConfigPath, storePath } from '../src/store.ts'
import { readSshConfigBlocks, type SshBlock } from '../src/ssh-config.ts'
import { createTestSecretVault, memorySecretKeyStore } from './helpers/secret-vault.ts'

const priorDshHome = process.env.DSH_HOME
const priorSock = process.env.SSH_AUTH_SOCK
const dirs: string[] = []

afterEach(() => {
  if (priorDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = priorDshHome
  if (priorSock === undefined) delete process.env.SSH_AUTH_SOCK
  else process.env.SSH_AUTH_SOCK = priorSock
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ssh store paths, summaries, atomic patches and ssh-config properties', () => {
  const makeDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  const refusingVault: SecretVault = {
    encrypt: () => { throw new Error('keychain must stay closed') },
    decrypt: () => { throw new Error('keychain must stay closed') },
  }

  type Captured<T> = { ok: true; value: T } | { ok: false }
  const capture = <T>(fn: () => T): Captured<T> => {
    try {
      return { ok: true, value: fn() }
    } catch {
      return { ok: false }
    }
  }

  const cleanEntry = (entry: SshHostEntry): unknown => JSON.parse(JSON.stringify({ ...entry, updatedAt: 0 }))
  const cleanEntries = (entries: readonly SshHostEntry[]): unknown[] => entries.map(cleanEntry)
  const canonJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

  const isAlphaNum = (code: number): boolean => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
  const refAliasOk = (alias: string): boolean => {
    if (alias.length === 0 || !isAlphaNum(alias.charCodeAt(0))) return false
    for (let i = 1; i < alias.length; i += 1) {
      const c = alias.charCodeAt(i)
      if (!isAlphaNum(c) && c !== 46 && c !== 95 && c !== 45) return false
    }
    return true
  }
  const shellCodes = new Set([0x60, 0x24, 0x3b, 0x7c, 0x26, 0x3c, 0x3e, 0x28, 0x29, 0x27, 0x22, 0x5c])
  const refUnsafeShell = (value: string): boolean => {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i)
      if (code <= 0x20 || code === 0x7f || shellCodes.has(code)) return true
    }
    return false
  }
  const refExpandHomeStore = (p: string): string => {
    if (p === '~') return homedir()
    if (p.startsWith('~/')) return join(homedir(), p.slice(2))
    return p
  }
  const refNormalizeAgentPath = (raw: string | undefined, sock: string | undefined): string | undefined => {
    const t = raw?.trim()
    if (t === undefined || t === '') return undefined
    if (t === 'SSH_AUTH_SOCK' || t === '$SSH_AUTH_SOCK') return sock !== undefined && sock !== '' ? sock : undefined
    return refExpandHomeStore(t)
  }
  const refNormalizeProxyCommand = (raw: string | undefined): string | undefined => {
    const t = raw?.trim()
    if (t === undefined || t === '') return undefined
    return t.toLowerCase() === 'none' ? undefined : t
  }
  const refPortOk = (port: unknown): boolean => typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
  const refPemHeaderOk = (s: string): boolean => {
    if (!s.startsWith('-----BEGIN ')) return false
    const rest = s.slice(11)
    if (rest.startsWith('PRIVATE KEY-----')) return true
    const sp = rest.indexOf(' ')
    if (sp <= 0) return false
    for (let i = 0; i < sp; i += 1) {
      const c = rest.charCodeAt(i)
      if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90))) return false
    }
    return rest.slice(sp + 1).startsWith('PRIVATE KEY-----')
  }
  type PemNorm = { ok: true; key: string | undefined } | { ok: false }
  const refPrivateKeyNorm = (value: string | undefined): PemNorm => {
    const t = value?.trim()
    if (t === undefined || t === '') return { ok: true, key: undefined }
    if (Buffer.byteLength(t, 'utf8') > 48 * 1024 || !refPemHeaderOk(t)) return { ok: false }
    return { ok: true, key: t }
  }
  const EDGE_TEXTS = ['', '   ', ' ', '\t', '\n', '\r\n', '-1', '-c', '--', '-oProxyCommand=x', '0', '-0', '-5', '0x10', '2e3',
    'yes', 'YES', 'none', 'NONE', 'true', 'on', 'SSH_AUTH_SOCK', '$SSH_AUTH_SOCK', '~', '~/', '~\\keys', '~/keys/id', '~user/key',
    '$HOME/.ssh/id', '${HOME}/id', '$VAR', '"a\\b"', '\u{4e2d}\u{6587}', '\u{1f600}', 'x'.repeat(260)] as const
  const TEXT_PARTS = ['a', 'B', '0', '.', '-', '_', '/', '~', '$', '{', '}', ' ', '\\', '"', '\n', '\t', '\u{4e2d}', '\u{1f600}'] as const
  const edgeTextArb = (extra: readonly string[] = []): Arbitrary<string> => {
    const pool = [...EDGE_TEXTS, ...extra]
    return {
      generate: (rng, size) => {
        if (rng.nextFloat() < 0.5) return rng.pick(pool)
        const n = rng.int(0, 4 + Math.floor(size / 14))
        return Array.from({ length: n }, () => rng.pick(TEXT_PARTS)).join('')
      },
      *shrink(value) {
        if (value.length > 0) yield ''
        const half = Math.floor(value.length / 2)
        if (half > 0 && half < value.length) yield value.slice(0, half)
      },
    }
  }
  const refAuthInvalid = (auth: unknown): boolean => {
    if (typeof auth !== 'object' || auth === null) return true
    const a = auth as Record<string, unknown>
    if (a.kind !== 'key' && a.kind !== 'password' && a.kind !== 'agent') return true
    if (a.kind === 'key') {
      const hasPath = typeof a.keyPath === 'string' && a.keyPath.trim() !== ''
      const hasKey = typeof a.privateKey === 'string' && a.privateKey.trim() !== ''
      if (!hasPath && !hasKey) return true
      if (a.keyPath !== undefined && typeof a.keyPath !== 'string') return true
      if (a.privateKey !== undefined) {
        if (typeof a.privateKey !== 'string') return true
        if (!refPemHeaderOk(a.privateKey.trim()) || Buffer.byteLength(a.privateKey.trim(), 'utf8') > 48 * 1024) return true
      }
      if (a.passphrase !== undefined && typeof a.passphrase !== 'string') return true
    }
    if (a.kind === 'password' && a.password !== undefined && typeof a.password !== 'string') return true
    if (a.kind === 'agent' && a.agentPath !== undefined && typeof a.agentPath !== 'string') return true
    return false
  }
  const refSummary = (entry: SshHostEntry): SshHostSummary => {
    let keyReady = true
    if (entry.auth.kind === 'key') {
      const kp = entry.auth.keyPath
      keyReady = entry.auth.privateKey !== undefined || (kp !== undefined && kp !== '' && existsSync(refExpandHomeStore(kp)))
    } else if (entry.auth.kind === 'agent') {
      keyReady = false
    }
    return {
      alias: entry.alias, host: entry.host, port: entry.port, user: entry.user, auth: entry.auth.kind, keyReady,
      proxyJump: [...entry.proxyJump],
      ...(entry.proxyCommand !== undefined ? { proxyCommand: entry.proxyCommand } : {}),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.environment !== undefined ? { environment: entry.environment } : {}),
      tags: [...entry.tags],
      ...(entry.location !== undefined ? { location: entry.location } : {}),
      forwardAgent: entry.forwardAgent === true, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    }
  }
  const refPanelSummary = (entry: SshHostEntry) => ({
    ...refSummary(entry),
    ...(entry.auth.kind === 'key' && entry.auth.keyPath !== undefined && entry.auth.keyPath !== '' ? { keyPath: entry.auth.keyPath } : {}),
    ...(entry.auth.kind === 'key' && entry.auth.managedKeyId !== undefined ? { managedKeyId: entry.auth.managedKeyId } : {}),
  })
  const summaryShapeMatches = (got: unknown, exp: unknown): boolean => {
    if (typeof got !== 'object' || got === null) return false
    const rec = got as Record<string, unknown>
    if (!Object.keys(rec).every(k => rec[k] !== undefined)) return false
    const banned = ['password', 'passphrase', 'privateKey', 'keyPath', 'agentPath', 'managedKeyId']
    if (!banned.every(k => !Object.prototype.hasOwnProperty.call(rec, k))) return false
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(got)), got)) return false
    return isDeepStrictEqual(got, exp)
  }
  type ModelKey = {
    id: string; name: string; source: 'path' | 'inline'; path?: string; privateKey?: string
    passphrase?: string; note?: string; createdAt: number
  }
  const cleanKeySummaries = (list: readonly SshKeySummary[]): unknown[] =>
    list.map(k => JSON.parse(JSON.stringify({ ...k, updatedAt: 0 })))
  const refKeySummary = (key: ModelKey, hosts: readonly SshHostEntry[]): SshKeySummary => {
    const resolvedPath = key.path === undefined ? undefined : refExpandHomeStore(key.path)
    const usedBy = hosts.filter(h => h.auth.kind === 'key' && (h.auth.managedKeyId === key.id
      || (resolvedPath !== undefined && h.auth.keyPath !== undefined && h.auth.keyPath !== ''
        && refExpandHomeStore(h.auth.keyPath) === resolvedPath))).map(h => h.alias)
    const hasInline = key.source === 'inline' && key.privateKey !== undefined
    return {
      id: key.id, name: key.name, source: key.source,
      ...(key.path !== undefined ? { path: key.path } : {}),
      hasPrivateKey: hasInline,
      hasPassphrase: key.passphrase !== undefined && key.passphrase !== '',
      note: key.note,
      exists: key.source === 'inline' ? hasInline : resolvedPath !== undefined && existsSync(resolvedPath),
      usedBy, createdAt: key.createdAt, updatedAt: 0,
    }
  }
  const refTrimPrivateKey = (v: string | undefined): string | undefined =>
    v === undefined || v.trim() === '' ? undefined : v.trim()
  const refNextAuth = (prev: SshHostEntry['auth'], auth: NonNullable<HostPayload['auth']>): SshHostEntry['auth'] => {
    const keyPath = auth.kind === 'key' ? refExpandHomeStore((auth.keyPath ?? '').trim()) || undefined : undefined
    const privateKey = auth.kind === 'key' ? refTrimPrivateKey(auth.privateKey) : undefined
    const keyChanged = keyPath !== prev.keyPath || privateKey !== prev.privateKey
    return {
      kind: auth.kind, keyPath,
      passphrase: auth.kind === 'key'
        ? (auth.passphrase !== undefined ? auth.passphrase || undefined : (keyChanged ? undefined : prev.passphrase))
        : undefined,
      password: auth.kind === 'password' ? auth.password : undefined,
      privateKey,
      managedKeyId: auth.kind === 'key' ? auth.managedKeyId : undefined,
      agentPath: auth.kind === 'agent'
        ? (auth.agentPath !== undefined ? refNormalizeAgentPath(auth.agentPath, process.env.SSH_AUTH_SOCK) : prev.agentPath)
        : undefined,
    }
  }
  const refUpdateEntry = (prev: SshHostEntry, patch: Partial<HostPayload>): SshHostEntry => ({
    ...prev,
    host: patch.host !== undefined ? patch.host.trim() : prev.host,
    port: patch.port !== undefined ? patch.port : prev.port,
    user: patch.user !== undefined ? patch.user.trim() : prev.user,
    auth: patch.auth !== undefined ? refNextAuth(prev.auth, patch.auth) : prev.auth,
    proxyJump: patch.proxyJump !== undefined ? [...patch.proxyJump] : [...prev.proxyJump],
    proxyCommand: patch.proxyCommand !== undefined ? refNormalizeProxyCommand(patch.proxyCommand) : prev.proxyCommand,
    description: patch.description !== undefined ? patch.description.trim() || undefined : prev.description,
    environment: patch.environment !== undefined ? patch.environment.trim() || undefined : prev.environment,
    tags: patch.tags !== undefined ? patch.tags.map(t => t.trim()).filter(t => t !== '') : [...prev.tags],
    location: patch.location !== undefined ? patch.location.trim() || undefined : prev.location,
    forwardAgent: patch.forwardAgent !== undefined ? (patch.forwardAgent === true ? true : undefined) : prev.forwardAgent,
    updatedAt: prev.updatedAt,
  })
  const refUpdateInvalid = (entry: SshHostEntry, patch: Partial<HostPayload>): boolean => {
    if (patch.host !== undefined && (typeof patch.host !== 'string' || patch.host.trim() === '')) return true
    if (typeof patch.host === 'string' && patch.host.trim().startsWith('-')) return true
    if (patch.user !== undefined && (typeof patch.user !== 'string' || patch.user.trim() === '')) return true
    if (patch.port !== undefined && !refPortOk(patch.port)) return true
    if (patch.proxyJump !== undefined && (!Array.isArray(patch.proxyJump) || patch.proxyJump.some(x => typeof x !== 'string' || x === ''))) return true
    if (patch.proxyCommand !== undefined && typeof patch.proxyCommand !== 'string') return true
    if (patch.forwardAgent !== undefined && typeof patch.forwardAgent !== 'boolean') return true
    const merged = patch.proxyCommand !== undefined ? refNormalizeProxyCommand(patch.proxyCommand) : entry.proxyCommand
    if (merged !== undefined && (patch.proxyJump ?? entry.proxyJump).length > 0) return true
    if (patch.tags !== undefined && (!Array.isArray(patch.tags) || patch.tags.some(x => typeof x !== 'string'))) return true
    if (patch.description !== undefined && typeof patch.description !== 'string') return true
    if (patch.environment !== undefined && typeof patch.environment !== 'string') return true
    if (patch.location !== undefined && typeof patch.location !== 'string') return true
    if (patch.auth !== undefined && refAuthInvalid(patch.auth)) return true
    return false
  }
  const refPayloadInvalid = (payload: HostPayload): boolean => {
    const alias = payload.alias?.trim()
    if (alias === undefined || alias === '' || !refAliasOk(alias)) return true
    if (typeof payload.host !== 'string' || payload.host.trim() === '') return true
    if (typeof payload.user !== 'string' || payload.user.trim() === '') return true
    if (refUnsafeShell(payload.host.trim()) || payload.host.trim().startsWith('-') || refUnsafeShell(payload.user.trim())) return true
    if (payload.auth !== undefined && refAuthInvalid(payload.auth)) return true
    if (payload.port !== undefined && !refPortOk(payload.port)) return true
    if (payload.proxyJump !== undefined && (!Array.isArray(payload.proxyJump) || payload.proxyJump.some(x => typeof x !== 'string' || x === ''))) return true
    if (payload.proxyCommand !== undefined && typeof payload.proxyCommand !== 'string') return true
    const pc = typeof payload.proxyCommand === 'string' ? refNormalizeProxyCommand(payload.proxyCommand) : undefined
    const pj = Array.isArray(payload.proxyJump) ? payload.proxyJump : []
    if (pc !== undefined && pj.length > 0) return true
    if (payload.tags !== undefined && (!Array.isArray(payload.tags) || payload.tags.some(x => typeof x !== 'string'))) return true
    if (payload.forwardAgent !== undefined && typeof payload.forwardAgent !== 'boolean') return true
    return payload.auth === undefined
  }
  const refCreateEntry = (payload: HostPayload, now: number): SshHostEntry => {
    const auth = payload.auth!
    return {
      alias: payload.alias!.trim(), host: payload.host.trim(), port: payload.port ?? 22, user: payload.user.trim(),
      auth: {
        kind: auth.kind,
        keyPath: auth.kind === 'key' ? refExpandHomeStore((auth.keyPath ?? '').trim()) || undefined : undefined,
        passphrase: auth.kind === 'key' ? auth.passphrase || undefined : undefined,
        password: auth.kind === 'password' ? auth.password : undefined,
        privateKey: auth.kind === 'key' ? refTrimPrivateKey(auth.privateKey) : undefined,
        managedKeyId: auth.kind === 'key' ? auth.managedKeyId : undefined,
        agentPath: auth.kind === 'agent' ? refNormalizeAgentPath(auth.agentPath, process.env.SSH_AUTH_SOCK) : undefined,
      },
      proxyJump: [...(payload.proxyJump ?? [])], proxyCommand: refNormalizeProxyCommand(payload.proxyCommand),
      description: payload.description?.trim() || undefined, environment: payload.environment?.trim() || undefined,
      tags: [...(payload.tags ?? [])].map(t => t.trim()).filter(t => t !== ''),
      location: payload.location?.trim() || undefined, forwardAgent: payload.forwardAgent === true ? true : undefined,
      createdAt: now, updatedAt: now,
    }
  }
  const isKeyCode = (c: number): boolean => isAlphaNum(c) || c === 95 || c === 45
  const refLineRecord = (raw: string): { key: string; value: string } | undefined => {
    const t = raw.trim()
    let i = 0
    while (i < t.length && isKeyCode(t.charCodeAt(i))) i += 1
    if (i === 0 || i >= t.length) return undefined
    let j = i
    while (j < t.length && t[j]!.trim() === '') j += 1
    if (j === i || j >= t.length) return undefined
    const rest = t.slice(j)
    for (let k = 0; k < rest.length; k += 1) {
      const c = rest.charCodeAt(k)
      if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return undefined
    }
    return { key: t.slice(0, i).toLowerCase(), value: rest.trim() }
  }
  const splitConfigLines = (text: string): string[] =>
    text.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const refSegMatch = (pattern: string, name: string): boolean => {
    let p = 0, n = 0, star = -1, mark = 0
    while (n < name.length) {
      if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) { p += 1; n += 1 }
      else if (p < pattern.length && pattern[p] === '*') { star = p; mark = n; p += 1 }
      else if (star >= 0) { p = star + 1; mark += 1; n = mark }
      else return false
    }
    while (p < pattern.length && pattern[p] === '*') p += 1
    return p === pattern.length
  }
  const refGlobFiles = (prefix: string, segs: readonly string[]): string[] => {
    const [head, ...rest] = segs
    if (head === undefined) return [prefix]
    if (!head.includes('*') && !head.includes('?')) return refGlobFiles(join(prefix, head), rest)
    let names: string[] = []
    try { names = readdirSync(prefix) } catch { return [] }
    return names.filter(name => refSegMatch(head, name)).slice().sort().flatMap(name => refGlobFiles(join(prefix, name), rest))
  }
  const refResolveIncludeFiles = (spec: string, baseDir: string): string[] => {
    const expanded = spec === '~' ? homedir() : spec.startsWith('~/') ? join(homedir(), spec.slice(2)) : spec
    const full = isAbsolute(expanded) ? expanded : join(baseDir, expanded)
    let candidates: string[]
    if (!full.includes('*') && !full.includes('?')) {
      candidates = existsSync(full) ? [full] : []
    } else {
      const root = /^([A-Za-z]:[\\/]|[\\/])/.exec(full)?.[1] ?? ''
      const segs = full.slice(root.length).split(/[\\/]+/).filter(part => part !== '')
      candidates = refGlobFiles(root === '' ? '.' : root, segs)
    }
    return candidates.filter(path => {
      try { return statSync(path).isFile() } catch { return false }
    })
  }
  const refReadLines = (file: string, baseDir: string, visited: Set<string>, depth: number): string[] => {
    if (depth > 16) return []
    let key: string
    try { key = realpathSync(file) } catch { return [] }
    if (visited.has(key)) return []
    visited.add(key)
    let text: string
    try { text = readFileSync(key, 'utf8') } catch { return [] }
    const out: string[] = []
    for (const raw of splitConfigLines(text)) {
      const rec = refLineRecord(raw)
      if (rec === undefined || rec.key !== 'include') {
        out.push(raw)
        continue
      }
      for (const spec of rec.value.split(/\s+/).filter(part => part !== '')) {
        for (const inc of refResolveIncludeFiles(spec, baseDir)) {
          out.push(...refReadLines(inc, baseDir, visited, depth + 1))
        }
      }
    }
    return out
  }
  const refBlocksFromLines = (lines: readonly string[]): { blocks: SshBlock[]; skipped: Array<{ name: string; reason: 'match' }> } => {
    const blocks: SshBlock[] = []
    const skipped: Array<{ name: string; reason: 'match' }> = []
    let current: SshBlock | undefined
    for (const raw of lines) {
      const rec = refLineRecord(raw)
      if (rec === undefined) continue
      if (rec.key === 'host') {
        current = { pattern: rec.value, props: {} }
        blocks.push(current)
        continue
      }
      if (rec.key === 'match') {
        skipped.push({ name: 'Match ' + rec.value, reason: 'match' })
        current = undefined
        continue
      }
      if (current !== undefined) current.props[rec.key] = rec.value
    }
    return { blocks, skipped }
  }
  const refReadSshConfig = (configPath: string) => refBlocksFromLines(refReadLines(configPath, dirname(configPath), new Set<string>(), 0))
  const firstToken = (s: string): string => {
    let i = 0
    while (i < s.length && s[i]!.trim() !== '') i += 1
    return s.slice(0, i)
  }
  const refParseInt10 = (raw: string): number => {
    const s = raw.trimStart()
    let i = 0
    let sign = 1
    if (s[i] === '+' || s[i] === '-') { if (s[i] === '-') sign = -1; i += 1 }
    const start = i
    while (i < s.length) { const c = s.charCodeAt(i); if (c < 48 || c > 57) break; i += 1 }
    if (i === start) return Number.NaN
    return sign * Number(s.slice(start, i))
  }
  const refForwardBool = (raw: string | undefined): boolean => {
    const v = raw?.trim().toLowerCase()
    return v === 'yes' || v === 'true' || v === 'on'
  }
  const refImportModel = (text: string, initialAliases: readonly string[]) => {
    const { blocks, skipped: matchSkipped } = refBlocksFromLines(splitConfigLines(text))
    const skippedBlocks: Array<{ name: string; reason: string }> = [...matchSkipped]
    const skippedNames = new Set(matchSkipped.map(s => s.name))
    const skip = (name: string, reason: string) => {
      if (name === '' || skippedNames.has(name)) return
      skippedNames.add(name)
      skippedBlocks.push({ name, reason })
    }
    const existing = new Set(initialAliases)
    const addedHosts: SshHostEntry[] = []
    for (const block of blocks) {
      const pattern = firstToken(block.pattern)
      if (pattern.includes('*') || pattern.includes('?')) { skip(pattern, 'wildcard'); continue }
      if (existing.has(pattern)) { skip(pattern, 'existing'); continue }
      const p = block.props
      const hostName = p.hostname !== undefined && p.hostname !== '' ? p.hostname : pattern
      const idAgent = p.identityagent
      const isAgent = idAgent !== undefined && idAgent.toLowerCase() !== 'none'
      const kind = p.identityfile !== undefined ? 'key' : isAgent ? 'agent' : 'password'
      const payload: HostPayload = {
        alias: pattern, host: hostName, port: p.port !== undefined ? refParseInt10(p.port) : 22,
        user: p.user ?? process.env.USER ?? 'root',
        auth: { kind, keyPath: p.identityfile, password: p.password, agentPath: isAgent ? refNormalizeAgentPath(idAgent, process.env.SSH_AUTH_SOCK) : undefined },
        proxyJump: p.proxyjump !== undefined ? p.proxyjump.split(',').map(h => h.trim()).filter(h => h !== '') : [],
        proxyCommand: p.proxycommand, description: p.description, environment: p.environment,
        tags: (p.tags ?? '').split(',').map(t => t.trim()).filter(t => t !== ''),
        location: p.location, forwardAgent: refForwardBool(p.forwardagent),
      }
      if (refPayloadInvalid(payload)) { skip(pattern, 'invalid'); continue }
      existing.add(pattern)
      addedHosts.push(refCreateEntry(payload, 0))
    }
    return { result: { parsed: blocks.length, added: addedHosts.length, skipped: skippedBlocks.length, skippedBlocks }, addedHosts }
  }

  it('operator resolves store path, default HostStore path and ssh config path from DSH_HOME', () => {
    // SUT: storePath, resolveDshHome, HostStore(path), sshConfigPath
    // Given a reference DSH_HOME path model and boundary-weighted DSH_HOME values
    const refHomeDir = (envVal: string | undefined): string => {
      const home = homedir()
      const isPosix = home.startsWith('/')
      const j = isPosix ? posix.join : join
      if (envVal !== undefined && envVal.trim() !== '') {
        const t = envVal.trim()
        const expanded = t === '~' ? home : (t.startsWith('~/') || t.startsWith('~\\') ? j(home, t.slice(2)) : t)
        return (isPosix ? posix.isAbsolute(expanded) : isAbsolute(expanded)) ? expanded : j(process.cwd(), expanded)
      }
      return j(home, '.dsh')
    }
    type PathPlan = { storePath: string; defaultStorePath: string; explicitStorePath: string; sshConfigPath: string; homeDir: string }
    const refPlan = (envVal: string | undefined, explicitPath: string): PathPlan => {
      const homeDir = refHomeDir(envVal)
      const storeFile = join(homeDir, 'dsh-ssh.json')
      return {
        storePath: storeFile, defaultStorePath: resolve(storeFile), explicitStorePath: resolve(explicitPath),
        sshConfigPath: join(homedir(), '.ssh', 'config'), homeDir,
      }
    }
    const planMatches = (got: PathPlan, exp: PathPlan): boolean => isDeepStrictEqual(got, exp)
    const envEdges: Array<string | undefined> = [
      undefined, '', '   ', '\t\n', '~', '~/dsh-data', '~/\u{4e2d}\u{6587} data/', '~\\win-home',
      '-leading-dir', '0x10', '2e3', 'rel/dsh', '  ./padded rel  ', 'x'.repeat(180),
    ]
    const gen = arb.map(arb.record({ a: arb.integer(0, 9999), b: arb.integer(0, 9999) }), ({ a, b }) => {
      let envVal: string | undefined
      if (a % 3 === 0) envVal = envEdges[a % envEdges.length]
      else if (a % 3 === 1) envVal = '/tmp/dsh-\u{4e2d}\u{6587} ' + (a % 37) + '/'.repeat(1 + (a % 3))
      else envVal = ['rel-store', './x/../y', '   ~/trimmed me   ', '-c-dir', '0x10'][b % 5] + '/' + (b % 7)
      const explicitPath = b % 2 === 0 ? './explicit/' + (b % 11) + '.json' : join(tmpdir(), 'explicit-' + (b % 5) + '.json')
      return { envVal, explicitPath }
    })
    // When storePath, resolveDshHome, HostStore default/override paths and sshConfigPath are evaluated
    const report = forAll(gen, ({ envVal, explicitPath }) => {
      const prev = process.env.DSH_HOME
      let got: PathPlan
      try {
        if (envVal === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = envVal
        const cfg = join(tmpdir(), 'unused-pbt-ssh-config')
        got = {
          storePath: storePath(),
          defaultStorePath: new HostStore(undefined, cfg, refusingVault).path,
          explicitStorePath: new HostStore(explicitPath, cfg, refusingVault).path,
          sshConfigPath: sshConfigPath(),
          homeDir: resolveDshHome(),
        }
      } finally {
        if (prev === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = prev
      }
      const exp = refPlan(envVal, explicitPath)
      expect(got.storePath).toBe(exp.storePath)
      expect(got.defaultStorePath).toBe(exp.defaultStorePath)
      expect(got.explicitStorePath).toBe(exp.explicitStorePath)
      expect(planMatches(got, exp)).toBe(true)
    }, { seed: 0x500e2, runs: 200 })
    // Then all 200 cases match reference paths and un-wired fallback or config-relocation mutants fail
    expect(report.passed).toBe(200)
    const exp = refPlan(join(tmpdir(), 'custom-dsh-\u{4e2d}'), './explicit.json')
    const mutant1 = refPlan(undefined, './explicit.json')
    const mutant2: PathPlan = { ...exp, sshConfigPath: exp.storePath }
    expect(planMatches(mutant1, exp)).toBe(false)
    expect(planMatches(mutant2, exp)).toBe(false)
  })

  it('operator expands tilde and agent socket tokens without expanding generic dollar variables', () => {
    // SUT: expandHome, normalizeAgentPath
    // Given reference expandHome and normalizeAgentPath models over env and path edges
    type AgentPair = { homeExpanded: string; agentPath: string | undefined }
    const pairMatches = (got: AgentPair, exp: AgentPair): boolean => isDeepStrictEqual(got, exp)
    const sockPool: Array<string | undefined> = [undefined, '', '   ', '/tmp/ssh-agent.sock', ' /tmp/padded sock ', '\u{4e2d}.sock', '/tmp/\u{1f600}.sock']
    const pathArb = edgeTextArb(['~', '~/', '~/a/../b', '~user', '$HOME', '$HOME/x', '${HOME}/x', '\\t~\\t'])
    const agentArb = arb.map(arb.record({ text: edgeTextArb(['SSH_AUTH_SOCK', '$SSH_AUTH_SOCK', '  $SSH_AUTH_SOCK\n', 'pageant', '$OTHER']), u: arb.integer(0, 4) }),
      ({ text, u }) => (u === 0 ? undefined : text))
    const gen = arb.map(arb.record({ p: pathArb, a: agentArb, s: arb.integer(0, sockPool.length - 1) }),
      ({ p, a, s }) => ({ pathInput: p, agentInput: a, sockEnv: sockPool[s] }))
    // When expandHome and normalizeAgentPath run under each SSH_AUTH_SOCK environment
    const report = forAll(gen, ({ pathInput, agentInput, sockEnv }) => {
      const prev = process.env.SSH_AUTH_SOCK
      let got: AgentPair
      try {
        if (sockEnv === undefined) delete process.env.SSH_AUTH_SOCK
        else process.env.SSH_AUTH_SOCK = sockEnv
        got = { homeExpanded: expandHome(pathInput), agentPath: normalizeAgentPath(agentInput) }
      } finally {
        if (prev === undefined) delete process.env.SSH_AUTH_SOCK
        else process.env.SSH_AUTH_SOCK = prev
      }
      const exp: AgentPair = { homeExpanded: refExpandHomeStore(pathInput), agentPath: refNormalizeAgentPath(agentInput, sockEnv) }
      expect(got.homeExpanded).toBe(exp.homeExpanded)
      expect(got.agentPath).toBe(exp.agentPath)
      expect(pairMatches(got, exp)).toBe(true)
    }, { seed: 0x500e3, runs: 200 })
    // Then 200 runs match and dollar-expansion or whitespace-sock-trimming mutants are rejected
    expect(report.passed).toBe(200)
    const exp: AgentPair = { homeExpanded: refExpandHomeStore('$HOME/.ssh/id'), agentPath: refNormalizeAgentPath('$SSH_AUTH_SOCK', '   ') }
    const mutant1: AgentPair = { homeExpanded: join(homedir(), '.ssh/id'), agentPath: exp.agentPath }
    const mutant2: AgentPair = { homeExpanded: exp.homeExpanded, agentPath: undefined }
    expect(pairMatches(mutant1, exp)).toBe(false)
    expect(pairMatches(mutant2, exp)).toBe(false)
  })

  it('operator omits absent summary fields and round-trips summary JSON losslessly without secrets', () => {
    // SUT: HostStore.summarize
    // Given a real HostStore and host entries spanning auth kinds and optional field presence
    const dir = makeDir('dsh-ssh-k18-')
    const existingKey = join(dir, 'present-id_ed25519')
    writeFileSync(existingKey, 'fixture-key-file')
    const missingKey = join(dir, 'absent-id_ed25519')
    const store = new HostStore(join(dir, 'hosts.json'), join(dir, 'ssh-config'), createTestSecretVault())
    const optText = edgeTextArb(['web', 'prod', '0x10', '-1'])
    const optField = arb.map(arb.record({ t: optText, mode: arb.integer(0, 3) }), ({ t, mode }) => (mode === 0 || mode === 1 ? undefined : t))
    const gen = arb.map(arb.record({
      alias: arb.string('abcxyz0123456789._-', 1, 12),
      host: edgeTextArb(['example.internal']), port: arb.integer(1, 65535), kindIdx: arb.integer(0, 2),
      keyPathIdx: arb.integer(0, 5), hasPem: arb.boolean(), forwardMode: arb.integer(0, 2),
      description: optField, environment: optField, location: optField, proxyCommand: optField,
      tags: arb.array(arb.string('abcXYZ _-\u4e2d', 0, 6), 0, 4), jumps: arb.array(arb.string('abc012.-_', 1, 8), 0, 3),
    }), raw => {
      const kinds = ['key', 'password', 'agent'] as const
      const kind = kinds[raw.kindIdx]!
      const kpPool = [undefined, existingKey, missingKey, '', '   ', '~/.ssh/nonexistent-pbt-key']
      const entry: SshHostEntry = {
        alias: raw.alias, host: raw.host, port: raw.port, user: 'deploy',
        auth: {
          kind,
          keyPath: kind === 'key' ? kpPool[raw.keyPathIdx] : undefined,
          privateKey: kind === 'key' && raw.hasPem ? '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA' : undefined,
          passphrase: kind === 'key' ? 'pass-secret' : undefined, password: kind === 'password' ? 'pw-secret' : undefined,
          agentPath: kind === 'agent' ? '\\.\\pipe\\openssh-agent' : undefined, managedKeyId: kind === 'key' && raw.hasPem ? 'mk-1' : undefined,
        },
        proxyJump: raw.jumps, proxyCommand: raw.proxyCommand, description: raw.description, environment: raw.environment,
        tags: raw.tags, location: raw.location, forwardAgent: raw.forwardMode === 0 ? undefined : raw.forwardMode === 1,
        createdAt: 1700000000000, updatedAt: 1700000001234,
      }
      return entry
    })
    // When summarize projects each entry
    const report = forAll(gen, (entry) => {
      const got = store.summarize(entry)
      const exp = refSummary(entry)
      expect(summaryShapeMatches(got, exp)).toBe(true)
      expect(JSON.parse(JSON.stringify(got))).toStrictEqual(got)
      expect(Object.prototype.hasOwnProperty.call(got, 'description')).toBe(entry.description !== undefined)
      expect(Object.prototype.hasOwnProperty.call(got, 'environment')).toBe(entry.environment !== undefined)
      expect(Object.prototype.hasOwnProperty.call(got, 'location')).toBe(entry.location !== undefined)
      expect(Object.prototype.hasOwnProperty.call(got, 'proxyCommand')).toBe(entry.proxyCommand !== undefined)
      expect(Object.prototype.hasOwnProperty.call(got, 'password')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(got, 'keyPath')).toBe(false)
      expect(got.forwardAgent).toBe(entry.forwardAgent === true)
      expect(got.tags).toEqual(entry.tags)
      expect(got.tags === entry.tags).toBe(false)
    }, { seed: 0x451e002, runs: 200 })
    // Then undefined-own-key and leaked-key-path mutants fail the oracle and round-trip check
    expect(report.passed).toBe(200)
    const sample: SshHostEntry = {
      alias: 'web-01', host: 'example.com', port: 22, user: 'root', auth: { kind: 'password', password: 'pw' },
      proxyJump: [], description: 'web', tags: [], forwardAgent: false, createdAt: 1, updatedAt: 2,
    }
    const exp = refSummary(sample)
    const mutant1 = { ...exp, environment: undefined }
    const mutant2 = { ...exp, keyPath: '/tmp/leaked-key-path' }
    expect(summaryShapeMatches(mutant1, exp)).toBe(false)
    expect(isDeepStrictEqual(JSON.parse(JSON.stringify(mutant1)), mutant1)).toBe(false)
    expect(summaryShapeMatches(mutant2, exp)).toBe(false)
  })

  it('operator preserves unpatched fields and rolls back failed PATCH without touching cache or disk', () => {
    // SUT: HostStore.create, HostStore.update, HostStore.list
    // Given a real HostStore on temp disk with shared in-memory vault and four seed hosts
    const RUNS = 70
    const dir = makeDir('dsh-ssh-k20-patch-')
    const file = join(dir, 'hosts.json')
    const cfg = join(dir, 'ssh-config')
    const keyStore = memorySecretKeyStore()
    const makeVault = () => createTestSecretVault(keyStore)
    const store = new HostStore(file, cfg, makeVault())
    const seeds: HostPayload[] = [
      { alias: 'alpha', host: '10.0.0.1', user: 'root', auth: { kind: 'password', password: 'pw-alpha-secret' }, proxyCommand: 'nc %h %p', forwardAgent: true },
      { alias: 'beta', host: '10.0.0.2', user: 'ops', auth: { kind: 'key', keyPath: '~/keys/id_a', passphrase: 'key-pass-a' }, proxyJump: ['jump-a'], description: 'beta' },
      { alias: 'gamma', host: '10.0.0.3', user: 'dev', auth: { kind: 'agent', agentPath: 'pageant' }, tags: ['t'] },
      { alias: 'delta', host: '10.0.0.4', user: 'adm', auth: { kind: 'key', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA', passphrase: 'pem-pass' } },
    ]
    let model: SshHostEntry[] = seeds.map(p => refCreateEntry(p, store.create(p).createdAt))
    const randPatch = (rng: Prng, prev: SshHostEntry): Partial<HostPayload> => {
      const pickOpt = <T>(pool: readonly T[], prob = 0.4): T | undefined => (rng.bool(prob) ? rng.pick(pool) : undefined)
      const authPool: Array<HostPayload['auth']> = [undefined,
        { kind: 'password', password: 'new-pw' }, { kind: 'password' }, { kind: 'password', password: '' },
        { kind: 'key', keyPath: '~/keys/id_a' }, { kind: 'key', keyPath: '~/keys/id_b', passphrase: '' },
        { kind: 'key', keyPath: prev.auth.keyPath, passphrase: 'new-pass' },
        { kind: 'key', privateKey: '-----BEGIN RSA PRIVATE KEY-----\nBBBB', passphrase: 'pp' },
        { kind: 'agent' }, { kind: 'agent', agentPath: '  /tmp/agent.sock  ' }, { kind: 'agent', agentPath: '   ' }]
      const jump = pickOpt<readonly string[]>([[], ['jump-1'], ['j1', 'j2'], ['']])
      const tags = pickOpt<readonly string[]>([[' a ', '', 'b'], ['  ', ''], [], ['\u{4e2d}\u{6587}']])
      return {
        host: pickOpt(['10.9.8.7', ' host.example ', '', '   ', '-1', '--']),
        user: pickOpt(['root', ' deploy ', '', '0x10', '2e3']),
        port: pickOpt([22, 2222, 0, -5, 22.5, 65536, Number.MAX_SAFE_INTEGER, '0x10' as unknown as number]),
        proxyJump: jump === undefined ? undefined : [...jump],
        tags: tags === undefined ? undefined : [...tags],
        proxyCommand: pickOpt(['nc %h %p', 'none', 'NONE', '  ', '']),
        auth: rng.bool(0.45) ? rng.pick(authPool) : undefined,
      }
    }
    const fullPatch = (rng: Prng, prev: SshHostEntry): Partial<HostPayload> => {
      const base = randPatch(rng, prev)
      return {
        ...base,
        description: rng.bool(0.4) ? rng.pick([' prod ', '', '   ', '\u{4e2d}\u{6587}', undefined] as Array<string | undefined>) : base.description,
        environment: rng.bool(0.3) ? rng.pick(['env-1', '', '  ', undefined] as Array<string | undefined>) : undefined,
        location: rng.bool(0.3) ? rng.pick(['dc-2', '', undefined] as Array<string | undefined>) : undefined,
        forwardAgent: rng.bool(0.4) ? rng.pick([true, false] as const) : undefined,
      }
    }
    const matchStep = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    // When random partial patches (omitting fields or supplying auth blocks) are applied to existing hosts
    const rng = createPrng(0x2f4aa001)
    let lastExp = { step: -1, threw: false, list: cleanEntries(model), reload: cleanEntries(model), failedBytesSame: true, tsOk: true }
    for (let i = 0; i < RUNS; i += 1) {
      const target = model[rng.int(0, model.length - 1)]!
      const patch = fullPatch(rng, target)
      const beforeBytes = readFileSync(file, 'utf8')
      const beforeTs = new Map(store.list().map(h => [h.alias, h.updatedAt]))
      const res = capture(() => store.update(target.alias, patch))
      const afterList = store.list()
      const reloadList = new HostStore(file, cfg, makeVault()).list()
      const afterBytes = readFileSync(file, 'utf8')
      const ok = !refUpdateInvalid(target, patch)
      const nextModel = ok ? model.map(m => (m.alias === target.alias ? refUpdateEntry(m, patch) : m)) : model
      const tsOk = afterList.every(h => (ok && h.alias === target.alias ? h.updatedAt >= beforeTs.get(h.alias)! : h.updatedAt === beforeTs.get(h.alias)!))
      const got = { step: i, threw: !res.ok, list: cleanEntries(afterList), reload: cleanEntries(reloadList), failedBytesSame: ok || beforeBytes === afterBytes, tsOk }
      const exp = { step: i, threw: !ok, list: cleanEntries(nextModel), reload: cleanEntries(nextModel), failedBytesSame: true, tsOk: true }
      expect(got).toEqual(exp)
      expect(matchStep(got, exp)).toBe(true)
      expect(afterBytes === beforeBytes || ok).toBe(true)
      model = nextModel
      lastExp = exp
    }
    // Then negative mutants for non-atomic bytes and corrupted reload state fail
    expect(store.list()).toHaveLength(4)
    expect(lastExp.list).toHaveLength(4)
    const mutant1 = { ...lastExp, failedBytesSame: false }
    const mutant2 = { ...lastExp, reload: lastExp.reload.map((h, idx) => (idx === 0 ? { ...(h as Record<string, unknown>), port: 0 } : h)) }
    expect(matchStep(mutant1, lastExp)).toBe(false)
    expect(matchStep(mutant2, lastExp)).toBe(false)
  })

  it('operator invalidates cached store reads after external atomic rewrites and interleaved writes', () => {
    // SUT: HostStore.list, listSummaries, update, create, hasStoredHosts (cache vs disk)
    // Given a cached HostStore over three password hosts and an independent model
    const RUNS = 60
    const dir = makeDir('dsh-ssh-k20-cache-')
    const file = join(dir, 'hosts.json')
    const cfg = join(dir, 'ssh-config')
    const keyStore = memorySecretKeyStore()
    const makeVault = () => createTestSecretVault(keyStore)
    let store = new HostStore(file, cfg, makeVault())
    const seed = (i: number, port: number): HostPayload => ({
      alias: 'h' + i, host: '10.0.0.' + i, user: 'root', auth: { kind: 'password', password: 'pw-' + i }, port, tags: ['seed'],
    })
    let model: SshHostEntry[] = [0, 1, 2].map(i => refCreateEntry(seed(i, 2200 + i), store.create(seed(i, 2200 + i)).createdAt))
    store.list()
    const cleanS = (list: SshHostSummary[]) => list.map(s => ({ ...s, updatedAt: 0 }))
    const cacheMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    // When external fs rewrites, valid updates, invalid updates, creates and reloads interleave for 60 steps
    const rng = createPrng(0x2f4aa002)
    let lastExp = { step: -1, list: cleanEntries(model), summaries: model.map(refSummary).map(s => ({ ...s, updatedAt: 0 })), hasStored: true }
    for (let i = 0; i < RUNS; i += 1) {
      const op = rng.int(0, 4)
      if (op === 0) {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { hosts: Array<Record<string, unknown>> }
        const idx = rng.int(0, model.length - 1)
        const nextPort = 30000 + rng.int(1, 9999)
        raw.hosts[idx]!['port'] = nextPort
        raw.hosts[idx]!['description'] = 'ext-desc-' + i
        const extTmp = join(dir, 'external-' + i + '.json')
        writeFileSync(extTmp, JSON.stringify(raw, null, 2) + '\n  ')
        renameSync(extTmp, file)
        model = model.map((m, j) => (j === idx ? { ...m, port: nextPort, description: 'ext-desc-' + i } : m))
      } else if (op === 1) {
        const target = model[rng.int(0, model.length - 1)]!
        const nextPort = 31000 + rng.int(1, 9999)
        store.update(target.alias, { port: nextPort, description: 'upd-' + i })
        model = model.map(m => (m.alias === target.alias ? { ...m, port: nextPort, description: 'upd-' + i } : m))
      } else if (op === 2) {
        const target = model[rng.int(0, model.length - 1)]!
        const beforeBytes = readFileSync(file, 'utf8')
        expect(capture(() => store.update(target.alias, { host: '-bad' + i, port: 0 })).ok).toBe(false)
        expect(readFileSync(file, 'utf8')).toBe(beforeBytes)
      } else if (op === 3 && model.length < 5) {
        const payload = seed(10 + i, 40000 + (i % 100))
        const created = store.create(payload)
        model = [...model, refCreateEntry(payload, created.createdAt)]
      } else if (op === 3 && model.length >= 5) {
        const victim = model[0]!.alias
        store.delete(victim)
        model = model.slice(1)
      } else {
        store = new HostStore(file, cfg, makeVault())
      }
      const got = { step: i, list: cleanEntries(store.list()), summaries: cleanS(store.listSummaries()), hasStored: store.hasStoredHosts() }
      const exp = { step: i, list: cleanEntries(model), summaries: cleanS(model.map(refSummary)), hasStored: true }
      expect(got).toEqual(exp)
      expect(cacheMatches(got, exp)).toBe(true)
      expect(cleanEntries(new HostStore(file, cfg, makeVault()).list())).toEqual(exp.list)
      lastExp = exp
    }
    // Then stale-cache host values and dropped hosts in returned lists fail the oracle
    const fixedMtime = new Date(1700000000000)
    utimesSync(file, fixedMtime, fixedMtime)
    store.list()
    const s0 = statSync(file)
    const rawAfter = JSON.parse(readFileSync(file, 'utf8')) as { hosts: Array<Record<string, unknown>> }
    rawAfter.hosts[0]!['port'] = 45678
    let padded = JSON.stringify(rawAfter, null, 2)
    while (Buffer.byteLength(padded, 'utf8') < s0.size) padded += ' '
    expect(Buffer.byteLength(padded, 'utf8')).toBe(s0.size)
    const extPath = join(dir, 'collision-ext.json')
    writeFileSync(extPath, padded, 'utf8')
    renameSync(extPath, file)
    utimesSync(file, fixedMtime, fixedMtime)
    const collisionGot = { step: -2, list: cleanEntries(store.list()), summaries: cleanS(store.listSummaries()), hasStored: store.hasStoredHosts() }
    model = model.map((m, idx) => (idx === 0 ? { ...m, port: 45678 } : m))
    const collisionExp = { step: -2, list: cleanEntries(model), summaries: cleanS(model.map(refSummary)), hasStored: true }
    expect(store.find(model[0]!.alias)?.port).toBe(45678)
    expect(cacheMatches(collisionGot, collisionExp)).toBe(true)
    expect(model.length).toBeGreaterThanOrEqual(2)
    const staleHost = { ...(lastExp.list[0] as Record<string, unknown>), host: 'stale-cache-host.invalid' }
    const mutant1 = { ...lastExp, list: [staleHost, ...lastExp.list.slice(1)] }
    const mutant2 = { ...lastExp, list: lastExp.list.slice(1) }
    expect(cacheMatches(mutant1, lastExp)).toBe(false)
    expect(cacheMatches(mutant2, lastExp)).toBe(false)
  })

  it('operator filters host lists and summaries by alias, description, host and tags only', () => {
    // SUT: HostStore.list(query), listSummaries(query), listPanelSummaries(query), findSummary
    // Given eight hosts whose user, environment and location values are non-searchable sentinels
    const dir = makeDir('dsh-ssh-query-')
    const store = new HostStore(join(dir, 'hosts.json'), join(dir, 'ssh-config'), createTestSecretVault())
    const payloads: HostPayload[] = [
      { alias: 'beta-web', host: '10.0.1.1', user: 'useronly1', description: 'Web Frontend', tags: ['nginx'], environment: 'envonlyA', auth: { kind: 'password', password: 'secret-pw' } },
      { alias: 'web-01', host: '10.0.1.2', user: 'useronly2', description: 'edge proxy', tags: ['WEB-edge'], location: 'loconlyB', auth: { kind: 'password', password: 'secret-pw' } },
      { alias: 'db-01', host: '10.0.2.1', user: 'useronly3', description: 'postgres \u{4e2d}\u{6587}', tags: ['db'], auth: { kind: 'key', keyPath: '~/k' } },
      { alias: 'cache-0x10', host: '0x10-host.internal', user: 'root', tags: ['0x10', '-c'], environment: '2e3', auth: { kind: 'password', password: 'secret-pw' } },
    ]
    const extras: HostPayload[] = [3, 4, 5, 6].map(i => ({
      alias: 'extra-' + i, host: '192.0.2.' + i, user: 'extrauser' + i, description: 'desc-' + i, tags: ['t' + i], auth: { kind: 'agent' },
    }))
    const allPayloads = [...payloads, ...extras]
    const model = allPayloads.map(p => refCreateEntry(p, store.create(p).createdAt))
    const refFilter = (query: string | undefined): SshHostEntry[] => {
      const needle = query?.trim().toLowerCase()
      if (needle === undefined || needle === '') return model
      return model.filter(e => e.alias.toLowerCase().indexOf(needle) >= 0
        || (e.description ?? '').toLowerCase().indexOf(needle) >= 0
        || e.host.toLowerCase().indexOf(needle) >= 0
        || e.tags.some(tag => tag.toLowerCase().indexOf(needle) >= 0))
    }
    const aliasPool = [...model.map(m => m.alias), 'missing-alias', '', 'beta-web']
    const queryPool: Array<string | undefined> = [undefined, '', '   ', 'web', 'WEB', '  Web ', '0x10', '-c', 'useronly1', 'envonlyA', 'loconlyB',
      'root', '2e3', '\u{4e2d}\u{6587}', '\nroot\r\n', ...model.map(m => m.alias.slice(0, 4)), ...model.flatMap(m => m.tags)]
    const gen = arb.record({ q: arb.integer(0, queryPool.length - 1), a: arb.integer(0, aliasPool.length - 1) })
    const viewFor = (q: string | undefined, a: string) => {
      const hits = refFilter(q)
      const found = model.find(m => m.alias === a)
      return {
        aliases: hits.map(h => h.alias), sums: hits.map(h => h.alias), panels: hits.map(h => h.alias),
        found: found === undefined ? null : { ...refSummary(found), updatedAt: 0 },
      }
    }
    const viewMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    // When random queries and exact alias lookups are evaluated
    const report = forAll(gen, ({ q, a }) => {
      const query = queryPool[q]
      const alias = aliasPool[a]!
      const got = {
        aliases: store.list(query).map(h => h.alias),
        sums: store.listSummaries(query).map(s => s.alias),
        panels: store.listPanelSummaries(query).map(s => s.alias),
        found: (() => { const fsOne = store.findSummary(alias); return fsOne === undefined ? null : { ...fsOne, updatedAt: 0 } })(),
      }
      const exp = viewFor(query, alias)
      expect(got.aliases).toEqual(exp.aliases)
      expect(viewMatches(got, exp)).toBe(true)
    }, { seed: 0x6006, runs: 180 })
    // Then unfiltered-list and empty-summary mutants fail the oracle
    expect(report.passed).toBe(180)
    const exp = viewFor('web', 'missing-alias')
    const mutant1 = { ...exp, aliases: model.map(m => m.alias) }
    const mutant2 = { ...exp, sums: [] }
    expect(viewMatches(mutant1, exp)).toBe(false)
    expect(viewMatches(mutant2, exp)).toBe(false)
  })

  it('operator reads host and key summaries with vault closed and unchanged ciphertext bytes', () => {
    // SUT: HostStore.listSummaries, listPanelSummaries, findSummary, listKeys, hasStoredHosts, summarizePanel
    // Given randomized host and managed-key layouts persisted with an in-memory vault
    const RUNS = 60
    const dir = makeDir('dsh-ssh-vault-free-')
    const keyFile = join(dir, 'existing-key.pem')
    writeFileSync(keyFile, 'on-disk-key-material')
    const cleanS = (list: Array<SshHostSummary & { keyPath?: string; managedKeyId?: string }>) =>
      list.map(s => ({ ...s, updatedAt: 0 }))
    const vfMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    type VfView = { sums: unknown[]; panels: unknown[]; keys: unknown[]; findOne: unknown; listFailed: boolean; bytesUnchanged: boolean; entriesOnDisk: string[] }
    const rng = createPrng(0x207070)
    let lastExp: VfView = { sums: [], panels: [], keys: [], findOne: null, listFailed: true, bytesUnchanged: true, entriesOnDisk: [] }
    // When each layout is re-opened with a refusing vault and read through secret-free surfaces
    for (let i = 0; i < RUNS; i += 1) {
      const sub = join(dir, 'r' + i)
      mkdirSync(sub)
      const file = join(sub, 'hosts.json')
      const writer = new HostStore(file, join(sub, 'ssh-config'), createTestSecretVault())
      const mKeys: ModelKey[] = []
      for (let j = 0; j < 1 + (i % 3); j += 1) {
        const inline = (i + j) % 2 === 1
        const kp = j === 1 && i % 3 === 0 ? join(dir, 'missing-key.pem') : keyFile
        const payload: SshKeyPayload = inline
          ? { name: ' inline-' + i + '-' + j + ' ', source: 'inline', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nKEY' + i + j, passphrase: j === 0 ? 'm-pass' : '', note: ' n' + j + ' ' }
          : { name: 'path-key-' + i + '-' + j, source: 'path', path: kp, passphrase: 'mp' }
        const created = writer.createKey(payload)
        mKeys.push({
          id: created.id, name: payload.name!.trim(), source: payload.source!, path: inline ? undefined : kp,
          privateKey: inline ? payload.privateKey! : undefined, passphrase: payload.passphrase || undefined,
          note: payload.note?.trim() || undefined, createdAt: created.createdAt,
        })
      }
      const mHosts: SshHostEntry[] = []
      const hostCount = 1 + (i % 4)
      for (let j = 0; j < hostCount; j += 1) {
        const mk = mKeys[j % mKeys.length]!
        const kind = j % 3 === 0 ? 'key' : j % 3 === 1 ? 'password' : 'agent'
        const payload: HostPayload = {
          alias: 'node-' + i + '-' + j, host: '10.1.' + i + '.' + j, user: 'u' + j, port: rng.int(1024, 65535),
          auth: kind === 'key'
            ? { kind: 'key', keyPath: mk.path, privateKey: mk.privateKey, passphrase: 'hp-' + j, managedKeyId: j === 0 ? mk.id : undefined }
            : kind === 'password' ? { kind: 'password', password: 'pw-' + i + '-' + j } : { kind: 'agent', agentPath: 'pageant' },
          tags: ['tag' + j], description: j % 2 === 0 ? 'desc-' + j : undefined, forwardAgent: j === 0 ? true : undefined,
        }
        const created = writer.create(payload)
        mHosts.push(refCreateEntry(payload, created.createdAt))
      }
      const beforeBytes = readFileSync(file, 'utf8')
      const rStore = new HostStore(file, join(sub, 'ssh-config'), refusingVault)
      const findOne = rStore.findSummary(mHosts[0]!.alias)
      const got: VfView = {
        sums: cleanS(rStore.listSummaries()),
        panels: cleanS(rStore.listPanelSummaries()),
        keys: cleanKeySummaries(rStore.listKeys()),
        findOne: findOne === undefined ? null : cleanS([findOne])[0],
        listFailed: !capture(() => rStore.list()).ok && !capture(() => rStore.find(mHosts[0]!.alias)).ok,
        bytesUnchanged: readFileSync(file, 'utf8') === beforeBytes,
        entriesOnDisk: readdirSync(sub).slice().sort(),
      }
      const exp: VfView = {
        sums: cleanS(mHosts.map(refSummary)),
        panels: cleanS(mHosts.map(refPanelSummary)),
        keys: cleanKeySummaries(mKeys.map(k => refKeySummary(k, mHosts))),
        findOne: cleanS([refSummary(mHosts[0]!)])[0]!,
        listFailed: true, bytesUnchanged: true, entriesOnDisk: ['hosts.json'],
      }
      expect(got.listFailed).toBe(true)
      expect(vfMatches(got, exp)).toBe(true)
      lastExp = exp
    }
    // Then fail-open and credential-leaking panel mutants fail the oracle
    expect(lastExp.sums.length).toBeGreaterThan(0)
    const mutant1: VfView = { ...lastExp, listFailed: false }
    const mutant2: VfView = { ...lastExp, panels: [{ ...(lastExp.panels[0] as Record<string, unknown>), password: 'leaked-pw' }] }
    expect(vfMatches(mutant1, lastExp)).toBe(false)
    expect(vfMatches(mutant2, lastExp)).toBe(false)
  })

  it('operator edits and deletes managed keys without touching host credentials or key files', () => {
    // SUT: HostStore.createKey, updateKey, deleteKey, listKeys (usedBy and summary flags)
    // Given four hosts referencing key paths and real key files on temp disk
    const RUNS = 60
    const dir = makeDir('dsh-ssh-key-life-')
    const file = join(dir, 'hosts.json')
    const cfg = join(dir, 'ssh-config')
    const keyStore = memorySecretKeyStore()
    const store = new HostStore(file, cfg, createTestSecretVault(keyStore))
    const keyPathA = join(dir, 'id_key_a')
    const keyPathB = join(dir, 'id_key_b')
    writeFileSync(keyPathA, 'KEY_A_DISK_BYTES')
    writeFileSync(keyPathB, 'KEY_B_DISK_BYTES')
    const hostSeeds: HostPayload[] = [
      { alias: 'h0', host: '10.0.0.10', user: 'u', auth: { kind: 'key', keyPath: keyPathA, passphrase: 'host-pw-0' } },
      { alias: 'h1', host: '10.0.0.11', user: 'u', auth: { kind: 'key', keyPath: keyPathB, passphrase: 'host-pw-1' } },
      { alias: 'h2', host: '10.0.0.12', user: 'u', auth: { kind: 'password', password: 'host-pw-2' } },
      { alias: 'h3', host: '10.0.0.13', user: 'u', auth: { kind: 'key', keyPath: keyPathA, passphrase: 'host-pw-3' } },
    ]
    const modelHosts = hostSeeds.map(p => refCreateEntry(p, store.create(p).createdAt))
    const initPayload: SshKeyPayload = { name: 'Initial A', source: 'path', path: keyPathA, passphrase: 'init-pass', note: 'init' }
    const initCreated = store.createKey(initPayload)
    let mKeys: ModelKey[] = [{ id: initCreated.id, name: 'Initial A', source: 'path', path: keyPathA, passphrase: 'init-pass', note: 'init', createdAt: initCreated.createdAt }]
    const keyPatchInvalid = (prev: ModelKey, patch: SshKeyPayload): boolean => {
      if (patch.name !== undefined && (typeof patch.name !== 'string' || patch.name.trim() === '')) return true
      const nextSource = patch.source ?? prev.source
      if (nextSource !== 'path' && nextSource !== 'inline') return true
      if (nextSource === 'path') {
        const rawP = patch.path !== undefined ? patch.path : prev.source === 'path' ? prev.path : undefined
        if (typeof rawP !== 'string' || rawP.trim() === '' || !isAbsolute(refExpandHomeStore(rawP.trim()))) return true
      } else {
        const rawK = patch.privateKey !== undefined ? (typeof patch.privateKey === 'string' ? patch.privateKey : undefined) : prev.source === 'inline' ? prev.privateKey : undefined
        const norm = refPrivateKeyNorm(rawK)
        if (!norm.ok || norm.key === undefined) return true
      }
      return false
    }
    const nextKeyModel = (prev: ModelKey, patch: SshKeyPayload): ModelKey => {
      const nextSource = patch.source ?? prev.source
      const nextPath = nextSource === 'path'
        ? (patch.path !== undefined ? refExpandHomeStore(patch.path.trim()) : prev.source === 'path' ? prev.path : undefined)
        : undefined
      const nextKey = nextSource === 'inline'
        ? (patch.privateKey !== undefined ? refTrimPrivateKey(patch.privateKey ?? undefined) : prev.source === 'inline' ? prev.privateKey : undefined)
        : undefined
      return {
        ...prev,
        name: patch.name !== undefined ? patch.name.trim() : prev.name,
        source: nextSource, path: nextPath, privateKey: nextKey,
        passphrase: patch.passphrase !== undefined ? (patch.passphrase === null || patch.passphrase === '' ? undefined : patch.passphrase) : prev.passphrase,
        note: patch.note !== undefined ? patch.note.trim() || undefined : prev.note,
      }
    }
    const newKeyPayload = (i: number, r: Prng): SshKeyPayload => {
      if (r.bool(0.5)) return { name: ' k' + i + ' ', source: 'path', path: r.bool(0.8) ? (r.bool() ? keyPathA : keyPathB) : join(dir, 'missing-' + i), passphrase: r.pick(['', 'kp-' + i, undefined]), note: r.pick(['', '  note  ', undefined]) }
      return { name: ' ik' + i, source: 'inline', privateKey: '-----BEGIN RSA PRIVATE KEY-----\nBODY' + i, passphrase: r.pick(['', 'kp2', undefined]) }
    }
    const matchLife = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    const makeExp = (keys: readonly ModelKey[], failedSame: boolean) => ({
      keys: cleanKeySummaries(keys.map(k => refKeySummary(k, modelHosts))),
      hosts: cleanEntries(modelHosts), failedBytesSame: failedSame, keyFilesSame: true,
    })
    const makePatch = (target: ModelKey, i: number, r: Prng): SshKeyPayload => {
      if (r.bool(0.4)) {
        return r.bool() ? { name: 'ok', source: 'path', path: r.pick(['rel/k', '', '   ']) } : { source: 'inline', privateKey: 'bad-pem' }
      }
      const patch: SshKeyPayload = { name: r.pick([undefined, '  renamed  ', '']), passphrase: r.pick([undefined, null, '', 'pass-' + i]), note: r.pick([undefined, '', ' note ']) }
      if (target.source === 'path' && r.bool(0.3)) Object.assign(patch, r.bool() ? { source: 'inline', privateKey: '-----BEGIN PRIVATE KEY-----\nNN' } : { path: keyPathB })
      if (target.source === 'inline' && r.bool(0.3)) Object.assign(patch, { source: 'path', path: keyPathA })
      return patch
    }
    // When random create, update and delete operations run on managed keys over 60 steps
    const rng = createPrng(0x206999)
    let lastExp = makeExp(mKeys, true)
    for (let i = 0; i < RUNS; i += 1) {
      const beforeBytes = readFileSync(file, 'utf8')
      let expectedOk = true
      let actualOk = true
      if (mKeys.length < 6 && rng.bool(0.25)) {
        const p = newKeyPayload(i, rng)
        const res = store.createKey(p)
        actualOk = true
        mKeys.push({
          id: res.id, name: p.name!.trim(), source: p.source!, path: p.source === 'inline' ? undefined : p.path,
          privateKey: p.source === 'inline' ? (p.privateKey ?? undefined) : undefined, passphrase: p.passphrase || undefined,
          note: p.note?.trim() || undefined, createdAt: res.createdAt,
        })
      } else {
        const mode = rng.int(0, 3)
        const target = mKeys[rng.int(0, mKeys.length - 1)]!
        if (mode === 0) {
          const patch = makePatch(target, i, rng)
          expectedOk = !keyPatchInvalid(target, patch)
          actualOk = capture(() => store.updateKey(target.id, patch)).ok
          if (expectedOk) mKeys = mKeys.map(k => (k.id === target.id ? nextKeyModel(k, patch) : k))
        } else if (mode === 1 && mKeys.length > 1) {
          store.deleteKey(target.id)
          mKeys = mKeys.filter(k => k.id !== target.id)
        } else {
          expectedOk = false
          actualOk = capture(() => (mode === 1 ? store.deleteKey('missing-id-' + i) : store.updateKey('missing-id-' + i, { name: 'x' }))).ok
        }
      }
      expect(actualOk).toBe(expectedOk)
      const afterBytes = readFileSync(file, 'utf8')
      const got = makeExp(mKeys, true)
      const observed = { ...got, keys: cleanKeySummaries(store.listKeys()), failedBytesSame: expectedOk || beforeBytes === afterBytes, keyFilesSame: readFileSync(keyPathA, 'utf8') === 'KEY_A_DISK_BYTES' && readFileSync(keyPathB, 'utf8') === 'KEY_B_DISK_BYTES' }
      expect(matchLife(observed, got)).toBe(true)
      lastExp = got
    }
    // Then host-mutation and ghost-reference-list mutants fail the oracle
    expect(lastExp.keys.length).toBeGreaterThan(0)
    const mutant1 = { ...lastExp, hosts: [{ ...(lastExp.hosts[0] as Record<string, unknown>), port: 0 }, ...lastExp.hosts.slice(1)] }
    const mutant2 = { ...lastExp, keys: [{ ...(lastExp.keys[0] as Record<string, unknown>), usedBy: ['h0', 'ghost-alias-not-a-host'] }, ...lastExp.keys.slice(1)] }
    expect(matchLife(mutant1, lastExp)).toBe(false)
    expect(matchLife(mutant2, lastExp)).toBe(false)
  })

  it('operator resolves managed key selections into key auth and strips transient selection ids', () => {
    // SUT: HostStore.resolveManagedKey
    // Given four managed keys with path/inline sources and with/without passphrases
    const dir = makeDir('dsh-ssh-resolve-mk-')
    const store = new HostStore(join(dir, 'hosts.json'), join(dir, 'ssh-config'), createTestSecretVault())
    const specs: SshKeyPayload[] = [
      { name: 'path-with-pass', source: 'path', path: join(dir, 'k1'), passphrase: 'path-pass' },
      { name: 'path-no-pass', source: 'path', path: join(dir, 'k2'), passphrase: '' },
      { name: 'inline-with-pass', source: 'inline', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nKK', passphrase: 'inline-pass' },
      { name: 'inline-no-pass', source: 'inline', privateKey: '-----BEGIN RSA PRIVATE KEY-----\nRR' },
    ]
    const mKeys: ModelKey[] = specs.map(s => {
      const c = store.createKey(s)
      return { id: c.id, name: s.name!, source: s.source!, path: s.source === 'path' ? s.path : undefined, privateKey: s.source === 'inline' ? (s.privateKey ?? undefined) : undefined, passphrase: s.passphrase || undefined, createdAt: c.createdAt }
    })
    type RView = { kind: 'same' | 'err' | 'ok'; value: unknown; topIdKept: boolean; inputUnchanged: boolean }
    const refResolve = (payload: Partial<HostPayload>): RView => {
      const mid = payload.managedKeyId
      const topBefore = Object.prototype.hasOwnProperty.call(payload, 'managedKeyId')
      if (mid === undefined) return { kind: 'same', value: canonJson(payload), topIdKept: topBefore, inputUnchanged: true }
      if (mid === '' || (payload.auth !== undefined && payload.auth.kind !== 'key')) return { kind: 'err', value: null, topIdKept: false, inputUnchanged: true }
      const key = mKeys.find(k => k.id === mid)
      if (key === undefined) return { kind: 'err', value: null, topIdKept: false, inputUnchanged: true }
      const { managedKeyId: _drop, ...rest } = payload
      return {
        kind: 'ok', topIdKept: false, inputUnchanged: true,
        value: canonJson({
          ...rest,
          auth: { ...payload.auth, kind: 'key', keyPath: key.source === 'path' ? key.path : undefined, privateKey: key.source === 'inline' ? key.privateKey : undefined, managedKeyId: key.id, passphrase: key.passphrase ?? '' },
        }),
      }
    }
    const resolveMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    const idPool = [...mKeys.map(k => k.id), '', 'not-a-key-id']
    const gen = arb.record({ idIdx: arb.integer(0, idPool.length), authIdx: arb.integer(0, 3), port: arb.integer(0, 70000) })
    // When resolveManagedKey processes varied payloads and managed ids
    const report = forAll(gen, ({ idIdx, authIdx, port }) => {
      const mid = idIdx === 0 ? undefined : idPool[idIdx - 1]
      const authPool: Array<HostPayload['auth']> = [undefined, { kind: 'key', keyPath: '/old/key', passphrase: 'stale-pass' }, { kind: 'password', password: 'pw' }, { kind: 'agent', agentPath: 'pageant' }]
      const payload: Partial<HostPayload> = {
        host: 'example.com', user: 'root', port, tags: ['t'],
        ...(mid !== undefined ? { managedKeyId: mid } : {}), auth: authPool[authIdx],
      }
      const snapshot = canonJson(payload)
      const res = capture(() => store.resolveManagedKey(payload))
      const inputUnchanged = isDeepStrictEqual(canonJson(payload), snapshot)
      const got: RView = res.ok
        ? { kind: res.value === payload ? 'same' : 'ok', value: canonJson(res.value), topIdKept: Object.prototype.hasOwnProperty.call(res.value, 'managedKeyId'), inputUnchanged }
        : { kind: 'err', value: null, topIdKept: false, inputUnchanged }
      const exp = refResolve(payload)
      expect(got.kind).toBe(exp.kind)
      expect(resolveMatches(got, exp)).toBe(true)
      if (got.kind === 'ok' && res.ok) expect('managedKeyId' in res.value).toBe(false)
    }, { seed: 0x91009, runs: 180 })
    // Then stale-passphrase and unstripped-id mutants fail the reference oracle
    expect(report.passed).toBe(180)
    const exp = refResolve({ managedKeyId: mKeys[0]!.id, host: 'h', auth: { kind: 'key', passphrase: 'stale-pass' } })
    const expObj = exp.value as Record<string, unknown>
    const mutant1: RView = { ...exp, value: canonJson({ ...expObj, auth: { ...(expObj.auth as Record<string, unknown>), passphrase: 'stale-pass' } }) }
    const mutant2: RView = { ...exp, topIdKept: true }
    expect(resolveMatches(mutant1, exp)).toBe(false)
    expect(resolveMatches(mutant2, exp)).toBe(false)
  })

  it('operator expands ssh_config Include globs once in inline order and isolates Match blocks', () => {
    // SUT: readSshConfigBlocks (Include recursion, globbing, Host/Match state machine)
    // Given a randomized multi-file ssh_config tree with cycles, aliases and special-char names
    const RUNS = 60
    const dir = makeDir('dsh-ssh-sshcfg-')
    const blockMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    const rng = createPrng(0x55110)
    const names = ['a.conf', 'b.conf', 'c.conf', 'extra(1)+.conf'] as const
    const subNames = ['10-x.conf', '20-y.conf', 'a+b.conf'] as const
    // When readSshConfigBlocks parses each tree
    for (let i = 0; i < RUNS; i += 1) {
      const sub = join(dir, 'case' + i)
      mkdirSync(join(sub, 'sub.d'), { recursive: true })
      mkdirSync(join(sub, 'dironly.conf'))
      const leafPool = [
        'Host alpha beta', 'HOST gamma', '  hOsT   delta epsilon  ', 'Host *.wild', 'Host 0x10 -dash',
        'Host', 'Host   ', '# Host commented', 'Host.Name dotted', 'Host bad\u2028break',
        'HostName 10.1.1.1', 'hostname 10.1.1.2', 'User root', 'USER admin', 'ProxyCommand nc %h %p',
        'Match host *.internal', 'match all', 'Match', 'Host lit\tsep', 'User',
        'Include a.conf', 'Include ./a.conf b.conf', 'Include sub.d/*.conf', 'Include sub.d/?.conf',
        'include extra*.conf', 'Include dironly.conf', 'Include missing-*.conf', 'Include b.conf a.conf',
      ]
      const pickLines = (n: number) => Array.from({ length: n }, () => rng.pick(leafPool)).join('\n') + '\n'
      for (const name of names) writeFileSync(join(sub, name), pickLines(rng.int(1, 8)))
      for (const name of subNames) writeFileSync(join(sub, 'sub.d', name), pickLines(rng.int(1, 6)))
      const rootLines = [
        'Include a.conf b.conf', 'Include sub.d/*.conf', 'Include extra*.conf', 'Include ./a.conf',
        'Include dironly.conf', 'INCLUDE missing-*.conf extra*.conf', 'Host root-one root-two', 'HostName 127.0.0.1',
      ]
      const rootBody = Array.from({ length: rng.int(2, 7) }, () => rng.pick(rootLines)).join('\n') + '\n' + pickLines(rng.int(2, 8))
      writeFileSync(join(sub, 'config'), rootBody, 'utf8')
      const got = readSshConfigBlocks(join(sub, 'config'))
      const exp = refReadSshConfig(join(sub, 'config'))
      expect(got.blocks).toEqual(exp.blocks)
      expect(got.skipped).toEqual(exp.skipped)
      expect(blockMatches(got, exp)).toBe(true)
      expect(got.blocks.every(b => Object.keys(b.props).every(k => k === k.toLowerCase()))).toBe(true)
    }
    // Then first-token pattern truncation and dropped Match skips fail the oracle
    const expFixed = refBlocksFromLines(['Host alpha beta', 'User first', 'Match all', 'User leaked', 'Host second'])
    expect(expFixed.blocks[0]!.pattern).toBe('alpha beta')
    expect(expFixed.blocks[0]!.props['user']).toBe('first')
    const mutant1 = { blocks: expFixed.blocks.map(b => ({ ...b, pattern: firstToken(b.pattern) })), skipped: expFixed.skipped }
    const mutant2 = { ...expFixed, skipped: [] }
    expect(blockMatches(mutant1, expFixed)).toBe(false)
    expect(blockMatches(mutant2, expFixed)).toBe(false)
  })

  it('operator imports first Host pattern only with modeled skip reasons and field rules', () => {
    // SUT: HostStore.importFromSshConfig (and store field normalization on import)
    // Given pre-existing alias and random ssh_config lines exercising ports, transports and tags
    const RUNS = 60
    const dir = makeDir('dsh-ssh-import-')
    const keyStore = memorySecretKeyStore()
    const linePool = [
      'Host h1', 'Host h2 extra-pat', 'Host h2 second-token', 'Host 0x10', 'Host 0', 'Host -lead', 'Host bad!name',
      'Host *.cluster', 'Host build?node', 'Host pre-existing', 'Host alpha extra',
      'Match host *.internal', 'Match all', 'match all', '# Include missing-comment.conf',
      'HostName 10.5.0.1', 'HostName -oBad', 'HostName bad host', 'Hostname lower.example',
      'User deploy', 'user root', 'Port 2222', 'Port 22abc', 'Port 2e3', 'Port 0x10', 'Port 0', 'Port 65536', 'Port -1', 'Port abc',
      'IdentityFile ~/.ssh/id_ed25519', 'IdentityFile /keys/k1', 'IdentityAgent none', 'IdentityAgent NONE', 'IdentityAgent /tmp/sock',
      'ProxyCommand nc %h %p', 'ProxyCommand none', 'ProxyCommand NoNe', 'ProxyJump bastion1, bastion2', 'ProxyJump ,',
      'ForwardAgent yes', 'ForwardAgent YES', 'ForwardAgent TrUe', 'ForwardAgent on', 'ForwardAgent no', 'ForwardAgent 0x10',
      'Tags web, , nginx , 0x10', 'Description  prod web  ', 'Environment prod', 'Location dc-a',
    ]
    const rng = createPrng(0x1a1107)
    const stripAllTs = (list: SshHostEntry[]) => list.map(e => JSON.parse(JSON.stringify({ ...e, createdAt: 0, updatedAt: 0 })))
    const importMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    type ImpView = { r1: ReturnType<typeof refImportModel>['result']; r2: ReturnType<typeof refImportModel>['result']; hosts: unknown[]; forwardFlags: Array<{ alias: string; forwardAgent: boolean }> }
    // When importFromSshConfig runs twice per random config into a fresh store
    for (let i = 0; i < RUNS; i += 1) {
      const sub = join(dir, 'case-' + i)
      mkdirSync(sub)
      const file = join(sub, 'hosts.json')
      const cfg = join(sub, 'ssh_config')
      const pre: HostPayload = { alias: 'pre-existing', host: '10.9.9.9', user: 'root', auth: { kind: 'password', password: 'pre-pw' } }
      const s1 = new HostStore(file, cfg, createTestSecretVault(keyStore))
      const preCreated = s1.create(pre)
      const initModel = [refCreateEntry(pre, preCreated.createdAt)]
      const text = Array.from({ length: rng.int(6, 32) }, () => rng.pick(linePool)).join(rng.bool(0.15) ? '\r\n' : '\n') + '\n'
      writeFileSync(cfg, text, 'utf8')
      const r1 = s1.importFromSshConfig()
      const r2 = s1.importFromSshConfig()
      const m1 = refImportModel(text, initModel.map(h => h.alias))
      const m2 = refImportModel(text, [...initModel.map(h => h.alias), ...m1.addedHosts.map(h => h.alias)])
      const expHosts = [...initModel, ...m1.addedHosts]
      const got: ImpView = { r1, r2, hosts: stripAllTs(s1.list()), forwardFlags: s1.listSummaries().map(s => ({ alias: s.alias, forwardAgent: s.forwardAgent })) }
      const exp: ImpView = { r1: m1.result, r2: m2.result, hosts: stripAllTs(expHosts), forwardFlags: expHosts.map(h => ({ alias: h.alias, forwardAgent: h.forwardAgent === true })) }
      expect(r1.added).toBe(m1.result.added)
      expect(r2.added).toBe(0)
      expect(importMatches(got, exp)).toBe(true)
      expect(s1.list().every(h => h.createdAt > 0)).toBe(true)
    }
    // Then multi-pattern overcount and non-idempotent re-import mutants fail the oracle
    const fixedText = 'Host alpha extra\n    HostName 10.1.1.1\nHost *.wild\n'
    const e1 = refImportModel(fixedText, [])
    const e2 = refImportModel(fixedText, ['alpha'])
    expect(e1.result.added).toBe(1)
    expect(e2.result.added).toBe(0)
    const expFixed = { r1: e1.result, r2: e2.result, hosts: [1], forwardFlags: [{ alias: 'alpha', forwardAgent: false }] }
    const mutant1 = { ...expFixed, r1: { ...expFixed.r1, added: expFixed.r1.added + 1 } }
    const mutant2 = { ...expFixed, r2: { ...expFixed.r2, added: expFixed.r1.added } }
    expect(importMatches(mutant1, expFixed)).toBe(false)
    expect(importMatches(mutant2, expFixed)).toBe(false)
  })

  it('operator reports stored host presence without quarantine and writes owner-only encrypted envelopes', () => {
    // SUT: HostStore.hasStoredHosts, create, createKey, delete (writeStored atomic 0600/0700 persistence)
    // Given raw on-disk presence probes and unique plaintext canary secrets
    const RUNS = 60
    const dir = makeDir('dsh-ssh-perm-')
    const refHas = (raw: string): boolean => {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null) return false
        const h = (parsed as Record<string, unknown>).hosts
        return Array.isArray(h) && h.length > 0
      } catch {
        return false
      }
    }
    const rawProbes = ['{not json', '{"version":2,"hosts":[]}', '{"version":2,"hosts":[{"alias":"x"}]}', '{"hosts":"bad"}',
      'null', '42', '[]', '{"hosts":[],"keys":[{"id":"k","name":"n"}]}', '{"version":1,"hosts":[{"alias":"l","auth":{"kind":"password","password":"plain"}}]}']
    const isEnvelope = (v: unknown): boolean => {
      if (typeof v !== 'object' || v === null) return false
      const r = v as Record<string, unknown>
      return r.version === 1 && r.algorithm === 'aes-256-gcm' && typeof r.iv === 'string' && typeof r.tag === 'string' && typeof r.ciphertext === 'string'
    }
    const envelopesClean = (fileText: string): boolean => {
      const parsed = JSON.parse(fileText) as { hosts: Array<{ auth: Record<string, unknown> }>; keys?: Array<Record<string, unknown>> }
      const secretKeys = ['password', 'passphrase', 'privateKey']
      const hostOk = parsed.hosts.every(h => secretKeys.every(k => h.auth[k] === undefined || isEnvelope(h.auth[k])))
      const keyOk = (parsed.keys ?? []).every(k => secretKeys.every(sk => k[sk] === undefined || isEnvelope(k[sk])))
      return hostOk && keyOk
    }
    type SafeView = { probesOk: boolean; bytesSame: boolean; canariesHidden: boolean; envelopesOk: boolean; mode0600: boolean; mode0700: boolean; noTmp: boolean; midHas: boolean; endHas: boolean; keysLeft: number }
    const safeMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    const expView: SafeView = { probesOk: true, bytesSame: true, canariesHidden: true, envelopesOk: true, mode0600: true, mode0700: true, noTmp: true, midHas: true, endHas: false, keysLeft: 1 }
    const rng = createPrng(0x120012)
    // When stores are probed and written then all hosts deleted while a managed key remains
    let lastExp: SafeView = expView
    for (let i = 0; i < RUNS; i += 1) {
      const probeFile = join(dir, 'probe.json')
      let probesOk = true
      let probeBytesSame = true
      for (const raw of [rng.pick(rawProbes), rng.pick(rawProbes)]) {
        writeFileSync(probeFile, raw, 'utf8')
        const v = new HostStore(probeFile, join(dir, 'cfg'), refusingVault).hasStoredHosts()
        if (v !== refHas(raw)) probesOk = false
        if (readFileSync(probeFile, 'utf8') !== raw) probeBytesSame = false
      }
      const nestedDir = join(dir, 'live-' + i, 'nested')
      const liveFile = join(nestedDir, 'hosts.json')
      const store = new HostStore(liveFile, join(dir, 'cfg'), createTestSecretVault())
      const canaries: string[] = []
      const count = 1 + (i % 3)
      for (let j = 0; j < count; j += 1) {
        const pw = 'CANARY_PW_' + i + '_' + j + '_\u{4e2d}\u{6587}'
        canaries.push(pw)
        store.create({ alias: 'c-' + i + '-' + j, host: '10.0.0.1', user: 'u', auth: { kind: 'password', password: pw } })
      }
      const keyCanary = 'CANARY_KP_' + i
      canaries.push(keyCanary)
      store.createKey({ name: 'k', source: 'path', path: join(dir, 'nonexistent-key-file'), passphrase: keyCanary })
      const midText = readFileSync(liveFile, 'utf8')
      const posix = process.platform !== 'win32'
      const modeFileOk = !posix || (statSync(liveFile).mode & 0o777) === 0o600
      const modeDirOk = !posix || (statSync(nestedDir).mode & 0o777) === 0o700
      const midHas = store.hasStoredHosts()
      store.list().forEach(h => store.delete(h.alias))
      const got: SafeView = {
        probesOk, bytesSame: probeBytesSame, canariesHidden: canaries.every(c => !midText.includes(c)), envelopesOk: envelopesClean(midText),
        mode0600: modeFileOk, mode0700: modeDirOk, noTmp: !readdirSync(nestedDir).some(n => n.includes('.tmp-')),
        midHas, endHas: store.hasStoredHosts(), keysLeft: store.listKeys().length,
      }
      expect(got.midHas).toBe(true)
      expect(got.endHas).toBe(false)
      expect(safeMatches(got, expView)).toBe(true)
      lastExp = expView
    }
    // Then plaintext-persisting and wrong-host-presence mutants fail the oracle
    expect(lastExp.endHas).toBe(false)
    const mutant1: SafeView = { ...lastExp, canariesHidden: false, envelopesOk: false }
    const mutant2: SafeView = { ...lastExp, endHas: true }
    expect(safeMatches(mutant1, lastExp)).toBe(false)
    expect(safeMatches(mutant2, lastExp)).toBe(false)
  })

  it('operator enforces 48 KiB utf8 byte limit and PEM header rules on inline key normalization', () => {
    // SUT: HostStore.create and HostStore.createKey (normalizePrivateKey and requiredPrivateKey paths)
    // Given exact byte-counted multibyte PEM bodies and header/keyPath combinations
    const RUNS = 60
    const dir = makeDir('dsh-ssh-pem-size-')
    const file = join(dir, 'hosts.json')
    const cfg = join(dir, 'ssh-config')
    const keyStore = memorySecretKeyStore()
    const store = new HostStore(file, cfg, createTestSecretVault(keyStore))
    const goodHeaders = ['-----BEGIN PRIVATE KEY-----', '-----BEGIN RSA PRIVATE KEY-----', '-----BEGIN OPENSSH PRIVATE KEY-----', '-----BEGIN DSA PRIVATE KEY-----', '-----BEGIN X9 PRIVATE KEY-----']
    const badHeaders = ['-----BEGIN rsa PRIVATE KEY-----', '-----BEGIN PRIVATE KEY----', '-----BEGIN  PRIVATE KEY-----', '-----BEGIN RSA  PRIVATE KEY-----', '-----BEGIN PUBLIC KEY-----', 'not-a-key', '']
    const makePemOfBytes = (header: string, targetBytes: number, emoji: boolean): string => {
      const prefix = header + '\n'
      const remTotal = Math.max(0, targetBytes - Buffer.byteLength(prefix, 'utf8'))
      const unit = emoji ? '\u{1f600}' : '\u{4e2d}'
      const unitBytes = emoji ? 4 : 3
      const q = Math.floor(remTotal / unitBytes)
      return prefix + unit.repeat(q) + 'A'.repeat(remTotal - q * unitBytes)
    }
    const randomInput = (rng: Prng, i: number) => {
      const mode = i % 4
      if (mode === 0) {
        const h = rng.pick(rng.bool(0.8) ? goodHeaders : badHeaders)
        const target = rng.pick([49150, 49151, 49152, 49153, 49154, 49160, rng.int(48500, 49600)])
        return '  \r\n' + makePemOfBytes(h, target, rng.bool()) + '\n  '
      }
      if (mode === 1) return rng.pick([undefined, '', '   ', '\n\r\n', '-1', '0x10', '2e3'] as Array<string | undefined>)
      if (mode === 2) return '\n' + rng.pick(goodHeaders) + '\n' + rng.pick(['A', '\u{4e2d}', '"\\\n', ''] as const) + '\n'
      return rng.pick(badHeaders)
    }
    const fixedAtLimit = ' \n' + makePemOfBytes(goodHeaders[0]!, 49152, false) + '\n '
    const fixedOverLimit = makePemOfBytes(goodHeaders[1]!, 49153, true)
    expect(Buffer.byteLength(fixedAtLimit.trim(), 'utf8')).toBe(49152)
    expect(fixedAtLimit.trim().length).toBeLessThan(49152)
    expect(Buffer.byteLength(fixedOverLimit.trim(), 'utf8')).toBe(49153)
    const pemMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    const rng = createPrng(0x4800)
    let exactLimitAccepted = false
    let overLimitRejected = false
    // When create and createKey receive exact-limit and off-by-one multibyte keys
    for (let i = 0; i < RUNS; i += 1) {
      const privateKey = i === 0 ? fixedAtLimit : i === 1 ? fixedOverLimit : randomInput(rng, i)
      const keyPath = i < 2 ? undefined : [undefined, '~/keys/fallback-id', '', '   '][rng.int(0, 3)]
      const beforeHosts = store.list().length
      const beforeKeys = store.listKeys().length
      const authInput: NonNullable<HostPayload['auth']> = { kind: 'key', privateKey, keyPath }
      const expectedCreateOk = !refAuthInvalid(authInput)
      const norm = refPrivateKeyNorm(privateKey)
      const expectedKeyOk = norm.ok && norm.key !== undefined
      const resC = capture(() => store.create({ alias: 'pem-' + i, host: 'pem.example', user: 'u', auth: authInput }))
      const resK = capture(() => store.createKey({ name: 'pk-' + i, source: 'inline', privateKey }))
      const found = store.list().find(h => h.alias === 'pem-' + i)
      const summaryLeaks = store.listKeys().some(k => Object.prototype.hasOwnProperty.call(k, 'privateKey'))
      const got = {
        createOk: resC.ok, keyCreateOk: resK.ok, hostDelta: store.list().length - beforeHosts, keyDelta: store.listKeys().length - beforeKeys,
        privateKey: found?.auth.privateKey, keyPath: found?.auth.keyPath, leaksKey: summaryLeaks,
      }
      const exp = {
        createOk: expectedCreateOk, keyCreateOk: expectedKeyOk, hostDelta: expectedCreateOk ? 1 : 0, keyDelta: expectedKeyOk ? 1 : 0,
        privateKey: expectedCreateOk ? refTrimPrivateKey(privateKey) : undefined, keyPath: expectedCreateOk ? (refExpandHomeStore((keyPath ?? '').trim()) || undefined) : undefined, leaksKey: false,
      }
      expect(got.createOk).toBe(exp.createOk)
      expect(got.privateKey).toBe(exp.privateKey)
      expect(pemMatches(got, exp)).toBe(true)
      if (i === 0) exactLimitAccepted = got.createOk && got.keyCreateOk
      if (i === 1) overLimitRejected = !got.createOk && !got.keyCreateOk
    }
    // Then exact-limit rejection and key-summary leak mutants fail the oracle
    expect(exactLimitAccepted).toBe(true)
    expect(overLimitRejected).toBe(true)
    const normFixed = refPrivateKeyNorm(fixedAtLimit)
    const expFixed = { createOk: true, keyCreateOk: true, hostDelta: 1, keyDelta: 1, privateKey: normFixed.ok ? normFixed.key : undefined, keyPath: undefined, leaksKey: false }
    const mutant1 = { ...expFixed, createOk: false, keyCreateOk: false }
    const mutant2 = { ...expFixed, leaksKey: true }
    expect(pemMatches(mutant1, expFixed)).toBe(false)
    expect(pemMatches(mutant2, expFixed)).toBe(false)
  })

  it('operator normalizes created hosts and never half-applies invalid creates or missing deletes', () => {
    // SUT: HostStore.create, HostStore.delete, HostStore.list (validateHostPayload + buildValidatedHostEntry)
    // Given an empty real store and boundary-rich payload fields including duplicate and invalid aliases
    const RUNS = 60
    const dir = makeDir('dsh-ssh-create-model-')
    const file = join(dir, 'hosts.json')
    const cfg = join(dir, 'ssh-config')
    const store = new HostStore(file, cfg, createTestSecretVault())
    const genPayload = (rng: Prng, i: number): HostPayload => {
      const alias = rng.pick(['a1', 'b-2', 'Web_01', '0', '0x10', 'node.' + rng.int(0, 30), '  pad-' + (i % 8) + '  ', 'dup-host', '-bad', '', '  ', 'bad alias'])
      const host = rng.pick(['10.1.2.3', 'example.com', '  spaced.example  ', '\u{4e2d}\u{6587}-host', '', '  ', '-1', '2001:db8::1'])
      const user = rng.pick(['root', 'deploy', ' u2 ', '', '-u'])
      const port = rng.pick([undefined, 22, 1, 65535, 0, -3, 65536, 22.5, Number.MAX_SAFE_INTEGER, '0x10' as unknown as number, '2e3' as unknown as number])
      const authPool: Array<HostPayload['auth']> = [undefined, { kind: 'password', password: 'pw-' + i }, { kind: 'password', password: '' },
        { kind: 'password' }, { kind: 'key', keyPath: '~/keys/id' }, { kind: 'key', keyPath: '' }, { kind: 'key', privateKey: '-----BEGIN PRIVATE KEY-----\nZZ' },
        { kind: 'agent' }, { kind: 'agent', agentPath: ' ~/sock ' }, { kind: 'agent', agentPath: 'pageant' }]
      const tagsPool: Array<readonly string[]> = [[' a ', '', ' b ', '  '], [], ['0x10', '-1', '\u{4e2d}\u{6587}']]
      const tags = rng.bool(0.7) ? [...rng.pick(tagsPool)] : undefined
      const jumpPool: Array<readonly string[]> = [['j1'], [], ['--'], ['-1']]
      const proxyJump = rng.bool(0.5) ? [...rng.pick(jumpPool)] : undefined
      const proxyCommand = rng.bool(0.5) ? rng.pick(['nc %h %p', 'none', '', '  %h  ']) : undefined
      return {
        alias, host, user, port, auth: rng.pick(authPool), proxyJump, proxyCommand,
        tags, description: rng.bool(0.5) ? rng.pick([' d ', '', '  ']) : undefined, forwardAgent: rng.bool(0.4) ? rng.pick([true, false] as const) : undefined,
      }
    }
    const makeView = (list: readonly SshHostEntry[], failedSame: boolean, diskCount: number) => ({
      hosts: cleanEntries(list), summaries: list.map(h => h.alias), diskCount, failedBytesSame: failedSame,
    })
    const cdMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    // When 60 mixed valid/invalid creates and existing/missing deletes execute
    const rng = createPrng(0x140014)
    let model: SshHostEntry[] = []
    for (let i = 0; i < RUNS; i += 1) {
      const beforeBytes = existsSync(file) ? readFileSync(file, 'utf8') : null
      let expectedOk = false
      let actualOk = false
      if (rng.int(0, 3) < 2) {
        const payload = genPayload(rng, i)
        const aliasTrim = payload.alias?.trim() ?? ''
        expectedOk = !refPayloadInvalid(payload) && !model.some(m => m.alias === aliasTrim)
        const res = capture(() => store.create(payload))
        actualOk = res.ok
        if (expectedOk && res.ok) {
          expect(res.value.createdAt).toBe(res.value.updatedAt)
          model.push(refCreateEntry(payload, res.value.createdAt))
        }
      } else {
        const alias = model.length > 0 && rng.bool(0.7) ? rng.pick(model).alias : rng.pick(['missing-' + i, '', '-'])
        expectedOk = model.some(m => m.alias === alias)
        actualOk = capture(() => store.delete(alias)).ok
        if (expectedOk) model = model.filter(m => m.alias !== alias)
      }
      const afterBytes = existsSync(file) ? readFileSync(file, 'utf8') : null
      const diskHosts = existsSync(file) ? (JSON.parse(afterBytes!) as { hosts: unknown[] }).hosts.length : 0
      const got = makeView(store.list(), expectedOk || beforeBytes === afterBytes, diskHosts)
      const exp = makeView(model, true, model.length)
      expect(actualOk).toBe(expectedOk)
      expect(cdMatches(got, exp)).toBe(true)
    }
    if (model.length === 0) {
      const p: HostPayload = { alias: 'guard-host', host: '10.0.0.1', user: 'u', auth: { kind: 'password', password: 'pw' } }
      model.push(refCreateEntry(p, store.create(p).createdAt))
    }
    // Then half-written failure bytes and phantom disk host mutants fail the oracle
    const lastExp = makeView(model, true, model.length)
    const mutant1 = { ...lastExp, failedBytesSame: false }
    const mutant2 = { ...lastExp, diskCount: lastExp.diskCount + 1 }
    expect(cdMatches(mutant1, lastExp)).toBe(false)
    expect(cdMatches(mutant2, lastExp)).toBe(false)
  })

  it('operator keeps disk bytes and cache intact and never quarantines when vault encrypt or decrypt fails', () => {
    // SUT: HostStore update/create/delete/list via load/hydrate/save/dehydrate and writeStored
    // Given three encrypted hosts and a controllable vault wrapper around the memory vault
    const RUNS = 60
    const dir = makeDir('dsh-ssh-vault-atomic-')
    const file = join(dir, 'hosts.json')
    const cfg = join(dir, 'ssh-config')
    const keyStore = memorySecretKeyStore()
    const baseVault = createTestSecretVault(keyStore)
    const state = { failEncrypt: false, failDecrypt: false }
    const flakyVault: SecretVault = {
      encrypt: (value, context) => { if (state.failEncrypt) throw new Error('vault encrypt unavailable'); return baseVault.encrypt(value, context) },
      decrypt: (envelope, context) => { if (state.failDecrypt) throw new Error('vault decrypt unavailable'); return baseVault.decrypt(envelope, context) },
    }
    const store = new HostStore(file, cfg, flakyVault)
    const seeds: HostPayload[] = [
      { alias: 'v0', host: '10.0.0.1', user: 'u', auth: { kind: 'password', password: 'vpw0' } },
      { alias: 'v1', host: '10.0.0.2', user: 'u', auth: { kind: 'key', keyPath: '~/k/v1', passphrase: 'vkey-pass' } },
      { alias: 'v2', host: '10.0.0.3', user: 'u', auth: { kind: 'password', password: 'vpw2' } },
    ]
    let model: SshHostEntry[] = seeds.map(p => refCreateEntry(p, store.create(p).createdAt))
    const atomicMatches = (got: unknown, exp: unknown): boolean => isDeepStrictEqual(got, exp)
    type AtomicView = { threw: boolean; diskBytes: string; duringOk: boolean; recovered: unknown[]; freshReload: unknown[]; corruptCount: number; tmpCount: number }
    const rng = createPrng(0x15a15a)
    // When operations fail mid-save on encrypt or mid-load on decrypt, state stays at model
    let lastExp: AtomicView = { threw: true, diskBytes: '', duringOk: true, recovered: cleanEntries(model), freshReload: cleanEntries(model), corruptCount: 0, tmpCount: 0 }
    for (let i = 0; i < RUNS; i += 1) {
      const op = rng.pick(['update', 'create', 'delete'] as const)
      const phase = rng.bool() ? 'encrypt' : 'decrypt'
      if (phase === 'encrypt') expect(store.list()).toHaveLength(3)
      else {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { hosts: Array<Record<string, unknown>> }
        raw.hosts[0]!['location'] = 'ext-loc-' + i
        writeFileSync(file, JSON.stringify(raw, null, 2) + '\n  ', 'utf8')
        // NTFS lazily updates directory-entry mtime; advance it explicitly so cache reload is deterministic.
        utimesSync(file, new Date(Date.now() + i * 50), new Date(Date.now() + i * 50))
        model = model.map((m, idx) => (idx === 0 ? { ...m, location: 'ext-loc-' + i } : m))
      }
      const beforeBytes = readFileSync(file, 'utf8')
      let res: Captured<unknown> = { ok: false }
      let during: Captured<SshHostEntry[]> = { ok: false }
      try {
        if (phase === 'encrypt') state.failEncrypt = true
        else state.failDecrypt = true
        const runOp = () => op === 'update'
          ? store.update(model[0]!.alias, { port: 2200 + i, description: 'd' + i })
          : op === 'create'
            ? store.create({ alias: 'never-' + i, host: '10.1.1.1', user: 'u', auth: { kind: 'password', password: 'npw' } })
            : store.delete(model[0]!.alias)
        res = capture(runOp)
        during = capture(() => store.list())
      } finally {
        state.failEncrypt = false
        state.failDecrypt = false
      }
      const afterBytes = readFileSync(file, 'utf8')
      const entries = readdirSync(dir)
      const got: AtomicView = {
        threw: !res.ok, diskBytes: afterBytes, duringOk: during.ok,
        recovered: cleanEntries(store.list()),
        freshReload: cleanEntries(new HostStore(file, cfg, createTestSecretVault(keyStore)).list()),
        corruptCount: entries.filter(n => n.includes('.corrupt-')).length, tmpCount: entries.filter(n => n.includes('.tmp-')).length,
      }
      const exp: AtomicView = { threw: true, diskBytes: beforeBytes, duringOk: phase === 'encrypt', recovered: cleanEntries(model), freshReload: cleanEntries(model), corruptCount: 0, tmpCount: 0 }
      expect(got.diskBytes).toBe(beforeBytes)
      expect(got.duringOk).toBe(exp.duringOk)
      expect(atomicMatches(got, exp)).toBe(true)
      lastExp = exp
    }
    // Then half-written bytes and quarantine-on-vault-outage mutants fail the oracle
    expect(lastExp.recovered).toHaveLength(3)
    const mutant1: AtomicView = { ...lastExp, diskBytes: lastExp.diskBytes + ' ' }
    const mutant2: AtomicView = { ...lastExp, corruptCount: 1 }
    expect(atomicMatches(mutant1, lastExp)).toBe(false)
    expect(atomicMatches(mutant2, lastExp)).toBe(false)
  })
})
