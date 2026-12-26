import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import type { StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import type {
  RemoteDeviceSnapshot,
  RemoteProjectsClientFrame,
  RemoteProjectsServerFrame,
  RemoteSessionActionRequest,
  RemoteSessionActionResponse,
  RemoteSessionItem,
  RemoteSessionPage,
  RemoteSessionSummary,
  SshHostSummary,
} from '../src/protocol.ts'
import type { RemoteProjectsStreamConnection } from '../src/client/api.ts'
import { RemoteProjectsController, type RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'
import { activeArchiveFailure, toWorkspaceArchiveError } from '../src/client/remote-projects/session-action-utils.ts'
import type { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager, sanitizePromptImageName } from '../src/remote-projects/manager.ts'
import {
  ENVELOPE_PREFIX,
  decodeWorkerEnvelope,
  validateAgentPreset,
  validateAttachmentId,
  validateReasoningEffort,
} from '../src/remote-projects/remote-scripts.ts'
import { resolveLocalDeviceLabel } from '../src/remote-projects/session-meta.ts'
import { parseSessionJsonl, sliceSessionPage, type ParsedSessionLog } from '../src/remote-projects/session-parser.ts'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const fn of disposers.splice(0).reverse()) fn()
})

function deepEq(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) if (!deepEq(a[i], b[i])) return false
    return true
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  for (const k of ka) {
    if (!Object.hasOwn(recB, k) || !deepEq(recA[k], recB[k])) return false
  }
  return true
}

function isAsciiDigits(s: string): boolean {
  if (s.length === 0) return false
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return true
}

function refBumpOnce(title: string): string {
  for (const pair of [['(', ')'], ['\uFF08', '\uFF09']] as const) {
    const openCh = pair[0]
    const closeCh = pair[1]
    if (!title.endsWith(closeCh)) continue
    const open = title.lastIndexOf(openCh)
    if (open < 0) continue
    const digits = title.slice(open + 1, title.length - 1)
    if (isAsciiDigits(digits)) return `${title.slice(0, open + 1)}${(BigInt(digits) + 1n).toString()}${closeCh}`
  }
  return `${title} (1)`
}

function refIncreasedTitle(title: string, taken: ReadonlySet<string>): string {
  let next = refBumpOnce(title)
  for (let guard = 0; guard <= taken.size && taken.has(next); guard += 1) next = refBumpOnce(next)
  return next
}

function summary(id: string, title: string, running = false): RemoteSessionSummary {
  return {
    id,
    cwd: '/srv/app',
    title,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    pinned: false,
    archived: false,
    blank: false,
    running,
    turns: 1,
    steps: 1,
  }
}

function deviceSnap(alias: string, sessions: RemoteSessionSummary[], ungrouped: RemoteSessionSummary[] = []): RemoteDeviceSnapshot {
  return {
    alias,
    host: `${alias}.lan`,
    user: 'u',
    port: 22,
    enabled: true,
    status: 'online',
    dshAvailable: true,
    stale: false,
    projects: [{ id: 'w1', alias, path: '/srv/app', title: 'app', manual: false, sessions }],
    ungroupedSessions: ungrouped,
  }
}

function attempt(fn: () => unknown): { threw: false; value: unknown } | { threw: true } {
  try {
    return { threw: false, value: fn() }
  } catch {
    return { threw: true }
  }
}

const TRANSPORT_META = { mode: 'remote-projected' as const, compressed: false, wireBytes: 0, durationMs: 0 }

function pageFor(alias: string, sessionId: string, running: boolean): RemoteSessionPage {
  return {
    alias,
    sessionId,
    unchanged: true,
    items: [],
    earliestSeq: null,
    latestSeq: null,
    hasMoreBefore: false,
    totalItems: 0,
    running,
    transport: TRANSPORT_META,
  }
}

type SyncOpts = { alias?: string; aliases?: string[]; force?: boolean; signal?: AbortSignal }

class FakeStream implements RemoteProjectsStreamConnection {
  onOpen: (() => void) | undefined
  onFrame: ((frame: RemoteProjectsServerFrame) => void) | undefined
  onClose: ((reason?: string) => void) | undefined
  open = true
  peerClosed = false
  closed = false
  private readonly log: RemoteProjectsClientFrame[]

  constructor(log: RemoteProjectsClientFrame[]) {
    this.log = log
  }

  emitOpen(): void { this.open = true; this.onOpen?.() }
  emitClose(reason?: string): void { this.open = false; this.peerClosed = true; this.onClose?.(reason) }
  emitFrame(f: RemoteProjectsServerFrame): void { this.onFrame?.(f) }
  send(f: RemoteProjectsClientFrame): boolean {
    if (!this.isOpen()) return false
    this.log.push(f)
    return true
  }
  isOpen(): boolean { return this.open && !this.closed && !this.peerClosed }
  close(): void { this.closed = true; this.open = false }
}

interface Harness {
  devices: RemoteDeviceSnapshot[]
  streams: FakeStream[]
  sentLog: RemoteProjectsClientFrame[]
  syncCalls: Array<SyncOpts | undefined>
  mutateCalls: RemoteSessionActionRequest[]
  syncImpl: (opts?: SyncOpts) => Promise<RemoteDeviceSnapshot[]>
  readImpl: (params: { alias: string; sessionId: string }) => Promise<RemoteSessionPage>
  mutateImpl: (req: RemoteSessionActionRequest) => Promise<RemoteSessionActionResponse['result']>
  api: RemoteProjectsApi
}

function refCancelFrame(cur: { alias: string; sessionId: string | null; runId: string | null; running: boolean } | null): RemoteProjectsClientFrame | null {
  if (cur === null) return null
  if (cur.runId !== null && cur.runId !== '') {
    const base = { type: 'cancel' as const, runId: cur.runId, alias: cur.alias }
    return cur.sessionId === null ? base : { ...base, sessionId: cur.sessionId }
  }
  if (cur.sessionId !== null && cur.running) return { type: 'cancel-session', alias: cur.alias, sessionId: cur.sessionId }
  return null
}

function makeHarness(devices: RemoteDeviceSnapshot[]): Harness {
  const h: Harness = {
    devices,
    streams: [],
    sentLog: [],
    syncCalls: [],
    mutateCalls: [],
    syncImpl: async () => h.devices,
    readImpl: async p => pageFor(p.alias, p.sessionId, false),
    mutateImpl: async req => ({ action: req.action, sessionId: req.sessionId }),
    api: {} as RemoteProjectsApi,
  }
  const cfgFor = (alias: string) => ({ alias, enabled: true, pinnedProjects: [] })
  h.api = {
    listRemoteProjects: async () => ({ devices: h.devices, config: { version: 1, devices: [] } }),
    syncRemoteProjects: async (opts) => {
      if (opts === undefined) h.syncCalls.push(undefined)
      else {
        const { signal: _signal, ...recorded } = opts
        h.syncCalls.push(recorded)
      }
      return { devices: await h.syncImpl(opts) }
    },
    patchRemoteDeviceConfig: async patch => ({ device: cfgFor(patch.alias), devices: h.devices, config: { version: 1, devices: [] } }),
    addRemotePinnedProject: async alias => ({ device: cfgFor(alias), devices: h.devices, config: { version: 1, devices: [] } }),
    removeRemotePinnedProject: async alias => ({ device: cfgFor(alias), devices: h.devices, config: { version: 1, devices: [] } }),
    readRemoteSession: async params => h.readImpl(params),
    openRemoteProjectsStream: () => {
      const s = new FakeStream(h.sentLog)
      h.streams.push(s)
      return s
    },
    mutateRemoteSession: async (req): Promise<RemoteSessionActionResponse> => {
      h.mutateCalls.push(req)
      const result = await h.mutateImpl(req)
      const device = h.devices.find(d => d.alias === req.alias) ?? h.devices[0]!
      return { device, result }
    },
  }
  return h
}

function liveStream(h: Harness): FakeStream | null {
  const s = h.streams.at(-1)
  return s !== undefined && !s.peerClosed && !s.closed ? s : null
}

async function flushMicrotasks(n = 12): Promise<void> {
  for (let i = 0; i < n; i += 1) await Promise.resolve()
}

describe('remote projects menu lifecycle and pure logic properties', () => {
  // SUT: RemoteProjectsController.forkRemoteSession / getSnapshot / syncDevices (K01)
  it('operator forking from menu increments titles with BigInt precision and converges without force sync', async () => {
    // Given loaded remote devices with siblings occupying candidate fork titles and varied source titles
    const bases = ['', '   ', '备份脚本', '发布流程', 'Release', 'Foo(1)(2)', '-1', '0', '0x10', '2e3', 'a'.repeat(180), '\u{1F680} 发射']
    const nums = ['0', '1', '007', '42', '9007199254740993', '99999999999999999999999999', '１２', '-2', '2e3', ' 4', '']
    const genTitle = (r: Prng): string => {
      const b = r.bool(0.55) ? r.pick(bases) : `${r.pick(bases)}(${r.pick(nums)})`
      const styled = r.bool(0.35) ? b.replace(/\(([^()]*)\)$/, '\uFF08$1\uFF09') : b
      return r.bool(0.3) ? `${styled}   ` : styled
    }
    const oracleMatches = deepEq
    const RUNS = 80
    let lastExp: { sessionId: string; localMirrorId: string | null; actions: RemoteSessionActionRequest[]; lastSync: SyncOpts | undefined; anyForce: boolean } = {
      sessionId: '', localMirrorId: null, actions: [], lastSync: undefined, anyForce: false,
    }
    // When forking with random mirrorChild, increaseTitle, sibling collisions, and rename failures
    for (let i = 0; i < RUNS; i += 1) {
      const rng = createPrng(0x0bd8d001 + i * 7919)
      const alias = rng.pick(['mac', 'linux-2'])
      const srcId = 'src-1'
      const rawTitle = genTitle(rng)
      const trimmedSrc = rawTitle.trim()
      const sibCount = rng.int(0, 7)
      const sibs: string[] = []
      let chain = trimmedSrc
      for (let s = 0; s < sibCount; s += 1) {
        if (rng.bool(0.65)) chain = refBumpOnce(chain)
        const candidate = rng.bool(0.6) ? chain : genTitle(rng)
        sibs.push(rng.bool(0.3) ? `  ${candidate}  ` : candidate)
      }
      const missingSource = rng.bool(0.1)
      const mirrorChild = rng.pick<boolean | undefined>([undefined, true, false])
      const increaseTitle = rng.pick<boolean | undefined>([undefined, true, false])
      const allowMigration = rng.pick<boolean | undefined>([undefined, false])
      const renameFails = rng.bool(0.25)
      const withMirror = rng.bool(0.4)
      const allS = [...(missingSource ? [] : [summary(srcId, rawTitle)]), ...sibs.map((t, k) => summary('sib-' + k, t))]
      const projS = allS.filter((_, k) => k % 2 === 0)
      const ungS = allS.filter((_, k) => k % 2 === 1)
      const h = makeHarness([deviceSnap(alias, projS, ungS)])
      const childId = 'child-' + i
      h.mutateImpl = async (req) => {
        if (req.action === 'fork') return { action: 'fork', sessionId: childId, ...(withMirror ? { localMirrorId: 'lm-' + i } : {}) }
        if (req.action === 'rename' && renameFails) throw new Error('rename rejected')
        return { action: req.action, sessionId: req.sessionId, ...(req.title !== undefined ? { title: req.title } : {}) }
      }
      const ctrl = new RemoteProjectsController(h.api, { selectPanel: () => undefined, openSshPanel: () => undefined })
      const opts = {
        ...(mirrorChild !== undefined ? { mirrorChild } : {}),
        ...(increaseTitle !== undefined ? { increaseTitle } : {}),
        ...(allowMigration !== undefined ? { allowMigration } : {}),
      }
      // Then child id is preserved, rename count and target match BigInt oracle, and sync is non-force
      try {
        await ctrl.loadDevices({ syncStale: false })
        const res = await ctrl.forkRemoteSession(alias, srcId, opts)
        await flushMicrotasks()
        const increase = increaseTitle !== undefined ? increaseTitle : mirrorChild !== true
        const taken = new Set(allS.map(s => s.title.trim()).filter(t => t !== ''))
        const wireOpts = { ...(mirrorChild !== undefined ? { mirrorChild } : {}), ...(allowMigration !== undefined ? { allowMigration } : {}) }
        const expectedActions: RemoteSessionActionRequest[] = [{ alias, sessionId: srcId, action: 'fork', ...wireOpts }]
        const srcForOracle = missingSource ? '' : trimmedSrc
        if (increase && srcForOracle !== '') {
          expectedActions.push({ alias, sessionId: childId, action: 'rename', title: refIncreasedTitle(srcForOracle, taken) })
        }
        const got = { sessionId: res.sessionId, localMirrorId: res.localMirrorId ?? null, actions: h.mutateCalls, lastSync: h.syncCalls.at(-1), anyForce: h.syncCalls.some(s => s?.force === true) }
        lastExp = { sessionId: childId, localMirrorId: withMirror ? 'lm-' + i : null, actions: expectedActions, lastSync: { alias, force: false }, anyForce: false }
        expect(oracleMatches(got, lastExp)).toBe(true)
      } finally {
        ctrl.dispose()
      }
    }
    const mutant1 = { ...lastExp, actions: lastExp.actions.length > 0 ? lastExp.actions.slice(1) : [{ alias: 'x', sessionId: 'y', action: 'fork' as const }] }
    const mutant2 = { ...lastExp, lastSync: { alias: 'other', force: true }, anyForce: true }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: RemoteProjectsController.cancelActiveTurn / openRemoteSession (K03)
  it('operator cancelling active turns always targets the turn owning alias and sessionId across switches', async () => {
    // Given interleaved sessions on multiple aliases with queued frames, live runIds, and reconnects
    const targets: Array<{ alias: string; sessionId: string; path: string }> = [
      { alias: 'mac', sessionId: 's-alpha', path: '/srv/a' },
      { alias: 'linux', sessionId: 's-beta', path: '/srv/b' },
      { alias: 'win', sessionId: '\u4f1a\u8bdd\u4e19', path: '/srv/c' },
    ]
    const oracleMatches = deepEq
    type Cur = { alias: string; sessionId: string | null; runId: string | null; reqId: string | null; running: boolean }
    const mergeCur = (base: Cur, patch: Partial<Cur>): Cur => ({ ...base, ...patch })
    const RUNS = 80
    let lastExpected: RemoteProjectsClientFrame[] = []
    // When cancelling before, during, and after session switches and transport drops
    for (let run = 0; run < RUNS; run += 1) {
      const rng = createPrng(0x06e67c01 + run * 131)
      const h = makeHarness([])
      const ctrl = new RemoteProjectsController(h.api, { selectPanel: () => undefined, openSshPanel: () => undefined })
      let cur: Cur | null = null
      const expectedCancels: RemoteProjectsClientFrame[] = []
      let reqCounter = 0
      let runCounter = 0
      const deliver = (f: RemoteProjectsServerFrame): boolean => {
        const s = liveStream(h)
        if (s === null) return false
        s.emitFrame(f)
        return true
      }
      try {
        const steps = rng.int(12, 24)
        for (let st = 0; st < steps; st += 1) {
          const kind = rng.int(0, 10)
          if (kind === 0 || kind === 1) {
            const t = rng.pick(targets)
            if (kind === 0) {
              ctrl.openRemoteSession({ alias: t.alias, projectPath: t.path, projectTitle: 'p', sessionId: t.sessionId })
              if (cur === null || cur.alias !== t.alias || cur.sessionId !== t.sessionId) {
                cur = { alias: t.alias, sessionId: t.sessionId, runId: null, reqId: null, running: false }
              }
            } else {
              ctrl.startNewRemoteSession({ alias: t.alias, projectPath: t.path, projectTitle: 'p' })
              cur = { alias: t.alias, sessionId: null, runId: null, reqId: null, running: false }
            }
          } else if (kind === 2) {
            if (cur !== null && !cur.running && cur.reqId === null) {
              reqCounter += 1
              ctrl.sendPrompt('do ' + st)
              cur = mergeCur(cur, { reqId: 'req-' + reqCounter, runId: null, running: true })
            }
            liveStream(h)?.emitOpen()
          } else if (kind === 3) {
            runCounter += 1
            const runId = 'run-' + runCounter
            const reqId = cur !== null && cur.reqId !== null && rng.bool(0.85) ? cur.reqId : 'req-stale'
            const assigned = cur !== null && cur.sessionId === null && rng.bool(0.7) ? 'assigned-' + rng.int(1, 30) : undefined
            const f: RemoteProjectsServerFrame = { type: 'turn_started', requestId: reqId, runId, alias: cur?.alias ?? 'mac', cwd: '/srv/app', ...(assigned !== undefined ? { sessionId: assigned } : {}) }
            if (deliver(f) && cur !== null && cur.reqId !== null && cur.reqId === reqId) {
              cur = mergeCur(cur, { runId, sessionId: assigned ?? cur.sessionId })
            }
          } else if (kind === 4) {
            const s = liveStream(h)
            if (s !== null) {
              s.emitClose('ws drop')
              if (cur !== null && (cur.reqId !== null || cur.running)) cur = mergeCur(cur, { reqId: null, runId: null, running: true })
            }
          } else if (kind === 5) {
            const t: { alias: string; path: string; sessionId: string } = cur !== null && cur.sessionId !== null ? { alias: cur.alias, path: '/srv/app', sessionId: cur.sessionId } : targets[0]!
            ctrl.openRemoteSession({ alias: t.alias, projectPath: t.path, projectTitle: 'p', sessionId: t.sessionId })
            if (cur === null || cur.alias !== t.alias || cur.sessionId !== t.sessionId) {
              cur = { alias: t.alias, sessionId: t.sessionId, runId: null, reqId: null, running: false }
            }
            liveStream(h)?.emitOpen()
          } else if (kind === 6 || kind === 10) {
            const times = kind === 10 ? 2 : 1
            for (let c = 0; c < times; c += 1) {
              const ef = refCancelFrame(cur)
              if (ef !== null) expectedCancels.push(ef)
              ctrl.cancelActiveTurn()
            }
            expect(ctrl.getSnapshot().activeSession?.running ?? false).toBe(cur?.running ?? false)
          } else if (kind === 7) {
            const rf = rng.bool()
            const f: RemoteProjectsServerFrame = { type: 'delta', alias: cur?.alias ?? 'mac', sessionId: cur?.sessionId ?? 'none', items: [], latestSeq: null, running: rf, transport: TRANSPORT_META }
            if (deliver(f) && cur !== null && cur.sessionId !== null) cur = mergeCur(cur, { running: cur.reqId !== null ? true : rf })
          } else if (kind === 8) {
            const rf = rng.bool()
            const al = cur?.alias ?? 'mac'
            const sid = cur?.sessionId ?? 'none'
            if (deliver({ type: 'snapshot', page: pageFor(al, sid, rf) }) && cur !== null && cur.sessionId !== null) {
              cur = mergeCur(cur, { running: cur.reqId !== null ? true : rf })
            }
          } else if (kind === 9) {
            const ok = rng.bool(0.35)
            const reqId = cur?.reqId ?? 'req-none'
            const runId = cur?.runId ?? 'run-none'
            const f: RemoteProjectsServerFrame = { type: 'turn_done', requestId: reqId, runId, alias: cur?.alias ?? 'mac', ...(cur?.sessionId != null ? { sessionId: cur.sessionId } : {}), ok, durationMs: 1 }
            const matched = deliver(f) && cur !== null && cur.reqId !== null && (cur.reqId === reqId || cur.runId === runId)
            if (matched && cur !== null) {
              const ns = cur.sessionId
              cur = mergeCur(cur, { reqId: null, runId: null, running: ok && ns !== null })
              await flushMicrotasks()
              if (ok && ns !== null) cur = mergeCur(cur, { running: false })
            } else {
              await flushMicrotasks(2)
            }
          }
          const sentSoFar = h.sentLog.filter(f => f.type === 'cancel' || f.type === 'cancel-session')
          expect(oracleMatches(sentSoFar, expectedCancels.slice(0, sentSoFar.length))).toBe(true)
        }
        // Then every emitted cancel frame targets the exact (alias, sessionId, runId) captured at cancel time
        const lastT = cur !== null && cur.sessionId !== null
          ? { alias: cur.alias, projectPath: '/srv/app', projectTitle: 'p', sessionId: cur.sessionId }
          : { alias: targets[0]!.alias, projectPath: targets[0]!.path, projectTitle: 'p', sessionId: targets[0]!.sessionId }
        ctrl.openRemoteSession(lastT)
        liveStream(h)?.emitOpen()
        await flushMicrotasks()
        const actualCancels = h.sentLog.filter(f => f.type === 'cancel' || f.type === 'cancel-session')
        expect(oracleMatches(actualCancels, expectedCancels)).toBe(true)
        lastExpected = expectedCancels
      } finally {
        ctrl.dispose()
      }
    }
    const expM = lastExpected.length > 0 ? lastExpected : [{ type: 'cancel-session' as const, alias: 'mac', sessionId: 's-alpha' }]
    const mutant1 = expM.map(f => f.type === 'cancel' ? { type: 'cancel' as const, runId: f.runId } : { ...f, sessionId: 'wrong-sess' })
    const mutant2 = [...expM, { type: 'cancel-session' as const, alias: 'linux', sessionId: 'unrelated' }]
    expect(oracleMatches(mutant1, expM)).toBe(false)
    expect(oracleMatches(mutant2, expM)).toBe(false)
  })

  // SUT: RemoteProjectsController.consumeTransportError / applySnapshotPage / clearError (K04)
  it('operator transport recovery clears disconnects and recovered reads while preserving new business errors', async () => {
    // Given an open remote session whose stream drops with the official disconnect text
    const T = 'stream disconnected'
    const bizPool: Array<string | undefined> = ['preset boom', '\u4e1a\u52a1\u5931\u8d25', T, '', '0', undefined]
    const oracleMatches = deepEq
    const RUNS = 90
    let lastExp = { error: null as string | null, source: null as 'read' | 'send' | null, running: false, hasStream: false }
    // When interleaving disconnects, business errors, background snapshots, retries, dismiss, done, and recoveries
    for (let run = 0; run < RUNS; run += 1) {
      const rng = createPrng(0x06e67e01 + run * 977)
      const alias = 'mac'
      const sid = 's-k04'
      const h = makeHarness([deviceSnap(alias, [summary(sid, 'T', false)])])
      const ctrl = new RemoteProjectsController(h.api, { selectPanel: () => undefined, openSshPanel: () => undefined })
      const m = { error: null as string | null, source: null as 'read' | 'send' | null, tp: null as string | null, running: false, hasStream: false, reqId: null as string | null, reqCounter: 0 }
      const consume = (): void => {
        const prevTp = m.tp
        m.tp = null
        if (prevTp !== null && m.error === prevTp) { m.error = null; m.source = null }
      }
      const applyPageModel = (pageRunning: boolean): void => {
        const nextRunning = m.hasStream ? true : pageRunning
        const recoveredRead = m.source === 'read'
        consume()
        if (recoveredRead) { m.error = null; m.source = null }
        m.running = nextRunning
      }
      const deliver = (f: RemoteProjectsServerFrame): boolean => {
        const s = liveStream(h)
        if (s === null) return false
        s.emitFrame(f)
        return true
      }
      try {
        await ctrl.loadDevices({ syncStale: false })
        ctrl.openRemoteSession({ alias, projectPath: '/srv/app', projectTitle: 'app', sessionId: sid })
        liveStream(h)?.emitOpen()
        const steps = rng.int(10, 22)
        for (let st = 0; st < steps; st += 1) {
          const kind = rng.int(0, 7)
          if (kind === 0) {
            const s = liveStream(h)
            if (s !== null) {
              s.emitClose()
              if (m.hasStream || m.running) {
                m.tp = T
                m.error = T
                m.source = 'send'
                m.running = true
                m.hasStream = false
              }
            }
          } else if (kind === 1) {
            const text = rng.pick(bizPool) ?? 'fallback-biz'
            if (deliver({ type: 'error', error: text })) { m.error = text; m.source = 'read' }
          } else if (kind === 2) {
            const rf = rng.bool(0.35)
            if (deliver({ type: 'snapshot', page: pageFor(alias, sid, rf) })) applyPageModel(rf)
          } else if (kind === 3) {
            await ctrl.refreshActiveSession()
            m.error = null
            m.source = null
            m.tp = null
            m.running = m.hasStream
          } else if (kind === 4) {
            ctrl.clearError()
            m.error = null
            m.source = null
          } else if (kind === 5) {
            const ok = rng.bool(0.5)
            const errText = rng.pick(bizPool)
            const reqId = m.reqId !== null && rng.bool(0.85) ? m.reqId : 'req-stale'
            const f: RemoteProjectsServerFrame = { type: 'turn_done', requestId: reqId, runId: 'run-none', alias, sessionId: sid, ok, ...(errText !== undefined ? { error: errText } : {}), durationMs: 1 }
            const matched = deliver(f) && m.hasStream && m.reqId !== null && reqId === m.reqId
            if (matched && ok) {
              m.hasStream = false
              m.running = false
              m.error = null
              m.source = null
              m.tp = null
            } else if (matched) {
              m.hasStream = false
              m.running = false
              m.error = errText !== undefined ? errText : 'remote turn failed'
              m.source = 'send'
            }
            await flushMicrotasks()
          } else if (kind === 6) {
            if (liveStream(h) === null) ctrl.openRemoteSession({ alias, projectPath: '/srv/app', projectTitle: 'app', sessionId: sid })
            liveStream(h)?.emitOpen()
            const rf = rng.bool(0.35)
            if (deliver({ type: 'snapshot', page: pageFor(alias, sid, rf) })) applyPageModel(rf)
          } else if (kind === 7) {
            if (!m.running && !m.hasStream) {
              m.reqCounter += 1
              m.reqId = 'req-' + m.reqCounter
              ctrl.sendPrompt('retry ' + st)
              m.error = null
              m.source = null
              m.hasStream = true
              m.running = true
              liveStream(h)?.emitOpen()
            } else {
              const state = rng.pick<'watching' | 'paused' | 'error'>(['watching', 'paused', 'error'])
              if (deliver({ type: 'status', alias, sessionId: sid, state }) && state !== 'error') {
                if (state === 'watching' && m.source === 'read') { m.error = null; m.source = null }
                else consume()
              }
            }
          }
          // Then active.error, running and streamingTurn visibility match the independent error model
          const active = ctrl.getSnapshot().activeSession
          const got = { error: active?.error ?? null, source: active?.errorSource ?? null, running: active?.running ?? false, hasStream: active?.streamingTurn !== null }
          lastExp = { error: m.error, source: m.source, running: m.running, hasStream: m.hasStream }
          expect(oracleMatches(got, lastExp)).toBe(true)
        }
      } finally {
        ctrl.dispose()
      }
    }
    const mutant1 = { ...lastExp, error: lastExp.error === T ? 'transport-not-cleared-mutant' : T }
    const mutant2 = { ...lastExp, error: lastExp.error === null ? T : null, running: !lastExp.running }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: RemoteProjectsController.sendPrompt / syncDevices / syncRunningToDevices / getSnapshot (K05)
  it('operator sidebar spinner stays aligned with live turns across lagging syncs failures and completion', async () => {
    // Given a sidebar device row and an open controller on that session with controllable sync outcomes
    type Plan = { ok: boolean; rowRunning: boolean; msg: string }
    type Job = { plan: Plan; resolve: (d: RemoteDeviceSnapshot[]) => void; reject: (e: Error) => void }
    const oracleMatches = deepEq
    const RUNS = 90
    let lastExp = { rowRunning: false, activeRunning: false, hasStream: false, deviceError: null as string | null }
    // When interleaving turn start, turn_started, syncSuccess, syncFailure, lagging frames, stream close, done, and cancel
    for (let run = 0; run < RUNS; run += 1) {
      const rng = createPrng(0x06a03a01 + run * 577)
      const alias = 'mac'
      const sid = 's-spin'
      const devsWithRow = (running: boolean): RemoteDeviceSnapshot[] => [deviceSnap(alias, [summary(sid, 'S', running), summary('other', 'O', false)])]
      const h = makeHarness(devsWithRow(false))
      const jobs: Job[] = []
      let plan: Plan = { ok: true, rowRunning: false, msg: '' }
      h.syncImpl = () => new Promise<RemoteDeviceSnapshot[]>((resolve, reject) => {
        jobs.push({ plan: { ...plan }, resolve, reject })
      })
      h.readImpl = async p => pageFor(p.alias, p.sessionId, false)
      const drain = async (): Promise<Plan[]> => {
        const applied: Plan[] = []
        for (let round = 0; round < 10; round += 1) {
          await flushMicrotasks(12)
          if (jobs.length === 0) {
            if (round >= 1) return applied
            continue
          }
          while (jobs.length > 0) {
            const j = jobs.shift()!
            applied.push(j.plan)
            if (j.plan.ok) j.resolve(devsWithRow(j.plan.rowRunning))
            else j.reject(new Error(j.plan.msg))
            await flushMicrotasks(8)
          }
        }
        return applied
      }
      const applyPlans = (m: { rowRunning: boolean; hasStream: boolean; deviceError: string | null }, applied: Plan[]): void => {
        for (const p of applied) {
          if (p.ok) m.rowRunning = m.hasStream ? true : p.rowRunning
          m.deviceError = p.ok ? null : p.msg
        }
      }
      const ctrl = new RemoteProjectsController(h.api, { selectPanel: () => undefined, openSshPanel: () => undefined })
      const m = { hasStream: false, reqId: null as string | null, runId: null as string | null, activeRunning: false, rowRunning: false, deviceError: null as string | null }
      let reqCounter = 0
      let runCounter = 0
      try {
        await ctrl.loadDevices({ syncStale: false })
        ctrl.openRemoteSession({ alias, projectPath: '/srv/app', projectTitle: 'app', sessionId: sid })
        liveStream(h)?.emitOpen()
        const steps = rng.int(12, 24)
        for (let st = 0; st < steps; st += 1) {
          const kind = rng.int(0, 7)
          plan = { ok: true, rowRunning: rng.bool(0.3), msg: '' }
          if (kind === 0) {
            if (!m.hasStream && !m.activeRunning) {
              reqCounter += 1
              ctrl.sendPrompt('run ' + st)
              m.hasStream = true
              m.reqId = 'req-' + reqCounter
              m.runId = null
              m.activeRunning = true
              m.rowRunning = true
            }
            liveStream(h)?.emitOpen()
          } else if (kind === 1) {
            runCounter += 1
            const runId = 'run-' + runCounter
            const reqId = m.reqId !== null && rng.bool(0.8) ? m.reqId : 'req-stale'
            const s = liveStream(h)
            if (s !== null) {
              s.emitFrame({ type: 'turn_started', requestId: reqId, runId, alias, cwd: '/srv/app', sessionId: sid })
              if (m.hasStream && m.reqId === reqId) m.runId = runId
            }
          } else if (kind === 2 || kind === 3) {
            plan = kind === 2 ? { ok: true, rowRunning: rng.bool(0.4), msg: '' } : { ok: false, rowRunning: false, msg: 'sync fail ' + st }
            const p = ctrl.syncDevices({ alias })
            const applied = await drain()
            await p
            applyPlans(m, applied)
          } else if (kind === 4) {
            const rf = rng.bool(0.4)
            const s = liveStream(h)
            if (s !== null) {
              if (rng.bool()) s.emitFrame({ type: 'snapshot', page: pageFor(alias, sid, rf) })
              else s.emitFrame({ type: 'delta', alias, sessionId: sid, items: [], latestSeq: null, running: rf, transport: TRANSPORT_META })
              m.activeRunning = m.hasStream ? true : rf
              m.rowRunning = m.activeRunning
            }
          } else if (kind === 5) {
            const s = liveStream(h)
            if (s !== null) {
              s.emitClose('socket lost ' + st)
              if (m.hasStream || m.activeRunning) {
                m.activeRunning = true
                m.hasStream = false
                m.reqId = null
                m.runId = null
              }
            }
          } else if (kind === 6) {
            const ok = rng.bool(0.5)
            const reqId = m.reqId !== null && rng.bool(0.85) ? m.reqId : 'req-none'
            const runId = m.runId ?? 'run-none'
            plan = { ok: rng.bool(0.8), rowRunning: rng.bool(0.3), msg: 'post-done sync fail ' + st }
            const s = liveStream(h)
            const matched = s !== null && m.hasStream && (m.reqId === reqId || m.runId === runId)
            if (s !== null) s.emitFrame({ type: 'turn_done', requestId: reqId, runId, alias, sessionId: sid, ok, ...(ok ? {} : { error: 'turn failed' }), durationMs: 1 })
            if (matched) {
              m.hasStream = false
              m.reqId = null
              m.runId = null
              m.activeRunning = false
              m.rowRunning = false
            }
          } else if (kind === 7) {
            ctrl.cancelActiveTurn()
          }
          const appliedRest = await drain()
          applyPlans(m, appliedRest)
          // Then sidebar row running, active running, streamingTurn presence and deviceError match model
          const snap = ctrl.getSnapshot()
          const row = snap.devices.find(d => d.alias === alias)?.projects.flatMap(p => p.sessions).find(s => s.id === sid)
          const got = { rowRunning: row?.running ?? null, activeRunning: snap.activeSession?.running ?? false, hasStream: snap.activeSession?.streamingTurn !== null, deviceError: snap.deviceError }
          lastExp = { rowRunning: m.rowRunning, activeRunning: m.activeRunning, hasStream: m.hasStream, deviceError: m.deviceError }
          expect(oracleMatches(got, lastExp)).toBe(true)
          if (lastExp.hasStream) expect(got.rowRunning).toBe(true)
        }
      } finally {
        ctrl.dispose()
      }
    }
    const mutant1 = { ...lastExp, rowRunning: !lastExp.rowRunning }
    const mutant2 = { ...lastExp, hasStream: !lastExp.hasStream, deviceError: lastExp.deviceError === null ? 'stale-sync-error' : null }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: RemoteProjectsController stream onClose / leaveRemoteSessionPanel / cancelActiveTurn (K06)
  it('operator transport drops and panel detaches keep remote running state without emitting cancel frames', async () => {
    // Given an open remote session on a live stream that can drop, detach, reopen, and receive turn events
    const targets = [
      { alias: 'mac', sessionId: 'c-one' },
      { alias: 'lab', sessionId: 'c-two' },
      { alias: 'gpu', sessionId: 'c-three' },
    ]
    const oracleMatches = deepEq
    const RUNS = 90
    let lastExpected: RemoteProjectsClientFrame[] = []
    // When interleaving streamOpen, streamClose, detach, localHeartbeat, remoteTurnEvent, and explicitCancel
    for (let run = 0; run < RUNS; run += 1) {
      const rng = createPrng(0x07f3db01 + run * 811)
      const h = makeHarness([])
      const ctrl = new RemoteProjectsController(h.api, { selectPanel: () => undefined, openSshPanel: () => undefined })
      const m = { alias: targets[0]!.alias, sessionId: targets[0]!.sessionId, runId: null as string | null, reqId: null as string | null, running: false }
      const expectedCancels: RemoteProjectsClientFrame[] = []
      let reqCounter = 0
      let runCounter = 0
      const deliver = (f: RemoteProjectsServerFrame): boolean => {
        const s = liveStream(h)
        if (s === null) return false
        s.emitFrame(f)
        return true
      }
      try {
        ctrl.openRemoteSession({ alias: m.alias, projectPath: '/srv/app', projectTitle: 'app', sessionId: m.sessionId })
        liveStream(h)?.emitOpen()
        const steps = rng.int(12, 24)
        for (let st = 0; st < steps; st += 1) {
          const kind = rng.int(0, 8)
          if (kind === 0) {
            if (liveStream(h) === null) ctrl.openRemoteSession({ alias: m.alias, projectPath: '/srv/app', projectTitle: 'app', sessionId: m.sessionId })
            liveStream(h)?.emitOpen()
          } else if (kind === 1) {
            const s = liveStream(h)
            if (s !== null) {
              s.emitClose('transport reset')
              if (m.reqId !== null || m.running) {
                m.running = true
                m.reqId = null
                m.runId = null
              }
            }
          } else if (kind === 2) {
            if (rng.bool()) ctrl.syncPanelSelection(null)
            else ctrl.backToLocalConversation()
          } else if (kind === 3) {
            ctrl.syncPanelSelection('ssh-remote-session')
          } else if (kind === 4) {
            deliver({ type: 'pong' })
          } else if (kind === 5) {
            const sub = rng.int(0, 2)
            if (sub === 0) {
              runCounter += 1
              const runId = 'run-' + runCounter
              const reqId = m.reqId !== null && rng.bool(0.8) ? m.reqId : 'req-stale'
              if (deliver({ type: 'turn_started', requestId: reqId, runId, alias: m.alias, cwd: '/srv/app' }) && m.reqId === reqId) m.runId = runId
            } else if (sub === 1) {
              deliver({ type: 'turn_event', runId: m.runId ?? 'run-stale', alias: m.alias, sessionId: m.sessionId, event: { kind: 'delta', text: 'chunk' } })
            } else {
              const rf = rng.bool()
              if (deliver({ type: 'delta', alias: m.alias, sessionId: m.sessionId, items: [], latestSeq: null, running: rf, transport: TRANSPORT_META })) {
                m.running = m.reqId !== null ? true : rf
              }
            }
          } else if (kind === 6) {
            if (!m.running && m.reqId === null) {
              reqCounter += 1
              ctrl.sendPrompt('continue remote work')
              m.reqId = 'req-' + reqCounter
              m.runId = null
              m.running = true
            }
          } else if (kind === 7) {
            const ef = refCancelFrame(m)
            if (ef !== null) expectedCancels.push(ef)
            ctrl.cancelActiveTurn()
            expect(ctrl.getSnapshot().activeSession?.running ?? false).toBe(m.running)
          } else if (kind === 8) {
            const requestId = m.reqId ?? 'req-none'
            const runId = m.runId ?? 'run-none'
            const matched = deliver({ type: 'turn_done', requestId, runId, alias: m.alias, sessionId: m.sessionId, ok: false, cancelled: true, durationMs: 1 })
            if (matched && m.reqId !== null && (m.reqId === requestId || m.runId === runId)) {
              m.reqId = null
              m.runId = null
              m.running = false
            }
            await flushMicrotasks(6)
          }
          const active = ctrl.getSnapshot().activeSession
          const got = { running: active?.running ?? false, hasStream: active?.streamingTurn !== null, reqId: active?.streamingTurn?.requestId ?? null, runId: active?.streamingTurn?.runId ?? null }
          expect(oracleMatches(got, { running: m.running, hasStream: m.reqId !== null, reqId: m.reqId, runId: m.runId })).toBe(true)
          const actualCancels = h.sentLog.filter(f => f.type === 'cancel' || f.type === 'cancel-session')
          // Then transport close and detach emit no cancel frames and preserve expected running state
          expect(oracleMatches(actualCancels, expectedCancels.slice(0, actualCancels.length))).toBe(true)
        }
        ctrl.openRemoteSession({ alias: m.alias, projectPath: '/srv/app', projectTitle: 'app', sessionId: m.sessionId })
        liveStream(h)?.emitOpen()
        await flushMicrotasks()
        const finalCancels = h.sentLog.filter(f => f.type === 'cancel' || f.type === 'cancel-session')
        expect(oracleMatches(finalCancels, expectedCancels)).toBe(true)
        lastExpected = expectedCancels
      } finally {
        ctrl.dispose()
      }
    }
    const expM = lastExpected.length > 0 ? lastExpected : [{ type: 'cancel-session' as const, alias: 'mac', sessionId: 'c-one' }]
    const mutant1 = [...expM, { type: 'cancel-session' as const, alias: 'mac', sessionId: 'spurious-close-cancel' }]
    const mutant2 = expM.map(f => ({ ...f, sessionId: 'rebound-to-other-session' }))
    expect(oracleMatches(mutant1, expM)).toBe(false)
    expect(oracleMatches(mutant2, expM)).toBe(false)
  })

  // SUT: RemoteProjectsManager.runRemoteTurn / stopAllStreams / cancelTurn / cancelDetachedSession (K06)
  it('operator stopping all streams or dropping followers detaches without cancelling remote detached turns', async () => {
    // Given detached fallback turns running on fake remote hosts with independent remote process liveness
    const RUNS = 80
    const oracleMatches = deepEq
    let lastSummary = { done: [] as Array<{ runId: string; ok: boolean; cancelled: boolean }>, signals: 0 }
    // When mixing stopAllStreams, follower transport drops, remote finishes, cancelTurn, and cancelDetachedSession
    for (let run = 0; run < RUNS; run += 1) {
      const rng = createPrng(0x71f3db99 + run * 313)
      const remoteAlive = new Map<string, { alias: string; sessionId: string }>()
      const followers = new Map<string, { finish: (p: Partial<StreamExecResult>) => void }>()
      const signalCalls: Array<{ runId: string; sessionId: string }> = []
      const hosts: SshHostSummary[] = ['lab', 'lab2'].map(alias => ({
        alias, host: `${alias}.lan`, port: 22, user: 'u', auth: 'key', keyReady: true, proxyJump: [],
        forwardAgent: false, tags: [], createdAt: 1700000000000, updatedAt: 1700000000000,
      }))
      const store = {
        readCache: () => [],
        readConfig: () => ({ version: 1 as const, devices: [] }),
        getDevice: (alias: string) => ({ alias, enabled: true, dshHome: '/srv/dsh-home', pinnedProjects: [] }),
      } as unknown as RemoteProjectsConfigStore
      const okExec = (stdout: string): StreamExecResult => ({
        success: true, exitCode: 0, timedOut: false, cancelled: false, stdout: Buffer.from(stdout, 'utf8'), stderr: '', durationMs: 1, truncated: false,
      })
      const engine = {
        list: () => hosts,
        find: (alias: string) => hosts.find(h => h.alias === alias),
        execStream: async (execAlias: string, command: string, options?: StreamExecOptions): Promise<StreamExecResult> => {
          if (options?.collectStdout === false) {
            const payload = JSON.parse(String(options.stdin ?? '{}')) as { config?: { runId?: string; sessionId?: string } }
            const rid = payload.config?.runId ?? 'rid-' + remoteAlive.size
            const sidVal = payload.config?.sessionId ?? 's-anon'
            return new Promise<StreamExecResult>((resolve) => {
              let settled = false
              const finish = (p: Partial<StreamExecResult>): void => {
                if (settled) return
                settled = true
                followers.delete(rid)
                resolve({ success: false, exitCode: null, timedOut: false, cancelled: false, stdout: Buffer.alloc(0), stderr: '', durationMs: 1, truncated: false, ...p })
              }
              followers.set(rid, { finish })
              remoteAlive.set(rid, { alias: execAlias, sessionId: sidVal })
              if (options.signal?.aborted) finish({ cancelled: true })
              else options.signal?.addEventListener('abort', () => finish({ cancelled: true }), { once: true })
            })
          }
          const b64 = /eval\(Buffer\.from\("([^"]+)"/.exec(command)?.[1] ?? ''
          const script = Buffer.from(b64, 'base64').toString('utf8')
          const cfg = (JSON.parse(/const cfg = (\{.*\});/.exec(script)?.[1] ?? '{}') as { runId?: string; sessionId?: string })
          if (!('runId' in cfg)) {
            const sessions = Array.from(remoteAlive.entries()).map(([runId, v]) => ({ runId, sessionId: v.sessionId }))
            return okExec(JSON.stringify({ ok: true, sessions }) + '\n')
          }
          const sel = cfg as { runId: string; sessionId: string }
          signalCalls.push({ runId: sel.runId, sessionId: sel.sessionId })
          const killed: string[] = []
          for (const [rid, info] of remoteAlive) {
            const hit = info.alias === execAlias && (sel.runId !== '' ? rid === sel.runId : sel.sessionId !== '' && info.sessionId === sel.sessionId)
            if (hit) { remoteAlive.delete(rid); killed.push(rid) }
          }
          return okExec(JSON.stringify({ ok: true, signalled: killed.map((_, k) => 1000 + k), markerWritten: killed.length > 0 }) + '\n')
        },
      }
      const manager = new RemoteProjectsManager(engine as unknown as ConstructorParameters<typeof RemoteProjectsManager>[0], { store, maxConcurrentTurns: 12 })
      const frames: RemoteProjectsServerFrame[] = []
      const localTurns = new Map<string, { alias: string; sessionId: string }>()
      const expectedDone: Array<{ runId: string; ok: boolean; cancelled: boolean }> = []
      const explicitlyCancelled = new Set<string>()
      let expectedSignals = 0
      let reqSeq = 0
      const startTurn = (): void => {
        if (localTurns.size >= 6) return
        const alias = rng.pick(['lab', 'lab2'])
        const sessionId = rng.pick(['s-1', 's-2', 's-3'])
        reqSeq += 1
        let rid = ''
        const p = manager.runRemoteTurn({ requestId: 'req-' + reqSeq, alias, cwd: '/srv/work', sessionId, prompt: 'task ' + reqSeq }, (f) => {
          frames.push(f)
          if (f.type === 'turn_started') { rid = f.runId; localTurns.set(f.runId, { alias: f.alias, sessionId: f.sessionId ?? sessionId }) }
          else if (f.type === 'turn_done') localTurns.delete(f.runId)
        }).catch(() => undefined)
        void p.then(() => { if (rid !== '') localTurns.delete(rid) })
      }
      const sortDone = (list: Array<{ runId: string; ok: boolean; cancelled: boolean }>) => list.slice().sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0))
      const settleStep = async (): Promise<void> => {
        await flushMicrotasks(16)
        const actualDone = frames.flatMap(f => f.type === 'turn_done' ? [{ runId: f.runId, ok: f.ok, cancelled: f.cancelled === true }] : [])
        expect(oracleMatches(sortDone(actualDone), sortDone(expectedDone))).toBe(true)
        expect(signalCalls.length).toBe(expectedSignals)
      }
      try {
        startTurn()
        await settleStep()
        const steps = rng.int(10, 22)
        for (let st = 0; st < steps; st += 1) {
          const kind = rng.int(0, 5)
          if (kind === 0) {
            startTurn()
          } else if (kind === 1) {
            const beforeRemote = remoteAlive.size
            manager.stopAllStreams()
            localTurns.clear()
            await settleStep()
            // Then detaching local followers never kills or cancels the still-running remote detached processes
            expect(remoteAlive.size).toBe(beforeRemote)
          } else if (kind === 2) {
            const keys = Array.from(followers.keys())
            const rid = keys.length > 0 ? rng.pick(keys) : ''
            if (rid !== '') {
              const beforeRemote = remoteAlive.size
              followers.get(rid)?.finish({ cancelled: true, success: false })
              localTurns.delete(rid)
              await settleStep()
              expect(remoteAlive.size).toBe(beforeRemote)
            }
          } else if (kind === 3) {
            const keys = Array.from(remoteAlive.keys())
            const rid = keys.length > 0 ? rng.pick(keys) : ''
            if (rid !== '') {
              const hadLocal = localTurns.has(rid)
              remoteAlive.delete(rid)
              followers.get(rid)?.finish({ success: true, exitCode: 0, cancelled: false })
              if (hadLocal) expectedDone.push({ runId: rid, ok: true, cancelled: false })
            }
          } else if (kind === 4) {
            const keys = Array.from(localTurns.keys())
            const rid = keys.length > 0 && rng.bool(0.8) ? rng.pick(keys) : 'rturn-missing-' + st
            const expectedRet = localTurns.has(rid)
            const ret = manager.cancelTurn(rid)
            expect(ret).toBe(expectedRet)
            if (expectedRet) {
              expectedSignals += 1
              explicitlyCancelled.add(rid)
              expectedDone.push({ runId: rid, ok: false, cancelled: true })
              localTurns.delete(rid)
            }
          } else if (kind === 5) {
            const alias = rng.pick(['lab', 'lab2'])
            const sessionId = rng.pick(['s-1', 's-2', 's-3'])
            const matching = Array.from(localTurns.entries()).filter(([, v]) => v.alias === alias && v.sessionId === sessionId).map(([k]) => k)
            const remoteKilled = Array.from(remoteAlive.values()).filter(v => v.alias === alias && v.sessionId === sessionId).length
            const ret = await manager.cancelDetachedSession(alias, sessionId)
            expect(ret).toBe(matching.length > 0 || remoteKilled > 0)
            expectedSignals += matching.length + 1
            for (const r of matching) {
              explicitlyCancelled.add(r)
              expectedDone.push({ runId: r, ok: false, cancelled: true })
              localTurns.delete(r)
            }
          }
          await settleStep()
          expect(Array.from(localTurns.keys()).every(k => remoteAlive.has(k))).toBe(true)
          const cancelledDone = frames.flatMap(f => f.type === 'turn_done' && f.cancelled === true ? [f.runId] : [])
          expect(cancelledDone.every(runId => explicitlyCancelled.has(runId))).toBe(true)
        }
        lastSummary = { done: sortDone(expectedDone), signals: signalCalls.length }
      } finally {
        manager.dispose()
      }
    }
    const mutant1 = { ...lastSummary, done: [...lastSummary.done, { runId: 'ghost-detached-done', ok: false, cancelled: true }] }
    const mutant2 = { ...lastSummary, signals: lastSummary.signals + 1 }
    expect(oracleMatches(mutant1, lastSummary)).toBe(false)
    expect(oracleMatches(mutant2, lastSummary)).toBe(false)
  })

  // SUT: parseSessionJsonl agentPreset fold and sliceSessionPage preset propagation (K07)
  it('operator folding headless preset events keeps latest valid preset with dshSshPreset fallback on pages', () => {
    // Given JSONL logs mixing session headers, preset selections, turns, user messages, and malformed lines
    const oracleMatches = deepEq
    const valPool: unknown[] = [undefined, '', '   ', 'standard', 'code-x', null, 0, 123, true, '\u{1F680}-p', 'preset-headless-9']
    const valArb = (rng: Prng): unknown => rng.pick(valPool)
    interface FoldInput { lines: string[]; limit: number; crlf: boolean; trailing: boolean }
    const foldArb: Arbitrary<FoldInput> = {
      generate(rng: Prng, size: number): FoldInput {
        const n = rng.int(0, Math.min(36, 8 + Math.floor(size / 3)))
        const lines: string[] = []
        let seq = rng.int(1, 5)
        for (let i = 0; i < n; i += 1) {
          seq += rng.int(1, 4)
          const kind = rng.int(0, 9)
          const seqPart = rng.bool(0.85) ? { seq } : {}
          if (kind <= 4) {
            const data: Record<string, unknown> = {}
            if (rng.bool(0.8)) data.agentPreset = valArb(rng)
            if (rng.bool(0.65)) data.dshSshPreset = valArb(rng)
            if (rng.bool(0.2)) data.agentPreset = ''
            lines.push(JSON.stringify({ type: 'agent-preset/selected', ...seqPart, time: 1700000000000 + seq, data }))
          } else if (kind === 5) {
            lines.push(JSON.stringify({ type: 'session', id: 's-headless', cwd: '/srv/h', agentPreset: 'header-ignored', ...seqPart }))
          } else if (kind === 6) {
            lines.push(JSON.stringify({ type: 'user/message', ...seqPart, time: 1700000000000 + seq, data: { content: [{ type: 'text', text: 'msg ' + i }] } }))
          } else if (kind === 7) {
            lines.push(JSON.stringify({ type: rng.pick(['turn/start', 'turn/end']), ...seqPart, time: 1700000000000 + seq, data: { turn: rng.int(1, 5) } }))
          } else {
            lines.push(rng.pick(['{', '   ', 'null', '[1,2]', '"str"', JSON.stringify({ data: { seq: 999999 } })]))
          }
        }
        const limPick = rng.pick([1, 2, 5, 40, 200, 250, undefined])
        return { lines, limit: limPick ?? 40, crlf: rng.bool(0.3), trailing: rng.bool(0.5) }
      },
      *shrink(v: FoldInput): Iterable<FoldInput> {
        if (v.lines.length > 0) yield { ...v, lines: [] }
        if (v.lines.length > 2) {
          yield { ...v, lines: v.lines.slice(0, Math.ceil(v.lines.length / 2)) }
          yield { ...v, lines: v.lines.slice(Math.floor(v.lines.length / 2)) }
        }
        const onlyPreset = v.lines.filter(l => l.includes('agent-preset'))
        if (onlyPreset.length < v.lines.length) yield { ...v, lines: onlyPreset }
        if (v.limit !== 40) yield { ...v, limit: 40 }
      },
    }
    const refFold = (input: FoldInput): { preset: string | undefined; latest: number | null } => {
      const text = input.lines.join(input.crlf ? '\r\n' : '\n') + (input.trailing ? '\n' : '')
      let preset: string | undefined
      let latest: number | null = null
      for (const line of text.split('\n')) {
        const t = line.trim()
        if (t === '') continue
        let obj: Record<string, unknown>
        try {
          const p: unknown = JSON.parse(t)
          if (p === null || typeof p !== 'object') continue
          obj = p as Record<string, unknown>
        } catch { continue }
        const ty = typeof obj.type === 'string' ? obj.type : undefined
        if (ty === undefined || ty === 'session') continue
        if (typeof obj.seq === 'number' && Number.isFinite(obj.seq)) latest = latest === null ? obj.seq : Math.max(latest, obj.seq)
        if (ty === 'agent-preset/selected') {
          const d = (obj.data !== null && typeof obj.data === 'object' ? obj.data : {}) as Record<string, unknown>
          const direct = typeof d.agentPreset === 'string' && d.agentPreset.length > 0 ? d.agentPreset : undefined
          const carried = typeof d.dshSshPreset === 'string' && d.dshSshPreset.length > 0 ? d.dshSshPreset : undefined
          preset = direct ?? carried ?? preset
        }
      }
      return { preset, latest }
    }
    let lastExp = { preset: undefined as string | undefined, hasPreset: false, latest: null as number | null }
    // When parsing full logs and slicing pages with arbitrary limits
    // Then agentPreset and latestEventSeq equal the reference fold and pages preserve preset key presence
    const report = forAll(foldArb, (input) => {
      const text = input.lines.join(input.crlf ? '\r\n' : '\n') + (input.trailing ? '\n' : '')
      const full = parseSessionJsonl(text)
      const ref = refFold(input)
      const exp = { preset: ref.preset, hasPreset: ref.preset !== undefined, latest: ref.latest }
      const got = { preset: full.agentPreset, hasPreset: 'agentPreset' in full, latest: full.latestEventSeq }
      expect(oracleMatches(got, exp)).toBe(true)
      const page = sliceSessionPage(full, { alias: 'a', sessionId: 's', limit: input.limit, transport: TRANSPORT_META })
      expect(page.agentPreset).toBe(exp.preset)
      expect('agentPreset' in page).toBe(exp.hasPreset)
      lastExp = exp
    }, { seed: 0x7e57602, runs: 200 })
    expect(report.passed).toBe(200)
    const mutant1 = { ...lastExp, preset: lastExp.preset === 'mutant-preset' ? 'other-preset' : 'mutant-preset' }
    const mutant2 = { ...lastExp, hasPreset: !lastExp.hasPreset }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: sliceSessionPage (exact window boundaries, afterSeq delta, backward cursor tiling)
  it('operator slicing pages by limit beforeSeq and afterSeq returns exact windows and lossless backward tiling', () => {
    // Given parsed logs with ascending seq, optional updatedSeq, and extreme cursor or limit parameters
    const oracleMatches = deepEq
    interface WinCase {
      rows: Array<{ seq: number; updatedSeq?: number }>
      latestEventSeq: number | null
      limit: number | undefined
      beforeSeq: number | undefined
      afterSeq: number | undefined
      preset: string | undefined
    }
    const limPool: Array<number | undefined> = [undefined, NaN, Infinity, -Infinity, 0, -3, 1, 2, 7.9, 40, 200, 200.5, 201, Number.MAX_SAFE_INTEGER]
    const winArb: Arbitrary<WinCase> = {
      generate(rng: Prng, size: number): WinCase {
        const n = rng.int(0, Math.min(64, 6 + size))
        const rows: Array<{ seq: number; updatedSeq?: number }> = []
        let s = rng.int(0, 4)
        for (let i = 0; i < n; i += 1) {
          s += rng.int(1, 5)
          rows.push(rng.bool(0.35) ? { seq: s, updatedSeq: s + rng.int(-4, 50) } : { seq: s })
        }
        const maxS = rows.length > 0 ? rows[rows.length - 1]!.seq : 10
        const cursor = (): number | undefined => {
          if (rng.bool(0.45)) return undefined
          return rng.pick([0, -10, 1, maxS + 50, Number.MAX_SAFE_INTEGER, rng.int(0, maxS + 20), maxS / 2])
        }
        return {
          rows,
          latestEventSeq: rng.pick<number | null>([null, maxS, maxS + rng.int(0, 80), 0, -5, rng.int(0, maxS + 30)]),
          limit: rng.pick(limPool),
          beforeSeq: cursor(),
          afterSeq: cursor(),
          preset: rng.pick<string | undefined>([undefined, 'headless-code', 'standard']),
        }
      },
      *shrink(v: WinCase): Iterable<WinCase> {
        if (v.rows.length > 0) yield { ...v, rows: [] }
        if (v.rows.length > 2) yield { ...v, rows: v.rows.slice(0, Math.ceil(v.rows.length / 2)) }
        if (v.afterSeq !== undefined) yield { ...v, afterSeq: undefined }
        if (v.beforeSeq !== undefined) yield { ...v, beforeSeq: undefined }
        if (v.limit !== 1) yield { ...v, limit: 1 }
      },
    }
    const effOf = (it: RemoteSessionItem): number => it.updatedSeq !== undefined ? it.updatedSeq : it.seq
    const refWindow = (all: RemoteSessionItem[], c: WinCase): { items: RemoteSessionItem[]; earliestSeq: number | null; latestSeq: number | null; hasMoreBefore: boolean } => {
      const lim = c.limit === undefined || !Number.isFinite(c.limit) ? 40 : Math.min(200, Math.max(1, Math.trunc(c.limit)))
      const after = c.afterSeq
      const before = c.beforeSeq
      if (after !== undefined) {
        const delta = all.filter(it => effOf(it) > after)
        const clipped = delta.length > lim ? delta.slice(delta.length - lim) : delta
        let latest = c.latestEventSeq !== null && c.latestEventSeq > after ? c.latestEventSeq : after
        for (const it of clipped) if (effOf(it) > latest) latest = effOf(it)
        const first = clipped.at(0)
        return { items: clipped, earliestSeq: first === undefined ? null : first.seq, latestSeq: latest, hasMoreBefore: false }
      }
      const eligible = before === undefined ? all.slice() : all.filter(it => it.seq < before)
      const win = eligible.length > lim ? eligible.slice(eligible.length - lim) : eligible
      let wMax: number | null = null
      for (const it of win) wMax = wMax === null ? effOf(it) : Math.max(wMax, effOf(it))
      const latest = before !== undefined ? wMax : c.latestEventSeq !== null ? (wMax === null ? c.latestEventSeq : Math.max(c.latestEventSeq, wMax)) : wMax
      const first = win.at(0)
      return { items: win, earliestSeq: first === undefined ? null : first.seq, latestSeq: latest, hasMoreBefore: eligible.length > lim }
    }
    let lastExp: { items: RemoteSessionItem[]; earliestSeq: number | null; latestSeq: number | null; hasMoreBefore: boolean; totalItems: number; preset: string | undefined; hasPreset: boolean; tiled: RemoteSessionItem[] } = {
      items: [], earliestSeq: null, latestSeq: null, hasMoreBefore: false, totalItems: 0, preset: undefined, hasPreset: false, tiled: [],
    }
    // When slicing with random single or dual cursors and stitching pages backwards from the tail
    // Then every window matches exact reference bounds and stitched pages cover all items without gaps or duplicates
    const report = forAll(winArb, (c) => {
      const all: RemoteSessionItem[] = c.rows.map(r => ({
        seq: r.seq, time: r.seq * 10, kind: 'user', text: 'item-' + r.seq,
        ...(r.updatedSeq !== undefined ? { updatedSeq: r.updatedSeq } : {}),
      }))
      const parsed: ParsedSessionLog = {
        items: all, turns: [], running: false, latestEventSeq: c.latestEventSeq,
        ...(c.preset !== undefined ? { agentPreset: c.preset } : {}),
      }
      const page = sliceSessionPage(parsed, { alias: 'pa', sessionId: 's-win', limit: c.limit, beforeSeq: c.beforeSeq, afterSeq: c.afterSeq, transport: TRANSPORT_META })
      const ref = refWindow(all, c)
      const tiled: RemoteSessionItem[] = []
      if (c.afterSeq === undefined) {
        let cursor: number | undefined
        for (let steps = 0; steps <= all.length + 2; steps += 1) {
          const p = sliceSessionPage(parsed, { alias: 'pa', sessionId: 's-win', limit: 7, beforeSeq: cursor, transport: TRANSPORT_META })
          tiled.unshift(...p.items)
          if (!p.hasMoreBefore || p.earliestSeq === null) break
          cursor = p.earliestSeq
        }
      } else {
        tiled.push(...all)
      }
      const got = { items: page.items, earliestSeq: page.earliestSeq, latestSeq: page.latestSeq, hasMoreBefore: page.hasMoreBefore, totalItems: page.totalItems, preset: page.agentPreset, hasPreset: 'agentPreset' in page, tiled }
      lastExp = { items: ref.items, earliestSeq: ref.earliestSeq, latestSeq: ref.latestSeq, hasMoreBefore: ref.hasMoreBefore, totalItems: all.length, preset: c.preset, hasPreset: c.preset !== undefined, tiled: all }
      expect(oracleMatches(got, lastExp)).toBe(true)
    }, { seed: 0x7e57699, runs: 200 })
    expect(report.passed).toBe(200)
    const mutant1 = { ...lastExp, hasMoreBefore: !lastExp.hasMoreBefore }
    const mutant2 = { ...lastExp, totalItems: lastExp.totalItems + 1, earliestSeq: lastExp.earliestSeq === null ? 0 : lastExp.earliestSeq - 1 }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: sanitizePromptImageName (src/remote-projects/manager.ts)
  it('operator sanitizing prompt image names strips control code points trims and caps at 120 code units', () => {
    // Given names mixing control bytes, DEL, C1 bytes, multibyte UTF-8, surrogate pairs, and long tails
    const oracleMatches = deepEq
    const chunks = ['a', 'b', ' ', '  ', '\n', '\r\n', '\t', '\u0000', '\u001b', '\u007f', '\u001f', '\u0080', '中', '文', '\u{1F680}', '\u{1F600}', 'é', '"', "'", '\\']
    const hasNoCtrl = (s: string): boolean => {
      for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i)
        if (c <= 0x1f || c === 0x7f) return false
      }
      return true
    }
    const refSanitize = (raw: string): string => {
      const kept: string[] = []
      for (const ch of raw) {
        const cp = ch.codePointAt(0) ?? 0
        if (cp > 0x1f && cp !== 0x7f) kept.push(ch)
      }
      return kept.join('').trim().slice(0, 120)
    }
    const nameArb: Arbitrary<string> = {
      generate(rng: Prng): string {
        const len = rng.pick([rng.int(0, 20), rng.int(0, 40), rng.int(105, 145), rng.int(0, 280)])
        let out = rng.bool(0.3) ? '  ' : ''
        for (let i = 0; i < len; i += 1) out += rng.pick(chunks)
        return out
      },
      *shrink(v: string): Iterable<string> {
        if (v.length > 0) yield ''
        if (v.length > 4) { yield v.slice(0, Math.ceil(v.length / 2)); yield v.slice(Math.floor(v.length / 2)) }
        const trimmed = v.trim()
        if (trimmed !== v) yield trimmed
      },
    }
    let lastExp = { value: '', noCtrl: true, withinCap: true, secondPass: true }
    // When sanitizing arbitrary names
    // Then control characters are gone, trim and 120-code-unit cap hold, and re-trimming is a fixed point
    const report = forAll(nameArb, (raw) => {
      const gotStr = sanitizePromptImageName(raw)
      const got = { value: gotStr, noCtrl: hasNoCtrl(gotStr), withinCap: gotStr.length <= 120, secondPass: sanitizePromptImageName(gotStr) === gotStr.trim() }
      lastExp = { value: refSanitize(raw), noCtrl: true, withinCap: true, secondPass: true }
      expect(oracleMatches(got, lastExp)).toBe(true)
    }, { seed: 0x5a1171, runs: 200 })
    expect(report.passed).toBe(200)
    const mutant1 = { ...lastExp, value: lastExp.value + '\u0007', noCtrl: false }
    const mutant2 = { ...lastExp, value: 'x'.repeat(121), withinCap: false }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: resolveLocalDeviceLabel (src/remote-projects/session-meta.ts)
  it('operator resolving local device label matches first normalized host token else raw hostname', () => {
    // Given host entries with case dots brackets and zone suffixes plus multi-address local identity
    const oracleMatches = deepEq
    const hostPool = ['mymac', 'MYMAC.local.', 'mymac.local', '192.168.1.10', '10.0.0.2', 'fe80::ab', '[FE80::AB%en1]', 'localhost', 'localhost.', '127.0.0.1', '[::1]', '::1', 'other.lan', '', '...', '[]', '  mymac.  ']
    const namePool = ['MyMac.local.', 'mymac', 'MYMAC.LAN', '  HostB.Example.  ', '...', '', 'localhost', '::1', 'node-1']
    const addrPool = ['192.168.1.10', 'FE80::AB%en0', '10.0.0.2', '', '::1', '[fd00::1]', 'fd00::1%eth0', ' 127.0.0.5. ']
    interface LabelInput { hosts: Array<{ alias: string; host: string }>; identity: { hostname: string; addresses: string[] } }
    const labelArb: Arbitrary<LabelInput> = {
      generate(rng: Prng): LabelInput {
        const hn = rng.int(0, 7)
        const an = rng.int(0, 5)
        return {
          hosts: Array.from({ length: hn }, (_, i) => ({ alias: 'alias-' + i, host: rng.pick(hostPool) })),
          identity: { hostname: rng.pick(namePool), addresses: Array.from({ length: an }, () => rng.pick(addrPool)) },
        }
      },
      *shrink(v: LabelInput): Iterable<LabelInput> {
        if (v.hosts.length > 0) { yield { ...v, hosts: [] }; yield { ...v, hosts: v.hosts.slice(0, 1) } }
        if (v.identity.addresses.length > 0) yield { ...v, identity: { ...v.identity, addresses: [] } }
      },
    }
    const normTok = (v: string): string | undefined => {
      let s = v.trim().toLowerCase()
      if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
      const pct = s.indexOf('%')
      if (pct !== -1) s = s.slice(0, pct)
      while (s.endsWith('.')) s = s.slice(0, -1)
      return s === '' ? undefined : s
    }
    const refLabel = (input: LabelInput): string => {
      const cands = new Set<string>()
      const addTok = (raw: string): void => { const t = normTok(raw); if (t !== undefined) cands.add(t) }
      addTok(input.identity.hostname)
      const nh = normTok(input.identity.hostname)
      if (nh !== undefined && nh.indexOf('.') > 0) cands.add(nh.slice(0, nh.indexOf('.')))
      for (const a of input.identity.addresses) addTok(a)
      for (const l of ['127.0.0.1', 'localhost', '::1']) addTok(l)
      for (const h of input.hosts) { const t = normTok(h.host); if (t !== undefined && cands.has(t)) return h.alias }
      return input.identity.hostname
    }
    let lastExp = ''
    // When resolving against candidate hosts
    // Then first host whose normalized host is in candidates wins and fallback preserves raw hostname
    const report = forAll(labelArb, (input) => {
      const got = resolveLocalDeviceLabel(input.hosts, input.identity)
      lastExp = refLabel(input)
      expect(oracleMatches(got, lastExp)).toBe(true)
      expect(got === input.identity.hostname || input.hosts.some(h => h.alias === got)).toBe(true)
    }, { seed: 0x1abe11, runs: 200 })
    expect(report.passed).toBe(200)
    expect(oracleMatches(lastExp + '-mut1', lastExp)).toBe(false)
    expect(oracleMatches(lastExp + '.', lastExp)).toBe(false)
  })

  // SUT: activeArchiveFailure and toWorkspaceArchiveError (src/client/remote-projects/session-action-utils.ts)
  it('operator converting archive-active errors preserves activity records and rpcError shape by code precedence', () => {
    // Given errors with competing top-level and rpcError codes details and nested activity items
    const oracleMatches = deepEq
    interface ErrSpec { useError: boolean; props: Record<string, unknown>; sessionId: string }
    const activityArb = (rng: Prng): unknown[] => {
      const n = rng.int(0, 5)
      const out: unknown[] = []
      for (let i = 0; i < n; i += 1) {
        if (rng.bool(0.2)) { out.push(rng.pick([null, 'x', 42, []])); continue }
        const item: Record<string, unknown> = {}
        if (rng.bool(0.8)) item.kind = rng.pick(['turn', '', 'subagent', 0, undefined])
        if (rng.bool(0.7)) item.items = rng.pick([undefined, 'bad', [], [null, 's', { id: 'i1', label: 'L' }, { id: 3 }, { label: '' }, {}]])
        out.push(item)
      }
      return out
    }
    const detailsArb = (rng: Prng): unknown => rng.pick([null, [], 42, {}, { activity: 'not-array' }, { activity: activityArb(rng) }])
    const errSpecArb: Arbitrary<ErrSpec> = {
      generate(rng: Prng): ErrSpec {
        const useError = rng.bool(0.4)
        const props: Record<string, unknown> = {}
        if (rng.bool(0.85)) props.code = rng.pick(['workspace/session-active', 'workspace/session-active', '', 'gateway/internal', 0, null])
        if (rng.bool(0.8)) props.message = useError ? rng.pick(['archive blocked', '', '\u6d3b\u52a8\u672a\u7ed3\u675f']) : rng.pick(['archive blocked', '', 42, null])
        if (rng.bool(0.65)) props.details = detailsArb(rng)
        if (rng.bool(0.5)) props.rpcError = { code: rng.pick(['workspace/session-active', 'rpc/code', '']), details: detailsArb(rng) }
        return { useError, props, sessionId: rng.pick(['s-1', '', 'session-\u4e2d', 's'.repeat(40)]) }
      },
      *shrink(v: ErrSpec): Iterable<ErrSpec> {
        if (Object.keys(v.props).length > 0) yield { ...v, props: {} }
        const keys = Object.keys(v.props)
        for (const k of keys.slice(0, 3)) { const next = { ...v.props }; delete next[k]; yield { ...v, props: next } }
        if (v.useError) yield { ...v, useError: false }
      },
    }
    const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
    const refCode = (e: unknown): string | undefined => {
      if (!isObj(e)) return undefined
      if (typeof e.code === 'string' && e.code !== '') return e.code
      if (isObj(e.rpcError) && typeof e.rpcError.code === 'string' && e.rpcError.code !== '') return e.rpcError.code
      return undefined
    }
    const refDetails = (e: unknown): Record<string, unknown> | undefined => {
      if (!isObj(e)) return undefined
      if (isObj(e.details)) return e.details
      if (isObj(e.rpcError) && isObj(e.rpcError.details)) return e.rpcError.details
      return undefined
    }
    const refMsg = (e: unknown): string => {
      if (e instanceof Error) return e.message
      if (isObj(e) && typeof e.message === 'string' && e.message !== '') return e.message
      return String(e)
    }
    const refActivity = (e: unknown): Array<Record<string, unknown>> => {
      const d = refDetails(e)
      const list = d !== undefined && Array.isArray(d.activity) ? d.activity : []
      const out: Array<Record<string, unknown>> = []
      for (const raw of list) {
        if (!isObj(raw)) continue
        const kind = typeof raw.kind === 'string' && raw.kind !== '' ? raw.kind : 'other'
        if (!Array.isArray(raw.items)) { out.push({ kind }); continue }
        const sub: Array<Record<string, unknown>> = []
        for (const ent of raw.items) {
          if (!isObj(ent)) continue
          const row: Record<string, unknown> = {}
          if (typeof ent.id === 'string') row.id = ent.id
          if (typeof ent.label === 'string') row.label = ent.label
          sub.push(row)
        }
        out.push({ kind, items: sub })
      }
      return out
    }
    type WrapExp = { name: string; message: string; hasRpc: boolean; rpc: unknown; isOriginal: boolean }
    type OutShape = { afPresent: boolean; afActivity: unknown; wrap: WrapExp }
    let lastExp: OutShape = { afPresent: false, afActivity: null, wrap: { name: 'Error', message: '', hasRpc: false, rpc: null, isOriginal: false } }
    // When converting random errors through activeArchiveFailure and toWorkspaceArchiveError
    // Then code fallback, activity sanitization, WorkspaceArchiveError rpcError and identity rules hold exactly
    const report = forAll(errSpecArb, (spec) => {
      const base: object = spec.useError ? new Error('') : {}
      const err: unknown = Object.assign(base, spec.props)
      const af = activeArchiveFailure(err)
      const out = toWorkspaceArchiveError(err, spec.sessionId)
      const isActive = refCode(err) === 'workspace/session-active'
      const rpc = (out as Error & { rpcError?: unknown }).rpcError
      const gotWrap: WrapExp = { name: out.name, message: out.message, hasRpc: 'rpcError' in out, rpc: rpc ?? null, isOriginal: out === err }
      const origHasRpc = typeof err === 'object' && err !== null && 'rpcError' in err
      const origRpc = typeof err === 'object' && err !== null ? (err as { rpcError?: unknown }).rpcError ?? null : null
      const expWrap: WrapExp = isActive
        ? { name: 'WorkspaceArchiveError', message: refMsg(err), hasRpc: true, rpc: { code: 'workspace/session-active', message: refMsg(err), details: { sessionId: spec.sessionId, activity: refActivity(err) } }, isOriginal: false }
        : { name: 'Error', message: refMsg(err), hasRpc: spec.useError && origHasRpc, rpc: spec.useError ? origRpc : null, isOriginal: spec.useError }
      const got: OutShape = { afPresent: af !== undefined, afActivity: af?.activity ?? null, wrap: gotWrap }
      lastExp = { afPresent: isActive, afActivity: isActive ? refActivity(err) : null, wrap: expWrap }
      expect(oracleMatches(got, lastExp)).toBe(true)
    }, { seed: 0xa7c4e01, runs: 200 })
    expect(report.passed).toBe(200)
    const mutant1 = { ...lastExp, afPresent: !lastExp.afPresent }
    const mutant2 = { ...lastExp, wrap: { ...lastExp.wrap, message: lastExp.wrap.message + '-mutated' } }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: validateAgentPreset (src/remote-projects/remote-scripts.ts)
  it('operator validating agent presets accepts trimmed 1..64 token grammar and rejects bad leading or unicode chars', () => {
    // Given preset strings with leading dashes spaces control chars unicode and 64/65 length boundaries
    const oracleMatches = deepEq
    const isAlnum = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
    const refValidate = (v: string): { threw: false; value: unknown } | { threw: true } => {
      const t = v.trim()
      if (t.length < 1 || t.length > 64) return { threw: true }
      for (let i = 0; i < t.length; i += 1) {
        const c = t.charCodeAt(i)
        const ok = i === 0 ? isAlnum(c) : isAlnum(c) || c === 46 || c === 95 || c === 45
        if (!ok) return { threw: true }
      }
      return { threw: false, value: t }
    }
    const alpha = Array.from('aAzZ019._- !@/:中\u{1F680}\t\n')
    const pool = ['', '   ', 'a', '-a', '--', '_x', '.x', '0x10', '2e3', 'my-preset_1.0', '标准', 'a b', 'a\nb', '\n\r  standard \r\n', 'a'.repeat(64), 'a'.repeat(65), '\u0661preset']
    const presetArb: Arbitrary<string> = {
      generate(rng: Prng, size: number): string {
        if (rng.bool(0.45)) return rng.pick(pool)
        const len = rng.int(0, Math.min(70, 4 + size))
        let s = ''
        for (let i = 0; i < len; i += 1) s += rng.pick(alpha)
        return rng.bool(0.4) ? `  ${s} ` : s
      },
      *shrink(v: string): Iterable<string> {
        if (v !== '') yield ''
        if (v.trim() !== v) yield v.trim()
        if (v.length > 2) yield v.slice(0, Math.ceil(v.length / 2))
      },
    }
    let lastExp: { threw: false; value: unknown } | { threw: true } = { threw: true }
    // When validating arbitrary candidate strings
    // Then returned value is exact trimmed token or validation error per independent charCode grammar
    const report = forAll(presetArb, (input) => {
      lastExp = refValidate(input)
      const got = attempt(() => validateAgentPreset(input))
      expect(oracleMatches(got, lastExp)).toBe(true)
    }, { seed: 0x99e501, runs: 180 })
    expect(report.passed).toBe(180)
    const mutant1 = { threw: !lastExp.threw }
    const mutant2 = { threw: false, value: 'not a valid token!' }
    expect(oracleMatches(mutant1, lastExp)).toBe(false)
    expect(oracleMatches(mutant2, lastExp)).toBe(false)
  })

  // SUT: validateAttachmentId (src/remote-projects/remote-scripts.ts)
  it('operator validating attachment ids requires lowercase sha256 hex grammar after trim', () => {
    // Given candidate ids with hex case variations wrong lengths 0x prefixes and surrounding whitespace
    const oracleMatches = deepEq
    const refAttach = (v: string): { threw: false; value: unknown } | { threw: true } => {
      const t = v.trim()
      if (t.length !== 71 || t.slice(0, 7) !== 'sha256:') return { threw: true }
      for (let i = 7; i < 71; i += 1) {
        const c = t.charCodeAt(i)
        if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return { threw: true }
      }
      return { threw: false, value: t }
    }
    const hexLow = '0123456789abcdef'
    const makeHex = (rng: Prng, n: number, chars: string): string => Array.from({ length: n }, () => chars[rng.int(0, chars.length - 1)]).join('')
    const idArb: Arbitrary<string> = {
      generate(rng: Prng): string {
        if (rng.bool(0.15)) return rng.pick(['', '   ', '-1', '0', '0x10', '2e3', 'sha256:', '\n'])
        const base = rng.pick([hexLow, '0123456789abcdefABCDEF', '0123456789abcdefg', '0a', 'f'])
        const n = rng.pick([63, 64, 64, 64, 65, rng.int(0, 70)])
        const body = makeHex(rng, n, base)
        const prefixStr = rng.pick(['sha256:', 'sha256:', 'sha256:', 'SHA256:', 'sha-256:', '0x', ''])
        const raw = prefixStr + body + (rng.bool(0.2) ? '\n' : '')
        return rng.bool(0.3) ? `  ${raw} ` : raw
      },
      *shrink(v: string): Iterable<string> {
        if (v !== '') yield ''
        const canonical = 'sha256:' + '0'.repeat(64)
        if (v !== canonical && v.length >= 60) yield canonical
        if (v.trim() !== v) yield v.trim()
        if (v.length > 10) yield v.slice(0, Math.floor(v.length / 2))
      },
    }
    let lastExp: { threw: false; value: unknown } | { threw: true } = { threw: true }
    // When validating random attachment id candidates
    // Then only trimmed lowercase sha256 colon plus 64 lowercase hex characters are accepted
    const report = forAll(idArb, (input) => {
      lastExp = refAttach(input)
      expect(oracleMatches(attempt(() => validateAttachmentId(input)), lastExp)).toBe(true)
    }, { seed: 0xa77ac4, runs: 180 })
    expect(report.passed).toBe(180)
    expect(oracleMatches({ threw: !lastExp.threw }, lastExp)).toBe(false)
    const mutVal = lastExp.threw ? 'forged-sha256' : 'sha256:' + 'G'.repeat(64)
    expect(oracleMatches({ threw: false, value: mutVal }, lastExp)).toBe(false)
  })

  // SUT: validateReasoningEffort (src/remote-projects/remote-scripts.ts)
  it('operator validating reasoning effort maps blank to undefined and enforces 1..32 lowercase token', () => {
    // Given undefined blank mixed-case numeric and hyphenated effort strings
    const oracleMatches = deepEq
    const refEffort = (v: string | undefined): { threw: false; value: unknown } | { threw: true } => {
      if (v === undefined) return { threw: false, value: undefined }
      const t = v.trim()
      if (t === '') return { threw: false, value: undefined }
      if (t.length > 32) return { threw: true }
      for (let i = 0; i < t.length; i += 1) {
        const c = t.charCodeAt(i)
        const ok = (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45
        if (!ok) return { threw: true }
      }
      return { threw: false, value: t }
    }
    const effAlpha = Array.from('abzAZ09_- \t\n中')
    const effPool: Array<string | undefined> = [undefined, '', '   ', '\r\n', 'low', 'high', 'max', 'HIGH', '-1', '--', '_a', '0x10', '2e3', 'a'.repeat(32), 'a'.repeat(33), '中']
    const effArb: Arbitrary<string | undefined> = {
      generate(rng: Prng): string | undefined {
        if (rng.bool(0.45)) return rng.pick(effPool)
        const n = rng.int(0, 40)
        let s = ''
        for (let i = 0; i < n; i += 1) s += rng.pick(effAlpha)
        return rng.bool(0.35) ? `  ${s}\n` : s
      },
      *shrink(v: string | undefined): Iterable<string | undefined> {
        if (v !== undefined) yield undefined
        if (v !== undefined && v !== '') yield ''
        if (v !== undefined && v.length > 2) yield v.slice(0, Math.ceil(v.length / 2))
      },
    }
    let lastExp: { threw: false; value: unknown } | { threw: true } = { threw: false, value: undefined }
    // When validating optional effort strings
    // Then undefined and whitespace-only yield undefined while valid tokens return trimmed lowercase strings
    const report = forAll(effArb, (input) => {
      lastExp = refEffort(input)
      expect(oracleMatches(attempt(() => validateReasoningEffort(input)), lastExp)).toBe(true)
    }, { seed: 0xeef001, runs: 180 })
    expect(report.passed).toBe(180)
    expect(oracleMatches({ threw: !lastExp.threw }, lastExp)).toBe(false)
    const mutE = lastExp.threw ? { threw: false, value: 'forged' } : { threw: false, value: 'INVALID-UPPER' }
    expect(oracleMatches(mutE, lastExp)).toBe(false)
  })

  // SUT: decodeWorkerEnvelope (src/remote-projects/remote-scripts.ts)
  it('operator decoding worker envelopes roundtrips raw and gzip JSON payloads and rejects bad framing', () => {
    // Given raw and gzip framed lines with multibyte ids large payloads bad modes and prefix variants
    const oracleMatches = deepEq
    const leafPool: unknown[] = [null, true, false, 0, -1, Number.MAX_SAFE_INTEGER, '', '   ', '0x10', '2e3', 'a\n"q"\\p', '\u4e2d\u6587', '\u{1F680}', 'z'.repeat(1200)]
    const jsonVal = (rng: Prng, depth: number): unknown => {
      if (depth <= 0 || rng.bool(0.45)) return rng.pick(leafPool)
      if (rng.bool(0.5)) return Array.from({ length: rng.int(0, 4) }, () => jsonVal(rng, depth - 1))
      return { k0: jsonVal(rng, depth - 1), ['键' + rng.int(0, 2)]: jsonVal(rng, depth - 1) }
    }
    interface EnvSpec { id: string; mode: 'raw' | 'gz' | 'bad'; prefixKind: number; badBody: string; payload: unknown }
    const envArb: Arbitrary<EnvSpec> = {
      generate(rng: Prng): EnvSpec {
        return {
          id: rng.pick(['r1', '0', '-1', '-c', '\u4e2d\u6587id', '\u{1F680}id', 'id with space', "q'\\\"s", 'x'.repeat(90), '']),
          mode: rng.pick(['raw', 'raw', 'gz', 'gz', 'bad']),
          prefixKind: rng.pick([0, 0, 0, 0, 1, 2, 3]),
          badBody: rng.pick(['br:AAAA', 'plain', 'raw', 'GZ:AAAA', 'rawx:1']),
          payload: jsonVal(rng, 3),
        }
      },
      *shrink(v: EnvSpec): Iterable<EnvSpec> {
        if (v.prefixKind !== 0) yield { ...v, prefixKind: 0 }
        if (v.mode === 'bad') yield { ...v, mode: 'raw' }
        if (v.id !== 'r1') yield { ...v, id: 'r1' }
        if (v.payload !== null) yield { ...v, payload: null }
      },
    }
    let lastGood: { id: string; payload: unknown; compressed: boolean; wireBytes: number } = { id: 'seed', payload: 0, compressed: false, wireBytes: 1 }
    // When decoding framed worker envelope lines
    // Then valid raw and gz frames return exact payload metadata and byte length and malformed frames return undefined
    const report = forAll(envArb, (s) => {
      const prefix = s.prefixKind === 0 ? ENVELOPE_PREFIX : s.prefixKind === 1 ? ENVELOPE_PREFIX.slice(0, -1) : s.prefixKind === 2 ? 'DSH_SSH_RP_V2:' : ' ' + ENVELOPE_PREFIX
      const jsonText = JSON.stringify(s.payload)
      const body = s.mode === 'raw' ? 'raw:' + jsonText : s.mode === 'gz' ? 'gz:' + gzipSync(Buffer.from(jsonText, 'utf8')).toString('base64') : s.badBody
      const line = prefix + s.id + ':' + body
      const isValid = s.prefixKind === 0 && s.id.length > 0 && s.mode !== 'bad'
      const exp = isValid ? { id: s.id, payload: JSON.parse(jsonText) as unknown, compressed: s.mode === 'gz', wireBytes: Buffer.byteLength(line, 'utf8') } : null
      const decoded = decodeWorkerEnvelope(line)
      const got = decoded === undefined ? null : decoded
      expect(oracleMatches(got, exp)).toBe(true)
      if (exp !== null) lastGood = exp
    }, { seed: 0xdec0de, runs: 180 })
    expect(report.passed).toBe(180)
    const mutant1 = { ...lastGood, compressed: !lastGood.compressed }
    const mutant2 = { ...lastGood, wireBytes: lastGood.wireBytes + 1 }
    expect(oracleMatches(mutant1, lastGood)).toBe(false)
    expect(oracleMatches(mutant2, lastGood)).toBe(false)
  })
})
