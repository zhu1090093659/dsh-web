// Benchmark scenarios for the SSH-related plugins (dsh-ssh, dsh-task-board-ssh).
// Fixtures are synthetic and deterministic: no network, no real host, no secrets.

import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { zstdCompressSync } from 'node:zlib'

import { parseSessionJsonl, sliceSessionPage } from '../../packages/dsh-ssh/src/remote-projects/session-parser.ts'
import {
  buildIndexProbeStdin,
  buildIndexCacheCheckCommand,
  buildRemoteWorkerScript,
  buildSessionReadStdin,
  decodeFramedEnvelope,
  decodeIndexCacheCheck,
  decodeWorkerEnvelope,
} from '../../packages/dsh-ssh/src/remote-projects/remote-scripts.ts'
import { HostStore } from '../../packages/dsh-ssh/src/store.ts'
import { PanelController } from '../../packages/dsh-ssh/src/client/panel/controller.ts'
import { compareSidebarFlatOrder } from '../../packages/dsh-ssh/src/client/remote-projects/sidebar-flat-order.ts'
import { trimSshLedgerPayload } from '../../packages/dsh-task-board-ssh/src/core/ledger.ts'
import { buildLauncherCommand } from '../../packages/dsh-task-board-ssh/src/core/launcher.ts'
import { parseSshTarget } from '../../packages/dsh-task-board-ssh/src/core/target.ts'
import { RemoteProbeWorker } from '../../packages/dsh-ssh/src/remote-projects/worker.ts'

const tmpRoots = []
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

export function cleanupBenchFixtures() {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
}

function makeSessionLines(turns, toolsPerTurn) {
  const lines = [JSON.stringify({ type: 'session', id: 'bench-session', cwd: '/srv/bench', createdAt: 1 })]
  let seq = 1
  for (let t = 1; t <= turns; t += 1) {
    lines.push(JSON.stringify({ type: 'turn/start', seq: seq++, time: t * 1000, data: { turn: t } }))
    lines.push(JSON.stringify({ type: 'user/message', seq: seq++, time: t * 1000 + 1, data: { content: [{ type: 'text', text: 'hello ' + t }] } }))
    for (let k = 0; k < toolsPerTurn; k += 1) {
      lines.push(JSON.stringify({
        type: 'assistant/message', seq: seq++, time: t * 1000 + 2 + k,
        data: { turn: t, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'doing' }] }, usage: { inputTokens: 10, outputTokens: 5 } },
      }))
      lines.push(JSON.stringify({
        type: 'tool/call', seq: seq++, time: t * 1000 + 3 + k,
        data: { callId: 'c' + t + '-' + k, name: 'bash', arguments: { command: 'echo hi' }, turn: t },
      }))
      lines.push(JSON.stringify({
        type: 'tool/result', seq: seq++, time: t * 1000 + 4 + k,
        data: { message: { toolCallId: 'c' + t + '-' + k, content: [{ type: 'text', text: 'ok' }] }, turn: t },
      }))
    }
    lines.push(JSON.stringify({ type: 'llm/retry', seq: seq++, time: t * 1000 + 900, data: { retryId: 'r' + t, turn: t, retry: 1 } }))
    lines.push(JSON.stringify({ type: 'turn/end', seq: seq++, time: t * 1000 + 999, data: { turn: t, reason: 'done' } }))
  }
  return lines
}

function sessionText(turns, toolsPerTurn) {
  return makeSessionLines(turns, toolsPerTurn).join('\n')
}

// Semi-compressible deterministic payload so zstd fixtures behave like real logs.
function noisyBody(bytes, seed) {
  let state = seed >>> 0
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789 -_/.:'
  const parts = []
  let size = 0
  while (size < bytes) {
    state = (state * 1664525 + 1013904223) >>> 0
    const chunk = alphabet[state % alphabet.length] + alphabet[(state >>> 8) % alphabet.length] + ' ' + (state & 0xffff).toString(16)
    parts.push(chunk)
    size += chunk.length + 1
  }
  return parts.join(' ')
}

function writeProbeFixture(sessionCount, rawBytesPerSession) {
  const root = tempDir('dsh-ssh-bench-probe-')
  const home = join(root, 'dsh-home')
  const sessionsRoot = join(home, 'sessions')
  const wsDir = join(sessionsRoot, '--srv-bench--')
  const projCacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(wsDir, { recursive: true })
  mkdirSync(projCacheDir, { recursive: true })
  mkdirSync(join(home, 'profiles'), { recursive: true })
  const sessionIds = []
  for (let i = 0; i < sessionCount; i += 1) {
    const sid = 'bench-session-' + String(i).padStart(3, '0')
    sessionIds.push(sid)
    const sdir = join(wsDir, sid)
    mkdirSync(sdir, { recursive: true })
    const header = JSON.stringify({ type: 'session', id: sid, cwd: '/srv/bench', createdAt: 1700000000000 + i })
    const body = noisyBody(rawBytesPerSession, 0x51 + i * 977)
    const raw = header + '\n' + JSON.stringify({ type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: body }] } }) + '\n'
    writeFileSync(join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(raw, 'utf8')))
    writeFileSync(join(projCacheDir, sid + '.json'), JSON.stringify({
      record: {
        identity: { cwd: '/srv/bench', createdAt: 1700000000000 + i },
        rows: { title: { val: 'Bench Session ' + i }, workingDirectory: { val: '/srv/bench' } },
      },
    }))
  }
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: {
      workspaceIds: ['ws-bench'],
      pinnedSessionIds: [],
      archivedSessionIds: [],
    },
    tables: {
      workspaces: {
        'ws-bench': { path: '/srv/bench', title: 'Bench', createdAt: '2025-01-01', updatedAt: '2025-01-01', sessionIds },
      },
    },
  }))
  return { root, home, sessionIds }
}

function runNodeScript(stdin) {
  const res = spawnSync(process.execPath, ['-'], {
    input: stdin,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, DSH_HOME: '' },
  })
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error('child exited ' + res.status + ': ' + (res.stderr || '').slice(0, 400))
  return res.stdout
}

function startWorker(fixture, scriptName = 'worker.js') {
  const scriptPath = join(fixture.root, scriptName)
  writeFileSync(scriptPath, buildRemoteWorkerScript())
  const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = ''
  let stderr = ''
  const waiters = new Map()
  const enqueue = (id) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(String(id))
      reject(new Error('worker timeout ' + id + ' ' + stderr.slice(0, 200)))
    }, 30_000)
    waiters.set(String(id), {
      resolve: (message) => { clearTimeout(timer); resolve(message) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
  })
  const failAll = (message) => {
    for (const [id, waiter] of [...waiters]) { waiters.delete(id); waiter.reject(new Error(message)) }
  }
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
  child.on('error', (error) => { failAll('worker spawn failed: ' + error.message) })
  child.on('close', (code) => { failAll('worker exited ' + code + ': ' + stderr.slice(0, 400)) })
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      const decoded = decodeWorkerEnvelope(line)
      if (decoded === undefined) continue
      const waiter = waiters.get(String(decoded.id))
      if (waiter !== undefined) { waiters.delete(String(decoded.id)); waiter.resolve(decoded) }
    }
  })
  let nextId = 1
  return {
    ready: enqueue('ready'),
    request(op, input) {
      const id = nextId
      nextId += 1
      const response = enqueue(id)
      child.stdin.write(JSON.stringify({ id, op, input }) + '\n')
      return response
    },
    close() {
      try { child.stdin.end() } catch { /* ignored */ }
      try { child.kill('SIGTERM') } catch { /* ignored */ }
    },
  }
}

const state = {}
let probeFixture
let probeFingerprint

function ensureStoreFixture() {
  if (state.store !== undefined) return state.store
  const root = tempDir('dsh-ssh-bench-store-')
  const storeFile = join(root, 'dsh-ssh.json')
  const hosts = []
  for (let i = 0; i < 1000; i += 1) {
    hosts.push({
      alias: 'host-' + String(i).padStart(4, '0'),
      host: '10.0.' + Math.floor(i / 250) + '.' + (i % 250 + 1),
      port: 22,
      user: 'deploy',
      auth: { kind: 'agent' },
      proxyJump: [],
      tags: ['bench', 'zone-' + (i % 8)],
      description: 'bench host ' + i,
      createdAt: 1,
      updatedAt: 1,
    })
  }
  writeFileSync(storeFile, JSON.stringify({ version: 2, hosts }))
  const vault = { encrypt() { throw new Error('unused') }, decrypt() { throw new Error('unused') } }
  state.store = new HostStore(storeFile, join(root, 'missing-ssh-config'), vault)
  return state.store
}

export const scenarios = [
  {
    id: 'session.parse.1k',
    description: 'parseSessionJsonl: 1000 turns, 2 tools per turn (4000 items)',
    units: 4000,
    iterations: 10,
    setup() { state.parse1k = sessionText(1000, 2) },
    run() { return parseSessionJsonl(state.parse1k).items.length },
  },
  {
    id: 'session.parse.6k',
    description: 'parseSessionJsonl: 6400 turns, 2 tools per turn (25600 items, ~8.5 MB)',
    units: 25600,
    iterations: 3,
    setup() { state.parse6k = sessionText(6400, 2) },
    run() { return parseSessionJsonl(state.parse6k).items.length },
  },
  {
    id: 'session.parse.12k',
    description: 'parseSessionJsonl: 12800 turns, 2 tools per turn (51200 items, ~17 MB)',
    units: 51200,
    iterations: 2,
    setup() { state.parse12k = sessionText(12800, 2) },
    run() { return parseSessionJsonl(state.parse12k).items.length },
  },
  {
    id: 'session.slice.page',
    description: 'sliceSessionPage: latest page and beforeSeq page over a 12800-turn parsed log',
    units: 2,
    iterations: 20,
    setup() { state.parsed12k = parseSessionJsonl(sessionText(12800, 2)) },
    run() {
      const parsed = state.parsed12k
      const latest = sliceSessionPage(parsed, {
        alias: 'bench', sessionId: 'bench-session', fileVersion: 'v1', limit: 40,
        transport: { mode: 'cache', compressed: false, wireBytes: 0, durationMs: 0 },
      })
      const before = sliceSessionPage(parsed, {
        alias: 'bench', sessionId: 'bench-session', fileVersion: 'v1', limit: 40,
        beforeSeq: parsed.items[Math.floor(parsed.items.length / 2)]?.seq ?? 1,
        transport: { mode: 'cache', compressed: false, wireBytes: 0, durationMs: 0 },
      })
      return latest.items.length + before.items.length
    },
  },
  {
    id: 'terminal.scrollback',
    description: 'PanelController retained terminal screen: 4096 mixed UTF-8 chunks (~4 MB), read out',
    units: 4096,
    iterations: 5,
    run() {
      const controller = new PanelController()
      const chunk = ('a\u4e2d\u6587\u2500\u2591\ud83d\ude00 ' + '0123456789abcdef'.repeat(40)).repeat(3)
      for (let i = 0; i < 4096; i += 1) controller.appendTerminalOutput('tab-1', chunk)
      return controller.readTerminalOutput('tab-1').length
    },
  },
  {
    id: 'client.flat-order',
    description: 'compareSidebarFlatOrder: sort 5000 local/remote sidebar rows',
    units: 5000,
    iterations: 5,
    run() {
      const facts = []
      for (let i = 0; i < 5000; i += 1) {
        facts.push({
          key: (i % 2 === 0 ? 'local:' : 'remote:') + i,
          id: 'session-' + (i % 700),
          updatedAt: (i * 7919) % 100000,
          blank: i % 17 === 0,
          pinned: i % 11 === 0,
          archived: i % 29 === 0,
        })
      }
      facts.sort(compareSidebarFlatOrder)
      return facts.length
    },
  },
  {
    id: 'probe.index',
    description: 'remote index probe script (node child): 6 sessions x 3 MB compressed logs',
    units: 6,
    iterations: 3,
    setup() {
      probeFixture = writeProbeFixture(6, 3 * 1024 * 1024)
      state.probeStdin = buildIndexProbeStdin({
        dshHome: probeFixture.home,
        pinnedProjects: [],
        maxSessionsPerProject: 60,
      })
    },
    run() {
      const stdout = runNodeScript(state.probeStdin)
      const decoded = decodeFramedEnvelope(stdout).payload
      if (decoded.ok !== true) throw new Error('probe failed: ' + String(decoded.error))
      return (decoded.projects?.length ?? 0) + (decoded.ungroupedSessions?.length ?? 0)
    },
  },
  {
    id: 'probe.index.unchanged',
    description: 'remote index probe script with a matching previous fingerprint (poll no-op)',
    units: 1,
    iterations: 3,
    setup() {
      if (probeFixture === undefined) {
        probeFixture = writeProbeFixture(6, 3 * 1024 * 1024)
      }
      const first = decodeFramedEnvelope(runNodeScript(buildIndexProbeStdin({
        dshHome: probeFixture.home, pinnedProjects: [], maxSessionsPerProject: 60,
      }))).payload
      probeFingerprint = first.fingerprint
      state.probeUnchangedStdin = buildIndexProbeStdin({
        dshHome: probeFixture.home,
        pinnedProjects: [],
        maxSessionsPerProject: 60,
        previousFingerprint: probeFingerprint,
      })
    },
    run() {
      const stdout = runNodeScript(state.probeUnchangedStdin)
      const decoded = decodeFramedEnvelope(stdout).payload
      if (decoded.ok !== true || decoded.unchanged !== true) throw new Error('unchanged probe failed')
      return 1
    },
  },
  {
    id: 'probe.worker.steady',
    description: 'persistent remote worker: steady-state probe round trip on the same 6-session fixture',
    units: 1,
    iterations: 20,
    async setup() {
      if (probeFixture === undefined) probeFixture = writeProbeFixture(6, 3 * 1024 * 1024)
      state.worker = startWorker(probeFixture)
      await state.worker.ready
      const input = { dshHome: probeFixture.home, pinnedProjects: [], maxSessionsPerProject: 60 }
      const cold = await state.worker.request('probe', input)
      if (cold.payload.ok !== true) throw new Error('worker cold probe failed')
      state.workerInput = { ...input, previousFingerprint: cold.payload.fingerprint }
    },
    async run() {
      const response = await state.worker.request('probe', state.workerInput)
      if (response.payload.ok !== true || response.payload.unchanged !== true) throw new Error('worker probe did not short-circuit')
      return 1
    },
    teardown() {
      state.worker?.close()
      state.worker = undefined
    },
  },
  {
    id: 'probe.cache.cold',
    description: 'cold-start probe fast path (shell stamp check + persisted remote snapshot): same 6-session fixture',
    units: 1,
    iterations: 10,
    setup() {
      if (probeFixture === undefined) probeFixture = writeProbeFixture(6, 3 * 1024 * 1024)
      const fakeDsh = join(probeFixture.root, 'bench-dsh')
      writeFileSync(fakeDsh, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      state.cacheInput = { dshHome: probeFixture.home, dshBin: fakeDsh, pinnedProjects: [], maxSessionsPerProject: 60 }
      const stdout = runNodeScript(buildIndexProbeStdin(state.cacheInput))
      const decoded = decodeFramedEnvelope(stdout).payload
      if (decoded.ok !== true) throw new Error('probe cache setup failed: ' + String(decoded.error))
      state.cacheCommand = buildIndexCacheCheckCommand({ dshHome: probeFixture.home, dshBin: fakeDsh })
    },
    run() {
      const res = spawnSync('/bin/sh', ['-c', state.cacheCommand], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      if (res.error) throw res.error
      if (res.status !== 0) throw new Error('cache check exited ' + res.status)
      const decoded = decodeIndexCacheCheck(res.stdout, state.cacheInput)
      if (decoded === undefined || decoded.status !== 'fresh') throw new Error('cache check missed: ' + String(decoded?.status))
      return (decoded.payload.projects?.length ?? 0) + (decoded.payload.ungroupedSessions?.length ?? 0)
    },
  },
  {
    id: 'probe.cache.stale',
    description: 'cold-start shell stamp check when a session file is newer than the snapshot (falls back to full probe)',
    units: 1,
    iterations: 10,
    setup() {
      if (probeFixture === undefined) probeFixture = writeProbeFixture(6, 3 * 1024 * 1024)
      const fakeDsh = join(probeFixture.root, 'bench-dsh')
      writeFileSync(fakeDsh, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      state.cacheInput = { dshHome: probeFixture.home, dshBin: fakeDsh, pinnedProjects: [], maxSessionsPerProject: 60 }
      const stdout = runNodeScript(buildIndexProbeStdin(state.cacheInput))
      const decoded = decodeFramedEnvelope(stdout).payload
      if (decoded.ok !== true) throw new Error('probe cache setup failed: ' + String(decoded.error))
      const session = join(probeFixture.home, 'sessions', '--srv-bench--', probeFixture.sessionIds[0], 'session.v4.jsonl.zstd')
      const future = new Date(Date.now() + 60_000)
      utimesSync(session, future, future)
      state.cacheCommand = buildIndexCacheCheckCommand({ dshHome: probeFixture.home, dshBin: fakeDsh })
    },
    run() {
      const res = spawnSync('/bin/sh', ['-c', state.cacheCommand], { encoding: 'utf8' })
      if (res.error) throw res.error
      if (res.status !== 0) throw new Error('cache check exited ' + res.status)
      const decoded = decodeIndexCacheCheck(res.stdout, state.cacheInput)
      if (decoded === undefined || decoded.status !== 'stale') throw new Error('expected stale, got ' + String(decoded?.status))
      return 1
    },
  },
  {
    id: 'probe.worker.cold',
    description: 'persistent remote worker cold start: spawn child, wait ready, first probe on the 6-session fixture',
    units: 1,
    iterations: 3,
    setup() {
      if (probeFixture === undefined) probeFixture = writeProbeFixture(6, 3 * 1024 * 1024)
      state.workerColdInput = { dshHome: probeFixture.home, pinnedProjects: [], maxSessionsPerProject: 60 }
    },
    async run() {
      state.workerColdSeq = (state.workerColdSeq ?? 0) + 1
      const worker = startWorker(probeFixture, 'worker-cold-' + state.workerColdSeq + '.js')
      try {
        await worker.ready
        const response = await worker.request('probe', state.workerColdInput)
        if (response.payload.ok !== true) throw new Error('worker cold probe failed')
        return 1
      } finally {
        worker.close()
      }
    },
  },
  {
    id: 'session.remote-read',
    description: 'remote session read script (node child): 1200-turn session, 4th page projection',
    units: 4800,
    iterations: 3,
    setup() {
      const root = tempDir('dsh-ssh-bench-read-')
      const home = join(root, 'dsh-home')
      const sdir = join(home, 'sessions', '--srv-bench--', 'bench-read-session')
      mkdirSync(sdir, { recursive: true })
      writeFileSync(join(sdir, 'session.v4.jsonl'), sessionText(1200, 2))
      state.readStdin = buildSessionReadStdin({
        dshHome: home,
        sessionId: 'bench-read-session',
        limit: 40,
        maxToolChars: 4096,
        maxTextChars: 64000,
        maxRawBytes: 16 * 1024 * 1024,
      })
    },
    run() {
      const stdout = runNodeScript(state.readStdin)
      const decoded = decodeFramedEnvelope(stdout).payload
      if (decoded.ok !== true) throw new Error('session read failed: ' + String(decoded.error))
      return decoded.items?.length ?? 0
    },
  },
  {
    id: 'store.summaries.1000',
    description: 'HostStore.listSummaries over 1000 hosts, full list plus one query',
    units: 1000,
    iterations: 10,
    setup() {
      ensureStoreFixture()
    },
    run() {
      const all = state.store.listSummaries()
      const filtered = state.store.listSummaries('zone-5')
      return all.length + filtered.length
    },
  },
  {
    id: 'store.update',
    description: 'HostStore.update on a 1000-host store (validated atomic rewrite)',
    units: 1,
    iterations: 10,
    setup() {
      ensureStoreFixture()
    },
    run() {
      const entry = state.store.update('host-0500', { description: 'updated ' + process.hrtime.bigint() })
      return entry.alias.length
    },
  },
  {
    id: 'taskboard.ledger.trim',
    description: 'trimSshLedgerPayload: 50 history records with max text under a 60 KB budget',
    units: 1,
    iterations: 20,
    run() {
      const history = []
      for (let i = 0; i < 50; i += 1) {
        history.push({
          runId: 'run-' + i,
          phase: 'failed',
          startedAt: 1000 + i,
          finishedAt: 2000 + i,
          summary: 'x'.repeat(512),
          error: 'e'.repeat(512),
        })
      }
      const payload = {
        version: 1,
        updatedAt: 999999,
        target: { mode: 'direct', host: 'devbox', agent: { kind: 'dsh' }, workspace: { kind: 'in-place', path: '/srv/bench' } },
        activeRun: { runId: 'run-active', phase: 'running', startedAt: 5000, summary: 's'.repeat(512) },
        history,
        pending: { kind: 'follow-up', text: 'f'.repeat(4096), queuedAt: 6000 },
      }
      const trimmed = trimSshLedgerPayload(payload, { maxBytes: 60 * 1024, maxHistory: 50 })
      return JSON.stringify(trimmed).length
    },
  },
  {
    id: 'taskboard.launcher.build',
    description: 'buildLauncherCommand: 2000 start/tail command constructions',
    units: 2000,
    iterations: 5,
    run() {
      let total = 0
      for (let i = 0; i < 1000; i += 1) {
        total += buildLauncherCommand({ stateDir: '/home/deploy/.dsh/task-board-ssh', verb: 'start', runId: 'run-' + i }).length
        total += buildLauncherCommand({ stateDir: '/home/deploy/.dsh/task-board-ssh', verb: 'tail', runId: 'run-' + i, offset: i * 4096, limit: 65536 }).length
      }
      return total
    },
  },
  {
    id: 'taskboard.target.parse',
    description: 'parseSshTarget: 2000 valid git targets and 2000 invalid targets',
    units: 4000,
    iterations: 5,
    run() {
      let ok = 0
      for (let i = 0; i < 2000; i += 1) {
        const valid = parseSshTarget({
          mode: 'direct', host: 'devbox-' + i, agent: { kind: 'dsh', model: 'deepseek-v4' },
          workspace: { kind: 'git', source: { kind: 'url', url: 'https://example.com/repo-' + i + '.git', base: 'main' } },
        })
        if (valid.ok) ok += 1
        const invalid = parseSshTarget({ mode: 'proxy', host: 'bad host', agent: { kind: 'claude' }, workspace: { kind: 'in-place' } })
        if (!invalid.ok) ok += 1
      }
      return ok
    },
  },
  {
    id: 'worker.frame.large',
    description: 'RemoteProbeWorker line framing and envelope decode of one 8 MiB raw JSON frame in 32 KiB chunks',
    units: 1,
    iterations: 5,
    setup() {
      const payload = JSON.stringify({ ok: true, pad: 'x'.repeat(8 * 1024 * 1024) })
      const frame = Buffer.from('DSH_SSH_RP_V1:1:raw:' + payload + '\n', 'utf8')
      const chunks = []
      for (let off = 0; off < frame.length; off += 32 * 1024) {
        chunks.push(frame.subarray(off, Math.min(frame.length, off + 32 * 1024)))
      }
      state.largeFrameChunks = chunks
      state.largeFrameExpectedChars = 8 * 1024 * 1024
    },
    run() {
      const worker = new RemoteProbeWorker({}, 'bench')
      let receivedChars = -1
      let failure = null
      worker.pending.set(1, {
        resolve: (v) => { receivedChars = String(v.payload?.pad ?? '').length; worker.pending.delete(1) },
        reject: (err) => { failure = err; worker.pending.delete(1) },
      })
      for (const chunk of state.largeFrameChunks) worker.onData(chunk)
      worker.dispose()
      if (failure !== null) throw failure
      if (receivedChars !== state.largeFrameExpectedChars) {
        throw new Error('worker.frame.large payload mismatch: ' + String(receivedChars))
      }
      return receivedChars
    },
  },
]
