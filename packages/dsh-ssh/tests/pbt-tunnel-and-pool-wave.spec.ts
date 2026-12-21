import { EventEmitter } from 'node:events'
import type { Server as NetServer, Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Client, ConnectConfig } from 'ssh2'
import { describe, expect, it, vi } from 'vitest'
import { createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import {
  DEFAULTS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  WINDOWS_AGENT_PIPE,
  acquire,
  buildConnectConfig,
  disposeRecord,
  endRecordChain,
  execCommand,
  invalidateAlias,
  markPoolDisposed,
  resolveAgentPath,
  resolveForwardAgentPath,
  resolveHop,
  sweepPool,
  withClient,
  type EngineOptions,
  type PoolEngine,
  type PoolRecord,
} from '../src/engine/connection-pool.ts'
import { listTunnels, startTunnel, stopAllTunnels, stopTunnel, type TunnelEngine, type TunnelRecord } from '../src/engine/tunnel.ts'
import { cluster, hasClusterSelector, type ClusterSelector } from '../src/engine/cluster.ts'
import { SshEngine } from '../src/engine.ts'
import type { SshHostEntry, SshHostSummary, TunnelInfo } from '../src/protocol.ts'
import type { HostStore } from '../src/store.ts'

const FORALL_RUNS = 200

function oracleMatches(got: unknown, expected: unknown): boolean {
  return isDeepStrictEqual(got, expected)
}

const EDGE_TEXTS: readonly string[] = [
  '', '   ', '-1', '-c', '--', '0', '-0', '0x10', '2e3', '\n', '\r\n', '\t',
  '中文', '主机-01', '\u{1F600}', 'none', 'null', '9007199254740991',
]

function edgeText(rng: Prng, size = 40): string {
  const roll = rng.int(0, 9)
  if (roll < 5) return rng.pick(EDGE_TEXTS)
  if (roll === 5) return 'x'.repeat(rng.pick([1, 2, 32, 512, 4096]))
  if (roll === 6) return '-'.repeat(rng.int(1, 5)) + rng.pick(EDGE_TEXTS)
  if (roll === 7) return '主机' + rng.int(0, 9999) + '\u{1F600}'.repeat(size % 3)
  if (roll === 8) return 'a"b' + String.fromCharCode(39) + 'c\\d' + rng.int(0, 100)
  return 'h' + rng.nextU32().toString(36)
}

function edgeTimeout(rng: Prng): number {
  return rng.pick([0, 1, -1, -500, Number.NaN, Number.MAX_SAFE_INTEGER, 2147483647, 999999999999, 30000, rng.int(-10000, 100000)])
}

interface FakeNode {
  id: string
  endCount: number
  end: () => void
}

interface FakeRec {
  id: string
  record: PoolRecord
  clientNode: FakeNode
  hopNodes: FakeNode[]
}

function makeFakeNode(id: string, throwOnEnd = false): FakeNode {
  const node: FakeNode = { id, endCount: 0, end: () => { node.endCount += 1; if (throwOnEnd) throw new Error('end-fail-' + id) } }
  return node
}

function makeFakeRec(id: string, opts: { broken?: boolean; pinned?: boolean; inFlight?: number; idleAt?: number; hops?: number; throwEnd?: boolean } = {}): FakeRec {
  const clientNode = makeFakeNode(id + '-c', opts.throwEnd === true)
  const hopNodes = Array.from({ length: opts.hops ?? 1 }, (_, i) => makeFakeNode(id + '-h' + String(i), opts.throwEnd === true))
  const record: PoolRecord = {
    client: clientNode as unknown as Client,
    hops: hopNodes as unknown as Client[],
    idleAt: opts.idleAt ?? 1_000,
    pinned: opts.pinned ?? false,
    broken: opts.broken ?? false,
    inFlight: opts.inFlight ?? 0,
  }
  return { id, record, clientNode, hopNodes }
}

function makePoolEngine(opts: Partial<EngineOptions> = {}): PoolEngine {
  return {
    store: {} as unknown as HostStore,
    opts: { ...DEFAULTS, ...opts },
    pool: new Map<string, PoolRecord>(),
    acquireQueue: new Map<string, Promise<PoolRecord>>(),
  }
}

function makeHostEntry(alias: string, patch: Partial<SshHostEntry> = {}): SshHostEntry {
  return {
    alias,
    host: 'host-' + alias,
    port: 22,
    user: 'root',
    auth: { kind: 'password', password: 'pw-' + alias },
    proxyJump: [],
    tags: [],
    createdAt: 100,
    updatedAt: 200,
    ...patch,
  }
}

const POOL_ALIASES: readonly string[] = ['h0', 'h1', '']

interface TunnelTopo {
  recs: Array<{ pinned: boolean; broken: boolean; inFlight: number; hops: number }>
  poolChoices: number[]
  tuns: Array<{ id: string; alias: string; recIdx: number; sockCount: number; localPort: number }>
}

interface TunnelHarness {
  engine: TunnelEngine
  frecs: FakeRec[]
  brecs: FakeRec[]
  tagByRecord: Map<PoolRecord, string>
  trecs: Map<string, TunnelRecord>
  stats: Map<string, { detached: number; serverClose: number }>
  sockDests: Map<string, number[]>
  recTags: string[]
}

function makeTunnelHarness(topo: TunnelTopo): TunnelHarness {
  const pool = new Map<string, PoolRecord>()
  const tunnels = new Map<string, TunnelRecord>()
  const tagByRecord = new Map<PoolRecord, string>()
  const frecs = topo.recs.map((r, i) => makeFakeRec('r' + i, { pinned: r.pinned, broken: r.broken, inFlight: r.inFlight, hops: r.hops, idleAt: 500 + i }))
  const brecs = POOL_ALIASES.map((_, i) => makeFakeRec('b' + i, { hops: 1, idleAt: 700 }))
  const recTags = [...frecs.map(f => f.id), ...brecs.map(b => b.id)]
  for (const f of [...frecs, ...brecs]) tagByRecord.set(f.record, f.id)
  POOL_ALIASES.forEach((alias, i) => {
    const choice = topo.poolChoices[i] ?? -1
    if (choice >= 0) pool.set(alias, frecs[choice]!.record)
    else if (choice === -2) pool.set(alias, brecs[i]!.record)
  })
  const trecs = new Map<string, TunnelRecord>()
  const stats = new Map<string, { detached: number; serverClose: number }>()
  const sockDests = new Map<string, number[]>()
  for (const t of topo.tuns) {
    const st = { detached: 0, serverClose: 0 }
    const dests = Array.from({ length: t.sockCount }, () => 0)
    const sockets = new Set<Socket>()
    for (let s = 0; s < t.sockCount; s += 1) {
      const idx = s
      sockets.add({ destroy: () => { dests[idx] = dests[idx]! + 1 } } as unknown as Socket)
    }
    const info: TunnelInfo = { id: t.id, alias: t.alias, localPort: t.localPort, remoteHost: '127.0.0.1', remotePort: 8022, state: 'forwarding', startedAt: 1234 }
    const server = { close: () => { st.serverClose += 1 } } as unknown as NetServer
    const trec: TunnelRecord = { info, server, alias: t.alias, record: frecs[t.recIdx]!.record, sockets, detachLink: () => { st.detached += 1 } }
    tunnels.set(t.id, trec)
    trecs.set(t.id, trec)
    stats.set(t.id, st)
    sockDests.set(t.id, dests)
  }
  const engine: TunnelEngine = { store: {} as unknown as HostStore, opts: { ...DEFAULTS }, pool, acquireQueue: new Map(), tunnels, nextTunnelId: 100 }
  return { engine, frecs, brecs, tagByRecord, trecs, stats, sockDests, recTags }
}

function allFakeRecs(h: TunnelHarness): FakeRec[] {
  return [...h.frecs, ...h.brecs]
}

interface RefRecState { pinned: boolean; broken: boolean; inFlight: number; clientEnd: number; hopEnds: number[] }

interface RefTunModel {
  recs: Map<string, RefRecState>
  pool: Map<string, string>
  alive: Map<string, { id: string; alias: string; recTag: string; info: TunnelInfo }>
  stats: Map<string, { detached: number; serverClose: number }>
  dests: Map<string, number[]>
}

const TUN_REC_TAGS = ['r0', 'r1', 'r2', 'b0', 'b1', 'b2']

function makeRefModel(topo: TunnelTopo): RefTunModel {
  const recs = new Map<string, RefRecState>()
  topo.recs.forEach((r, i) => {
    recs.set('r' + i, { pinned: r.pinned, broken: r.broken, inFlight: r.inFlight, clientEnd: 0, hopEnds: Array.from({ length: r.hops }, () => 0) })
  })
  POOL_ALIASES.forEach((_, i) => {
    recs.set('b' + i, { pinned: false, broken: false, inFlight: 0, clientEnd: 0, hopEnds: [0] })
  })
  const pool = new Map<string, string>()
  POOL_ALIASES.forEach((alias, i) => {
    const choice = topo.poolChoices[i] ?? -1
    if (choice >= 0) pool.set(alias, 'r' + choice)
    else if (choice === -2) pool.set(alias, 'b' + i)
  })
  const alive = new Map<string, { id: string; alias: string; recTag: string; info: TunnelInfo }>()
  const stats = new Map<string, { detached: number; serverClose: number }>()
  const dests = new Map<string, number[]>()
  for (const t of topo.tuns) {
    alive.set(t.id, { id: t.id, alias: t.alias, recTag: 'r' + t.recIdx, info: { id: t.id, alias: t.alias, localPort: t.localPort, remoteHost: '127.0.0.1', remotePort: 8022, state: 'forwarding', startedAt: 1234 } })
    stats.set(t.id, { detached: 0, serverClose: 0 })
    dests.set(t.id, Array.from({ length: t.sockCount }, () => 0))
  }
  return { recs, pool, alive, stats, dests }
}

function refStopModel(m: RefTunModel, id: string): boolean {
  const t = m.alive.get(id)
  if (t === undefined) return false
  m.alive.delete(id)
  const st = m.stats.get(id)!
  st.detached += 1
  st.serverClose += 1
  const dests = m.dests.get(id)!
  for (let i = 0; i < dests.length; i += 1) dests[i] = dests[i]! + 1
  const shared = [...m.alive.values()].some(other => other.recTag === t.recTag)
  if (!shared) {
    const r = m.recs.get(t.recTag)!
    if (m.pool.get(t.alias) === t.recTag) {
      if (!r.broken && r.inFlight > 0) r.pinned = false
      else {
        m.pool.delete(t.alias)
        r.clientEnd += 1
        r.hopEnds = r.hopEnds.map(n => n + 1)
      }
    } else {
      r.clientEnd += 1
      r.hopEnds = r.hopEnds.map(n => n + 1)
    }
  }
  return true
}

function sortById(a: TunnelInfo, b: TunnelInfo): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function refSnapshot(m: RefTunModel, topo: TunnelTopo) {
  return {
    aliveIds: [...m.alive.keys()].sort(),
    listed: [...m.alive.values()].map(t => ({ ...t.info })).sort(sortById),
    pool: [...m.pool.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    recs: TUN_REC_TAGS.map(tag => {
      const r = m.recs.get(tag)!
      return { tag, pinned: r.pinned, broken: r.broken, inFlight: r.inFlight, clientEnd: r.clientEnd, hopEnds: r.hopEnds }
    }),
    tstats: topo.tuns.map(t => {
      const st = m.stats.get(t.id)!
      return { id: t.id, detached: st.detached, serverClose: st.serverClose, dests: [...m.dests.get(t.id)!], socksLeft: m.alive.has(t.id) ? t.sockCount : 0 }
    }),
  }
}

function sutSnapshot(h: TunnelHarness, topo: TunnelTopo) {
  const fmap = new Map(allFakeRecs(h).map(f => [f.id, f]))
  return {
    aliveIds: [...h.engine.tunnels.keys()].sort(),
    listed: listTunnels(h.engine).sort(sortById),
    pool: Array.from(h.engine.pool.entries(), ([k, v]) => [k, h.tagByRecord.get(v) ?? 'untracked'] as [string, string]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    recs: TUN_REC_TAGS.map(tag => {
      const f = fmap.get(tag)!
      return { tag, pinned: f.record.pinned, broken: f.record.broken, inFlight: f.record.inFlight, clientEnd: f.clientNode.endCount, hopEnds: f.hopNodes.map(hn => hn.endCount) }
    }),
    tstats: topo.tuns.map(t => ({
      id: t.id,
      detached: h.stats.get(t.id)!.detached,
      serverClose: h.stats.get(t.id)!.serverClose,
      dests: [...h.sockDests.get(t.id)!],
      socksLeft: h.trecs.get(t.id)!.sockets.size,
    })),
  }
}

function makeTunnelTopoArb(): Arbitrary<TunnelTopo> {
  return {
    generate(rng: Prng): TunnelTopo {
      const recs = Array.from({ length: 3 }, () => ({
        pinned: rng.bool(),
        broken: rng.bool(0.35),
        inFlight: rng.pick([0, 0, 1, 2]),
        hops: rng.int(0, 3),
      }))
      const poolChoices = Array.from({ length: 3 }, () => rng.pick([-2, -1, 0, 1, 2]))
      const tuns = Array.from({ length: rng.int(1, 6) }, (_, i) => ({
        id: 'tun-' + String(i + 1),
        alias: rng.pick(POOL_ALIASES),
        recIdx: rng.pick([0, 0, 1, 2]),
        sockCount: rng.pick([0, 1, 2, 3]),
        localPort: rng.pick([0, 8080, 1, 65535, rng.int(1, 65535)]),
      }))
      return { recs, poolChoices, tuns }
    },
    *shrink(value: TunnelTopo) {
      if (value.tuns.length > 2) yield { ...value, tuns: value.tuns.slice(0, 2) }
      if (value.tuns.length > 1) yield { ...value, tuns: value.tuns.slice(0, 1) }
    },
  }
}

const CONFIG_OPTIONAL_KEYS: readonly string[] = ['agent', 'agentForward', 'passphrase', 'password', 'privateKey', 'sock']

function projectConfig(obj: Record<string, unknown>, sockObj: unknown) {
  return {
    host: obj.host,
    port: obj.port,
    username: obj.username,
    readyTimeout: obj.readyTimeout,
    keepaliveInterval: obj.keepaliveInterval,
    keepaliveCountMax: obj.keepaliveCountMax,
    tryKeyboard: obj.tryKeyboard,
    password: obj.password,
    privateKey: obj.privateKey,
    passphrase: obj.passphrase,
    agent: obj.agent,
    agentForward: obj.agentForward,
    sockSame: obj.sock === sockObj,
    keys: CONFIG_OPTIONAL_KEYS.filter(k => Object.prototype.hasOwnProperty.call(obj, k)),
  }
}

interface AuthInput {
  kind: 'password' | 'key' | 'agent'
  password: string | undefined
  privateKey: string | undefined
  keyPath: string | undefined
  passphrase: string | undefined
  agentMode: 'literal' | 'padded' | 'blank' | 'token'
  agentLiteral: string
  forwardAgent: boolean
  timeoutMs: number
}

function refAuthOutcome(input: AuthInput): { threw: false; summary: ReturnType<typeof projectConfig> } | { threw: true; message: string } {
  const sock = process.env.SSH_AUTH_SOCK
  const resolvedAgent = input.agentMode === 'literal' || input.agentMode === 'padded'
    ? input.agentLiteral
    : sock !== undefined && sock !== '' ? sock : process.platform === 'win32' ? WINDOWS_AGENT_PIPE : undefined
  const expected: Record<string, unknown> = {
    host: 'h-auth', port: 22, username: 'u-auth', readyTimeout: input.timeoutMs,
    keepaliveInterval: DEFAULTS.keepaliveIntervalMs, keepaliveCountMax: 3, tryKeyboard: true,
  }
  if (input.kind === 'password') expected.password = input.password
  else if (input.kind === 'agent') {
    if (resolvedAgent === undefined) {
      return { threw: true, message: 'ssh-agent is not available: set SSH_AUTH_SOCK or configure an agent path (use \'pageant\' for PuTTY Pageant on Windows)' }
    }
    expected.agent = resolvedAgent
  } else if (input.privateKey === undefined) {
    return { threw: true, message: 'private key not found: ' + (input.keyPath ?? '(unset)') }
  } else {
    expected.privateKey = input.privateKey
    if (input.passphrase !== undefined && input.passphrase !== '') expected.passphrase = input.passphrase
  }
  if (input.forwardAgent) {
    const fwd = typeof expected.agent === 'string' ? expected.agent : resolvedAgent
    if (fwd === undefined) {
      return { threw: true, message: 'agent forwarding is enabled for this host but no ssh-agent endpoint is available: set SSH_AUTH_SOCK, start Pageant on Windows, or configure an agent path' }
    }
    expected.agent = fwd
    expected.agentForward = true
  }
  return { threw: false, summary: projectConfig(expected, undefined) }
}

type ReplayOutcome = { ok: true; value: string } | { ok: false; isError: boolean; message: string }

interface ReplaySummary {
  outcome: ReplayOutcome
  fnCalls: number
  clientIds: string[]
  entryBrokenFlags: boolean[]
  acquireCount: number
  poolIds: Array<[string, string]>
  recStates: Array<{ id: string; broken: boolean; inFlight: number; clientEnd: number; hopEnd: number }>
}

interface RefRec { id: string; broken: boolean; inFlight: number; endCalls: number }

interface RefWorld {
  pool: Map<string, RefRec>
  all: RefRec[]
  acquireCount: number
}

function allocRef(w: RefWorld, broken = false): RefRec {
  const r: RefRec = { id: 'r' + String(w.all.length), broken, inFlight: 0, endCalls: 0 }
  w.all.push(r)
  return r
}

function disposeRef(w: RefWorld, alias: string, r: RefRec): void {
  if (w.pool.get(alias) !== r) return
  w.pool.delete(alias)
  r.endCalls += 1
}

function makeRefWorld(initial: 'empty' | 'healthy' | 'broken'): RefWorld {
  const w: RefWorld = { pool: new Map(), all: [], acquireCount: 0 }
  if (initial !== 'empty') w.pool.set('h', allocRef(w, initial === 'broken'))
  return w
}

function summaryFromRef(w: RefWorld, outcome: ReplayOutcome, fnCalls: number, clientIds: string[], entryBrokenFlags: boolean[]): ReplaySummary {
  return {
    outcome, fnCalls, clientIds, entryBrokenFlags, acquireCount: w.acquireCount,
    poolIds: [...w.pool.entries()].map(([k, r]) => [k, r.id] as [string, string]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    recStates: w.all.map(r => ({ id: r.id, broken: r.broken, inFlight: r.inFlight, clientEnd: r.endCalls, hopEnd: r.endCalls })),
  }
}

function makeRealWorld(initial: 'empty' | 'healthy' | 'broken') {
  const pool = new Map<string, PoolRecord>()
  const allRecs: FakeRec[] = []
  const byClient = new Map<PoolRecord['client'], FakeRec>()
  const allocReal = (broken = false): FakeRec => {
    const f = makeFakeRec('r' + String(allRecs.length), { broken, hops: 1 })
    allRecs.push(f)
    byClient.set(f.record.client, f)
    return f
  }
  if (initial !== 'empty') pool.set('h', allocReal(initial === 'broken').record)
  return { pool, allRecs, byClient, allocReal }
}

function summaryFromReal(pool: Map<string, PoolRecord>, allRecs: FakeRec[], byClient: Map<PoolRecord['client'], FakeRec>, outcome: ReplayOutcome, fnCalls: number, clientIds: string[], entryBrokenFlags: boolean[], acquireCount: number): ReplaySummary {
  return {
    outcome, fnCalls, clientIds, entryBrokenFlags, acquireCount,
    poolIds: Array.from(pool.entries(), ([k, v]) => [k, byClient.get(v.client)?.id ?? 'unknown'] as [string, string]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    recStates: allRecs.map(f => ({ id: f.id, broken: f.record.broken, inFlight: f.record.inFlight, clientEnd: f.clientNode.endCount, hopEnd: f.hopNodes[0]!.endCount })),
  }
}

interface ReplayStep { outcome: 'ok' | 'logic' | 'broken'; nonError: boolean; value: string }

interface ReplayInput {
  attempts: number
  initial: 'empty' | 'healthy' | 'broken'
  script: ReplayStep[]
  cancelMode: 'none' | 'pre' | 'acquire' | 'fn'
  cancelFnIndex: number
}

function genReplayInput(rng: Prng): ReplayInput {
  return {
    attempts: rng.pick([0, 1, 2, 3, 4, 6]),
    initial: rng.pick(['empty', 'healthy', 'broken']),
    script: Array.from({ length: 6 }, () => ({
      outcome: rng.pick<ReplayStep['outcome']>(['ok', 'broken', 'broken', 'logic']),
      nonError: rng.bool(0.3),
      value: 'val-' + String(rng.int(0, 999)),
    })),
    cancelMode: rng.pick<ReplayInput['cancelMode']>(['none', 'pre', 'acquire', 'fn', 'fn']),
    cancelFnIndex: rng.int(0, 4),
  }
}

async function runSutReplay(input: ReplayInput): Promise<ReplaySummary> {
  const world = makeRealWorld(input.initial)
  const controller = new AbortController()
  let acquireCount = 0
  const queue = {
    get: (): Promise<PoolRecord> => {
      acquireCount += 1
      const f = world.allocReal(false)
      world.pool.set('h', f.record)
      if (input.cancelMode === 'acquire') {
        return new Promise<PoolRecord>((resolve) => {
          queueMicrotask(() => { controller.abort(); resolve(f.record) })
        })
      }
      return Promise.resolve(f.record)
    },
    set: () => undefined,
    delete: () => true,
    clear: () => undefined,
  }
  const engine: PoolEngine = { store: {} as unknown as HostStore, opts: { ...DEFAULTS }, pool: world.pool, acquireQueue: queue as unknown as Map<string, Promise<PoolRecord>> }
  let fnCalls = 0
  const clientIds: string[] = []
  const entryBrokenFlags: boolean[] = []
  const fn = async (client: Client): Promise<string> => {
    const f = world.byClient.get(client)!
    entryBrokenFlags.push(f.record.broken)
    const k = fnCalls
    fnCalls += 1
    clientIds.push(f.id)
    const step = input.script[k % input.script.length]!
    if (input.cancelMode === 'fn' && k === input.cancelFnIndex) controller.abort()
    if (step.outcome === 'ok') return step.value
    if (step.outcome === 'broken') f.record.broken = true
    const msg = step.outcome + '-' + String(k)
    throw step.nonError ? msg : new Error(msg)
  }
  if (input.cancelMode === 'pre') controller.abort()
  const outcome: ReplayOutcome = await withClient(engine, 'h', fn, input.attempts, controller.signal).then(
    value => ({ ok: true, value }),
    (err: unknown) => ({ ok: false, isError: err instanceof Error, message: err instanceof Error ? err.message : String(err) }),
  )
  return summaryFromReal(world.pool, world.allRecs, world.byClient, outcome, fnCalls, clientIds, entryBrokenFlags, acquireCount)
}

function runRefReplay(input: ReplayInput): ReplaySummary {
  const w = makeRefWorld(input.initial)
  let aborted = input.cancelMode === 'pre'
  let fnCalls = 0
  const clientIds: string[] = []
  const entryBrokenFlags: boolean[] = []
  let lastMsg = 'undefined'
  for (let attempt = 1; attempt <= input.attempts; attempt += 1) {
    if (aborted) return summaryFromRef(w, { ok: false, isError: true, message: 'command cancelled by the caller' }, fnCalls, clientIds, entryBrokenFlags)
    let r = w.pool.get('h')
    if (r === undefined || r.broken) {
      if (r !== undefined) disposeRef(w, 'h', r)
      w.acquireCount += 1
      r = allocRef(w, false)
      w.pool.set('h', r)
      if (input.cancelMode === 'acquire') {
        return summaryFromRef(w, { ok: false, isError: true, message: 'command cancelled by the caller' }, fnCalls, clientIds, entryBrokenFlags)
      }
    }
    r.inFlight += 1
    const k = fnCalls
    fnCalls += 1
    clientIds.push(r.id)
    entryBrokenFlags.push(r.broken)
    const step = input.script[k % input.script.length]!
    if (input.cancelMode === 'fn' && k === input.cancelFnIndex) aborted = true
    if (step.outcome === 'ok') {
      r.inFlight -= 1
      return summaryFromRef(w, { ok: true, value: step.value }, fnCalls, clientIds, entryBrokenFlags)
    }
    if (step.outcome === 'broken') r.broken = true
    const isError = !step.nonError
    const msg = step.outcome + '-' + String(k)
    lastMsg = msg
    r.inFlight -= 1
    if (aborted || !r.broken) {
      return summaryFromRef(w, { ok: false, isError, message: msg }, fnCalls, clientIds, entryBrokenFlags)
    }
    disposeRef(w, 'h', r)
  }
  return summaryFromRef(w, { ok: false, isError: true, message: lastMsg }, fnCalls, clientIds, entryBrokenFlags)
}

interface ReplaceStep {
  outcome: 'ok' | 'logic' | 'broken'
  poolAction: 'none' | 'replace-healthy' | 'replace-broken' | 'other-alias'
  abortInside: boolean
}

interface ReplaceInput {
  attempts: number
  initial: 'empty' | 'healthy' | 'broken'
  steps: ReplaceStep[]
}

function genReplaceInput(rng: Prng): ReplaceInput {
  return {
    attempts: rng.pick([1, 2, 3, 4]),
    initial: rng.pick<ReplaceInput['initial']>(['empty', 'healthy', 'broken']),
    steps: Array.from({ length: 5 }, () => ({
      outcome: rng.pick<ReplaceStep['outcome']>(['ok', 'broken', 'broken', 'logic']),
      poolAction: rng.pick<ReplaceStep['poolAction']>(['none', 'replace-healthy', 'replace-broken', 'other-alias']),
      abortInside: rng.bool(0.2),
    })),
  }
}

async function runSutReplace(input: ReplaceInput): Promise<ReplaySummary> {
  const world = makeRealWorld(input.initial)
  const controller = new AbortController()
  let acquireCount = 0
  const queue = {
    get: (): Promise<PoolRecord> => {
      acquireCount += 1
      const f = world.allocReal(false)
      world.pool.set('h', f.record)
      return Promise.resolve(f.record)
    },
    set: () => undefined,
    delete: () => true,
    clear: () => undefined,
  }
  const engine: PoolEngine = { store: {} as unknown as HostStore, opts: { ...DEFAULTS }, pool: world.pool, acquireQueue: queue as unknown as Map<string, Promise<PoolRecord>> }
  let fnCalls = 0
  const clientIds: string[] = []
  const entryBrokenFlags: boolean[] = []
  const fn = async (client: Client): Promise<string> => {
    const f = world.byClient.get(client)!
    entryBrokenFlags.push(f.record.broken)
    const k = fnCalls
    fnCalls += 1
    clientIds.push(f.id)
    const step = input.steps[k % input.steps.length]!
    if (step.poolAction === 'replace-healthy') world.pool.set('h', world.allocReal(false).record)
    else if (step.poolAction === 'replace-broken') world.pool.set('h', world.allocReal(true).record)
    else if (step.poolAction === 'other-alias') world.pool.set('other', world.allocReal(false).record)
    if (step.abortInside) controller.abort()
    if (step.outcome === 'ok') return 'v-' + String(k)
    if (step.outcome === 'broken') f.record.broken = true
    throw new Error(step.outcome + '-' + String(k))
  }
  const outcome: ReplayOutcome = await withClient(engine, 'h', fn, input.attempts, controller.signal).then(
    value => ({ ok: true, value }),
    (err: unknown) => ({ ok: false, isError: err instanceof Error, message: err instanceof Error ? err.message : String(err) }),
  )
  return summaryFromReal(world.pool, world.allRecs, world.byClient, outcome, fnCalls, clientIds, entryBrokenFlags, acquireCount)
}

function runRefReplace(input: ReplaceInput): ReplaySummary {
  const w = makeRefWorld(input.initial)
  let aborted = false
  let fnCalls = 0
  const clientIds: string[] = []
  const entryBrokenFlags: boolean[] = []
  let lastMsg = 'undefined'
  for (let attempt = 1; attempt <= input.attempts; attempt += 1) {
    if (aborted) return summaryFromRef(w, { ok: false, isError: true, message: 'command cancelled by the caller' }, fnCalls, clientIds, entryBrokenFlags)
    let r = w.pool.get('h')
    if (r === undefined || r.broken) {
      if (r !== undefined) disposeRef(w, 'h', r)
      w.acquireCount += 1
      r = allocRef(w, false)
      w.pool.set('h', r)
    }
    r.inFlight += 1
    const k = fnCalls
    fnCalls += 1
    clientIds.push(r.id)
    entryBrokenFlags.push(r.broken)
    const step = input.steps[k % input.steps.length]!
    if (step.poolAction === 'replace-healthy') w.pool.set('h', allocRef(w, false))
    else if (step.poolAction === 'replace-broken') w.pool.set('h', allocRef(w, true))
    else if (step.poolAction === 'other-alias') w.pool.set('other', allocRef(w, false))
    if (step.abortInside) aborted = true
    r.inFlight -= 1
    if (step.outcome === 'ok') {
      return summaryFromRef(w, { ok: true, value: 'v-' + String(k) }, fnCalls, clientIds, entryBrokenFlags)
    }
    if (step.outcome === 'broken') r.broken = true
    const msg = step.outcome + '-' + String(k)
    lastMsg = msg
    if (aborted || !r.broken) {
      return summaryFromRef(w, { ok: false, isError: true, message: msg }, fnCalls, clientIds, entryBrokenFlags)
    }
    disposeRef(w, 'h', r)
  }
  return summaryFromRef(w, { ok: false, isError: true, message: lastMsg }, fnCalls, clientIds, entryBrokenFlags)
}

class FakeExecStream extends EventEmitter {
  readonly stderr = new EventEmitter()
  signals: string[] = []
  closeCalls = 0
  signal(name: string): void { this.signals.push(name) }
  close(): void { this.closeCalls += 1 }
}

type HostPlan = { mode: 'exit'; exitCode: number; stdout: string; stderr: string } | { mode: 'channelError'; errMsg: string }

interface ClusterOptIn {
  command: string
  aliases?: string[]
  environment?: string
  tags?: string[]
  maxWorkers?: number
}

function normStrings(v: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.filter(s => typeof s === 'string').map(s => s.trim()).filter(s => s !== '')
}

function refSelectSummaries(summaries: SshHostSummary[], opt: ClusterOptIn): SshHostSummary[] {
  const aliases = normStrings(opt.aliases)
  const tags = normStrings(opt.tags)
  const environment = typeof opt.environment === 'string' && opt.environment.trim() !== '' ? opt.environment.trim() : undefined
  if ((aliases === undefined || aliases.length === 0) && environment === undefined && (tags === undefined || tags.length === 0)) return []
  return summaries.filter(s =>
    (aliases === undefined || aliases.length === 0 || aliases.some(a => a === s.alias))
    && (environment === undefined || s.environment === environment)
    && (tags === undefined || tags.every(t => s.tags.some(x => x === t))))
}

function projectClusterRow(r: { alias: string; ok: boolean; exitCode?: number | null; timedOut?: boolean; stdout?: string; stderr?: string; durationMs?: number; error?: string }) {
  return {
    alias: r.alias, ok: r.ok, exitCode: r.exitCode, timedOut: r.timedOut, stdout: r.stdout, stderr: r.stderr, error: r.error,
    hasExitKey: Object.prototype.hasOwnProperty.call(r, 'exitCode'),
    hasDurationKey: Object.prototype.hasOwnProperty.call(r, 'durationMs'),
    hasErrorKey: Object.prototype.hasOwnProperty.call(r, 'error'),
    durationOk: r.durationMs === undefined || (typeof r.durationMs === 'number' && r.durationMs >= 0),
  }
}

function refExpectedClusterRows(targets: SshHostSummary[], plans: Map<string, HostPlan>, preAborted: boolean) {
  return targets.map((t) => {
    const p = plans.get(t.alias)!
    if (preAborted) {
      return projectClusterRow({ alias: t.alias, ok: false, exitCode: null, timedOut: false, stdout: '', stderr: '', durationMs: 0, error: 'command cancelled by the caller' })
    }
    if (p.mode === 'channelError') {
      return projectClusterRow({ alias: t.alias, ok: false, error: p.errMsg })
    }
    return projectClusterRow({ alias: t.alias, ok: p.exitCode === 0, exitCode: p.exitCode, timedOut: false, stdout: p.stdout, stderr: p.stderr, durationMs: 0 })
  }).sort((a, b) => (a.alias < b.alias ? -1 : 1))
}

function refClusterVerdict(summaries: SshHostSummary[], plans: Map<string, HostPlan>, defaultMaxWorkers: number, opt: ClusterOptIn, preAborted: boolean) {
  const aliases = normStrings(opt.aliases)
  const tags = normStrings(opt.tags)
  const env = typeof opt.environment === 'string' && opt.environment.trim() !== '' ? opt.environment.trim() : undefined
  const hasSel = (aliases !== undefined && aliases.length > 0) || env !== undefined || (tags !== undefined && tags.length > 0)
  if (!hasSel) return { rejected: true as const, message: 'ssh_cluster requires aliases, environment, or tags to limit the target set', rows: [], execCalls: 0, workers: 0, workExpected: false }
  const targets = refSelectSummaries(summaries, opt)
  if (targets.length === 0) return { rejected: false as const, message: null, rows: [], execCalls: 0, workers: 0, workExpected: false }
  if (opt.maxWorkers !== undefined && (!Number.isInteger(opt.maxWorkers) || opt.maxWorkers < 1)) {
    return { rejected: true as const, message: 'maxWorkers must be a positive integer', rows: [], execCalls: 0, workers: 0, workExpected: false }
  }
  const workers = Math.min(defaultMaxWorkers, opt.maxWorkers ?? defaultMaxWorkers, targets.length)
  const rows = refExpectedClusterRows(targets, plans, preAborted)
  return { rejected: false as const, message: null, rows, execCalls: preAborted ? 0 : targets.length, workers, workExpected: !preAborted }
}

interface ExecClientState { active: number; maxActive: number; execCalls: number }

function makeFakeExecClient(plan: HostPlan, state: ExecClientState) {
  return {
    exec: (_cmd: string, cb: (err: Error | undefined, stream?: FakeExecStream) => void) => {
      state.execCalls += 1
      state.active += 1
      state.maxActive = Math.max(state.maxActive, state.active)
      const stream = new FakeExecStream()
      cb(undefined, stream)
      queueMicrotask(() => {
        if (plan.mode === 'channelError') stream.emit('error', new Error(plan.errMsg))
        else {
          if (plan.stdout !== '') stream.emit('data', Buffer.from(plan.stdout, 'utf8'))
          if (plan.stderr !== '') stream.stderr.emit('data', Buffer.from(plan.stderr, 'utf8'))
          stream.emit('close', plan.exitCode)
        }
        state.active -= 1
      })
    },
  } as unknown as Client
}

type ExecScenario = 'exit' | 'timeout' | 'close-null' | 'abort' | 'pre-abort'

interface ExecCaseInput {
  scenario: ExecScenario
  timeoutMs: number | undefined
  exitCode: number
  outText: string
  errText: string
}

function refExecScenario(input: ExecCaseInput) {
  const budget = input.timeoutMs !== undefined && input.timeoutMs > 0 ? input.timeoutMs : 5000
  const base = { execCalls: input.scenario === 'pre-abort' ? 0 : 1, inFlight: 0, clientEnd: 0, poolSame: true }
  if (input.scenario === 'close-null') {
    return { kind: 'rejected', success: null, exitCode: null, timedOut: null, stdout: null, stderr: null, durationMs: -1, error: null, message: 'ssh: connection lost mid-flight (channel closed without an exit status)', ...base, killed: false }
  }
  if (input.scenario === 'pre-abort') {
    return { kind: 'resolved', success: false, exitCode: null, timedOut: false, stdout: '', stderr: '', durationMs: 0, error: 'command cancelled by the caller', message: null, ...base, killed: false }
  }
  if (input.scenario === 'abort') {
    return { kind: 'resolved', success: false, exitCode: null, timedOut: false, stdout: input.outText, stderr: input.errText, durationMs: 10, error: 'command cancelled by the caller', message: null, ...base, killed: true }
  }
  if (input.scenario === 'timeout') {
    return { kind: 'resolved', success: false, exitCode: null, timedOut: true, stdout: input.outText, stderr: input.errText, durationMs: budget, error: 'command timed out after ' + String(budget) + ' ms', message: null, ...base, killed: true }
  }
  return { kind: 'resolved', success: input.exitCode === 0, exitCode: input.exitCode, timedOut: false, stdout: input.outText, stderr: input.errText, durationMs: 10, error: undefined, message: null, ...base, killed: false }
}

type LifeOpKind = 'disposeCurrent' | 'disposeSpecific' | 'endChain' | 'invalidate' | 'markDisposed'

interface LifeOp { kind: LifeOpKind; alias: string; recIdx: number }

interface LifeInput {
  initPoolChoice: number[]
  hops: number[]
  initQueue: string[]
  ops: LifeOp[]
}

function applyLifeRef(pool: Map<string, number>, queue: Set<string>, endCounts: number[], op: LifeOp): void {
  if (op.kind === 'disposeCurrent') {
    const cur = pool.get(op.alias)
    if (cur !== undefined) {
      pool.delete(op.alias)
      endCounts[cur] = endCounts[cur]! + 1
    }
  } else if (op.kind === 'disposeSpecific') {
    if (pool.get(op.alias) === op.recIdx) {
      pool.delete(op.alias)
      endCounts[op.recIdx] = endCounts[op.recIdx]! + 1
    }
  } else if (op.kind === 'endChain') {
    endCounts[op.recIdx] = endCounts[op.recIdx]! + 1
  } else if (op.kind === 'invalidate') {
    queue.delete(op.alias)
  } else {
    queue.clear()
  }
}

function runLifeRef(input: LifeInput) {
  const pool = new Map<string, number>()
  input.initPoolChoice.forEach((c, i) => { if (c >= 0) pool.set('abc'[i]!, c) })
  const queue = new Set(input.initQueue)
  const endCounts = [0, 0, 0, 0]
  for (const op of input.ops) applyLifeRef(pool, queue, endCounts, op)
  return {
    pool: [...pool.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    queue: [...queue].sort(),
    endCounts,
    hopEndCounts: input.hops.map((n, i) => Array.from({ length: n }, () => endCounts[i])),
  }
}

function runLifeSut(input: LifeInput) {
  const recs = input.hops.map((h, i) => makeFakeRec('L' + String(i), { hops: h, throwEnd: i % 2 === 1 }))
  const pool = new Map<string, PoolRecord>()
  input.initPoolChoice.forEach((c, i) => { if (c >= 0) pool.set(['a', 'b'][i]!, recs[c]!.record) })
  const acquireQueue = new Map<string, Promise<PoolRecord>>()
  for (const key of input.initQueue) acquireQueue.set(key, Promise.resolve(recs[0]!.record))
  const engine: PoolEngine = { store: {} as unknown as HostStore, opts: { ...DEFAULTS }, pool, acquireQueue }
  const idxByRecord = new Map(recs.map((f, i) => [f.record, i] as const))
  for (const op of input.ops) {
    if (op.kind === 'disposeCurrent') disposeRecord(engine, op.alias)
    else if (op.kind === 'disposeSpecific') disposeRecord(engine, op.alias, recs[op.recIdx]!.record)
    else if (op.kind === 'endChain') endRecordChain(recs[op.recIdx]!.record)
    else if (op.kind === 'invalidate') invalidateAlias(engine, op.alias)
    else markPoolDisposed(engine)
  }
  return {
    pool: Array.from(pool.entries(), ([k, v]) => [k, idxByRecord.get(v) ?? -1] as [string, number]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    queue: [...acquireQueue.keys()].sort(),
    endCounts: recs.map(f => f.clientNode.endCount),
    hopEndCounts: recs.map(f => f.hopNodes.map(h => h.endCount)),
  }
}

function makeLifeArb(): Arbitrary<LifeInput> {
  return {
    generate(rng: Prng) {
      return {
        initPoolChoice: Array.from({ length: 2 }, () => rng.pick([-1, 0, 1, 2, 3])),
        hops: Array.from({ length: 4 }, () => rng.pick([1, 2, 0, 2])),
        initQueue: ['a', 'b', 'c'].filter(() => rng.bool(0.7)),
        ops: Array.from({ length: rng.int(2, 14) }, () => ({
          kind: rng.pick<LifeOpKind>(['disposeCurrent', 'disposeSpecific', 'endChain', 'endChain', 'invalidate', 'invalidate', 'markDisposed']),
          alias: rng.pick(['a', 'b', 'c']),
          recIdx: rng.int(0, 3),
        })),
      }
    },
    *shrink(value: LifeInput) {
      if (value.ops.length > 2) yield { ...value, ops: value.ops.slice(0, 2) }
      if (value.ops.length > 1) yield { ...value, ops: value.ops.slice(0, 1) }
    },
  }
}

interface SweepStep { kind: 'sweep' | 'setFlight' | 'replace'; advanceMs: number; alias: string; recIdx: number; flightVal: number }

interface SweepInput {
  idleTimeoutMs: number
  offsets: number[]
  flags: Array<{ pinned: boolean; inFlight: number }>
  initPool: Array<[string, number]>
  steps: SweepStep[]
}

const SWEEP_NOW0 = 1_000_000_000

function runSweepRef(input: SweepInput) {
  let now = SWEEP_NOW0
  const cut0 = now - input.idleTimeoutMs
  const mr = input.offsets.map((off, i) => ({ pinned: input.flags[i]!.pinned, inFlight: input.flags[i]!.inFlight, idleAt: cut0 + off, endCalls: 0 }))
  const pool = new Map<string, number>(input.initPool)
  for (const s of input.steps) {
    now += s.advanceMs
    if (s.kind === 'sweep') {
      const cut = now - input.idleTimeoutMs
      for (const [alias, idx] of [...pool.entries()]) {
        const r = mr[idx]!
        if (!r.pinned && r.inFlight === 0 && r.idleAt < cut) {
          pool.delete(alias)
          r.endCalls += 1
        }
      }
    } else if (s.kind === 'setFlight') {
      const cur = pool.get(s.alias)
      if (cur !== undefined) mr[cur]!.inFlight = s.flightVal
    } else {
      pool.set(s.alias, s.recIdx)
    }
  }
  return {
    pool: [...pool.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    endCounts: mr.map(r => r.endCalls),
    inFlights: mr.map(r => r.inFlight),
  }
}

function makeSweepArb(): Arbitrary<SweepInput> {
  const aliases = ['s0', 's1', 's2', 's3']
  return {
    generate(rng: Prng) {
      const initPool: Array<[string, number]> = []
      for (const a of aliases) if (rng.bool(0.85)) initPool.push([a, rng.int(0, 5)])
      return {
        idleTimeoutMs: rng.pick([0, 1, -1, 1000, -500, 60000]),
        offsets: Array.from({ length: 6 }, () => rng.pick([-1, 0, 1, -1, 0, 1, -50, 50, rng.int(-200, 200)])),
        flags: Array.from({ length: 6 }, () => ({ pinned: rng.bool(0.3), inFlight: rng.pick([0, 0, 0, 1, 2]) })),
        initPool,
        steps: Array.from({ length: rng.int(1, 5) }, () => ({
          kind: rng.pick<SweepStep['kind']>(['sweep', 'sweep', 'setFlight', 'replace']),
          advanceMs: rng.pick([0, 0, 100, 500, 1000]),
          alias: rng.pick(aliases),
          recIdx: rng.int(0, 5),
          flightVal: rng.pick([0, 0, 1, 2]),
        })),
      }
    },
    *shrink(value: SweepInput) {
      if (value.steps.length > 1) yield { ...value, steps: value.steps.slice(0, 1) }
    },
  }
}

type StartOp =
  | { kind: 'start'; alias: string; remotePort: number; localPort?: number; remoteHost?: string }
  | { kind: 'stop'; id: string }
  | { kind: 'stopAll'; alias?: string }

function genStartOps(rng: Prng): StartOp[] {
  const ids = Array.from({ length: 12 }, (_, i) => 'tun-' + String(i + 1)).concat(['tun-99'])
  return Array.from({ length: rng.int(4, 8) }, (): StartOp => {
    const kind = rng.pick(['start', 'start', 'stop', 'stopAll'])
    if (kind === 'start') {
      return {
        kind: 'start',
        alias: rng.pick(['sa', 'sb', 'unknown']),
        remotePort: rng.bool(0.85) ? rng.pick([1, 22, 8080, 65535, rng.int(1, 65535)]) : rng.pick([0, -1, 65536, 1.5, Number.NaN]),
        localPort: rng.bool(0.9) ? undefined : rng.pick([0, -1, 65536]),
        remoteHost: rng.bool(0.5) ? undefined : rng.pick(['127.0.0.1', 'localhost', '10.9.8.7', '内网主机']),
      }
    }
    if (kind === 'stop') return { kind: 'stop', id: rng.pick(ids) }
    return { kind: 'stopAll', alias: rng.pick<string | undefined>([undefined, 'sa', 'sb', 'other']) }
  })
}

interface TunnelLifeModel {
  active: Map<string, { alias: string; rec: PoolRecord }>
  pool: Map<string, PoolRecord>
  ends: Map<PoolRecord, number>
  pinned: Map<PoolRecord, boolean>
}

function applyLiteStop(m: TunnelLifeModel, id: string): boolean {
  const t = m.active.get(id)
  if (t === undefined) return false
  m.active.delete(id)
  const shared = [...m.active.values()].some(o => o.rec === t.rec)
  if (!shared) {
    if (m.pool.get(t.alias) === t.rec) {
      if (!t.rec.broken && t.rec.inFlight > 0) m.pinned.set(t.rec, false)
      else {
        m.pool.delete(t.alias)
        m.ends.set(t.rec, (m.ends.get(t.rec) ?? 0) + 1)
      }
    } else m.ends.set(t.rec, (m.ends.get(t.rec) ?? 0) + 1)
  }
  return true
}

type StartOutcome = { ok: true; v: TunnelInfo } | { ok: false; message: string }

function applyStartOutcome(op: Extract<StartOp, { kind: 'start' }>, info: StartOutcome, m: TunnelLifeModel, fallback: Map<string, PoolRecord>, hasAlias: boolean, nextId: number): number {
  const validPort = (x: number): boolean => Number.isInteger(x) && x >= 1 && x <= 65535
  const expErr = !validPort(op.remotePort) ? 'remotePort must be an integer in 1..65535'
    : op.localPort !== undefined && !validPort(op.localPort) ? 'localPort must be an integer in 1..65535'
    : !hasAlias ? 'alias \'' + op.alias + '\' not found — add it first' : null
  if (expErr !== null) {
    expect(oracleMatches(info.ok ? 'resolved' : info.message, expErr)).toBe(true)
    return nextId
  }
  if (!info.ok) throw new Error('expected tunnel start to succeed: ' + info.message)
  const expectedId = 'tun-' + String(nextId)
  expect(info.v.id).toBe(expectedId)
  expect(Number.isInteger(info.v.localPort) && info.v.localPort > 0).toBe(true)
  expect(oracleMatches({ alias: info.v.alias, remoteHost: info.v.remoteHost, remotePort: info.v.remotePort, state: info.v.state }, { alias: op.alias, remoteHost: op.remoteHost ?? '127.0.0.1', remotePort: op.remotePort, state: 'forwarding' })).toBe(true)
  const cur = m.pool.get(op.alias)
  if (cur !== undefined && cur.broken) { m.pool.delete(op.alias); m.ends.set(cur, (m.ends.get(cur) ?? 0) + 1) }
  const chosen = m.pool.get(op.alias) ?? fallback.get(op.alias)!
  m.pinned.set(chosen, true)
  m.active.set(expectedId, { alias: op.alias, rec: chosen })
  return nextId + 1
}

function checkTunnelLifeInvariants(engine: TunnelEngine, m: TunnelLifeModel, frecs: FakeRec[], ems: EventEmitter[], nextId: number): void {
  expect(engine.nextTunnelId).toBe(nextId)
  expect(listTunnels(engine).map(t => t.id).sort()).toEqual([...m.active.keys()].sort())
  expect(frecs.every(f => f.record.pinned === m.pinned.get(f.record) && f.clientNode.endCount === (m.ends.get(f.record) ?? 0) && f.record.inFlight === 0)).toBe(true)
  expect(ems.map((em, idx) => em.listenerCount('close') === [...m.active.values()].filter(t => t.rec === frecs[idx]!.record).length)).toEqual([true, true, true])
}

function applyModelDrop(m: RefTunModel, queue: Set<string>, alias: string): void {
  queue.delete(alias)
  const ids = [...m.alive.values()].filter(t => t.alias === alias).map(t => t.id)
  for (const id of ids) refStopModel(m, id)
  const curTag = m.pool.get(alias)
  if (curTag !== undefined) {
    m.pool.delete(alias)
    const r = m.recs.get(curTag)!
    r.clientEnd += 1
    r.hopEnds = r.hopEnds.map(n => n + 1)
  }
}

function applyModelDispose(m: RefTunModel, queue: Set<string>): void {
  queue.clear()
  for (const id of [...m.alive.keys()]) refStopModel(m, id)
  for (const alias of [...m.pool.keys()]) {
    const tag = m.pool.get(alias)
    if (tag !== undefined) {
      m.pool.delete(alias)
      const r = m.recs.get(tag)!
      r.clientEnd += 1
      r.hopEnds = r.hopEnds.map(n => n + 1)
    }
  }
}

describe('pbt tunnel and pool wave', () => {
  it('operator stopping tunnels one by one preserves sibling shared links and stays idempotent', () => {
    // Given tunnels sharing or replacing pool records with mixed pinned, broken and in-flight states
    // SUT: stopTunnel (src/engine/tunnel.ts)
    const topoArb = makeTunnelTopoArb()

    // When random single-tunnel stop sequences including repeated stops run against SUT and reference model
    forAll(topoArb, (topo) => {
      const h = makeTunnelHarness(topo)
      const m = makeRefModel(topo)
      const rng = createPrng(0x89ae1275 + topo.tuns.length)
      const ops = Array.from({ length: rng.int(4, 12) }, () => ({
        id: rng.pick([...topo.tuns.map(t => t.id), 'tun-1', 'tun-2', '', 'missing']),
        repeat: rng.bool(0.45),
      }))
      const sutReturns: boolean[] = []
      const refReturns: boolean[] = []
      for (const op of ops) {
        sutReturns.push(stopTunnel(h.engine, op.id))
        refReturns.push(refStopModel(m, op.id))
        if (op.repeat) {
          sutReturns.push(stopTunnel(h.engine, op.id))
          refReturns.push(refStopModel(m, op.id))
        }
      }
      expect(oracleMatches(sutReturns, refReturns)).toBe(true)
      expect(oracleMatches(sutSnapshot(h, topo), refSnapshot(m, topo))).toBe(true)
    }, { seed: 0x89ae1001, runs: FORALL_RUNS })

    // Then concrete sibling-killing and non-idempotent-stop mutants fail the same oracle
    const concreteTopo: TunnelTopo = {
      recs: [
        { pinned: true, broken: false, inFlight: 0, hops: 1 },
        { pinned: true, broken: false, inFlight: 0, hops: 0 },
        { pinned: false, broken: false, inFlight: 0, hops: 0 },
      ],
      poolChoices: [0, -1, -1],
      tuns: [
        { id: 'tun-1', alias: 'h0', recIdx: 0, sockCount: 1, localPort: 0 },
        { id: 'tun-2', alias: 'h0', recIdx: 0, sockCount: 1, localPort: 0 },
      ],
    }
    const cm = makeRefModel(concreteTopo)
    const exp = { returns: [refStopModel(cm, 'tun-1'), refStopModel(cm, 'tun-1')], snap: refSnapshot(cm, concreteTopo) }
    const mutant1 = { ...exp, snap: { ...exp.snap, recs: exp.snap.recs.map((r, i) => i === 0 ? { ...r, clientEnd: 1, pinned: false } : r) } }
    const mutant2 = { ...exp, returns: [true, true] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator stopping all tunnels by scope clears only matching tunnels and returns isolated list snapshots', () => {
    // Given tunnels across two non-empty aliases and an empty-string alias sharing pooled records
    // SUT: stopAllTunnels, listTunnels (src/engine/tunnel.ts)
    const topoArb = makeTunnelTopoArb()

    // When random scoped stopAllTunnels calls (undefined, alias, empty string or unknown scope) run
    forAll(topoArb, (topo) => {
      const h = makeTunnelHarness(topo)
      const m = makeRefModel(topo)
      const rng = createPrng(0x89ae2002 + topo.tuns.length)
      const scopes = Array.from({ length: rng.int(1, 5) }, () => rng.pick<string | undefined>([undefined, 'h0', 'h1', '', 'other']))
      const sutCounts: number[] = []
      const refCounts: number[] = []
      for (const scope of scopes) {
        sutCounts.push(stopAllTunnels(h.engine, scope))
        const matching = [...m.alive.values()].filter(t => scope === undefined || t.alias === scope)
        let expected = 0
        for (const t of matching) if (refStopModel(m, t.id)) expected += 1
        refCounts.push(expected)
      }
      const listed = listTunnels(h.engine)
      let isolated = true
      const first = listed[0]
      if (first !== undefined) {
        first.localPort = -777
        isolated = h.engine.tunnels.get(first.id)!.info.localPort !== -777
      }
      expect(isolated).toBe(true)
      expect(oracleMatches({ counts: sutCounts, snap: sutSnapshot(h, topo) }, { counts: refCounts, snap: refSnapshot(m, topo) })).toBe(true)
    }, { seed: 0x89ae2002, runs: 180 })

    // Then scope-ignoring and stale-registry mutant outputs are rejected
    const concreteTopo: TunnelTopo = {
      recs: [
        { pinned: true, broken: false, inFlight: 0, hops: 0 },
        { pinned: true, broken: false, inFlight: 0, hops: 0 },
        { pinned: false, broken: false, inFlight: 0, hops: 0 },
      ],
      poolChoices: [0, 1, -1],
      tuns: [
        { id: 'tun-1', alias: 'h0', recIdx: 0, sockCount: 0, localPort: 11 },
        { id: 'tun-2', alias: 'h1', recIdx: 1, sockCount: 0, localPort: 12 },
      ],
    }
    const cm = makeRefModel(concreteTopo)
    const mCount = (scope: string | undefined): number => {
      const matching = [...cm.alive.values()].filter(t => scope === undefined || t.alias === scope)
      let n = 0
      for (const t of matching) if (refStopModel(cm, t.id)) n += 1
      return n
    }
    const exp = { counts: [mCount('h0')], snap: refSnapshot(cm, concreteTopo) }
    const mutant1 = { ...exp, counts: [exp.counts[0]! + 1] }
    const mutant2 = { ...exp, snap: { ...exp.snap, aliveIds: [...exp.snap.aliveIds, 'tun-ghost'] } }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator setting connect timeouts passes readyTimeout and keepalive verbatim into ssh2 config', () => {
    // Given edge timeout budgets (0, 1, negatives, NaN, huge) and edge host, user and password strings
    // SUT: buildConnectConfig (src/engine/connection-pool.ts)
    interface TimeoutInput { timeoutMs: number; keepaliveMs: number; host: string; port: number; user: string; password: string | undefined; sockPresent: boolean }
    const gen: Arbitrary<TimeoutInput> = {
      generate(rng: Prng) {
        return {
          timeoutMs: edgeTimeout(rng),
          keepaliveMs: rng.pick([0, 1, -1, -1000, Number.NaN, 15000, Number.MAX_SAFE_INTEGER, rng.int(0, 100000)]),
          host: edgeText(rng),
          port: rng.pick([0, 22, -1, 65535, 65536, rng.int(1, 65535)]),
          user: edgeText(rng),
          password: rng.bool(0.25) ? undefined : edgeText(rng),
          sockPresent: rng.bool(0.6),
        }
      },
      *shrink(value: TimeoutInput) {
        if (!Object.is(value.timeoutMs, 0)) yield { ...value, timeoutMs: 0 }
        if (!Object.is(value.timeoutMs, 1)) yield { ...value, timeoutMs: 1 }
        if (value.host !== '') yield { ...value, host: '' }
      },
    }

    // When buildConnectConfig constructs the ssh2 ConnectConfig for each generated input
    forAll(gen, (input) => {
      const sockObj = input.sockPresent ? { tag: 'sock' } : undefined
      const sock = sockObj as unknown as ConnectConfig['sock'] | undefined
      const opts: Required<EngineOptions> = { ...DEFAULTS, connectTimeoutMs: input.timeoutMs, keepaliveIntervalMs: input.keepaliveMs }
      const entry = makeHostEntry('k09a', { host: input.host, port: input.port, user: input.user, auth: { kind: 'password', password: input.password } })
      const got = buildConnectConfig(entry, sock, opts)
      const expected: Record<string, unknown> = {
        host: input.host, port: input.port, username: input.user,
        readyTimeout: input.timeoutMs, keepaliveInterval: input.keepaliveMs, keepaliveCountMax: 3, tryKeyboard: true,
        password: input.password,
      }
      if (input.sockPresent) expected.sock = sockObj
      expect(oracleMatches(projectConfig(got as unknown as Record<string, unknown>, sockObj), projectConfig(expected, sockObj))).toBe(true)
      expect(Object.is(got.readyTimeout, input.timeoutMs)).toBe(true)
    }, { seed: 0x40bc0001, runs: FORALL_RUNS })

    // Then hardcoded-timeout and altered-keepalive mutants fail the field-level oracle
    const sockObj = { tag: 'sock' }
    const baseExpected: Record<string, unknown> = {
      host: 'h', port: 2222, username: 'u', readyTimeout: 1234, keepaliveInterval: 777, keepaliveCountMax: 3, tryKeyboard: true, password: 'pw', sock: sockObj,
    }
    const exp = projectConfig(baseExpected, sockObj)
    const mutant1 = projectConfig({ ...baseExpected, readyTimeout: DEFAULT_CONNECT_TIMEOUT_MS }, sockObj)
    const mutant2 = projectConfig({ ...baseExpected, keepaliveInterval: 15000 }, sockObj)
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator selecting auth kinds never leaks foreign credentials and keeps agent forwarding consistent', () => {
    // Given password, key and agent auth entries with cross-kind trap credentials, forwarding flags and agent paths
    // SUT: buildConnectConfig (src/engine/connection-pool.ts)
    const gen: Arbitrary<AuthInput> = {
      generate(rng: Prng) {
        return {
          kind: rng.pick(['password', 'key', 'agent']),
          password: rng.bool(0.8) ? edgeText(rng) : undefined,
          privateKey: rng.bool(0.75) ? rng.pick(['', 'KEY-' + edgeText(rng), '{{PRIVATE_KEY_1x8y4oqg}}\nline2']) : undefined,
          keyPath: rng.bool(0.7) ? '/nonexistent-dsh-pbt/' + rng.nextU32().toString(16) : undefined,
          passphrase: rng.pick([undefined, '', 'pw-phrase', edgeText(rng)]),
          agentMode: rng.pick(['literal', 'padded', 'blank', 'token']),
          agentLiteral: rng.pick(['/tmp/agent.sock', 'pageant', WINDOWS_AGENT_PIPE, '/tmp/中.sock', '-c', '\u{1f600}']),
          forwardAgent: rng.bool(),
          timeoutMs: edgeTimeout(rng),
        }
      },
      *shrink(value: AuthInput) {
        if (value.kind !== 'password') yield { ...value, kind: 'password' }
        if (value.forwardAgent) yield { ...value, forwardAgent: false }
      },
    }

    // When buildConnectConfig runs over each auth combination, outputs and exact refusals match the reference
    forAll(gen, (input) => {
      const agentPath = input.agentMode === 'literal' ? input.agentLiteral
        : input.agentMode === 'padded' ? '  ' + input.agentLiteral + ' \n'
        : input.agentMode === 'blank' ? '   ' : '$SSH_AUTH_SOCK'
      const entry = makeHostEntry('k09b', {
        host: 'h-auth', port: 22, user: 'u-auth', forwardAgent: input.forwardAgent,
        auth: { kind: input.kind, password: input.password, privateKey: input.privateKey, keyPath: input.keyPath, passphrase: input.passphrase, agentPath },
      })
      let got: ReturnType<typeof refAuthOutcome>
      try {
        const cfg = buildConnectConfig(entry, undefined, { ...DEFAULTS, connectTimeoutMs: input.timeoutMs })
        got = { threw: false, summary: projectConfig(cfg as unknown as Record<string, unknown>, undefined) }
      } catch (error) {
        got = { threw: true, message: (error as Error).message }
      }
      expect(oracleMatches(got, refAuthOutcome(input))).toBe(true)
    }, { seed: 0x40bc0002, runs: FORALL_RUNS })

    // Then leaked-key and stray-agentForward mutant configs fail the credential oracle
    const baseExpected: Record<string, unknown> = { host: 'h', port: 22, username: 'u', readyTimeout: 4321, keepaliveInterval: DEFAULTS.keepaliveIntervalMs, keepaliveCountMax: 3, tryKeyboard: true, password: 'pw1' }
    const exp = projectConfig(baseExpected, undefined)
    const mutant1 = projectConfig({ ...baseExpected, privateKey: 'LEAKED-KEY' }, undefined)
    const mutant2 = projectConfig({ ...baseExpected, agentForward: true }, undefined)
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator executing commands through withClient retries only broken links within budget and never replays cancelled work', async () => {
    // Given varied attempt budgets, initial pool health, per-attempt outcomes and pre/acquire/mid-fn abort timings
    // SUT: withClient (src/engine/connection-pool.ts)
    const RUNS = 100

    // When each scenario runs against the real withClient over an in-memory pool and scripted fake clients
    const rng = createPrng(0x958a101)
    for (let i = 0; i < RUNS; i += 1) {
      const input = genReplayInput(rng)
      const got = await runSutReplay(input)
      const expected = runRefReplay(input)
      expect(oracleMatches(got, expected)).toBe(true)
      expect(got.recStates.every(r => r.inFlight === 0)).toBe(true)
    }

    // Then post-abort replay and dispose-on-cancel mutant outcomes are rejected by the retry oracle
    const baseInput: ReplayInput = {
      attempts: 3,
      initial: 'healthy',
      script: [
        { outcome: 'broken', nonError: false, value: '' },
        { outcome: 'ok', nonError: false, value: 'replayed' },
      ],
      cancelMode: 'fn',
      cancelFnIndex: 0,
    }
    const exp = runRefReplay(baseInput)
    const mutant1: ReplaySummary = { ...exp, fnCalls: exp.fnCalls + 1, clientIds: [...exp.clientIds, 'r0'] }
    const mutant2: ReplaySummary = {
      ...exp,
      poolIds: [],
      recStates: exp.recStates.map(r => ({ ...r, clientEnd: 1, hopEnd: 1 })),
    }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator losing a broken record respects concurrent pool replacements without killing replacement links', async () => {
    // Given scripts that replace the pool entry under the running alias or another alias mid-command before breaking
    // SUT: withClient, disposeRecord (src/engine/connection-pool.ts)
    const RUNS = 100

    // When commands execute, break or fail alongside concurrent pool replacements, SUT matches reference ownership
    const rng = createPrng(0x958a202)
    for (let i = 0; i < RUNS; i += 1) {
      const input = genReplaceInput(rng)
      const got = await runSutReplace(input)
      const expected = runRefReplace(input)
      expect(oracleMatches(got, expected)).toBe(true)
      expect(got.recStates.every(r => r.inFlight === 0)).toBe(true)
    }

    // Then killing-a-replacement and spurious-reconnect mutant outcomes fail the ownership oracle
    const baseInput: ReplaceInput = {
      attempts: 3,
      initial: 'healthy',
      steps: [
        { outcome: 'broken', poolAction: 'replace-healthy', abortInside: false },
        { outcome: 'ok', poolAction: 'none', abortInside: false },
      ],
    }
    const exp = runRefReplace(baseInput)
    const mutant1: ReplaySummary = {
      ...exp,
      recStates: exp.recStates.map((r, idx) => idx === 1 ? { ...r, clientEnd: 1, hopEnd: 1 } : r),
    }
    const mutant2: ReplaySummary = { ...exp, acquireCount: exp.acquireCount + 1 }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator chaining ProxyJump specs resolves alias shadows, at-sign users and hop order while refusing bad hops', () => {
    // Given multi-hop sequences mixing configured aliases (including address-like alias), bracketed IPv6, at-sign users and invalid specs
    // SUT: resolveHop (src/engine/connection-pool.ts)
    type Item = { kind: 'alias' | 'addr' | 'bad'; spec: string; host: string; port: number; rawUser: string | undefined }
    const storeEntries = [
      makeHostEntry('bastion', { host: '10.1.1.1', port: 2222, user: 'jumpuser', auth: { kind: 'key', privateKey: 'cfg-key' } }),
      makeHostEntry('addr-like:2222', { host: '10.2.2.2', port: 2200, user: 'cfguser' }),
    ]
    const storeMap = new Map(storeEntries.map(e => [e.alias, e]))
    const storeRefSet = new Set<SshHostEntry>(storeEntries)
    const gen: Arbitrary<Item[]> = {
      generate(rng: Prng) {
        return Array.from({ length: rng.int(1, 6) }, (): Item => {
          const kind = rng.pick<Item['kind']>(['addr', 'addr', 'addr', 'alias', 'bad'])
          if (kind === 'alias') return { kind, spec: rng.pick(['bastion', 'addr-like:2222']), host: '', port: 0, rawUser: undefined }
          if (kind === 'bad') return { kind, spec: rng.pick(['', '   ', 'user@', '@', 'h:', 'h:0', 'h:65536', 'h:2e3', 'h:0x10', 'h:-1', 'ho st', 'u s@host', '[::1', '[::1]junk', ':22']), host: '', port: 0, rawUser: undefined }
          const isV6 = rng.bool(0.3)
          const host = isV6 ? rng.pick(['::1', '2001:db8::1', 'fe80::a:b']) : rng.pick(['example.com', '10.0.0.1', '0x10', '2e3', '-c', '中文主机'])
          const port = rng.pick([22, 1, 65535, rng.int(1, 65535)])
          const hasPort = rng.bool(0.6)
          const portText = hasPort ? ':' + (rng.bool(0.3) ? '00' : '') + String(port) : ''
          const rawUser = rng.pick<string | undefined>([undefined, '', 'admin', 'u@domain', '-c', '中文用户', '\u{1f600}'])
          const core = (rawUser === undefined ? '' : rawUser + '@') + (isV6 ? '[' + host + ']' : host) + portText
          const spec = rng.pick(['', '  ', '\t']) + core + rng.pick(['', '  ', '\n'])
          return { kind, spec, host, port: hasPort ? port : 22, rawUser }
        })
      },
      *shrink(value: Item[]) {
        if (value.length > 1) yield value.slice(0, 1)
      },
    }
    const refItem = (it: Item): Record<string, unknown> => {
      const configured = storeMap.get(it.spec)
      if (configured !== undefined) {
        return { ok: true, fromStore: true, alias: configured.alias, host: configured.host, port: configured.port, user: configured.user, authTag: 'store', pjLen: configured.proxyJump.length, tagLen: configured.tags.length, hasFwd: Object.prototype.hasOwnProperty.call(configured, 'forwardAgent'), timeOk: Number.isFinite(configured.createdAt) && Number.isFinite(configured.updatedAt) }
      }
      if (it.kind === 'bad') return { ok: false, message: 'proxyJump \'' + it.spec + '\' is neither a configured alias nor a [user@]host[:port] address' }
      const user = it.rawUser === undefined || it.rawUser === '' ? (process.env.USER ?? 'targetuser') : it.rawUser
      return { ok: true, fromStore: false, alias: it.spec, host: it.host, port: it.port, user, authTag: 'target', pjLen: 0, tagLen: 0, hasFwd: false, timeOk: true }
    }
    const entry = makeHostEntry('target', { user: 'targetuser', forwardAgent: true, auth: { kind: 'key', privateKey: 'target-key' } })
    const engine: PoolEngine = { ...makePoolEngine(), store: { find: (alias: string) => storeMap.get(alias) } as unknown as HostStore }

    // When resolveHop resolves each hop in the proxyJump sequence, order and fields match independent expectations
    forAll(gen, (items) => {
      const got = items.map((it) => {
        try {
          const h = resolveHop(engine, entry, it.spec)
          return { ok: true, fromStore: storeRefSet.has(h), alias: h.alias, host: h.host, port: h.port, user: h.user, authTag: h.auth === entry.auth ? 'target' : 'store', pjLen: h.proxyJump.length, tagLen: h.tags.length, hasFwd: Object.prototype.hasOwnProperty.call(h, 'forwardAgent'), timeOk: Number.isFinite(h.createdAt) && Number.isFinite(h.updatedAt) }
        } catch (error) {
          return { ok: false, message: (error as Error).message }
        }
      })
      expect(oracleMatches(got, items.map(refItem))).toBe(true)
    }, { seed: 0x31a70007, runs: FORALL_RUNS })

    // Then hop-order reversal and wrong default-port mutants fail the chain oracle
    const baseItems: Item[] = [
      { kind: 'addr', spec: 'u1@jump-a:2222', host: 'jump-a', port: 2222, rawUser: 'u1' },
      { kind: 'addr', spec: 'jump-b', host: 'jump-b', port: 22, rawUser: undefined },
    ]
    const exp = baseItems.map(refItem)
    const mutant1 = [exp[1]!, exp[0]!]
    const mutant2 = exp.map((r, i) => i === 1 ? { ...r, port: 2222 } : r)
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator resolving agent paths normalizes blanks, tildes and SSH_AUTH_SOCK tokens with exact fallback order', () => {
    // Given explicit, padded, tilde, env-token, blank and undefined agentPath values under set, empty or unset SSH_AUTH_SOCK
    // SUT: resolveAgentPath, resolveForwardAgentPath (src/engine/connection-pool.ts)
    type Mode = 'literal' | 'padded' | 'tilde' | 'tildeSlash' | 'envName' | 'envDollar' | 'blank' | 'undef'
    interface AgentIn { mode: Mode; literal: string; sockMode: 'set' | 'space' | 'empty' | 'unset' }
    const gen: Arbitrary<AgentIn> = {
      generate(rng: Prng) {
        return {
          mode: rng.pick<Mode>(['literal', 'padded', 'tilde', 'tildeSlash', 'envName', 'envDollar', 'blank', 'undef']),
          literal: rng.pick(['/tmp/agent.sock', 'pageant', WINDOWS_AGENT_PIPE, '-c', '中sock', edgeText(rng).replace(/^\s+|\s+$/g, '') || '/tmp/x.sock']),
          sockMode: rng.pick<AgentIn['sockMode']>(['set', 'space', 'empty', 'unset']),
        }
      },
      *shrink(value: AgentIn) {
        if (value.mode !== 'literal') yield { ...value, mode: 'literal' }
        if (value.sockMode !== 'set') yield { ...value, sockMode: 'set' }
      },
    }
    const toInput = (v: AgentIn): string | undefined => v.mode === 'literal' ? v.literal
      : v.mode === 'padded' ? '  ' + v.literal + ' \n'
      : v.mode === 'tilde' ? '~'
      : v.mode === 'tildeSlash' ? '~/agent dir/s.sock'
      : v.mode === 'envName' ? 'SSH_AUTH_SOCK'
      : v.mode === 'envDollar' ? ' $SSH_AUTH_SOCK '
      : v.mode === 'blank' ? '   ' : undefined
    const refAgent = (v: AgentIn, sockEnv: string | undefined): string | undefined => {
      if (v.mode === 'literal' || v.mode === 'padded') return v.literal
      if (v.mode === 'tilde') return homedir()
      if (v.mode === 'tildeSlash') return join(homedir(), 'agent dir/s.sock')
      if (sockEnv !== undefined && sockEnv !== '') return sockEnv
      return process.platform === 'win32' ? WINDOWS_AGENT_PIPE : undefined
    }

    // When resolveAgentPath and resolveForwardAgentPath run under each env state, both match the reference path
    forAll(gen, (input) => {
      const prev = process.env.SSH_AUTH_SOCK
      try {
        if (input.sockMode === 'set') process.env.SSH_AUTH_SOCK = '/tmp/env-agent.sock'
        else if (input.sockMode === 'space') process.env.SSH_AUTH_SOCK = '   '
        else if (input.sockMode === 'empty') process.env.SSH_AUTH_SOCK = ''
        else delete process.env.SSH_AUTH_SOCK
        const arg = toInput(input)
        const expected = refAgent(input, process.env.SSH_AUTH_SOCK)
        expect(oracleMatches(resolveAgentPath(arg), expected)).toBe(true)
        expect(resolveForwardAgentPath(arg)).toBe(expected)
      } finally {
        if (prev === undefined) delete process.env.SSH_AUTH_SOCK
        else process.env.SSH_AUTH_SOCK = prev
      }
    }, { seed: 0x31a70008, runs: FORALL_RUNS })

    // Then empty-path literal and unresolved-token mutants fail the resolution oracle
    const exp = refAgent({ mode: 'literal', literal: '/tmp/agent.sock', sockMode: 'set' }, '/tmp/env-agent.sock')
    const mutant1 = ''
    const mutant2 = 'SSH_AUTH_SOCK'
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator supplying cluster selectors has them recognized only when non-blank trimmed strings exist', () => {
    // Given aliases and tags arrays mixing non-strings, whitespace strings and Unicode alongside varied environment values
    // SUT: hasClusterSelector (src/engine/cluster.ts)
    interface SelIn { aliases: unknown; environment: unknown; tags: unknown }
    const listArb: Arbitrary<unknown> = {
      generate(rng: Prng) {
        const fixed = rng.pick<unknown>([
          undefined, null, 'prod', 123, [], ['', '   ', '\n'], [0, null, true, ['x']], [' prod '], ['0', '-1', '--'], ['中文', '\u{1f600}'], [42], ['a', '', 7],
        ])
        if (rng.bool(0.5)) return fixed
        return Array.from({ length: rng.int(0, 5) }, () => rng.pick<unknown>(['', '  ', '\t', '-c', 'tag1', 0, null, undefined, edgeText(rng)]))
      },
      *shrink(value: unknown) {
        if (Array.isArray(value) && value.length > 0) yield value.slice(0, 1)
        if (value !== undefined) yield undefined
      },
    }
    const envArb: Arbitrary<unknown> = {
      generate(rng: Prng) {
        return rng.pick<unknown>(['', '   ', '\r\n', ' prod ', '0', '-1', undefined, null, 0, true, [], '环境']) as unknown
      },
      *shrink(value: unknown) {
        if (value !== '') yield ''
      },
    }
    const gen: Arbitrary<SelIn> = {
      generate(rng: Prng, size: number) {
        return { aliases: listArb.generate(rng, size), environment: envArb.generate(rng, size), tags: listArb.generate(rng, size) }
      },
      *shrink(value: SelIn) {
        yield { ...value, aliases: [] }
        yield { ...value, environment: undefined }
      },
    }
    const nonBlankItem = (v: unknown): boolean => Array.isArray(v) && v.some(x => typeof x === 'string' && x.trim() !== '')
    const refSel = (v: SelIn): boolean => nonBlankItem(v.aliases) || (typeof v.environment === 'string' && v.environment.trim() !== '') || nonBlankItem(v.tags)

    // When hasClusterSelector evaluates each candidate selector object, verdicts match the reference predicate
    forAll(gen, (input) => {
      const got = hasClusterSelector(input as unknown as ClusterSelector)
      expect(typeof got).toBe('boolean')
      expect(oracleMatches({ verdict: got }, { verdict: refSel(input) })).toBe(true)
    }, { seed: 0x31a70009, runs: FORALL_RUNS })

    // Then missed-trim and non-boolean mutant verdicts are rejected by the selector oracle
    const exp = { verdict: refSel({ aliases: ['  h1  '], environment: '  ', tags: [''] }) }
    const mutant1 = { verdict: false }
    const mutant2 = { verdict: 'true' }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator running cluster filters targets by all selectors and respects worker caps and cancellation', async () => {
    // Given host summaries with varied environments and tags, pre-populated healthy fake pool records and maxWorkers edges
    // SUT: cluster (src/engine/cluster.ts) with execCommand and withClient transitively
    const RUNS = 100

    // When cluster executes against per-host scripted exit or channel-error streams, results match reference selection
    const rng = createPrng(0xc1c5710)
    for (let i = 0; i < RUNS; i += 1) {
      const summaries: SshHostSummary[] = []
      const plans = new Map<string, HostPlan>()
      const pool = new Map<string, PoolRecord>()
      const state: ExecClientState = { active: 0, maxActive: 0, execCalls: 0 }
      const count = rng.int(1, 8)
      for (let h = 0; h < count; h += 1) {
        const alias = 'host-' + String(h)
        const environment = rng.pick<string | undefined>(['prod', 'dev', 'stage', undefined])
        const tags = ['tag0', 'tag1', 'tag2'].filter(() => rng.bool(0.5))
        summaries.push({ alias, host: 'h' + String(h), port: 22, user: 'u', auth: 'password', keyReady: true, proxyJump: [], tags, forwardAgent: false, createdAt: 1, updatedAt: 2, ...(environment !== undefined ? { environment } : {}) })
        const plan: HostPlan = rng.bool(0.75)
          ? { mode: 'exit', exitCode: rng.pick([0, 0, 1, 2, 127]), stdout: 'out-' + alias + edgeText(rng), stderr: rng.bool(0.3) ? 'warn' : '' }
          : { mode: 'channelError', errMsg: 'boom-' + alias }
        plans.set(alias, plan)
        pool.set(alias, { client: makeFakeExecClient(plan, state), hops: [], idleAt: 1, pinned: false, broken: false, inFlight: 0 })
      }
      const defaultMaxWorkers = rng.pick([1, 2, 3, 8])
      const opt: ClusterOptIn = {
        command: 'probe',
        aliases: rng.pick<string[] | undefined>([undefined, [], [' host-0 '], ['', '   '], ['host-0', 'host-2'], ['missing']]),
        environment: rng.pick<string | undefined>([undefined, 'prod', ' prod ', '   ', 'missing']),
        tags: rng.pick<string[] | undefined>([undefined, ['tag0'], ['tag0', 'tag1'], ['', ' tag0 '], []]),
        maxWorkers: rng.pick<number | undefined>([undefined, 1, 2, 4, 0, -1, 1.5, Number.NaN]),
      }
      const controller = new AbortController()
      const preAborted = rng.bool(0.2)
      if (preAborted) controller.abort()
      const engine: PoolEngine = { store: { listSummaries: () => summaries } as unknown as HostStore, opts: { ...DEFAULTS, defaultMaxWorkers }, pool, acquireQueue: new Map() }
      const gotRun = await cluster(engine, { ...opt, signal: controller.signal }).then(
        rows => ({ rejected: false as const, rows }),
        (err: unknown) => ({ rejected: true as const, message: (err as Error).message, rows: [] as never[] }),
      )
      const ref = refClusterVerdict(summaries, plans, defaultMaxWorkers, opt, preAborted)
      const gotCore = { rejected: gotRun.rejected, message: gotRun.rejected ? gotRun.message : null, rows: gotRun.rows.map(projectClusterRow).sort((a, b) => (a.alias < b.alias ? -1 : 1)), execCalls: state.execCalls }
      const expCore = { rejected: ref.rejected, message: ref.message, rows: ref.rows, execCalls: ref.execCalls }
      expect(oracleMatches(gotCore, expCore)).toBe(true)
      expect(state.maxActive).toBeLessThanOrEqual(ref.workers)
      expect(state.maxActive >= 1).toBe(ref.workExpected)
      expect([...pool.values()].every(r => r.inFlight === 0)).toBe(true)
    }

    // Then some-tag matching and forced-ok mutant rows fail the cluster oracle
    const concreteS: SshHostSummary[] = ([['a', ['x', 'y']], ['b', ['x']]] as const).map(([alias, tags]) => ({ alias, host: 'h', port: 22, user: 'u', auth: 'password', keyReady: true, proxyJump: [], tags: [...tags], forwardAgent: false, createdAt: 1, updatedAt: 2 }))
    const concreteP = new Map<string, HostPlan>([['a', { mode: 'exit', exitCode: 0, stdout: 'A', stderr: '' }], ['b', { mode: 'exit', exitCode: 1, stdout: 'B', stderr: '' }]])
    const ref = refClusterVerdict(concreteS, concreteP, 2, { command: 'c', tags: ['x'] }, false)
    const exp = { rejected: ref.rejected, message: ref.message, rows: ref.rows, execCalls: ref.execCalls }
    const mutant1 = { ...exp, execCalls: exp.execCalls + 1 }
    const mutant2 = { ...exp, rows: exp.rows.map(r => ({ ...r, ok: true })) }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator running execCommand sees exact exit, timeout budget, abort and close-without-status outcomes', async () => {
    // Given timeoutMs values (undefined, 0, negative, NaN, positive) and five channel lifecycle scenarios under fake timers
    // SUT: execCommand (src/engine/connection-pool.ts)
    const RUNS = 100

    // When each scenario drives its fake channel and virtual clock, execCommand settles with reference results
    vi.useFakeTimers()
    try {
      const rng = createPrng(0xeec111)
      for (let i = 0; i < RUNS; i += 1) {
        vi.setSystemTime(1_000_000)
        vi.clearAllTimers()
        const timeoutMs = rng.pick<number | undefined>([undefined, 0, -5, Number.NaN, 200, 1500])
        const budget = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : 5000
        const scenario = rng.pick<ExecScenario>(['exit', 'timeout', 'close-null', 'abort', 'pre-abort'])
        const outText = rng.pick(['', 'hello', '中文输出', '\u{1f600}x', edgeText(rng)])
        const errText = rng.pick(['', 'err', '警告\r\n'])
        const fullOut = Buffer.from(outText, 'utf8')
        const byteIdx = rng.int(0, fullOut.length)
        const outChunks = [fullOut.subarray(0, byteIdx), fullOut.subarray(byteIdx)]
        const input: ExecCaseInput = { scenario, timeoutMs, exitCode: rng.pick([0, 0, 1, 7, 255]), outText, errText }
        const frec = makeFakeRec('exec-r', { hops: 0 })
        const pool = new Map<string, PoolRecord>([['h', frec.record]])
        const controller = new AbortController()
        let captured: FakeExecStream | undefined
        let execCalls = 0
        const fakeClient = { exec: (_cmd: string, cb: (err: Error | undefined, stream?: FakeExecStream) => void) => { execCalls += 1; captured = new FakeExecStream(); cb(undefined, captured) } }
        frec.record.client = fakeClient as unknown as Client
        const engine: PoolEngine = { ...makePoolEngine({ defaultExecTimeoutMs: 5000 }), pool }
        if (scenario === 'pre-abort') controller.abort()
        const pending = execCommand(engine, 'h', 'cmd', timeoutMs, controller.signal)
        await Promise.resolve()
        if (scenario !== 'pre-abort') {
          for (const ch of outChunks) captured?.emit('data', ch)
          if (errText !== '') captured?.stderr.emit('data', Buffer.from(errText, 'utf8'))
        }
        if (scenario === 'exit' || scenario === 'close-null') {
          vi.advanceTimersByTime(10)
          captured?.emit('close', scenario === 'exit' ? input.exitCode : null)
        } else if (scenario === 'timeout') {
          vi.advanceTimersByTime(budget)
          captured?.emit('close', 0)
        } else if (scenario === 'abort') {
          vi.advanceTimersByTime(10)
          controller.abort()
          captured?.emit('close', 0)
        }
        const out = await pending.then(
          r => ({ ok: true as const, r, message: null as string | null }),
          (err: unknown) => ({ ok: false as const, r: null, message: err instanceof Error ? err.message : String(err) }),
        )
        const killed = captured?.signals.some(s => s === 'KILL') ?? false
        const got = {
          kind: out.ok ? 'resolved' : 'rejected',
          success: out.r ? out.r.success : null, exitCode: out.r ? out.r.exitCode : null, timedOut: out.r ? out.r.timedOut : null,
          stdout: out.r ? out.r.stdout : null, stderr: out.r ? out.r.stderr : null, durationMs: out.r ? out.r.durationMs : -1,
          error: out.r ? out.r.error : null, message: out.message, execCalls, inFlight: frec.record.inFlight,
          clientEnd: frec.clientNode.endCount, poolSame: pool.get('h') === frec.record, killed,
        }
        expect(oracleMatches(got, refExecScenario(input))).toBe(true)
      }
    } finally {
      vi.useRealTimers()
    }

    // Then untimed-out and success-on-timeout mutant outputs fail the exec oracle
    const exp = refExecScenario({ scenario: 'timeout', timeoutMs: 300, exitCode: 0, outText: 'abc', errText: '' })
    const mutant1 = { ...exp, timedOut: false, error: undefined }
    const mutant2 = { ...exp, success: true, exitCode: 0 }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator disposing records or marking pools disposed only tears down current owners and drains all hops on end', () => {
    // Given multi-alias pools with shared/replaced records, throwing end hooks and queued acquire promises
    // SUT: disposeRecord, endRecordChain, invalidateAlias, markPoolDisposed (src/engine/connection-pool.ts)
    const gen = makeLifeArb()

    // When random ownership and lifecycle sequences run, pool entries, queue keys and end counts match reference
    forAll(gen, (input) => {
      expect(oracleMatches(runLifeSut(input), runLifeRef(input))).toBe(true)
    }, { seed: 0x1fe00012, runs: FORALL_RUNS })

    // Then stale-owner disposal and short-circuited endChain mutants fail the lifecycle oracle
    const concrete: LifeInput = {
      initPoolChoice: [0, 1],
      hops: [0, 2, 1, 0],
      initQueue: ['a', 'b'],
      ops: [
        { kind: 'disposeSpecific', alias: 'a', recIdx: 1 },
        { kind: 'endChain', alias: 'b', recIdx: 1 },
        { kind: 'invalidate', alias: 'b', recIdx: 0 },
      ],
    }
    const exp = runLifeRef(concrete)
    const mutant1 = { ...exp, pool: exp.pool.filter(e => e[0] !== 'a') }
    const mutant2 = { ...exp, hopEndCounts: exp.hopEndCounts.map((hs, i) => i === 1 ? [hs[0] ?? 0, 0] : hs) }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator sweeping pools over virtual time evicts only unpinned zero-flight records strictly past cutoff', () => {
    // Given records positioned at cutoff-1, cutoff and cutoff+1 with mixed pinned and inFlight flags across sweeps and flight edits
    // SUT: sweepPool (src/engine/connection-pool.ts)
    const gen = makeSweepArb()

    // When sweeps run under vi.setSystemTime, surviving pool entries and end counts match the strict-cutoff reference
    vi.useFakeTimers()
    try {
      forAll(gen, (input) => {
        let now = SWEEP_NOW0
        vi.setSystemTime(now)
        const cut0 = now - input.idleTimeoutMs
        const frecs = input.offsets.map((off, i) => makeFakeRec('s' + String(i), { pinned: input.flags[i]!.pinned, inFlight: input.flags[i]!.inFlight, idleAt: cut0 + off, hops: 1 }))
        const pool = new Map<string, PoolRecord>(input.initPool.map(([a, idx]) => [a, frecs[idx]!.record]))
        const idxByRecord = new Map(frecs.map((f, i) => [f.record, i] as const))
        const engine: PoolEngine = { ...makePoolEngine({ idleTimeoutMs: input.idleTimeoutMs }), pool }
        for (const s of input.steps) {
          now += s.advanceMs
          vi.setSystemTime(now)
          if (s.kind === 'sweep') sweepPool(engine)
          else if (s.kind === 'setFlight') {
            const cur = pool.get(s.alias)
            if (cur) cur.inFlight = s.flightVal
          } else pool.set(s.alias, frecs[s.recIdx]!.record)
        }
        const got = {
          pool: Array.from(pool.entries(), ([k, v]) => [k, idxByRecord.get(v) ?? -1] as [string, number]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
          endCounts: frecs.map(f => f.clientNode.endCount),
          inFlights: frecs.map(f => f.record.inFlight),
        }
        expect(frecs.every(f => f.hopNodes[0]!.endCount === f.clientNode.endCount)).toBe(true)
        expect(oracleMatches(got, runSweepRef(input))).toBe(true)
      }, { seed: 0x5ee90013, runs: FORALL_RUNS })
    } finally {
      vi.useRealTimers()
    }

    // Then off-by-one cutoff and ignore-pinned mutant pool states are rejected
    const concrete: SweepInput = {
      idleTimeoutMs: 1000,
      offsets: [0, -1, -50, -50, 0, 0],
      flags: [
        { pinned: false, inFlight: 0 }, { pinned: false, inFlight: 0 }, { pinned: true, inFlight: 0 }, { pinned: false, inFlight: 1 },
        { pinned: false, inFlight: 0 }, { pinned: false, inFlight: 0 },
      ],
      initPool: [['s0', 0], ['s1', 1], ['s2', 2], ['s3', 3]],
      steps: [{ kind: 'sweep', advanceMs: 0, alias: 's0', recIdx: 0, flightVal: 0 }],
    }
    const exp = runSweepRef(concrete)
    expect(oracleMatches(exp.pool, [['s0', 0], ['s2', 2], ['s3', 3]])).toBe(true)
    const mutant1 = { ...exp, pool: exp.pool.filter(e => e[0] !== 's0') }
    const mutant2 = { ...exp, pool: exp.pool.filter(e => e[0] !== 's2') }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator starting and stopping real loopback tunnels balances link hooks, ids and shared pool records', async () => {
    // Given healthy, empty or broken initial pool slots with pre-seeded in-memory acquire fallbacks and loopback ephemeral ports
    // SUT: startTunnel, stopTunnel, stopAllTunnels, listTunnels (src/engine/tunnel.ts)
    const RUNS = 80

    // When randomized start/stop/stopAll sequences run against real loopback listeners, model invariants hold per step
    const rng = createPrng(0x57a8714)
    for (let i = 0; i < RUNS; i += 1) {
      const frecs = [makeFakeRec('sa-rec', { hops: 0 }), makeFakeRec('sb-rec', { hops: 0 }), makeFakeRec('brk-rec', { hops: 0, broken: true })]
      const ems = frecs.map((f) => {
        const em = new EventEmitter()
        f.record.client = Object.assign(em, { end: () => { f.clientNode.endCount += 1 } }) as unknown as Client
        return em
      })
      const pool = new Map<string, PoolRecord>()
      const initMode = rng.pick(['healthy', 'empty', 'broken'])
      if (initMode === 'healthy') pool.set('sa', frecs[0]!.record)
      else if (initMode === 'broken') pool.set('sa', frecs[2]!.record)
      const entries = new Map([['sa', makeHostEntry('sa')], ['sb', makeHostEntry('sb')]])
      const store = { find: (alias: string) => entries.get(alias) } as unknown as HostStore
      const acquireQueue = new Map<string, Promise<PoolRecord>>([['sa', Promise.resolve(frecs[0]!.record)], ['sb', Promise.resolve(frecs[1]!.record)]])
      const engine: TunnelEngine = { store, opts: { ...DEFAULTS }, pool, acquireQueue, tunnels: new Map(), nextTunnelId: 1 }
      const m: TunnelLifeModel = {
        active: new Map(), pool: new Map(pool),
        ends: new Map(frecs.map(f => [f.record, 0] as const)),
        pinned: new Map(frecs.map(f => [f.record, false] as const)),
      }
      const fallback = new Map<string, PoolRecord>([['sa', frecs[0]!.record], ['sb', frecs[1]!.record]])
      let nextId = 1
      try {
        for (const op of genStartOps(rng)) {
          if (op.kind === 'start') {
            const opts = { remotePort: op.remotePort, ...(op.localPort !== undefined ? { localPort: op.localPort } : {}), ...(op.remoteHost !== undefined ? { remoteHost: op.remoteHost } : {}) }
            const info = await startTunnel(engine, op.alias, opts).then(v => ({ ok: true as const, v }), (err: unknown) => ({ ok: false as const, message: (err as Error).message }))
            nextId = applyStartOutcome(op, info, m, fallback, entries.has(op.alias), nextId)
          } else if (op.kind === 'stop') {
            expect(stopTunnel(engine, op.id)).toBe(applyLiteStop(m, op.id))
          } else {
            const ids = [...m.active.entries()].filter(([, t]) => op.alias === undefined || t.alias === op.alias).map(([id]) => id)
            const count = stopAllTunnels(engine, op.alias)
            let expected = 0
            for (const id of ids) if (applyLiteStop(m, id)) expected += 1
            expect(count).toBe(expected)
          }
          checkTunnelLifeInvariants(engine, m, frecs, ems, nextId)
        }
        await new Promise<void>((resolve) => { setImmediate(resolve) })
      } finally {
        stopAllTunnels(engine)
      }
      expect(engine.tunnels.size).toBe(0)
    }

    // Then shared-link kill and premature-unpin mutant states fail the tunnel lifecycle oracle
    const r0 = makeFakeRec('m0', { hops: 0 }).record
    const rm: TunnelLifeModel = { active: new Map([['tun-1', { alias: 'sa', rec: r0 }], ['tun-2', { alias: 'sa', rec: r0 }]]), pool: new Map([['sa', r0]]), ends: new Map([[r0, 0]]), pinned: new Map([[r0, true]]) }
    const s1 = applyLiteStop(rm, 'tun-1')
    const exp = { stopped: s1, remaining: [...rm.active.keys()], endsR0: rm.ends.get(r0), pinnedR0: rm.pinned.get(r0) }
    const mutant1 = { ...exp, endsR0: 1 }
    const mutant2 = { ...exp, pinnedR0: false }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
  it('operator dropping aliases or disposing SshEngine tears down only owned state and blocks future acquires', async () => {
    // Given a real SshEngine populated with multi-alias pool records, shared fake tunnels and pending acquireQueue entries
    // SUT: SshEngine.setConnectTimeout, SshEngine.dropAlias, SshEngine.dispose, SshEngine.listTunnels (src/engine.ts) with acquire
    const RUNS = 100
    const topoArb = makeTunnelTopoArb()

    // When setConnectTimeout, dropAlias and dispose sequences run on SshEngine, scoped state and timeouts match the model
    const rng = createPrng(0x5a1e7015)
    for (let i = 0; i < RUNS; i += 1) {
      const topo = topoArb.generate(rng, 50)
      const h = makeTunnelHarness(topo)
      const engine = new SshEngine({} as unknown as HostStore, { connectTimeoutMs: 111 })
      for (const a of POOL_ALIASES) if (rng.bool(0.7)) h.engine.acquireQueue.set(a, Promise.resolve(h.frecs[0]!.record))
      Object.assign(engine, { pool: h.engine.pool, tunnels: h.engine.tunnels, acquireQueue: h.engine.acquireQueue })
      const hView: TunnelHarness = { ...h, engine }
      const m = makeRefModel(topo)
      const mQueue = new Set(h.engine.acquireQueue.keys())
      let modelTimeout = 111
      try {
        const steps = rng.int(2, 6)
        for (let s = 0; s < steps; s += 1) {
          const kind = rng.pick(['timeout', 'drop', 'drop', 'dispose'])
          if (kind === 'timeout') {
            const t = edgeTimeout(rng)
            engine.setConnectTimeout(t)
            modelTimeout = t
          } else if (kind === 'drop') {
            const alias = rng.pick(POOL_ALIASES)
            engine.dropAlias(alias)
            applyModelDrop(m, mQueue, alias)
            if (rng.bool(0.3)) { engine.dropAlias(alias); applyModelDrop(m, mQueue, alias) }
          } else {
            engine.dispose()
            applyModelDispose(m, mQueue)
            const msg = await acquire(engine, 'h0').then(() => 'resolved', (err: unknown) => (err as Error).message)
            expect(msg).toBe('ssh engine has been disposed')
          }
          const got = { snap: { ...sutSnapshot(hView, topo), listed: engine.listTunnels().sort(sortById) }, queue: [...engine.acquireQueue.keys()].sort(), timeout: engine.opts.connectTimeoutMs }
          const expected = { snap: refSnapshot(m, topo), queue: [...mQueue].sort(), timeout: modelTimeout }
          expect(oracleMatches(got, expected)).toBe(true)
        }
      } finally {
        engine.dispose()
      }
      expect(engine.pool.size).toBe(0)
      expect(engine.tunnels.size).toBe(0)
    }

    // Then sibling-tunnel-killing and sibling-queue-clearing drop mutants fail the scope oracle
    const concreteTopo: TunnelTopo = {
      recs: [{ pinned: true, broken: false, inFlight: 0, hops: 0 }, { pinned: true, broken: false, inFlight: 0, hops: 0 }, { pinned: false, broken: false, inFlight: 0, hops: 0 }],
      poolChoices: [0, 1, -1],
      tuns: [{ id: 'tun-1', alias: 'h0', recIdx: 0, sockCount: 0, localPort: 21 }, { id: 'tun-2', alias: 'h1', recIdx: 1, sockCount: 0, localPort: 22 }],
    }
    const cm = makeRefModel(concreteTopo)
    const cq = new Set(['h0', 'h1'])
    applyModelDrop(cm, cq, 'h0')
    const exp = { queue: [...cq].sort(), aliveIds: [...cm.alive.keys()].sort(), poolKeys: [...cm.pool.keys()].sort() }
    const mutant1 = { ...exp, aliveIds: [] }
    const mutant2 = { ...exp, queue: [] }
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
})
