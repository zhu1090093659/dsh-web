import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { forAll, createPrng } from '../../../shared/testing/pbt.ts'
import { posixPathForShell, posixShellEnv, runPosixSh } from '../../../shared/testing/posix-shell.ts'
import { parseSessionJsonl, sliceSessionPage } from '../src/remote-projects/session-parser.ts'
import {
  buildActiveRemoteTurnsCommand,
  buildImageReadStdin,
  buildIndexCacheCheckCommand,
  buildIndexProbeStdin,
  buildRemoteTurnCancelCommand,
  buildRemoteTurnCommand,
  buildRemoteTurnStdin,
  buildRemoteWorkerScript,
  buildSessionReadStdin,
  decodeFramedEnvelope,
  decodeIndexCacheCheck,
  INDEX_PROBE_CACHE_FILE,
  satisfiesDshVersionRange,
  type RemoteImageReadOutput,
  type RemoteIndexProbeInput,
  type RemoteIndexProbeOutput,
  type RemoteSessionReadOutput,
} from '../src/remote-projects/remote-scripts.ts'

const requireModule = createRequire(join(process.cwd(), 'package.json'))
const nodeSemver = requireModule('semver') as { satisfies: (v: string, r: string, o?: { includePrerelease?: boolean }) => boolean }

const tempDirs: string[] = []
const liveChildren: ChildProcess[] = []

afterEach(async () => {
  for (const child of liveChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      child.once('close', () => resolve())
    })
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackChild(child: ChildProcess): ChildProcess {
  liveChildren.push(child)
  return child
}

function writeExecutable(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  chmodSync(filePath, 0o755)
}

function runSh(command: string, env?: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const res = runPosixSh(command, { timeoutMs: 20_000, ...(env !== undefined ? { env } : {}) })
  return { status: res.status, stdout: res.stdout.toString('utf8'), stderr: res.stderr.toString('utf8') }
}

function runNodeStdin(stdin: string, env?: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ['-'], {
    windowsHide: true,
    input: stdin,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    env: env ? { ...process.env, ...env } : process.env,
  })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

function seedIndexFixture(home: string): { sessionPath: string; dshBin: string } {
  const projectPath = '/srv/cache-hardening'
  const sessionId = 'sess-cache-hardening'
  const sessionDir = join(home, 'sessions', '--srv-cache-hardening--', sessionId)
  const pcDir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(pcDir, { recursive: true })
  mkdirSync(join(home, 'profiles'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { workspaceIds: ['ws-1'], pinnedSessionIds: [], archivedSessionIds: [] },
    tables: { workspaces: { 'ws-1': { path: projectPath, title: 'cache-hardening', sessionIds: [sessionId] } } },
  }))
  writeFileSync(join(pcDir, sessionId + '.json'), JSON.stringify({
    record: { identity: { cwd: projectPath, createdAt: 1700000000000 }, rows: { title: { val: 'Before title' } } },
  }))
  const sessionPath = join(sessionDir, 'session.v4.jsonl')
  writeFileSync(sessionPath, [
    JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1700000000000, cwd: projectPath }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 1700000001000, data: { content: 'hello' } }),
    '',
  ].join('\n'))
  const dshBin = join(home, '..', 'fake-dsh-bin')
  writeExecutable(dshBin, '#!/bin/sh\nexit 0\n')
  return { sessionPath, dshBin }
}

describe('remote-scripts hardening: index cache snapshot and stamp check', () => {
  it('operator aggregating a device excludes its native mirror sessions and refreshes when the mirror registry changes', () => {
    // Given a native session and a local mirror of a session owned by another device
    const root = makeTempDir('dsh-ssh-mirror-probe-')
    const home = join(root, 'home')
    const { sessionPath, dshBin } = seedIndexFixture(home)
    const mirrorId = 'sess-cache-hardening-a1b2c3d4'
    const mirrorDir = join(home, 'sessions', '--srv-cache-hardening--', mirrorId)
    mkdirSync(mirrorDir, { recursive: true })
    writeFileSync(join(mirrorDir, 'session.v4.jsonl'), readFileSync(sessionPath, 'utf8').replaceAll('sess-cache-hardening', mirrorId))
    const workspacePath = join(home, 'storages', 'workspace.json')
    const workspace = JSON.parse(readFileSync(workspacePath, 'utf8')) as { tables: { workspaces: Record<string, { sessionIds: string[] }> } }
    workspace.tables.workspaces['ws-1']!.sessionIds.push(mirrorId)
    writeFileSync(workspacePath, JSON.stringify(workspace))
    const registryPath = join(home, 'dsh-ssh-mirrors.json')
    const registry = { version: 1, sessions: { [mirrorId]: { localId: mirrorId, alias: 'local1', remoteId: 'sess-cache-hardening', remoteEventCount: 1 } } }
    writeFileSync(registryPath, JSON.stringify(registry))
    const registryMtime = new Date(1_700_000_000_000)
    utimesSync(registryPath, registryMtime, registryMtime)
    const input: RemoteIndexProbeInput = { dshHome: home, dshBin, pinnedProjects: [], maxSessionsPerProject: 60 }

    // When the remote index is scanned
    const first = runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '' })
    const firstPayload = decodeFramedEnvelope<RemoteIndexProbeOutput>(Buffer.from(first.stdout, 'utf8')).payload

    // Then only the native session is returned, and the cache recognizes the registry as an input
    expect(first.status).toBe(0)
    expect(firstPayload.projects?.flatMap(project => project.sessions.map(session => session.id))).toEqual(['sess-cache-hardening'])
    expect(firstPayload.ungroupedSessions).toEqual([])
    const cacheCheck = buildIndexCacheCheckCommand({ dshHome: home, dshBin })
    expect(decodeIndexCacheCheck(runSh(cacheCheck).stdout, input)?.status).toBe('fresh')
    const registryStat = statSync(registryPath)
    registry.sessions[mirrorId]!.remoteEventCount = 2
    writeFileSync(registryPath, JSON.stringify(registry))
    utimesSync(registryPath, registryStat.atime, registryStat.mtime)
    const rewrittenRegistryStat = statSync(registryPath)
    expect(rewrittenRegistryStat.size).toBe(registryStat.size)
    expect(Math.trunc(rewrittenRegistryStat.mtimeMs)).toBe(Math.trunc(registryStat.mtimeMs))
    expect(decodeIndexCacheCheck(runSh(cacheCheck).stdout, input)?.status).toBe('stale')
    const second = runNodeStdin(buildIndexProbeStdin({ ...input, previousFingerprint: firstPayload.fingerprint }), { DSH_HOME: '' })
    const secondPayload = decodeFramedEnvelope<RemoteIndexProbeOutput>(Buffer.from(second.stdout, 'utf8')).payload
    expect(secondPayload.unchanged).toBe(false)
    expect(secondPayload.fingerprint).not.toBe(firstPayload.fingerprint)
    expect(secondPayload.projects?.flatMap(project => project.sessions.map(session => session.id))).toEqual(['sess-cache-hardening'])
  })

  it('operator aggregating a device with a malformed mirror registry still gets its native sessions', () => {
    // Given a native session and an unreadable mirror registry
    const root = makeTempDir('dsh-ssh-mirror-malformed-')
    const home = join(root, 'home')
    const { dshBin } = seedIndexFixture(home)
    writeFileSync(join(home, 'dsh-ssh-mirrors.json'), '{not json')
    const input: RemoteIndexProbeInput = { dshHome: home, dshBin, pinnedProjects: [], maxSessionsPerProject: 60 }

    // When the remote index is scanned
    const probe = runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '' })
    const payload = decodeFramedEnvelope<RemoteIndexProbeOutput>(Buffer.from(probe.stdout, 'utf8')).payload

    // Then the malformed optional registry does not fail or hide the native inventory
    expect(probe.status).toBe(0)
    expect(payload.ok).toBe(true)
    expect(payload.projects?.flatMap(project => project.sessions.map(session => session.id))).toEqual(['sess-cache-hardening'])
  })

  it('operator running a full probe writes a snapshot with mtime at or before scan start and a stamp check that hits fresh', () => {
    // Given a seeded remote home and input for a full probe
    const root = makeTempDir('dsh-ssh-cache-mtime-')
    const home = join(root, 'home')
    const { sessionPath, dshBin } = seedIndexFixture(home)
    const input: RemoteIndexProbeInput = { dshHome: posixPathForShell(home), dshBin: posixPathForShell(dshBin), pinnedProjects: [], maxSessionsPerProject: 60 }
    const beforeProbeMs = Date.now()
    // When the real probe runs and the shell stamp check runs right after
    const probe = runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '' })
    const cachePath = join(home, INDEX_PROBE_CACHE_FILE)
    const cacheStat = statSync(cachePath)
    const stampStat = statSync(cachePath + '.stamp')
    const check = runSh(buildIndexCacheCheckCommand(input))
    // Then the snapshot is 0600, its mtime is <= scan start, and decodeIndexCacheCheck returns fresh
    expect(probe.status).toBe(0)
    if (process.platform !== 'win32') expect(cacheStat.mode & 0o777).toBe(0o600)
    expect(cacheStat.mtimeMs).toBeLessThanOrEqual(beforeProbeMs)
    expect(stampStat.mtimeMs).toBeGreaterThanOrEqual(beforeProbeMs)
    expect(cacheStat.size).toBeLessThanOrEqual(1048576)
    const payload = decodeFramedEnvelope<RemoteIndexProbeOutput>(Buffer.from(probe.stdout, 'utf8')).payload
    expect(payload.ok).toBe(true)
    expect(check.status).toBe(0)
    const verdict = decodeIndexCacheCheck(check.stdout, input)
    expect(verdict).toEqual({ status: 'fresh', payload: expect.objectContaining({ fingerprint: payload.fingerprint, ok: true }) })
    expect(existsSync(sessionPath)).toBe(true)
  })

  it('operator editing an input with backdated or equal mtime still gets stale through ctime comparison', () => {
    // Given a written probe snapshot whose reference stamp is recorded
    const root = makeTempDir('dsh-ssh-cache-ctime-')
    const home = join(root, 'home')
    const { sessionPath, dshBin } = seedIndexFixture(home)
    const input: RemoteIndexProbeInput = { dshHome: posixPathForShell(home), dshBin: posixPathForShell(dshBin), pinnedProjects: [], maxSessionsPerProject: 60 }
    runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '' })
    const checkCmd = buildIndexCacheCheckCommand(input)
    const freshBefore = runSh(checkCmd)
    // When the input content changes but its mtime is backdated far before the scan start
    writeFileSync(sessionPath, readFileSync(sessionPath, 'utf8') + '\n')
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(sessionPath, old, old)
    const afterBackdate = runSh(checkCmd)
    // Then utimes backdating cannot hide the write because ctime advanced past the stamp
    expect(freshBefore.status).toBe(0)
    expect(freshBefore.stdout.trim()).toContain('DSH_SSH_PROBE_CACHE:fresh')
    expect(afterBackdate.status).toBe(0)
    expect(decodeIndexCacheCheck(afterBackdate.stdout, input)).toEqual({ status: 'stale' })
    // And even restoring mtime to exactly the reference stamp time (equal mtime) stays stale via ctime
    const stampSec = statSync(join(home, INDEX_PROBE_CACHE_FILE) + '.stamp').mtimeMs / 1000
    const exactStamp = new Date(Math.floor(stampSec * 1000))
    utimesSync(sessionPath, exactStamp, exactStamp)
    const equalMtime = runSh(checkCmd)
    expect(equalMtime.status).toBe(0)
    expect(equalMtime.stdout.trim()).toBe('DSH_SSH_PROBE_CACHE:stale')
  })

  it('operator modifying an input during the scan window after scan start gets stale even with mtime older than snapshot write time', () => {
    // Given a completed probe whose scan-start stamp and snapshot write time are known
    const root = makeTempDir('dsh-ssh-cache-toctou-')
    const home = join(root, 'home')
    const { sessionPath, dshBin } = seedIndexFixture(home)
    const input: RemoteIndexProbeInput = { dshHome: posixPathForShell(home), dshBin: posixPathForShell(dshBin), pinnedProjects: [], maxSessionsPerProject: 60 }
    runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '' })
    const stampMs = statSync(join(home, INDEX_PROBE_CACHE_FILE) + '.stamp').mtimeMs
    // When the input is modified with mtime 50ms after scan start (inside scan window, older than snapshot write completion)
    writeFileSync(sessionPath, readFileSync(sessionPath, 'utf8').replace('hello', 'ProjAfter'))
    const duringScan = new Date(stampMs + 50)
    utimesSync(sessionPath, duringScan, duringScan)
    const check = runSh(buildIndexCacheCheckCommand(input))
    // Then the stamp check reports stale instead of fresh
    expect(statSync(sessionPath).mtimeMs).toBeGreaterThan(stampMs)
    expect(check.status).toBe(0)
    expect(decodeIndexCacheCheck(check.stdout, input)).toEqual({ status: 'stale' })
  })

  it('operator upgrading a symlinked dsh target in place without replacing the symlink gets stale via find -H', () => {
    // Given a dshBin symlink pointing to a real binary file
    const root = makeTempDir('dsh-ssh-cache-symlink-')
    const home = join(root, 'home')
    const { dshBin } = seedIndexFixture(home)
    const realDsh = join(root, 'real-dsh-target')
    writeExecutable(realDsh, '#!/bin/sh\nexit 0\n')
    const linkDsh = join(root, 'dsh-link')
    symlinkSync(realDsh, linkDsh)
    const input: RemoteIndexProbeInput = { dshHome: posixPathForShell(home), dshBin: posixPathForShell(linkDsh), pinnedProjects: [], maxSessionsPerProject: 60 }
    runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '' })
    const checkCmd = buildIndexCacheCheckCommand(input)
    const freshCheck = runSh(checkCmd)
    // When the symlink target is rewritten in place and its mtime is backdated to hide the edit
    writeFileSync(realDsh, '#!/bin/sh\necho upgraded\nexit 0\n')
    const past = new Date(Date.now() - 3_600_000)
    utimesSync(realDsh, past, past)
    const afterUpgrade = runSh(checkCmd)
    // Then -H follows $D to the target and the shell command emits stale
    expect(freshCheck.stdout.trim()).toContain('DSH_SSH_PROBE_CACHE:fresh')
    expect(afterUpgrade.status).toBe(0)
    expect(afterUpgrade.stdout.trim()).toBe('DSH_SSH_PROBE_CACHE:stale')
    expect(existsSync(linkDsh)).toBe(true)
    expect(existsSync(dshBin)).toBe(true)
  })

  it('operator writing multi-byte UTF-8 snapshots enforces the 1 MiB byte cap and deletes any prior snapshot when oversized', () => {
    // Given a first probe that persists a small valid snapshot
    const root = makeTempDir('dsh-ssh-cache-bytes-')
    const home = join(root, 'home')
    seedIndexFixture(home)
    const input: RemoteIndexProbeInput = { dshHome: home, dshBin: undefined, pinnedProjects: [], maxSessionsPerProject: 60 }
    const first = runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '', PATH: process.env.PATH ?? '' })
    const cachePath = join(home, INDEX_PROBE_CACHE_FILE)
    const stampPath = cachePath + '.stamp'
    // When a second probe produces a payload under 1 MiB in UTF-16 code units but over 1 MiB in UTF-8 bytes
    const bigCjk = '\u{4e2d}'.repeat(360_000)
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      global: { workspaceIds: ['ws-1'], pinnedSessionIds: [], archivedSessionIds: [] },
      tables: { workspaces: { 'ws-1': { path: '/srv/cache-hardening', title: bigCjk, sessionIds: ['sess-cache-hardening'] } } },
    }))
    const second = runNodeStdin(buildIndexProbeStdin(input), { DSH_HOME: '', PATH: process.env.PATH ?? '' })
    const secondPayload = decodeFramedEnvelope<RemoteIndexProbeOutput>(Buffer.from(second.stdout, 'utf8')).payload
    const jsonUtf16Length = JSON.stringify(secondPayload).length
    const jsonUtf8Length = Buffer.byteLength(JSON.stringify(secondPayload), 'utf8')
    // Then the oversized snapshot was not written and the previous cache and stamp were removed
    expect(first.status).toBe(0)
    expect(second.status).toBe(0)
    expect(secondPayload.ok).toBe(true)
    expect(jsonUtf16Length).toBeLessThan(1048576)
    expect(jsonUtf8Length).toBeGreaterThan(1048576)
    expect(existsSync(cachePath)).toBe(false)
    expect(existsSync(stampPath)).toBe(false)
  })

  it('operator relying on worker short-circuit TTL gets expiry from monotonic time even when wall clock rolls back', () => {
    // Given the worker probeCtx extracted from buildRemoteWorkerScript and an injected monotonic clock
    const worker = buildRemoteWorkerScript()
    const start = worker.indexOf('const __wfs = require(')
    const end = worker.indexOf('function __send(id, obj) {')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    let monoMs = 1_000
    let wallMs = 1_700_000_000_000
    const sandbox: Record<string, unknown> = {
      require: (id: string) => requireModule(id),
      __makeIndexProbe: () => ({}),
      __makeSessionRead: () => ({}) ,
      probeCacheInputKey: (i: unknown) => JSON.stringify(i),
      process: { hrtime: { bigint: () => BigInt(Math.round(monoMs * 1_000_000)) } },
      Date: { now: () => wallMs },
    }
    const script = worker.slice(start, end) + '\n;globalThis.__ctx = __probeCtx; globalThis.__arm = __armWatchers; globalThis.__close = function() { for (const w of __watchers) { try { w.close(); } catch {} } };'
    const vm = requireModule('node:vm') as { runInNewContext: (code: string, ctx: Record<string, unknown>) => unknown }
    vm.runInNewContext(script, sandbox)
    const home = join(makeTempDir('dsh-ssh-ttl-'), 'home')
    for (const rel of ['sessions', 'storages', 'profiles']) mkdirSync(join(home, rel), { recursive: true })
    const ctx = (sandbox as { __ctx: { beginScan: () => unknown; endScan: (t: unknown, i: unknown, r: unknown) => void; tryShortCircuit: (i: unknown) => { unchanged?: boolean } | null } }).__ctx
    const arm = (sandbox as { __arm: (i: unknown) => void }).__arm
    const closeWatchers = (sandbox as { __close: () => void }).__close
    const input = { dshHome: home, pinnedProjects: [], previousFingerprint: 'fp-1' }
    try {
      arm(input)
    // When endScan records a probe and wall clock jumps back 1 hour while monotonic advances 10 seconds
    ctx.endScan(ctx.beginScan(), input, { ok: true, unchanged: false, fingerprint: 'fp-1', hostTurnAvailable: false, hostTurnPresetsAvailable: false })
    wallMs -= 3_600_000
    monoMs += 10_000
    const withinTtl = ctx.tryShortCircuit(input)
    // Then short-circuit still hits within 30 monotonic seconds despite the wall-clock rollback
    expect(withinTtl?.unchanged).toBe(true)
    // When monotonic time advances past 30 seconds while wall clock is still 1 hour behind
    monoMs += 21_000
      const afterTtl = ctx.tryShortCircuit(input)
      // Then TTL expires by monotonic elapsed time instead of never expiring on negative wall delta
      expect(afterTtl).toBeNull()
    } finally {
      closeWatchers()
    }
  })
})

describe('remote-scripts hardening: satisfiesDshVersionRange differential parity', () => {
  it('operator checking known hyphen and comma counterexamples gets node-semver results from both host and self-contained embedded source', () => {
    // Given counterexamples where floor/ceiling and comma handling previously diverged from node-semver
    const cases: Array<[string, string]> = [
      ['1.2.3-alpha', '1.2.3-rc.1 - 2.0.0'],
      ['2.0.0', '1.2.3 - 2.0.0-rc.1'],
      ['1.5.0', '>=1.0.0,<2.0.0'],
      ['1.2.3', '>=1.0.0,<2.0.0'],
      ['1.2.3-alpha', '1.2.3 - 2.0.0'],
      ['2.0.0-rc.1', '1.2.3 - 2.0.0'],
      ['1.2.3-rc.1', '1.2.3 - 1.2.3'],
      ['0.0.0-alpha', '>=0.0.0'],
      ['1.2.3', '1.2.3,'],
      ['1.2.3', '==1.2.3'],
      ['1.2.3', '1.2.3 || garbage'],
    ]
    const vm = requireModule('node:vm') as { runInNewContext: (code: string, ctx: Record<string, unknown>) => (v: string, r: string) => boolean }
    const embeddedFn = vm.runInNewContext('(' + satisfiesDshVersionRange.toString() + ')', {})
    // When evaluating on host and on the standalone function source embedded into the remote launcher
    const hostResults = cases.map(([v, r]) => satisfiesDshVersionRange(v, r))
    const embeddedResults = cases.map(([v, r]) => embeddedFn(v, r))
    const semverResults = cases.map(([v, r]) => nodeSemver.satisfies(v, r, { includePrerelease: true }))
    // Then every path agrees exactly with semver includePrerelease: true
    expect(hostResults).toEqual(semverResults)
    expect(embeddedResults).toEqual(semverResults)
  })

  it('operator generating 30000 random versions and ranges sees satisfiesDshVersionRange match node-semver with zero mismatches', () => {
    // Given a deterministic PRNG generating versions and rich range syntaxes including hyphens, carets, tildes, commas and ||
    const rng = createPrng(0x51a7e)
    const prePool = ['', '-alpha', '-alpha.1', '-rc.1', '-rc.10', '-0', '-0.1', '-1', '-beta.2', '-x-y']
    const genPre = () => rng.pick(prePool)
    const genVer = () => {
      const maj = rng.int(0, 3)
      return (rng.bool(0.15) ? 'v' : '') + maj + '.' + rng.int(0, 3) + '.' + rng.int(0, 3) + genPre() + (rng.bool(0.1) ? '+b' + rng.int(0, 2) : '')
    }
    const genPart = () => {
      const M = rng.pick(['0', '1', '2', '3', '*', 'x'])
      const m = rng.pick(['0', '1', '2', '3', '*', 'x'])
      const p = rng.pick(['0', '1', '2', '3', '*', 'x'])
      let s = rng.bool(0.75) ? M : M + '.' + m
      if (rng.bool(0.55)) s += '.' + p
      if (rng.bool(0.25)) s += genPre()
      if (rng.bool(0.12)) s = rng.pick(['v', '=']) + s
      return s
    }
    const genAtom = () => rng.pick(['', '>=', '<=', '>', '<', '=', '^', '~', '~>']) + (rng.bool(0.15) ? ' ' : '') + genPart()
    const genClause = () => {
      if (rng.bool(0.32)) return genPart() + ' - ' + genPart()
      const count = rng.int(1, 3)
      const parts: string[] = []
      for (let i = 0; i < count; i += 1) parts.push(genAtom())
      return parts.join(rng.pick([' ', ' ', '  ']))
    }
    const versionPool: string[] = []
    for (let i = 0; i < 400; i += 1) versionPool.push(genVer())
    versionPool.push('0.0.0', '0.0.0-0', '1.0.0-alpha', '1.2.3', '2.0.0-rc.1', '2.0.0')
    const rangePool: string[] = ['', '*', '>=1.0.0,<2.0.0', '1.2.3-rc.1 - 2.0.0', '1.2.3 - 2.0.0-rc.1', '<0.0.0-0', '>=0.0.0']
    for (let i = 0; i < 3000; i += 1) {
      let r = genClause()
      if (rng.bool(0.3)) r += rng.pick([' || ', '||']) + genClause()
      if (rng.bool(0.08)) r += ',<3.0.0'
      if (rng.bool(0.05)) r = r + ' || '
      rangePool.push(r)
    }
    // When comparing 30,000 pairs against semver.satisfies with includePrerelease: true
    const mismatches: Array<{ v: string; r: string; got: boolean; want: boolean }> = []
    for (let i = 0; i < 30_000; i += 1) {
      const v = rng.pick(versionPool)
      const r = rng.pick(rangePool)
      const got = satisfiesDshVersionRange(v, r)
      const want = nodeSemver.satisfies(v, r, { includePrerelease: true })
      if (got !== want && mismatches.length < 20) mismatches.push({ v, r, got, want })
    }
    // Then all 30,000 random comparisons match node-semver exactly (wall-clock timing lives in benchmarks)
    expect(mismatches).toEqual([])
  }, 45000)

  it('operator running forAll over hyphen caret tilde comparator and comma ranges matches node-semver for 4000 shrinking runs', () => {
    // Given a forAll arbitrary over structured ranges plus comma-injected ranges
    const arbRange = {
      generate(rng: { int: (a: number, b: number) => number; pick: <T>(items: readonly T[]) => T; bool: (p?: number) => boolean }, _size: number) {
        const vs = ['0.3.0-rc.4', '0.3.0', '1.2.3-alpha', '1.2.3', '1.2.3-rc.1', '2.0.0-rc.1', '2.0.0', '0.0.1-alpha']
        const v = rng.pick(vs)
        const parts = ['0', '0.3', '1.2', '1.2.3', '1.2.3-rc.1', '2.0.0-rc.1', '2.0.x', '1.x', '*']
        const op = rng.pick(['', '>=', '<=', '>', '<', '=', '^', '~'])
        const head = rng.bool(0.3) ? rng.pick(parts) + ' - ' + rng.pick(parts) : op + rng.pick(parts)
        const range = rng.bool(0.35) ? head + ' || ' + rng.pick(['>=0.3.0', '<1.0.0', '~1.2.3', '^0.3.0-rc.4']) : head
        return { v, r: rng.bool(0.15) ? range + ',1.0.0' : range }
      },
    }
    // When running 4000 cases
    const report = forAll(arbRange, ({ v, r }) => satisfiesDshVersionRange(v, r) === nodeSemver.satisfies(v, r, { includePrerelease: true }), { seed: 0x9e3779b9, runs: 4000 })
    // Then all 4000 runs pass
    expect(report.passed).toBe(4000)
  })
})

function runSessionRead(dshHome: string, sessionId: string, filePath: string): RemoteSessionReadOutput {
  const stdin = buildSessionReadStdin({
    dshHome,
    sessionId,
    filePath,
    limit: 50,
    maxToolChars: 4096,
    maxTextChars: 64000,
    maxRawBytes: 4 * 1024 * 1024,
  })
  const res = runNodeStdin(stdin, { DSH_HOME: '' })
  expect(res.status).toBe(0)
  return decodeFramedEnvelope<RemoteSessionReadOutput>(Buffer.from(res.stdout, 'utf8')).payload
}

describe('remote-scripts hardening: session projection and image lookup parity', () => {
  it('operator reading context sources with empty strings gets nonEmpty fallbacks and omitted keys matching local parser', () => {
    // Given a session log with empty optional context strings and fallback label / senderId values
    const home = join(makeTempDir('dsh-ssh-ctx-nonempty-'), 'home')
    const sessionId = 'sess-ctx-nonempty'
    const dir = join(home, 'sessions', 'ws-ctx', sessionId)
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, 'session.v4.jsonl')
    const lines = [
      JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1700000000000, cwd: '/srv/ctx' }),
      JSON.stringify({ type: 'user/message', seq: 1, time: 100, data: { content: 'first trigger', source: { kind: 'agent-message', form: '', name: '', summary: '', senderName: '', label: 'Fallback Label', senderSessionId: '', senderId: 'sender-42', changes: [{ path: 'a.ts', action: '' }, { path: '', action: 'write' }, { path: 'b.ts', action: 'edit' }], references: [{ label: '' }, { label: 'R1' }, { label: 'R1' }], stopReason: '', provider: '' } } }),
      JSON.stringify({ type: 'user/message', seq: 2, time: 200, data: { content: 'second trigger', source: { kind: 'team-message', form: '  ', senderName: 'Alice', label: 'LabelB', senderSessionId: 'ss-1', senderId: 's-2' } } }),
      JSON.stringify({ type: 'user/message', seq: 3, time: 300, data: { content: 'third trigger', source: { kind: 'schedule', senderName: '', label: '', senderSessionId: '', senderId: '' } } }),
    ].join('\n') + '\n'
    writeFileSync(filePath, lines, 'utf8')
    // When the remote projection runs and local parseSessionJsonl projects the same text
    const remote = runSessionRead(home, sessionId, filePath)
    const local = parseSessionJsonl(lines, { maxToolChars: 4096, maxTextChars: 64000 })
    const remoteContexts = (remote.items ?? []).map(it => JSON.parse(JSON.stringify(it.context)))
    const localContexts = local.items.map(it => JSON.parse(JSON.stringify(it.context)))
    // Then remote contexts equal local contexts and follow the explicit nonEmpty specification
    expect(remote.ok).toBe(true)
    expect(remoteContexts).toEqual(localContexts)
    expect(remoteContexts).toEqual([
      { kind: 'agent-message', changes: [{ path: 'a.ts' }, { path: 'b.ts', action: 'edit' }], labels: ['R1'], senderSessionId: 'sender-42', senderName: 'Fallback Label' },
      { kind: 'team-message', form: '  ', senderSessionId: 'ss-1', senderName: 'Alice' },
      { kind: 'schedule' },
    ])
  })

  it('operator reading a session with no model omits model in wire JSON and matches local sliceSessionPage on ordinary logs', () => {
    // Given a versioned session log with ordinary events and no model in header or projcache
    const home = join(makeTempDir('dsh-ssh-model-none-'), 'home')
    const sessionId = 'sess-no-model'
    const dir = join(home, 'sessions', 'ws-plain', sessionId)
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, 'session.v6.jsonl')
    const lines = [
      JSON.stringify({ type: 'session', version: 6, id: sessionId, createdAt: 1700000000000, cwd: '/srv/plain' }),
      JSON.stringify({ type: 'session/title', seq: 1, time: 1000, data: { title: 'Plain session' } }),
      JSON.stringify({ type: 'turn/start', seq: 2, time: 1100, data: { turn: 1 } }),
      JSON.stringify({ type: 'user/message', seq: 3, time: 1200, data: { content: [{ type: 'text', text: 'run please' }], source: { kind: 'user' } } }),
      JSON.stringify({ type: 'user/message', seq: 4, time: 1250, data: { content: 'ctx note', source: { kind: 'agent-message', form: 'note', senderName: 'Bot' } } }),
      JSON.stringify({ type: 'assistant/message', seq: 5, time: 1300, data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 4 }, message: { content: [{ type: 'text', text: 'on it' }] } } }),
      JSON.stringify({ type: 'turn/end', seq: 6, time: 1400, data: { turn: 1, reason: { kind: 'completed' } } }),
    ].join('\n') + '\n'
    writeFileSync(filePath, lines, 'utf8')
    // When remote session read and local sliceSessionPage produce pages
    const remote = runSessionRead(home, sessionId, filePath)
    const localParsed = parseSessionJsonl(lines, { maxToolChars: 4096, maxTextChars: 64000 })
    const transport = { mode: 'remote-projected' as const, compressed: false, wireBytes: 10, durationMs: 1 }
    const localPage = sliceSessionPage(localParsed, { alias: 'box', sessionId, fileVersion: remote.fileVersion, limit: 50, transport })
    const wireRemote = JSON.parse(JSON.stringify(remote)) as RemoteSessionReadOutput
    const remotePage = {
      alias: 'box', sessionId, cwd: wireRemote.cwd, title: wireRemote.title, fileVersion: wireRemote.fileVersion,
      ...(wireRemote.workingDirectory !== undefined ? { workingDirectory: wireRemote.workingDirectory } : {}),
      ...(wireRemote.workingDirectoryHost !== undefined ? { workingDirectoryHost: wireRemote.workingDirectoryHost } : {}),
      unchanged: false, items: wireRemote.items ?? [], earliestSeq: wireRemote.earliestSeq ?? null, latestSeq: wireRemote.latestSeq ?? null,
      hasMoreBefore: Boolean(wireRemote.hasMoreBefore), totalItems: wireRemote.totalItems ?? 0, running: Boolean(wireRemote.running),
      ...(wireRemote.model !== undefined ? { model: wireRemote.model } : {}),
      ...(wireRemote.provider !== undefined ? { provider: wireRemote.provider } : {}),
      ...(wireRemote.reasoningEffort !== undefined ? { reasoningEffort: wireRemote.reasoningEffort } : {}),
      ...(wireRemote.permissionMode !== undefined ? { permissionMode: wireRemote.permissionMode } : {}),
      ...(wireRemote.stats !== undefined ? { stats: wireRemote.stats } : {}),
      turns: wireRemote.turns ?? [],
      ...(wireRemote.todos !== undefined ? { todos: wireRemote.todos } : {}),
      ...(wireRemote.contextWindow !== undefined ? { contextWindow: wireRemote.contextWindow } : {}),
      transport,
    }
    // Then model is undefined on remote payload, omitted in wire JSON, and page JSON deep-equals local page JSON
    expect(remote.ok).toBe(true)
    expect(remote.model).toBeUndefined()
    expect('model' in wireRemote).toBe(false)
    expect(JSON.parse(JSON.stringify(remotePage))).toEqual(JSON.parse(JSON.stringify(localPage)))
  })

  it('operator reading an inline image from a session.vN.jsonl log beyond v4 locates the file by locateSessionFile priority', () => {
    // Given a session directory containing session.v4.jsonl and a higher-priority session.v6.jsonl with inline PNG data
    const home = join(makeTempDir('dsh-ssh-img-ver-'), 'home')
    const sessionId = 'sess-img-versioned'
    const dir = join(home, 'sessions', 'ws-img', sessionId)
    mkdirSync(dir, { recursive: true })
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII='
    const v4Line = JSON.stringify({ type: 'user/message', seq: 5, time: 10, data: { content: [{ type: 'text', text: 'wrong file' }] } })
    const v6Line = JSON.stringify({ type: 'user/message', seq: 5, time: 10, data: { content: [{ type: 'image', data: 'data:image/png;base64,' + pngB64 }] } })
    writeFileSync(join(dir, 'session.v4.jsonl'), JSON.stringify({ type: 'session', version: 4, id: sessionId }) + '\n' + v4Line + '\n')
    writeFileSync(join(dir, 'session.v6.jsonl'), JSON.stringify({ type: 'session', version: 6, id: sessionId }) + '\n' + v6Line + '\n')
    // When image read targets seq 5 partIndex 0 without passing a hint path
    const res = runNodeStdin(buildImageReadStdin({ source: 'inline', dshHome: home, sessionId, seq: 5, partIndex: 0 }), { DSH_HOME: '' })
    const payload = decodeFramedEnvelope<RemoteImageReadOutput>(Buffer.from(res.stdout, 'utf8')).payload
    // Then it finds session.v6.jsonl rather than only session.v4.jsonl / session.jsonl
    expect(res.status).toBe(0)
    expect(payload.ok).toBe(true)
    expect(payload.mediaType).toBe('image/png')
    expect(payload.base64).toBe(pngB64)
  })

  it('operator reading an inline image when only session.jsonl exists still resolves the legacy filename', () => {
    // Given a session directory with only a legacy session.jsonl file
    const home = join(makeTempDir('dsh-ssh-img-legacy-'), 'home')
    const sessionId = 'sess-img-legacy'
    const dir = join(home, 'sessions', 'ws-img-legacy', sessionId)
    mkdirSync(dir, { recursive: true })
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII='
    writeFileSync(join(dir, 'session.jsonl'), JSON.stringify({ type: 'session', version: 1, id: sessionId }) + '\n' + JSON.stringify({ type: 'user/message', seq: 2, time: 10, data: { content: [{ type: 'image', data: 'data:image/png;base64,' + pngB64 }] } }) + '\n')
    // When image read runs against that legacy filename
    const res = runNodeStdin(buildImageReadStdin({ source: 'inline', dshHome: home, sessionId, seq: 2, partIndex: 0 }), { DSH_HOME: '' })
    const payload = decodeFramedEnvelope<RemoteImageReadOutput>(Buffer.from(res.stdout, 'utf8')).payload
    // Then it returns the decoded PNG bytes and image/png media type
    expect(res.status).toBe(0)
    expect(payload).toMatchObject({ ok: true, mediaType: 'image/png', base64: pngB64 })
  })
})

function procStartTicks(pid: number): string {
  const raw = readFileSync('/proc/' + pid + '/stat', 'utf8')
  return raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/)[19] ?? ''
}

function fakeTurnDshSource(): string {
  return [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const readline = require('node:readline');",
    "const logPath = process.env.FAKE_TURN_LOG || '';",
    'function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }',
    "const rl = readline.createInterface({ input: process.stdin });",
    "let sid = '';",
    "rl.on('line', (line) => {",
    "  if (!line.trim()) return;",
    '  const msg = JSON.parse(line);',
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/prompt') {",
    '    sid = msg.params.sessionId;',
    "    if (logPath) fs.appendFileSync(logPath, 'prompt:' + sid + '\\n');",
    "    send({ jsonrpc: '2.0', id: msg.id, result: {} });",
    "    send({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: sid, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } });",
    '    return;',
    "  }",
    "  if (msg.method === 'session/resume') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/wait') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'shutdown') { process.exit(0); }",
    '});',
  ].join('\n') + '\n'
}

function injectNodeSpawnShim(source: string): string {
  const marker = "const cp = require('node:child_process');"
  if (!source.includes(marker)) return source
  const shim = [
    "const __nodeCp = require('node:child_process');",
    "function __spawnTarget(file, args) { return file === process.execPath ? { file, args } : { file: process.execPath, args: [file, ...args] }; }",
    "const cp = {",
    "  spawn(file, args, options) { const target = __spawnTarget(file, args); return __nodeCp.spawn(target.file, target.args, Object.assign({}, options, { windowsHide: true })); },",
    "  spawnSync(file, args, options) { const target = __spawnTarget(file, args); return __nodeCp.spawnSync(target.file, target.args, Object.assign({}, options, { windowsHide: true })); },",
    "};",
  ].join('\n')
  return source.replace(marker, shim)
}

function windowsTurnScript(command: string): string {
  const embedded = /Buffer\.from\("([A-Za-z0-9+/=]+)","base64"\)/.exec(command)?.[1]
  if (embedded === undefined) throw new Error('turn command does not embed a base64 runner')
  let source = Buffer.from(embedded, 'base64').toString('utf8')
  const nested = /const LAUNCHER_SOURCE = Buffer\.from\('([A-Za-z0-9+/=]+)', 'base64'\)\.toString\('utf8'\);/.exec(source)
  if (nested !== null) {
    const runner = Buffer.from(nested[1]!, 'base64').toString('utf8')
    source = source.replace(nested[0], 'const LAUNCHER_SOURCE = ' + JSON.stringify(injectNodeSpawnShim(runner)) + ';')
  }
  return injectNodeSpawnShim(source)
}

function runDetachedTurn(root: string, dshHome: string, sessionId: string, runId: string, prompt: string) {
  const dshBin = join(root, 'fake-turn-dsh')
  writeExecutable(dshBin, fakeTurnDshSource())
  const promptLog = join(root, 'turn-prompts-' + runId + '.log')
  const input = { cwd: root, dshHome, dshBin: posixPathForShell(dshBin), sessionId, runId, provider: 'provider-a', model: 'model-a' }
  const stdin = buildRemoteTurnStdin(input, prompt)
  const env = { HOME: posixPathForShell(root), FAKE_TURN_LOG: posixPathForShell(promptLog) }
  if (process.platform === 'win32') {
    const scriptPath = join(root, 'runner-' + runId + '.cjs')
    writeFileSync(scriptPath, windowsTurnScript(buildRemoteTurnCommand(input)), 'utf8')
    const res = spawnSync(process.execPath, [scriptPath], { input: stdin, encoding: 'utf8', timeout: 20_000, env: posixShellEnv(env) , windowsHide: true })
    if (res.error) throw res.error
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', promptLog }
  }
  const res = runPosixSh(buildRemoteTurnCommand(input), { input: stdin, timeoutMs: 20_000, env })
  return { status: res.status, stdout: res.stdout.toString('utf8'), stderr: res.stderr.toString('utf8'), promptLog }
}

describe('remote-scripts hardening: cancel markers and PID identity', () => {
  it('operator cancelling by sessionId before any status.json exists writes a 0600 marker that cancels only that early turn and is consumed', () => {
    // Given a fresh dshHome whose dsh-ssh-turns has no status.json yet
    const root = makeTempDir('dsh-ssh-early-cancel-')
    const dshHome = join(root, 'dsh-home')
    mkdirSync(dshHome, { recursive: true })
    const sessionId = 'sess-early-cancel-e2e'
    // When CANCEL runs by sessionId alone before the runner starts
    const cancel = runSh(buildRemoteTurnCancelCommand({ dshHome, sessionId }))
    const parsed = JSON.parse(cancel.stdout.trim()) as { ok: boolean; signalled: number[]; markerWritten: boolean }
    const scDir = join(dshHome, 'dsh-ssh-turns', 'session-cancels')
    const files = readdirSync(scDir)
    const markerPath = join(scDir, files[0] ?? 'missing')
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { sessionId: string; requestedAt: number }
    // Then stdout reports ok with markerWritten true, and the session-scoped marker is 0600 inside a 0700 dir
    expect(cancel.status).toBe(0)
    expect(parsed).toEqual({ ok: true, signalled: [], markerWritten: true })
    expect(files).toHaveLength(1)
    if (process.platform !== 'win32') {
      expect(statSync(scDir).mode & 0o777).toBe(0o700)
      expect(statSync(markerPath).mode & 0o777).toBe(0o600)
    }
    expect(marker.sessionId).toBe(sessionId)
    expect(typeof marker.requestedAt).toBe('number')
    // When the runner starts afterwards for that session
    const firstRun = runDetachedTurn(root, dshHome, sessionId, 'run-early-1', 'must not run')
    // Then that turn exits 130 without executing the prompt, and the marker is consumed
    expect(firstRun.status, firstRun.stderr).toBe(130)
    const status1 = JSON.parse(readFileSync(join(dshHome, 'dsh-ssh-turns', 'run-early-1', 'status.json'), 'utf8')) as { done: boolean; exitCode: number }
    expect(existsSync(firstRun.promptLog)).toBe(false)
    expect(status1.done).toBe(true)
    expect(status1.exitCode).toBe(130)
    expect(readdirSync(scDir)).toEqual([])
    // And a later new turn on the same sessionId runs its prompt normally
    const secondRun = runDetachedTurn(root, dshHome, sessionId, 'run-later-2', 'allowed prompt')
    expect(secondRun.status).toBe(0)
    expect(readFileSync(secondRun.promptLog, 'utf8').trim()).toBe('prompt:' + sessionId)
  })

  it('operator starting a turn with a stale session-cancel marker older than the 5s window consumes it and runs normally', () => {
    // Given a stale session-cancel marker requested 60 seconds ago
    const root = makeTempDir('dsh-ssh-stale-scancel-')
    const dshHome = join(root, 'dsh-home')
    const sessionId = 'sess-stale-marker'
    const scDir = join(dshHome, 'dsh-ssh-turns', 'session-cancels')
    mkdirSync(scDir, { recursive: true })
    const crypto = requireModule('node:crypto') as { createHash: (alg: string) => { update: (s: string) => { digest: (enc: string) => string } } }
    const hash = crypto.createHash('sha256').update(sessionId).digest('hex')
    const markerPath = join(scDir, hash + '.json')
    writeFileSync(markerPath, JSON.stringify({ sessionId, requestedAt: Date.now() - 60_000 }), { mode: 0o600 })
    // When a new turn starts for that session
    const res = runDetachedTurn(root, dshHome, sessionId, 'run-stale-marker-1', 'fresh turn after window')
    // Then the stale marker is removed without cancelling this new turn
    expect(res.status).toBe(0)
    expect(existsSync(markerPath)).toBe(false)
    expect(readFileSync(res.promptLog, 'utf8').trim()).toBe('prompt:' + sessionId)
  })

  it.runIf(process.platform !== 'win32')('operator cancelling a stale status.json whose pidStart does not match a reused PID never signals the unrelated process', async () => {
    // Given an unrelated victim process spawned by this test and a status fixture naming its pid with a forged old pidStart
    const root = makeTempDir('dsh-ssh-pid-reuse-')
    const dshHome = join(root, 'dsh-home')
    const runDir = join(dshHome, 'dsh-ssh-turns', 'run-reused-1')
    mkdirSync(runDir, { recursive: true })
    const victim = trackChild(spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }))
    try {
      await once(victim, 'spawn', { signal: AbortSignal.timeout(5000) })
      const victimPid = victim.pid as number
      const forgedStart = String(Number(procStartTicks(victimPid)) + 5_000_000)
      writeFileSync(join(runDir, 'status.json'), JSON.stringify({
        pid: victimPid, pidStart: forgedStart, childPid: victimPid, childStart: forgedStart,
        sessionId: 'sess-reused-victim', done: false, startedAt: Date.now(),
      }), { mode: 0o600 })
      const scDir = join(dshHome, 'dsh-ssh-turns', 'session-cancels')
      mkdirSync(scDir, { recursive: true })
      const staleMarker = join(scDir, 'a'.repeat(64) + '.json')
      writeFileSync(staleMarker, JSON.stringify({ sessionId: 'old', requestedAt: Date.now() - 90_000_000 }), { mode: 0o600 })
      const oldDate = new Date(Date.now() - 90_000_000)
      utimesSync(staleMarker, oldDate, oldDate)
      // When ACTIVE_RUNS and CANCEL run against that mismatched-pidStart status
      const active = runSh(buildActiveRemoteTurnsCommand({ dshHome }))
      const activeOut = JSON.parse(active.stdout.trim()) as { ok: boolean; sessions: unknown[] }
      const cancelBySession = runSh(buildRemoteTurnCancelCommand({ dshHome, sessionId: 'sess-reused-victim' }))
      const cancelByRun = runSh(buildRemoteTurnCancelCommand({ dshHome, runId: 'run-reused-1' }))
      const csOut = JSON.parse(cancelBySession.stdout.trim()) as { ok: boolean; signalled: number[] }
      const crOut = JSON.parse(cancelByRun.stdout.trim()) as { ok: boolean; signalled: number[] }
      // Then victim is neither reported active nor signalled, stays alive, and stale >24h cancel markers are cleaned
      expect(active.status).toBe(0)
      expect(activeOut).toEqual({ ok: true, sessions: [] })
      expect(csOut.ok).toBe(true)
      expect(csOut.signalled).toEqual([])
      expect(crOut.signalled).toEqual([])
      expect(victim.exitCode).toBe(null)
      expect(victim.signalCode).toBe(null)
      expect(process.kill(victimPid, 0)).toBe(true)
      expect(existsSync(staleMarker)).toBe(false)
    } finally {
      if (victim.exitCode === null && victim.signalCode === null) {
        try { victim.kill('SIGKILL') } catch {}
      }
    }
  })

  it.runIf(process.platform !== 'win32')('operator cancelling when only childPid is live sends a real SIGTERM to childPid and reflects it in signalled', async () => {
    // Given a controlled child process with a SIGTERM handler that records receipt and exits with code 42
    const root = makeTempDir('dsh-ssh-child-term-')
    const dshHome = join(root, 'dsh-home')
    const runDir = join(dshHome, 'dsh-ssh-turns', 'run-child-sig-1')
    mkdirSync(runDir, { recursive: true })
    const readyFile = join(root, 'child-ready.txt')
    const sigFile = join(root, 'child-sigterm.txt')
    const childCode = 'const fs = require(\'node:fs\'); process.on(\'SIGTERM\', () => { fs.writeFileSync(' + JSON.stringify(sigFile) + ', \'received\'); process.exit(42); }); fs.writeFileSync(' + JSON.stringify(readyFile) + ', \'ready\'); process.stdin.resume();'
    const child = trackChild(spawn(process.execPath, ['-e', childCode], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }))
    try {
      let spins = 0
      while (!existsSync(readyFile) && spins < 500_000) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        spins += 1
      }
      const childPid = child.pid as number
      writeFileSync(join(runDir, 'status.json'), JSON.stringify({
        pid: 0, childPid, childStart: procStartTicks(childPid), sessionId: 'sess-child-sig', done: false, startedAt: Date.now(),
      }), { mode: 0o600 })
      // When CANCEL targets that runId
      const cancel = runSh(buildRemoteTurnCancelCommand({ dshHome, runId: 'run-child-sig-1' }))
      const out = JSON.parse(cancel.stdout.trim()) as { ok: boolean; signalled: number[] }
      if (child.exitCode === null && child.signalCode === null) await once(child, 'close', { signal: AbortSignal.timeout(5000) })
      // Then child received SIGTERM, exited via its own handler (42, not SIGKILL), and signalled lists exactly childPid
      expect(existsSync(readyFile)).toBe(true)
      expect(cancel.status).toBe(0)
      expect(out.ok).toBe(true)
      expect(out.signalled).toEqual([childPid])
      expect(readFileSync(sigFile, 'utf8')).toBe('received')
      expect(child.exitCode).toBe(42)
      expect(child.signalCode).toBe(null)
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch {}
      }
    }
  }, 45000)
})
