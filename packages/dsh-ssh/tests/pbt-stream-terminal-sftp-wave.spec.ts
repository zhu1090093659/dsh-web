import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type { Client, SFTPWrapper } from 'ssh2'
import type { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { arb, createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { DEFAULTS, type PoolEngine, type PoolRecord } from '../src/engine/connection-pool.ts'
import { download, ensureRemoteDir, fastTransfer, ls, walkLocalDir } from '../src/engine/sftp.ts'
import { execStreamCommand, openExecChannelCommand } from '../src/engine/stream-exec.ts'
import { TerminalSessionRegistry } from '../src/engine/terminal-sessions.ts'
import type { ShellSession } from '../src/engine/pty.ts'
import { SshApi, SshApiError } from '../src/client/api.ts'
import type { TransferProgress } from '../src/protocol.ts'

const realFetch = globalThis.fetch
const tempDirs: string[] = []

afterEach(() => {
  vi.useRealTimers()
  globalThis.fetch = realFetch
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-wave-'))
  tempDirs.push(dir)
  return dir
}

function makePoolEngine(client: unknown) {
  const record: PoolRecord = { client: client as Client, hops: [], idleAt: 0, pinned: false, broken: false, inFlight: 0 }
  const engine = {
    store: {},
    opts: { ...DEFAULTS },
    pool: new Map<string, PoolRecord>([['h', record]]),
    acquireQueue: new Map<string, Promise<PoolRecord>>(),
  } as unknown as PoolEngine
  return { engine, record }
}

function fakeSocket() {
  const handlers = new Map<string, Array<(arg?: unknown) => void>>()
  const sent: Array<Record<string, unknown>> = []
  const cbs: Array<() => void> = []
  const raw = {
    readyState: 1,
    bufferedAmount: 0,
    closeCodes: [] as Array<number | undefined>,
    on(event: string, handler: (arg?: unknown) => void) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    send(text: string, cb?: () => void) {
      sent.push(JSON.parse(text) as Record<string, unknown>)
      if (cb !== undefined) cbs.push(cb)
    },
    close(code?: number) {
      raw.readyState = 3
      raw.closeCodes.push(code)
      for (const fn of handlers.get('close') ?? []) fn()
    },
  }
  return {
    ws: raw as unknown as WebSocket,
    raw,
    sent,
    deliver(data: unknown) {
      const text = typeof data === 'string' ? data : JSON.stringify(data)
      for (const fn of handlers.get('message') ?? []) fn(text)
    },
    drain() {
      const batch = cbs.splice(0)
      for (const cb of batch) cb()
      return batch.length
    },
  }
}
function fakeShell() {
  const shell = {
    onData: undefined as ((data: Buffer) => void) | undefined,
    onExit: undefined as ((code: number | null, error?: string) => void) | undefined,
    trace: [] as string[],
    sizes: [] as Array<{ cols: number; rows: number }>,
    inputs: [] as string[],
    closed: false,
    send(data: string) { shell.inputs.push(data) },
    resize(cols: number, rows: number) { shell.sizes.push({ cols, rows }) },
    close() { shell.closed = true },
    pause() { shell.trace.push('pause') },
    resume() { shell.trace.push('resume') },
  }
  return shell
}

async function openTermSession(shell: ReturnType<typeof fakeShell>, first: ReturnType<typeof fakeSocket>, maxBufferBytes?: number) {
  const registry = new TerminalSessionRegistry({
    openShell: async () => shell as unknown as ShellSession,
    ...(maxBufferBytes !== undefined ? { maxBufferBytes } : {}),
  })
  await registry.open(first.ws, 'h', { cols: 80, rows: 24 })
  const ready = first.sent.find(frame => frame.type === 'ready')
  return { registry, sessionId: String(ready?.sessionId) }
}

const BP_HIGH = 1048576
const BP_LOW = 524288
const BP_WATERS = [0, 1, BP_LOW - 1, BP_LOW, BP_LOW + 1, BP_HIGH - 1, BP_HIGH, BP_HIGH + 1, BP_HIGH * 2]

type BpOp =
  | { kind: 'setBuf'; slot: number; value: number }
  | { kind: 'output'; bytes: number }
  | { kind: 'drain'; slot: number }
  | { kind: 'attach'; slot: number }
  | { kind: 'detach'; slot: number }
  | { kind: 'input'; slot: number; text: string }
  | { kind: 'exit' }

interface BpPlan { initialBuf: number[]; ops: BpOp[] }

function pickBpWater(rng: Prng, current: number): number {
  if (rng.bool(0.7)) return rng.pick(BP_WATERS)
  return Math.max(0, current + rng.int(-600000, 600000))
}

function genBpPlan(rng: Prng): BpPlan {
  const slots = rng.int(2, 4)
  const initialBuf = Array.from({ length: slots }, (_, i) => (i === 0 || rng.bool(0.5) ? pickBpWater(rng, 0) : 0))
  const attached = [true, false, false, false]
  const ops: BpOp[] = []
  const count = rng.int(8, 28)
  for (let i = 0; i < count; i += 1) {
    const slot = rng.int(0, slots - 1)
    const choice = rng.int(0, 24)
    if (choice <= 6) ops.push({ kind: 'setBuf', slot, value: pickBpWater(rng, initialBuf[slot]!) })
    else if (choice <= 11) ops.push({ kind: 'output', bytes: rng.pick([0, 1, 2, 24]) })
    else if (choice <= 14) ops.push({ kind: 'drain', slot })
    else if (choice <= 18 && !attached[slot]) { attached[slot] = true; ops.push({ kind: 'attach', slot }) }
    else if (choice <= 21 && attached[slot] && (slot !== 0 || rng.bool(0.5))) { attached[slot] = false; ops.push({ kind: 'detach', slot }) }
    else if (choice <= 23) ops.push({ kind: 'input', slot, text: rng.pick(['', 'a', '-c', '\n', '\u4e2d']) })
    else ops.push({ kind: 'exit' })
  }
  return { initialBuf, ops }
}

interface BpModel { trace: string[]; inputs: string[]; step: (op: BpOp, drainCount?: number) => void }

function createBpModel(initialBuf: readonly number[]): BpModel {
  const buf = [...initialBuf]
  const attached = Array.from({ length: buf.length }, (_, i) => i === 0)
  const bound = Array.from({ length: buf.length }, (_, i) => i === 0)
  const trace: string[] = []
  const inputs: string[] = []
  let paused = false
  let exited = false
  const apply = (): void => {
    if (exited) return
    let high = false
    let allLow = true
    for (let i = 0; i < buf.length; i += 1) {
      if (!attached[i]) continue
      if (buf[i]! > BP_HIGH) high = true
      if (buf[i]! > BP_LOW) allLow = false
    }
    if (high && !paused) { paused = true; trace.push('pause') }
    else if (allLow && paused) { paused = false; trace.push('resume') }
  }
  apply()
  return {
    trace,
    inputs,
    step(op, drainCount = 1) {
      if (op.kind === 'setBuf') buf[op.slot] = op.value
      else if (op.kind === 'output') { if (op.bytes > 0) apply() }
      else if (op.kind === 'drain') { for (let k = 0; k < drainCount; k += 1) { if (paused) apply() } }
      else if (op.kind === 'attach') { attached[op.slot] = true; bound[op.slot] = true; if (!exited) apply() }
      else if (op.kind === 'detach') { const had = attached[op.slot]!; attached[op.slot] = false; if (had && paused) apply() }
      else if (op.kind === 'input') { if (bound[op.slot]) inputs.push(op.text) }
      else if (op.kind === 'exit') { if (!exited) { exited = true; for (let i = 0; i < attached.length; i += 1) attached[i] = false } }
    },
  }
}

describe('terminal backpressure and scrollback properties', () => {
  // SUT: TerminalSessionRegistry (open/attach/detach/onData/onExit bufferedAmount hysteresis)
  it('operator driving multi-socket bufferedAmount across hysteresis thresholds sees exact pause and resume trace', async () => {
    // Given seeded socket bufferedAmount walks and attach/detach/output/drain/exit sequences with shrink
    const RUNS = 120
    const planArb: Arbitrary<BpPlan> = {
      generate: genBpPlan,
      *shrink(plan) {
        if (plan.ops.length > 1) yield { ...plan, ops: plan.ops.slice(0, Math.ceil(plan.ops.length / 2)) }
        for (let i = 0; i < plan.initialBuf.length; i += 1) {
          if (plan.initialBuf[i] !== 0) {
            const next = [...plan.initialBuf]
            next[i] = Math.floor(plan.initialBuf[i]! / 2)
            yield { ...plan, initialBuf: next }
          }
        }
      },
    }
    const oracleMatches = (got: { trace: string[]; inputs: string[] }, exp: { trace: string[]; inputs: string[] }): boolean =>
      got.trace.length === exp.trace.length && got.trace.every((v, i) => v === exp.trace[i]) && got.inputs.join('|') === exp.inputs.join('|')
    const rng = createPrng(0xb0a8b01)

    // When each sequence runs against the real TerminalSessionRegistry with fake sockets and shell
    for (let run = 0; run < RUNS; run += 1) {
      const plan = planArb.generate(rng, 1 + run % 100)
      const model = createBpModel(plan.initialBuf)
      const shell = fakeShell()
      const socks = plan.initialBuf.map(() => fakeSocket())
      for (let i = 0; i < socks.length; i += 1) socks[i]!.raw.bufferedAmount = plan.initialBuf[i]!
      const { registry, sessionId } = await openTermSession(shell, socks[0]!, undefined)
      try {
        expect(shell.trace).toEqual(model.trace)
        for (const op of plan.ops) {
          if (op.kind === 'setBuf') { socks[op.slot]!.raw.bufferedAmount = op.value; model.step(op) }
          else if (op.kind === 'output') { shell.onData?.(Buffer.from('x'.repeat(op.bytes), 'utf8')); model.step(op) }
          else if (op.kind === 'drain') { const n = socks[op.slot]!.drain(); model.step(op, n) }
          else if (op.kind === 'attach') {
            const fresh = fakeSocket()
            fresh.raw.bufferedAmount = rng.pick(BP_WATERS)
            socks[op.slot] = fresh
            expect(registry.attach(fresh.ws, sessionId, { cols: 80, rows: 24 })).toBe(true)
            model.step({ kind: 'setBuf', slot: op.slot, value: fresh.raw.bufferedAmount })
            model.step(op)
          } else if (op.kind === 'detach') { socks[op.slot]!.deliver({ type: 'detach' }); model.step(op) }
          else if (op.kind === 'input') { socks[op.slot]!.deliver({ type: 'input', data: op.text }); model.step(op) }
          else if (op.kind === 'exit') { shell.onExit?.(7, 'bye'); model.step(op) }
          expect(shell.trace).toEqual(model.trace)
        }
        // Then shell pause/resume trace and forwarded inputs match the independent hysteresis model
        expect(shell.inputs).toEqual(model.inputs)
        expect(oracleMatches({ trace: shell.trace, inputs: shell.inputs }, { trace: model.trace, inputs: model.inputs })).toBe(true)
      } finally {
        registry.dispose()
      }
    }

    const fixedModel = createBpModel([BP_HIGH + 1])
    for (const op of [
      { kind: 'setBuf', slot: 0, value: BP_LOW },
      { kind: 'output', bytes: 2 },
    ] as BpOp[]) fixedModel.step(op)
    const exp = { trace: [...fixedModel.trace], inputs: [...fixedModel.inputs] }
    const mutant1 = { trace: exp.trace.filter(t => t !== 'resume'), inputs: exp.inputs }
    const mutant2 = { trace: exp.trace.flatMap(t => (t === 'pause' ? ['pause', 'pause'] : [t])), inputs: exp.inputs }
    // Then dropping resume or duplicating pause mutations fail the oracle
    expect(exp.trace).toEqual(['pause', 'resume'])
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
})

async function observeUtf8Registry(chunks: Buffer[], exitError?: string) {
  const shell = fakeShell()
  const first = fakeSocket()
  const { registry, sessionId } = await openTermSession(shell, first, 65536)
  try {
    for (const chunk of chunks) shell.onData?.(chunk)
    const liveBefore = first.sent.filter(f => f.type === 'output').map(f => String(f.data)).join('')
    shell.onExit?.(3, exitError)
    const liveAfter = first.sent.filter(f => f.type === 'output').map(f => String(f.data)).join('')
    const exitFrame = first.sent.slice().reverse().find(f => f.type === 'exit')
    const second = fakeSocket()
    const attached = registry.attach(second.ws, sessionId, { cols: 80, rows: 24 })
    const replay = second.sent.filter(f => f.type === 'output').map(f => String(f.data)).join('')
    return { liveBefore, liveAfter, replay, attached, exitCode: exitFrame?.code, error: exitFrame?.error }
  } finally {
    registry.dispose()
  }
}

const UNICODE_POOL = [0x41, 0x7a, 0x0a, 0x0d, 0x20, 0x00a2, 0x00e9, 0x0416, 0x4e2d, 0x6587, 0x1d11e, 0x20000]

function randomUtf8Chunks(rng: Prng, text: string, partialBytes: number): Buffer[] {
  const base = Buffer.from(text, 'utf8')
  const cp = rng.pick([0x4e2d, 0x1d11e, 0x20ac])
  const tailSource = Buffer.from(String.fromCodePoint(cp), 'utf8')
  const all = partialBytes === 0 ? base : Buffer.concat([base, tailSource.subarray(0, partialBytes)])
  const chunks: Buffer[] = []
  let pos = 0
  while (pos < all.length) {
    if (rng.bool(0.12)) chunks.push(Buffer.alloc(0))
    const step = rng.int(1, Math.min(5, all.length - pos))
    pos += step
    chunks.push(all.subarray(pos - step, pos))
  }
  return chunks
}
describe('terminal UTF-8 replay and dimension clamping properties', () => {
  // SUT: TerminalSessionRegistry onData StringDecoder pipeline, finish tail flush and attach replay
  it('operator feeding multi-byte UTF-8 split at byte boundaries sees intact live, exit-flushed and replayed text', async () => {
    // Given random Unicode scalar strings with byte-level splits and optional trailing incomplete code point
    const RUNS = 100
    const rng = createPrng(0x0ff7c4)
    const oracleMatches = (got: Record<string, unknown>, exp: Record<string, unknown>): boolean =>
      got.liveBefore === exp.liveBefore && got.liveAfter === exp.liveAfter && got.replay === exp.replay &&
      got.attached === exp.attached && got.exitCode === exp.exitCode

    // When each stream is fed through shell.onData and then exited with tail flush and reattach
    for (let run = 0; run < RUNS; run += 1) {
      const count = rng.int(0, 28)
      let text = ''
      for (let i = 0; i < count; i += 1) text += String.fromCodePoint(rng.pick(UNICODE_POOL))
      const partialBytes = rng.bool(0.45) ? rng.int(1, 2) : 0
      const chunks = randomUtf8Chunks(rng, text, partialBytes)
      const got = await observeUtf8Registry(chunks, 'fin')
      const expectedText = partialBytes === 0 ? text : text + '\ufffd'
      const exp = { liveBefore: text, liveAfter: expectedText, replay: expectedText, attached: true, exitCode: 3, error: 'fin' }

      // Then live text before exit has no replacement chars and post-exit plus replay equal reference text
      expect(got.liveBefore.includes('\ufffd')).toBe(false)
      expect(got).toEqual(exp)
      expect(oracleMatches(got, exp)).toBe(true)
    }

    const base = 'A\u4e2d' + String.fromCodePoint(0x1d11e)
    const fixed = await observeUtf8Registry(randomUtf8Chunks(createPrng(99), base, 2), 'fin')
    const exp = { liveBefore: base, liveAfter: base + '\ufffd', replay: base + '\ufffd', attached: true, exitCode: 3, error: 'fin' }
    const mutant1 = { ...exp, liveAfter: base, replay: base }
    const mutant2 = { ...exp, liveBefore: base + '\ufffd' }
    // Then losing the exit-flushed tail or emitting U+FFFD prematurely fails the oracle
    expect(oracleMatches(fixed, exp)).toBe(true)
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })

  // SUT: TerminalSessionRegistry resize/input frame handling and clampDimension bounds
  it('operator sending extreme resize dimensions and edge input strings gets clamped sizes and verbatim input', async () => {
    // Given a live terminal session and 200 samples of numeric, non-finite and non-number dimensions
    const DIMS: unknown[] = [0, -1, -5.7, 1, 1.9, 2, 2.7, 80, 120.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, '80', '   ', null, undefined, true]
    const dimArb: Arbitrary<unknown> = {
      generate(rng) { return rng.bool(0.8) ? rng.pick(DIMS) : rng.int(-20, 500) + rng.pick([0, 0.25, 0.5, -0.75]) },
      *shrink(value) { if (value !== 0) yield 0; if (value !== 2) yield 2 }
    }
    const caseArb = arb.record({
      cols: dimArb,
      rows: dimArb,
      text: arb.oneOf(
        arb.constantFrom('', '   ', '-c', '-1', '--', '0', '0x10', '2e3', '\n', '\r\n', '"q"\\', '\u4e2d\u6587'),
        arb.string('ab09 -\\\n"\'', 0, 20),
      ),
    })
    const refDim = (v: unknown, min: number, fallback: number): number =>
      typeof v !== 'number' || !Number.isFinite(v) ? fallback : Math.max(min, Math.trunc(v))
    const oracleMatches = (got: { cols: number; rows: number }, exp: { cols: number; rows: number }): boolean =>
      got.cols === exp.cols && got.rows === exp.rows && got.cols >= 2 && got.rows >= 1
    const shell = fakeShell()
    const first = fakeSocket()
    const { registry } = await openTermSession(shell, first)
    try {
      // When resize and input frames plus malformed frames are delivered through the real socket handler
      const report = forAll(caseArb, (sample) => {
        first.deliver({ type: 'resize', cols: sample.cols, rows: sample.rows })
        first.deliver({ type: 'input', data: sample.text })
        const got = shell.sizes[shell.sizes.length - 1]!
        const exp = { cols: refDim(sample.cols, 2, 80), rows: refDim(sample.rows, 1, 24) }
        // Then finite values truncate with lower clamp, invalid ones use 80x24 fallback and input passes verbatim
        expect(got).toEqual(exp)
        expect(oracleMatches(got, exp)).toBe(true)
        expect(shell.inputs[shell.inputs.length - 1]).toBe(sample.text)
        return true
      }, { seed: 0x21a551, runs: 200 })
      const beforeBad = shell.inputs.length
      first.deliver('{"type":"input",')
      first.deliver('null')
      first.deliver({ type: 'input', data: 42 })

      // Then every generated sample passed, malformed frames send nothing and negative sizes clamp to min
      expect(report.passed).toBe(200)
      expect(shell.inputs.length).toBe(beforeBad)
      first.deliver({ type: 'resize', cols: -3.5, rows: 0.5 })
      const fixedGot = shell.sizes[shell.sizes.length - 1]!
      const fixedExp = { cols: 2, rows: 1 }
      const mutant1 = { cols: -3, rows: 0 }
      const mutant2 = { cols: 80, rows: 24 }
      expect(oracleMatches(fixedGot, fixedExp)).toBe(true)
      expect(oracleMatches(mutant1, fixedExp)).toBe(false)
      expect(oracleMatches(mutant2, fixedExp)).toBe(false)
    } finally {
      registry.dispose()
    }
  })
})

function refUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const chars = Array.from(text)
  let out = ''
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const cand = chars[i]! + out
    if (Buffer.byteLength(cand, 'utf8') > maxBytes) break
    out = cand
  }
  return out
}

function refRingChunks(pieces: readonly string[], cap: number): string[] {
  let kept: string[] = []
  for (const piece of pieces) {
    if (piece === '') continue
    const bytes = Buffer.byteLength(piece, 'utf8')
    if (bytes > cap) {
      const tail = refUtf8Suffix(piece, cap)
      kept = tail === '' ? [] : [tail]
    } else {
      kept = [...kept, piece]
      let total = kept.reduce((sum, item) => sum + Buffer.byteLength(item, 'utf8'), 0)
      while (total > cap && kept.length > 1) {
        total -= Buffer.byteLength(kept[0]!, 'utf8')
        kept = kept.slice(1)
      }
    }
  }
  return kept
}

async function observeRingReplay(pieces: readonly string[], cap: number) {
  const shell = fakeShell()
  const first = fakeSocket()
  const { registry, sessionId } = await openTermSession(shell, first, cap)
  try {
    for (const piece of pieces) shell.onData?.(Buffer.from(piece, 'utf8'))
    const second = fakeSocket()
    registry.attach(second.ws, sessionId, { cols: 80, rows: 24 })
    return {
      replay: second.sent.filter(f => f.type === 'output').map(f => String(f.data)).join(''),
      live: first.sent.filter(f => f.type === 'output').map(f => String(f.data)).join(''),
    }
  } finally {
    registry.dispose()
  }
}

describe('terminal chunk ring scrollback model', () => {
  // SUT: TerminalSessionRegistry pushOutput whole-chunk eviction and maxBufferBytes byte cap
  it('operator overflowing small scrollback caps evicts whole decoded chunks and keeps exact UTF-8 tail on oversized chunk', async () => {
    // Given random complete-code-point text chunks and byte caps from 0 to 200
    const RUNS = 120
    const rng = createPrng(0x5c4011)
    const units = ['a', 'bc', '\u00e9', '\u4e2d', String.fromCodePoint(0x1d11e), 'xyz', '']
    const oracleMatches = (got: string, exp: { text: string; cap: number }): boolean =>
      got === exp.text && Buffer.byteLength(got, 'utf8') <= exp.cap

    // When each chunk list streams into the registry and a fresh socket attaches
    for (let run = 0; run < RUNS; run += 1) {
      const cap = rng.pick([0, 1, 2, 4, 7, 15, 40, 120, rng.int(1, 200)])
      const count = rng.int(0, 20)
      const pieces = Array.from({ length: count }, () => {
        let s = ''
        const w = rng.int(1, 4)
        for (let k = 0; k < w; k += 1) s += rng.pick(units)
        return s
      })
      const got = await observeRingReplay(pieces, cap)
      const expectedText = refRingChunks(pieces, cap).join('')
      const allLive = pieces.filter(p => p !== '').join('')

      // Then replay equals exact retained chunk suffix while live socket saw untrimmed output
      expect(got.replay).toBe(expectedText)
      expect(got.live).toBe(allLive)
      expect(oracleMatches(got.replay, { text: expectedText, cap })).toBe(true)
    }

    const fixedPieces = ['abcd', 'efgh']
    const fixed = await observeRingReplay(fixedPieces, 6)
    const fixedExp = { text: refRingChunks(fixedPieces, 6).join(''), cap: 6 }
    const mutant1 = 'cdefgh'
    const mutant2 = 'abcd'
    // Then byte-slicing the joined string or keeping the oldest chunk fails against whole-chunk eviction
    expect(fixedExp.text).toBe('efgh')
    expect(oracleMatches(fixed.replay, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })
})

function makeDirSftp(initialDirs: readonly string[]) {
  const dirs = new Set<string>(['/', ...initialDirs])
  const statPaths: string[] = []
  const mkdirAttempts: string[] = []
  const fake = {
    stat(path: string, cb: (error?: Error) => void) {
      statPaths.push(path)
      queueMicrotask(() => cb(dirs.has(path) ? undefined : new Error('ENOENT: ' + path)))
    },
    mkdir(path: string, cb: (error?: Error) => void) {
      mkdirAttempts.push(path)
      queueMicrotask(() => {
        const parent = posix.dirname(path)
        if (!dirs.has(parent)) { cb(new Error('ENOENT parent: ' + parent)); return }
        if (dirs.has(path)) { cb(new Error('EEXIST: ' + path)); return }
        dirs.add(path)
        cb()
      })
    },
  }
  return { sftp: fake as unknown as SFTPWrapper, dirs, statPaths, mkdirAttempts }
}

interface DirPlan { targets: string[]; initialDirs: string[] }

const DIR_SEG_POOL = ['a', 'b', 'c', 'x y', '-d', '\u4e2d\u6587', 'dir q', 'z']

function refNormDir(remote: string): string {
  const stripped = remote.replace(/\/+$/, '')
  return stripped === '' ? '/' : stripped
}

function refPrefixes(normalized: string): string[] {
  if (normalized === '/') return []
  const segs = normalized.slice(1).split('/')
  return segs.map((_, i) => '/' + segs.slice(0, i + 1).join('/'))
}

function genDirPlan(rng: Prng): DirPlan {
  const targets: string[] = []
  const count = rng.int(2, 14)
  for (let i = 0; i < count; i += 1) {
    if (rng.bool(0.08)) { targets.push(rng.pick(['/', '///'])); continue }
    const depth = rng.int(1, 6)
    const segs = Array.from({ length: depth }, () => rng.pick(DIR_SEG_POOL))
    targets.push('/' + segs.join('/') + rng.pick(['', '/', '///']))
  }
  const allPrefixes = new Set<string>()
  for (const t of targets) for (const p of refPrefixes(refNormDir(t))) allPrefixes.add(p)
  const sortedPrefixes = [...allPrefixes].sort((a, b) => a.length - b.length)
  const initialDirs: string[] = []
  const initialSet = new Set<string>()
  for (const p of sortedPrefixes) {
    const parent = posix.dirname(p)
    if (rng.bool(0.35) && (parent === '/' || initialSet.has(parent))) { initialSet.add(p); initialDirs.push(p) }
  }
  return { targets, initialDirs }
}

function parentOrderOk(attempts: readonly string[]): boolean {
  const indexByPath = new Map<string, number>()
  attempts.forEach((p, i) => { if (!indexByPath.has(p)) indexByPath.set(p, i) })
  for (let i = 0; i < attempts.length; i += 1) {
    const ancestors = refPrefixes(attempts[i]!).slice(0, -1)
    for (const anc of ancestors) {
      const ai = indexByPath.get(anc)
      if (ai !== undefined && ai >= i) return false
    }
  }
  return true
}

describe('SFTP directory prefix cache properties', () => {
  // SUT: ensureRemoteDir (normalizeRemoteDir, memoizedDir prefix cache, parent recursion, stat fast path)
  it('operator ensuring overlapping nested directories creates each missing prefix once with parents first and zero cache-hit RTTs', async () => {
    // Given random nested directory targets with Chinese/space/dash segments, trailing slashes and prefix-closed initial dirs
    const cases: DirPlan[] = []
    const planArb: Arbitrary<DirPlan> = {
      generate: genDirPlan,
      *shrink(plan) {
        if (plan.targets.length > 1) yield { ...plan, targets: plan.targets.slice(0, Math.ceil(plan.targets.length / 2)) }
      },
    }
    const report = forAll(planArb, (sample) => { cases.push(sample); return true }, { seed: 0x0e6fbc01, runs: 150 })
    const oracleMatches = (got: Record<string, unknown>, exp: Record<string, unknown>): boolean =>
      Object.keys(exp).every(k => got[k] === exp[k])
    const exp = { allExist: true, attemptsExact: true, parentOrderOk: true, cacheComplete: true, rootNotCached: true, secondPassDelta: 0 }

    // When each target list runs sequentially through ensureRemoteDir sharing one cache then repeats concurrently
    for (const sample of cases) {
      const state = makeDirSftp(sample.initialDirs)
      const cache = new Map<string, Promise<void>>()
      for (const target of sample.targets) await ensureRemoteDir(state.sftp, target, cache)
      const requiredSet = new Set<string>()
      for (const t of sample.targets) for (const p of refPrefixes(refNormDir(t))) requiredSet.add(p)
      const required = [...requiredSet].sort()
      const initialSet = new Set(sample.initialDirs)
      const expectedCreated = required.filter(p => !initialSet.has(p))
      const attemptsSorted = [...state.mkdirAttempts].sort()
      const attemptsExact = attemptsSorted.length === expectedCreated.length && attemptsSorted.every((p, i) => p === expectedCreated[i])
      const allExist = required.every(p => state.dirs.has(p))
      let allCached = true
      for (const p of required) if (!cache.has(p)) allCached = false
      await Promise.all([...cache.values()])
      const statBefore = state.statPaths.length
      const mkdirBefore = state.mkdirAttempts.length
      const secondPass = sample.targets.slice().reverse().map(t => (t.endsWith('/') ? refNormDir(t) : t + '/'))
      await Promise.all(secondPass.map(t => ensureRemoteDir(state.sftp, t, cache)))
      const got = {
        allExist,
        attemptsExact,
        parentOrderOk: parentOrderOk(state.mkdirAttempts),
        cacheComplete: allCached,
        rootNotCached: !cache.has('/'),
        secondPassDelta: (state.statPaths.length - statBefore) + (state.mkdirAttempts.length - mkdirBefore)
      }
      // Then every missing prefix was mkdir'd once in parent-first order and cached replays cost zero stat/mkdir
      expect(got).toEqual(exp)
      expect(oracleMatches(got, exp)).toBe(true)
    }

    expect(report.passed).toBe(150)
    expect(cases).toHaveLength(150)
    const mutant1 = { ...exp, attemptsExact: false }
    const mutant2 = { ...exp, secondPassDelta: 1 }
    // Then duplicate mkdir on shared prefixes or cache misses on repeat fail the oracle
    expect(oracleMatches(mutant1, exp)).toBe(false)
    expect(oracleMatches(mutant2, exp)).toBe(false)
  })
})
describe('SFTP local walk and remote listing properties', () => {
  // SUT: walkLocalDir (relative POSIX path derivation, lstat symlink skip, empty dir exclusion)
  it('operator walking nested local trees with symlinks gets only regular file POSIX relative paths matching contents', () => {
    // Given random nested regular files with Unicode/space/dash names plus empty dirs and symlink loops
    const RUNS = 60
    const rng = createPrng(0x0a1c60)
    const root = makeTempDir()
    const segPool = ['a', 'b c', '\u4e2d\u6587', '-x', '.hidden', 'd1']
    const oracleMatches = (got: string[], exp: string[]): boolean => {
      if (got.length !== exp.length) return false
      const expSet = new Set(exp)
      return got.every(p => expSet.has(p) && !p.startsWith('/') && !p.includes('\\') && !p.split('/').includes('..'))
    }

    // When walkLocalDir scans each generated tree
    for (let run = 0; run < RUNS; run += 1) {
      const dir = join(root, 'case-' + run)
      mkdirSync(dir, { recursive: true })
      const count = rng.int(0, 24)
      const expectedPaths: string[] = []
      const contents = new Map<string, string>()
      for (let i = 0; i < count; i += 1) {
        const depth = rng.int(1, 4)
        const segs = Array.from({ length: depth - 1 }, () => rng.pick(segPool))
        segs.push(rng.pick(segPool) + '-' + i + '.txt')
        const rel = segs.join('/')
        const full = join(dir, ...segs)
        const body = 'data-' + run + '-' + i + '-' + rng.int(0, 999)
        mkdirSync(dirname(full), { recursive: true })
        writeFileSync(full, body, 'utf8')
        expectedPaths.push(rel)
        contents.set(rel, body)
      }
      const expectedSorted = expectedPaths.slice().sort()
      const got = walkLocalDir(dir)
      const gotSorted = got.slice().sort()

      // Then only the regular files appear once as relative slash paths and their bytes are readable
      expect(gotSorted).toEqual(expectedSorted)
      expect(got).toHaveLength(expectedSorted.length)
      for (const p of got) {
        expect(existsSync(join(dir, p))).toBe(true)
        expect(readFileSync(join(dir, p), 'utf8')).toBe(contents.get(p))
      }
      expect(oracleMatches(got, expectedSorted)).toBe(true)
    }

    const linkRoot = join(root, 'links')
    mkdirSync(join(linkRoot, 'sub'), { recursive: true })
    writeFileSync(join(linkRoot, 'sub', 'real.txt'), 'real', 'utf8')
    const linkSyms = process.platform !== 'win32'
    if (linkSyms) {
      symlinkSync(join(linkRoot, 'sub', 'real.txt'), join(linkRoot, 'alias.txt'))
      symlinkSync(linkRoot, join(linkRoot, 'sub', 'loop'))
      symlinkSync(join(linkRoot, 'missing-target'), join(linkRoot, 'broken'))
    }
    mkdirSync(join(linkRoot, 'empty-dir'))
    const symGot = walkLocalDir(linkRoot).sort()
    const fixedExp = ['sub/real.txt']

    const mutant1 = ['sub/real.txt', 'alias.txt']
    const mutant2 = ['sub\\real.txt']
    // Then symlinked files, directory loops and broken symlinks never appear or cycle the walk
    expect(symGot).toEqual(fixedExp)
    expect(oracleMatches(symGot, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })

  // SUT: ls (readdir mapping to RemoteDirEntry, error propagation, withSftp channel end)
  it('operator listing arbitrary entry mixes gets exact types, mtimeMs, sizes and one channel release without retry', async () => {
    // Given random readdir lists mixing dir, file and other entries plus injected readdir failures
    const RUNS = 100
    const rng = createPrng(0x15f71e)
    const oracleMatches = (got: unknown, exp: Array<Record<string, unknown>>): boolean => {
      if (!Array.isArray(got) || got.length !== exp.length) return false
      return exp.every((e, i) => {
        const g = got[i] as Record<string, unknown>
        return g.name === e.name && g.type === e.type && g.size === e.size && g.mtimeMs === e.mtimeMs && g.mode === e.mode
      })
    }

    // When ls runs against an in-memory pooled SFTP channel
    for (let run = 0; run < RUNS; run += 1) {
      const remotePath = rng.pick(['/', '/tmp', '/a b/\u4e2d', '/-dash', '/dir name/sub'])
      const count = rng.int(0, 18)
      const fail = rng.bool(0.2)
      const rawItems = Array.from({ length: count }, (_, i) => {
        const kind = rng.pick(['dir', 'file', 'other'] as const)
        const mtime = rng.pick([0, 1, -7, 1700000000, rng.int(0, 2_000_000_000)])
        const size = rng.pick([0, 1, 4096, rng.int(0, 1_000_000), 2 ** 40])
        return {
          filename: rng.pick(['', 'a', '   ', '-x', '\u4e2d.txt', '"q"', 'n' + i]),
          kind,
          size,
          mtime,
          mode: rng.pick([0, 0o644, 0o755, 0o7777]),
        }
      })
      const expected = rawItems.map(d => ({ name: d.filename, type: d.kind, size: d.size, mtimeMs: d.mtime * 1000, mode: d.mode }))
      const list = rawItems.map(d => ({
        filename: d.filename,
        attrs: { isDirectory: () => d.kind === 'dir', isFile: () => d.kind === 'file', size: d.size, mtime: d.mtime, mode: d.mode },
      }))
      let endCalls = 0
      const readdirPaths: string[] = []
      const boom = new Error('readdir denied ' + run)
      const sftp = {
        once: () => sftp,
        end: () => { endCalls += 1 },
        readdir: (path: string, cb: (err?: Error, items?: unknown[]) => void) => {
          readdirPaths.push(path)
          if (fail) cb(boom)
          else cb(undefined, list)
        },
      }
      const { engine, record } = makePoolEngine({ sftp: (cb: (e?: Error, s?: unknown) => void) => cb(undefined, sftp) })

      // Then success returns exact ordered entries and failure rethrows the original error with zero retries
      if (fail) {
        const caught = await ls(engine, 'h', remotePath).then(() => undefined, (e: unknown) => e)
        expect(caught).toBe(boom)
      } else {
        const got = await ls(engine, 'h', remotePath)
        expect(got).toEqual(expected)
        expect(oracleMatches(got, expected)).toBe(true)
      }
      expect(readdirPaths).toEqual([remotePath])
      expect(endCalls).toBe(1)
      expect(record.inFlight).toBe(0)
    }

    const fixedExp = [{ name: 's', type: 'other', size: 3, mtimeMs: 5000, mode: 0o644 }]
    const good = [{ name: 's', type: 'other', size: 3, mtimeMs: 5000, mode: 0o644 }]
    const mutant1 = [{ ...good[0]!, type: 'file' }]
    const mutant2 = [{ ...good[0]!, mtimeMs: 5 }]
    // Then mapping other to file or forgetting seconds-to-ms mtime scaling fails the oracle
    expect(oracleMatches(good, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })
})

interface StepSpec { dt: number; t: number }

function refTransferFrames(
  kind: 'put' | 'get',
  file: string,
  srcSize: number,
  steps: readonly StepSpec[],
  startMs: number,
  localFinalSize: number,
  failError?: Error,
): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = []
  if (kind === 'put') frames.push({ phase: 'transferring', file, transferred: 0, total: srcSize, percent: 0 })
  const retained: Array<{ atMs: number; t: number; total: number }> = []
  let nowMs = startMs
  let lastStepEmitMs = 0
  for (const s of steps) {
    nowMs += s.dt
    if (nowMs - lastStepEmitMs < 100 && s.t < srcSize) continue
    lastStepEmitMs = nowMs
    retained.push({ atMs: nowMs, t: s.t, total: srcSize })
  }
  retained.forEach((r, i) => {
    const prevMs = i === 0 ? startMs : retained[i - 1]!.atMs
    const prevT = i === 0 ? 0 : retained[i - 1]!.t
    const windowSec = (r.atMs - prevMs) / 1000
    frames.push({
      phase: 'transferring',
      file,
      transferred: r.t,
      total: r.total,
      percent: r.total > 0 ? Math.round((r.t / r.total) * 1000) / 10 : 0,
      speedBps: windowSec > 0 ? Math.round((r.t - prevT) / windowSec) : undefined,
    })
  })
  if (failError !== undefined) {
    frames.push({ phase: 'error', file, transferred: 0, total: 0, percent: 0, error: String(failError) })
  } else {
    frames.push({ phase: 'done', file, transferred: localFinalSize, total: localFinalSize, percent: 100 })
  }
  return frames
}

async function runFakeTransfer(root: string, tag: string, kind: 'put' | 'get', srcSize: number, steps: StepSpec[], localFinalSize: number, failError?: Error) {
  const src = join(root, 'src-' + tag + '.bin')
  const dst = join(root, 'dst-' + tag + '.bin')
  writeFileSync(src, Buffer.alloc(srcSize, 120))
  const startMs = Date.now()
  const frames: Array<Record<string, unknown>> = []
  const dsts: string[] = []
  const concs: number[] = []
  const exec = (isPut: boolean) => (opts: { concurrency: number; step: (t: number, c: number, total: number) => void }, cb: (err?: Error) => void) => {
    for (const s of steps) {
      vi.advanceTimersByTime(s.dt)
      opts.step(s.t, 1, srcSize)
    }
    vi.advanceTimersByTime(10)
    if (failError !== undefined) { cb(failError); return }
    if (!isPut) writeFileSync(dst, Buffer.alloc(localFinalSize, 65))
    cb()
  }
  const sftp = {
    fastPut: (_s: string, d: string, opts: { concurrency: number; step: (t: number, c: number, total: number) => void }, cb: (err?: Error) => void) => { dsts.push(d); concs.push(opts.concurrency); exec(true)(opts, cb) },
    fastGet: (_s: string, d: string, opts: { concurrency: number; step: (t: number, c: number, total: number) => void }, cb: (err?: Error) => void) => { dsts.push(d); concs.push(opts.concurrency); exec(false)(opts, cb) },
  } as unknown as SFTPWrapper
  const settled = await fastTransfer(sftp, kind, src, dst, 4, f => frames.push(f as unknown as Record<string, unknown>)).then(() => 'ok', (e: unknown) => e)
  return { frames, settled, dsts, concs, file: kind === 'put' ? dst : src, srcSize, startMs }
}


describe('SFTP transfer progress and size guard properties', () => {
  // SUT: fastTransfer (window speedBps, 100ms throttle, percent rounding, done/error frames)
  it('operator stepping transfers at varied windows and byte sizes emits exact throttled speeds, percent and terminal frames', async () => {
    // Given fake clock, random put/get file sizes, step windows around 100ms and injected failures
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const RUNS = 60
    const rng = createPrng(0xfa57c0de)
    const root = makeTempDir()
    const oracleMatches = (got: Array<Record<string, unknown>>, exp: Array<Record<string, unknown>>): boolean =>
      got.length === exp.length && JSON.stringify(got) === JSON.stringify(exp)

    // When fastTransfer runs against fake fastPut/fastGet drivers
    for (let run = 0; run < RUNS; run += 1) {
      const kind = rng.pick(['put', 'get'] as const)
      const srcSize = rng.pick([0, 1, 7, 1000, 2000, rng.int(0, 5000)])
      const localFinalSize = kind === 'get' && rng.bool(0.3) ? srcSize + 17 : srcSize
      const stepCount = rng.int(0, 12)
      const steps: StepSpec[] = []
      let curT = 0
      for (let i = 0; i < stepCount; i += 1) {
        curT = Math.min(srcSize, curT + rng.pick([0, 1, Math.ceil(srcSize / 4)]))
        steps.push({ dt: rng.pick([0, 1, 50, 99, 100, 101, 200, 500]), t: curT })
      }
      const failError = rng.bool(0.2) ? new Error('io fail ' + run) : undefined
      const got = await runFakeTransfer(root, 'r' + run, kind, srcSize, steps, localFinalSize, failError)
      const expected = refTransferFrames(kind, got.file, srcSize, steps, got.startMs, localFinalSize, failError)

      // Then frames, terminal resolution and ssh2 path/concurrency arguments match the reference model
      expect(got.frames).toEqual(expected)
      expect(got.settled === 'ok').toBe(failError === undefined)
      if (failError !== undefined) expect(got.settled).toBe(failError)
      expect(got.concs).toEqual([4])
      expect(got.dsts).toHaveLength(1)
      expect(oracleMatches(got.frames, expected)).toBe(true)
    }

    const fixed = await runFakeTransfer(root, 'fixed', 'put', 2000, [{ dt: 500, t: 1000 }, { dt: 500, t: 2000 }], 2000)
    const fixedExp = refTransferFrames('put', fixed.file, 2000, [{ dt: 500, t: 1000 }, { dt: 500, t: 2000 }], fixed.startMs, 2000)
    const mutant1 = fixedExp.map((f, i) => (i === 2 ? { ...f, speedBps: 1000 } : f))
    const mutant2 = fixedExp.filter(f => f.phase !== 'transferring')
    // Then cumulative-decay speedBps or missing transferring frames fail the oracle
    expect(fixedExp[2]!.speedBps).toBe(2000)
    expect(oracleMatches(fixed.frames, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })

  // SUT: download (directory refusal, pre-transfer maxBytes and post-transfer maxBytes guards)
  it('operator downloading directories or over-limit files gets exact refusals, error codes and local side effects', async () => {
    // Given remote stats at, below and above maxBytes plus post-stat growth and directory entries
    const SQ = String.fromCharCode(39)
    const oracleMatches = (got: Record<string, unknown>, exp: Record<string, unknown>): boolean =>
      Object.keys(exp).every(k => Object.is(got[k], exp[k]))
    const refOutcome = (remotePath: string, mode: 'dir' | 'ok' | 'grow', statSize: number, writeSize: number, maxBytes?: number) => {
      const tail = { endCalls: 1, inFlight: 0 }
      if (mode === 'dir') {
        return { ...tail, ok: false, bytes: undefined, code: undefined, getCount: 0, localExists: false, parentExists: false,
          message: SQ + remotePath + SQ + ' is a directory \u2014 directory download is not supported yet (download individual files)' }
      }
      if (maxBytes !== undefined && statSize > maxBytes) {
        return { ...tail, ok: false, bytes: undefined, code: 'ERR_DOWNLOAD_TOO_LARGE', getCount: 0, localExists: false, parentExists: false,
          message: 'remote file exceeds maximum download size (' + statSize + ' > ' + maxBytes + ' bytes)' }
      }
      if (maxBytes !== undefined && writeSize > maxBytes) {
        return { ...tail, ok: false, bytes: undefined, code: 'ERR_DOWNLOAD_TOO_LARGE', getCount: 1, localExists: true, parentExists: true,
          message: 'downloaded file exceeds maximum download size (' + writeSize + ' > ' + maxBytes + ' bytes)' }
      }
      return { ...tail, ok: true, bytes: writeSize, code: undefined, message: undefined, getCount: 1, localExists: true, parentExists: true }
    }
    const runCase = async (tag: string, mode: 'dir' | 'ok' | 'grow', statSize: number, writeSize: number, maxBytes?: number) => {
      const remotePath = '/remote/' + tag + '.bin'
      const localPath = join(root, 'out-' + tag, 'out.bin')
      let getCount = 0
      let endCalls = 0
      const sftp = {
        once: () => sftp,
        end: () => { endCalls += 1 },
        stat: (_p: string, cb: (e?: Error, st?: unknown) => void) => cb(undefined, { isDirectory: () => mode === 'dir', size: statSize }),
        fastGet: (_s: string, dst: string, _opts: unknown, cb: (e?: Error) => void) => {
          getCount += 1
          writeFileSync(dst, Buffer.alloc(writeSize, 77))
          cb()
        },
      }
      const { engine, record } = makePoolEngine({ sftp: (cb: (e?: Error, s?: unknown) => void) => cb(undefined, sftp) })
      const caught = await download(engine, 'h', remotePath, localPath, undefined, maxBytes).then(
        v => ({ ok: true as const, v, e: undefined as unknown }),
        (e: unknown) => ({ ok: false as const, v: undefined as unknown, e }),
      )
      const err = caught.e as NodeJS.ErrnoException | undefined
      return {
        ok: caught.ok,
        bytes: caught.ok ? (caught.v as { bytes: number }).bytes : undefined,
        code: caught.ok ? undefined : err?.code,
        message: caught.ok ? undefined : err?.message,
        getCount,
        endCalls,
        localExists: existsSync(localPath),
        parentExists: existsSync(dirname(localPath)),
        inFlight: record.inFlight,
      }
    }
    const RUNS = 60
    const rng = createPrng(0xd0410ad)
    const root = makeTempDir()

    // When download runs against in-memory SFTP files of controlled sizes
    for (let run = 0; run < RUNS; run += 1) {
      const maxBytes = rng.pick([0, 1, 10, 100, 1000])
      const mode = rng.pick(['ok', 'ok', 'dir', 'grow'] as const)
      const statSize = mode === 'grow' ? rng.int(0, maxBytes) : rng.pick([0, maxBytes, maxBytes + 1, Math.max(0, maxBytes - 1)])
      const writeSize = mode === 'grow' ? maxBytes + rng.int(1, 50) : statSize
      const mb = rng.bool(0.85) ? maxBytes : undefined
      const got = await runCase('r' + run, mb === undefined && mode === 'grow' ? 'ok' : mode, statSize, mb === undefined ? statSize : writeSize, mb)
      const exp = refOutcome('/remote/r' + run + '.bin', mb === undefined && mode === 'grow' ? 'ok' : mode, statSize, mb === undefined ? statSize : writeSize, mb)

      // Then guard decision, error code/message, fastGet invocation and local file effects match reference
      expect(got).toStrictEqual(exp)
      expect(oracleMatches(got, exp)).toBe(true)
    }

    const fixed = await runCase('fixed-dl', 'ok', 101, 101, 100)
    const fixedExp = refOutcome('/remote/fixed-dl.bin', 'ok', 101, 101, 100)
    const mutant1 = { ...fixedExp, getCount: 1 }
    const mutant2 = { ...fixedExp, code: undefined }
    // Then downloading despite exceeding maxBytes or dropping ERR_DOWNLOAD_TOO_LARGE fails the oracle
    expect(oracleMatches(fixed, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })
})

class FakeExecChannel extends EventEmitter {
  readonly stderr = new EventEmitter()
  readonly controls: string[] = []
  endPayloads: Array<Buffer | string> = []
  writes: Array<string | Buffer> = []
  writeReturn = true
  signal(name: string): void { this.controls.push('signal:' + name) }
  end(payload?: Buffer | string): void {
    if (payload !== undefined) this.endPayloads.push(payload)
    this.controls.push('end')
  }
  close(): void { this.controls.push('close') }
  destroy(): void { this.controls.push('destroy') }
  write(data: string | Buffer): boolean { this.writes.push(data); return this.writeReturn }
}

interface StreamCaseSpec {
  command: string
  stdin: string | Buffer | undefined
  outChunks: Buffer[]
  errChunks: Buffer[]
  maxStdoutBytes: number
  maxStderrBytes: number
  collectStdout: boolean
  exitCode: number | null
}

function refStreamResult(s: StreamCaseSpec) {
  const fullOut = Buffer.concat(s.outChunks)
  const fullErr = Buffer.concat(s.errChunks)
  const expectedOut = s.collectStdout ? fullOut.subarray(0, Math.min(s.maxStdoutBytes, fullOut.length)) : Buffer.alloc(0)
  const expectedErrBytes = Buffer.concat(s.errChunks.map(c => Buffer.from(c))).subarray(0, Math.min(s.maxStderrBytes, fullErr.length))
  const truncated = (s.collectStdout && fullOut.length > s.maxStdoutBytes) || fullErr.length > s.maxStderrBytes
  return {
    success: s.exitCode === 0,
    exitCode: s.exitCode,
    timedOut: false,
    cancelled: false,
    stdout: expectedOut,
    stderr: expectedErrBytes.toString('utf8'),
    truncated,
  }
}

function genByteChunks(rng: Prng, maxCount: number): Buffer[] {
  const n = rng.int(0, maxCount)
  return Array.from({ length: n }, () => {
    const len = rng.int(0, 24)
    return Buffer.from(Array.from({ length: len }, () => rng.int(0, 255)))
  })
}

describe('execStream command and stream cap properties', () => {
  // SUT: execStreamCommand (client.exec command passthrough, stdin write, capped buffers, result fields)
  it('operator streaming random byte chunks, stdin and commands gets exact capped results and untruncated live frames', async () => {
    // Given arbitrary shell-quoted commands, string/Buffer stdin, random binary chunks and byte caps
    const runCase = async (s: StreamCaseSpec) => {
      const channel = new FakeExecChannel()
      const commandsSeen: string[] = []
      const client = {
        exec: (cmd: string, cb: (e: undefined, st: FakeExecChannel) => void) => { commandsSeen.push(cmd); cb(undefined, channel) },
      }
      const { engine, record } = makePoolEngine(client)
      const liveOut: Buffer[] = []
      const liveErr: Buffer[] = []
      const pending = execStreamCommand(engine, 'h', s.command, {
        timeoutMs: 0,
        idleTimeoutMs: 0,
        maxStdoutBytes: s.maxStdoutBytes,
        maxStderrBytes: s.maxStderrBytes,
        collectStdout: s.collectStdout,
        ...(s.stdin !== undefined ? { stdin: s.stdin } : {}),
        onStdout: c => { liveOut.push(Buffer.from(c)) },
        onStderr: c => { liveErr.push(Buffer.from(c)) },
      })
      for (const c of s.outChunks) channel.emit('data', c)
      for (const c of s.errChunks) channel.stderr.emit('data', c)
      channel.emit('close', s.exitCode)
      const r = await pending
      return {
        core: {
          success: r.success, exitCode: r.exitCode, timedOut: r.timedOut, cancelled: r.cancelled,
          stdout: r.stdout, stderr: r.stderr, truncated: r.truncated,
        },
        liveOut,
        liveErr,
        commandsSeen,
        endPayloads: channel.endPayloads,
        controls: channel.controls,
        inFlight: record.inFlight,
      }
    }
    type StreamCmp = Omit<ReturnType<typeof refStreamResult>, 'stdout'> & { stdout: Uint8Array }
    const oracleMatches = (got: StreamCmp, exp: StreamCmp): boolean =>
      got.success === exp.success && got.exitCode === exp.exitCode && got.timedOut === exp.timedOut &&
      got.cancelled === exp.cancelled && got.truncated === exp.truncated && got.stderr === exp.stderr &&
      Buffer.from(got.stdout).equals(Buffer.from(exp.stdout))
    const rng = createPrng(0x57ea10)
    const RUNS = 120
    const cmdPool = ['', '   ', '-c', '-1', '0x10', '2e3', 'echo "a" \'b\' \\ $(x) \x60y\x60', '\n', '\r\n', '\u4e2d\u6587', String.fromCodePoint(0x1d11e), 'q'.repeat(400)]

    // When each stream is driven synchronously on an in-memory fake channel and awaited
    for (let run = 0; run < RUNS; run += 1) {
      const outChunks = genByteChunks(rng, 7)
      const errChunks = genByteChunks(rng, 5)
      const outLen = Buffer.concat(outChunks).length
      const errLen = Buffer.concat(errChunks).length
      const stdinMode = rng.int(0, 2)
      const stdin = stdinMode === 0 ? undefined : stdinMode === 1 ? rng.pick(cmdPool) + '\n\u4e2d' : Buffer.from([0, 1, 255, 254, 10])
      const spec: StreamCaseSpec = {
        command: rng.pick(cmdPool),
        stdin,
        outChunks,
        errChunks,
        maxStdoutBytes: rng.pick([0, 1, outLen, outLen + 1, rng.int(0, 60)]),
        maxStderrBytes: rng.pick([0, 2, errLen, errLen + 3, rng.int(0, 40)]),
        collectStdout: rng.bool(0.8),
        exitCode: rng.pick([0, 0, 1, 7, 255, null]),
      }
      const got = await runCase(spec)
      const expectedEnd = spec.stdin === undefined ? [] : [typeof spec.stdin === 'string' ? Buffer.from(spec.stdin, 'utf8') : spec.stdin]

      // Then result buffer caps, live callbacks, command verbatim, stdin bytes and pool slot match reference
      expect(got.core).toStrictEqual(refStreamResult(spec))
      expect(oracleMatches(got.core, refStreamResult(spec))).toBe(true)
      expect(got.liveOut).toEqual(outChunks)
      expect(got.liveErr).toEqual(errChunks)
      expect(got.commandsSeen).toEqual([spec.command])
      expect(got.endPayloads).toEqual(expectedEnd)
      expect(got.controls).toEqual(stdin === undefined ? [] : ['end'])
      expect(got.inFlight).toBe(0)
    }

    const fixedSpec: StreamCaseSpec = {
      command: 'echo "x"', stdin: 'in', outChunks: [Buffer.from('abcdef')], errChunks: [Buffer.from('err')],
      maxStdoutBytes: 4, maxStderrBytes: 10, collectStdout: true, exitCode: 1,
    }
    const fixedGot = (await runCase(fixedSpec)).core
    const fixedExp = refStreamResult(fixedSpec)
    const mutant1 = { ...fixedExp, success: true }
    const mutant2 = { ...fixedExp, stdout: Buffer.from('abcdef') }
    // Then success=true on nonzero exit or ignoring maxStdoutBytes fails the oracle
    expect(oracleMatches(fixedGot, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })
})

function refTimedOutcome(cfg: TimedCfg, events: readonly TimedEvent[]) {
  let timedOut = false
  let aborted = false
  let exitCode: number | null = null
  let error: string | undefined
  let settled = false
  let outBytes = 0
  let errBytes = 0
  const outParts: Buffer[] = []
  const errParts: Buffer[] = []
  let now = 0
  let idleAt = cfg.idleTimeoutMs > 0 ? cfg.idleTimeoutMs : Number.POSITIVE_INFINITY
  const wallAt = cfg.timeoutMs > 0 ? cfg.timeoutMs : Number.POSITIVE_INFINITY
  const trigger = (reason: string) => { if (!settled) { settled = true; timedOut = true; error = reason } }
  for (const ev of events) {
    if (settled) break
    const target = now + ev.dt
    const deadline = Math.min(wallAt, idleAt)
    if (deadline <= target) {
      now = deadline
      trigger(wallAt <= idleAt ? 'remote command timed out after ' + cfg.timeoutMs + 'ms' : 'remote stream idle timeout after ' + cfg.idleTimeoutMs + 'ms')
      break
    }
    now = target
    if (ev.kind === 'stdout') {
      outBytes += ev.data.length
      if (cfg.collectStdout) outParts.push(ev.data)
      if (cfg.idleTimeoutMs > 0) idleAt = now + cfg.idleTimeoutMs
    } else if (ev.kind === 'stderr') {
      errBytes += ev.data.length
      errParts.push(ev.data)
      if (cfg.idleTimeoutMs > 0) idleAt = now + cfg.idleTimeoutMs
    } else if (ev.kind === 'close') { settled = true; exitCode = ev.code } else if (ev.kind === 'abort') { settled = true; aborted = true; error = 'command cancelled by the caller' }
  }
  if (!settled) {
    const deadline = Math.min(wallAt, idleAt)
    if (Number.isFinite(deadline)) trigger(wallAt <= idleAt ? 'remote command timed out after ' + cfg.timeoutMs + 'ms' : 'remote stream idle timeout after ' + cfg.idleTimeoutMs + 'ms')
    else { settled = true; exitCode = 0 }
  }
  return {
    success: !timedOut && !aborted && exitCode === 0 && error === undefined,
    exitCode: timedOut || aborted ? null : exitCode,
    timedOut,
    cancelled: aborted,
    stdout: cfg.collectStdout ? Buffer.concat(outParts).subarray(0, Math.min(cfg.maxOut, outBytes)) : Buffer.alloc(0),
    stderr: Buffer.concat(errParts).subarray(0, Math.min(cfg.maxErr, errBytes)).toString('utf8'),
    truncated: (cfg.collectStdout && outBytes > cfg.maxOut) || errBytes > cfg.maxErr,
    error,
  }
}

type TimedEvent =
  | { kind: 'stdout'; dt: number; data: Buffer }
  | { kind: 'stderr'; dt: number; data: Buffer }
  | { kind: 'close'; dt: number; code: number | null }
  | { kind: 'abort'; dt: number }

interface TimedCfg { timeoutMs: number; idleTimeoutMs: number; maxOut: number; maxErr: number; collectStdout: boolean }

async function runTimedCase(cfg: TimedCfg, events: readonly TimedEvent[]) {
  const channel = new FakeExecChannel()
  const client = { exec: (_cmd: string, cb: (e: undefined, st: FakeExecChannel) => void) => cb(undefined, channel) }
  const { engine, record } = makePoolEngine(client)
  const controller = new AbortController()
  const pending = execStreamCommand(engine, 'h', 'timed-cmd', {
    timeoutMs: cfg.timeoutMs,
    idleTimeoutMs: cfg.idleTimeoutMs,
    maxStdoutBytes: cfg.maxOut,
    maxStderrBytes: cfg.maxErr,
    collectStdout: cfg.collectStdout,
    signal: controller.signal,
  })
  let closedOrAborted = false
  for (const ev of events) {
    vi.advanceTimersByTime(ev.dt)
    if (ev.kind === 'stdout') channel.emit('data', ev.data)
    else if (ev.kind === 'stderr') channel.stderr.emit('data', ev.data)
    else if (ev.kind === 'close') { channel.emit('close', ev.code); closedOrAborted = true }
    else if (ev.kind === 'abort') { controller.abort(); closedOrAborted = true }
    if (closedOrAborted) break
  }
  vi.advanceTimersByTime(cfg.timeoutMs + cfg.idleTimeoutMs + 2000)
  if (!closedOrAborted && cfg.timeoutMs <= 0 && cfg.idleTimeoutMs <= 0) channel.emit('close', 0)
  channel.emit('data', Buffer.from('LATE'))
  channel.emit('close', 99)
  controller.abort()
  const r = await pending
  return {
    got: {
      success: r.success, exitCode: r.exitCode, timedOut: r.timedOut, cancelled: r.cancelled,
      stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, error: r.error,
    },
    killed: channel.controls.includes('signal:TERM'),
    inFlight: record.inFlight,
  }
}

describe('execStream timeout and abort properties', () => {
  // SUT: execStreamCommand wall timeout, idle timeout reset, abort cancellation and settle idempotence
  it('operator racing output, stderr, close and abort against wall and idle timers matches reference clock model', async () => {
    // Given fake timers and random wall/idle limits with byte-capped streams
    vi.useFakeTimers()
    const RUNS = 100
    const rng = createPrng(0x71e0a7)
    type TimedCmp = Omit<ReturnType<typeof refTimedOutcome>, 'stdout'> & { stdout: Uint8Array }
    const oracleMatches = (got: TimedCmp, exp: TimedCmp): boolean =>
      got.success === exp.success && got.exitCode === exp.exitCode && got.timedOut === exp.timedOut &&
      got.cancelled === exp.cancelled && got.truncated === exp.truncated && got.stderr === exp.stderr &&
      got.error === exp.error && Buffer.from(got.stdout).equals(Buffer.from(exp.stdout))

    // When events advance fake timers and settle against real execStreamCommand
    for (let run = 0; run < RUNS; run += 1) {
      const cfg: TimedCfg = {
        timeoutMs: rng.pick([0, 150, 300]),
        idleTimeoutMs: rng.pick([0, 60, 120]),
        maxOut: rng.pick([0, 5, 20, 100]),
        maxErr: rng.pick([0, 4, 30]),
        collectStdout: rng.bool(0.8),
      }
      const events: TimedEvent[] = []
      const count = rng.int(1, 10)
      for (let i = 0; i < count; i += 1) {
        const dt = rng.pick([0, 1, 59, 60, 61, 120, 149])
        const r = rng.int(0, 19)
        const text = rng.pick(['abc', '123456789012', 'abcdefgh', '\u4e2d', ''])
        if (r < 9) events.push({ kind: 'stdout', dt, data: Buffer.from(text, 'utf8') })
        else if (r < 14) events.push({ kind: 'stderr', dt, data: Buffer.from(text, 'utf8') })
        else if (r < 17) events.push({ kind: 'close', dt, code: rng.pick([0, 0, 1, 7]) })
        else events.push({ kind: 'abort', dt })
      }
      const runOut = await runTimedCase(cfg, events)
      const exp = refTimedOutcome(cfg, events)

      // Then settled result matches model and ignores late LATE/close(99)/abort frames without leaking slot
      expect(runOut.got).toStrictEqual(exp)
      expect(oracleMatches(runOut.got, exp)).toBe(true)
      expect(runOut.killed).toBe(exp.timedOut || exp.cancelled)
      expect(runOut.inFlight).toBe(0)
    }

    const fixedCfg: TimedCfg = { timeoutMs: 200, idleTimeoutMs: 0, maxOut: 24, maxErr: 16, collectStdout: true }
    const fixedEvents: TimedEvent[] = [{ kind: 'stdout', dt: 50, data: Buffer.from('abc') }]
    const fixedRun = await runTimedCase(fixedCfg, fixedEvents)
    const fixedExp = refTimedOutcome(fixedCfg, fixedEvents)
    const mutant1 = { ...fixedExp, timedOut: false, error: undefined }
    const mutant2 = { ...fixedExp, exitCode: 0, success: true }
    // Then reporting a timed-out run as completed or successful fails the oracle
    expect(fixedExp.error).toBe('remote command timed out after 200ms')
    expect(oracleMatches(fixedRun.got, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })
})

type ChanOp =
  | { kind: 'write'; data: string; ret: boolean }
  | { kind: 'end' }
  | { kind: 'channelClose' }
  | { kind: 'data'; text: string }
  | { kind: 'stderr'; text: string }
  | { kind: 'offData' }
  | { kind: 'streamClose'; code: number | null }
  | { kind: 'streamError'; errMsg: string }
  | { kind: 'abort' }

function genChanOps(rng: Prng): ChanOp[] {
  const ops: ChanOp[] = [
    { kind: 'write', data: rng.pick(['x', '\u4e2d', '"q"', 'a\nb']), ret: rng.bool() },
    { kind: 'end' },
    { kind: 'channelClose' },
  ]
  const extra = rng.int(4, 14)
  for (let i = 0; i < extra; i += 1) {
    const r = rng.int(0, 9)
    if (r <= 1) ops.push({ kind: 'write', data: 'w' + i, ret: rng.bool() })
    else if (r === 2) ops.push({ kind: 'data', text: 'd' + i })
    else if (r === 3) ops.push({ kind: 'stderr', text: 'e' + i })
    else if (r === 4) ops.push({ kind: 'channelClose' })
    else if (r === 5) ops.push({ kind: 'offData' })
    else if (r === 6) ops.push({ kind: 'streamClose', code: rng.pick([0, 3, null]) })
    else if (r === 7) ops.push({ kind: 'streamError', errMsg: 'err-' + i })
    else if (r === 8) ops.push({ kind: 'abort' })
    else ops.push({ kind: 'end' })
  }
  return ops
}

interface ChanSnap {
  closed: boolean
  closes: Array<number | null>
  errors: string[]
  data: string[]
  stderr: string[]
  controls: string[]
  writeReturns: boolean[]
  writes: string[]
}

function simulateChanOps(ops: readonly ChanOp[], finalClose: boolean): ChanSnap {
  const m: ChanSnap = { closed: false, closes: [], errors: [], data: [], stderr: [], controls: [], writeReturns: [], writes: [] }
  let dataActive = true
  for (const op of ops) {
    if (op.kind === 'write') { m.writes.push(op.data); m.writeReturns.push(op.ret) }
    else if (op.kind === 'end') m.controls.push('end')
    else if (op.kind === 'channelClose') m.controls.push('signal:TERM', 'end', 'close', 'destroy')
    else if (op.kind === 'data') { if (!m.closed && dataActive) m.data.push(op.text) }
    else if (op.kind === 'stderr') { if (!m.closed) m.stderr.push(op.text) }
    else if (op.kind === 'offData') dataActive = false
    else if (op.kind === 'streamClose') { if (!m.closed) { m.closed = true; m.closes.push(op.code) } }
    else if (op.kind === 'streamError') { if (!m.closed) { m.closed = true; m.errors.push(op.errMsg); m.closes.push(null) } }
    else if (op.kind === 'abort') { if (!m.closed) { m.controls.push('signal:TERM', 'end', 'close', 'destroy'); m.closed = true; m.closes.push(null) } }
  }
  if (finalClose && !m.closed) { m.closed = true; m.closes.push(42) }
  return m
}

async function executeChanOps(ops: readonly ChanOp[], finalClose: boolean) {
  const stream = new FakeExecChannel()
  const client = { exec: (_cmd: string, cb: (e: undefined, st: FakeExecChannel) => void) => cb(undefined, stream) }
  const { engine, record } = makePoolEngine(client)
  const controller = new AbortController()
  const ch = await openExecChannelCommand(engine, 'h', 'worker', { signal: controller.signal })
  const snap: ChanSnap = { closed: false, closes: [], errors: [], data: [], stderr: [], controls: [], writeReturns: [], writes: [] }
  const offData = ch.onData(c => { snap.data.push(c.toString('utf8')) })
  ch.onStderr(c => { snap.stderr.push(c.toString('utf8')) })
  ch.onError(e => { snap.errors.push(e.message) })
  ch.onClose(c => { snap.closes.push(c) })
  for (const op of ops) {
    if (op.kind === 'write') { stream.writeReturn = op.ret; snap.writeReturns.push(ch.write(op.data)) }
    else if (op.kind === 'end') ch.end()
    else if (op.kind === 'channelClose') ch.close()
    else if (op.kind === 'data') stream.emit('data', Buffer.from(op.text, 'utf8'))
    else if (op.kind === 'stderr') stream.stderr.emit('data', Buffer.from(op.text, 'utf8'))
    else if (op.kind === 'offData') { offData?.(); offData?.() }
    else if (op.kind === 'streamClose') stream.emit('close', op.code)
    else if (op.kind === 'streamError') stream.emit('error', new Error(op.errMsg))
    else if (op.kind === 'abort') controller.abort()
  }
  if (finalClose) stream.emit('close', 42)
  await Promise.resolve()
  snap.closed = ch.closed
  snap.controls = [...stream.controls]
  snap.writes = stream.writes.map(w => String(w))
  return { snap, inFlight: record.inFlight, ch, stream, controller }
}

describe('exec channel write and close lifecycle properties', () => {
  // SUT: openExecChannelCommand ExecChannel write/end/close/closed and listener delivery
  it('operator writing, ending, closing and aborting channel sees verbatim write returns and closed-gated events', async () => {
    // Given seeded sequences mixing write/end/close/data/stderr/offData/streamClose/error/abort
    const RUNS = 100
    const rng = createPrng(0xc4a7771e)
    const oracleMatches = (got: ChanSnap, exp: ChanSnap): boolean => JSON.stringify(got) === JSON.stringify(exp)

    // When sequences execute on real ExecChannel backed by an EventEmitter stream
    for (let run = 0; run < RUNS; run += 1) {
      const ops = genChanOps(rng)
      const { snap, inFlight, stream } = await executeChanOps(ops, true)
      stream.emit('data', Buffer.from('AFTER'))
      const exp = simulateChanOps(ops, true)

      // Then close notified once, post-close events dropped and pool slot released
      expect(snap).toStrictEqual(exp)
      expect(oracleMatches(snap, exp)).toBe(true)
      expect(inFlight).toBe(0)
    }

    const fixedOps: ChanOp[] = [{ kind: 'write', data: 'x', ret: false }, { kind: 'channelClose' }]
    const fixedRun = await executeChanOps(fixedOps, false)
    const fixedExp = simulateChanOps(fixedOps, false)
    const mutant1 = { ...fixedExp, closed: true }
    const mutant2 = { ...fixedExp, writeReturns: [true] }
    // Then assuming channel.close() sets closed immediately or write() ignores backpressure fails the oracle
    expect(fixedExp.closed).toBe(false)
    expect(fixedExp.writeReturns).toEqual([false])
    expect(oracleMatches(fixedRun.snap, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
    fixedRun.controller.abort()
  })
})

type UploadErrKind = 'strError' | 'messageOnly' | 'nonStrError' | 'rawText' | 'textReject'

interface UploadErrSpec {
  kind: UploadErrKind
  ok: boolean
  status: number
  bodyNull: boolean
  errorText: string
  nonStr: unknown
  rawText: string
  textReject: boolean
}

function uploadErrBodyText(s: UploadErrSpec): string {
  if (s.kind === 'strError') return '  ' + JSON.stringify({ error: s.errorText, code: 'E_SRV' }) + '\n'
  if (s.kind === 'messageOnly') return JSON.stringify({ message: s.errorText })
  if (s.kind === 'nonStrError') return JSON.stringify({ error: s.nonStr })
  return s.rawText
}

function expectedUploadErrMessage(s: UploadErrSpec): string {
  if (s.textReject) return 'upload failed: HTTP ' + s.status
  return s.kind === 'strError' ? s.errorText : 'upload failed: HTTP ' + s.status
}

const ERR_TEXT_POOL = ['', '   ', 'quota exceeded', '  disk full "/mnt/\u4e2d" \\ p\nnext', '\u4e2d\u6587\u9519\u8bef', String.fromCodePoint(0x1d11e) + ' bad', '0x10', '-1', 'upload failed: HTTP 500']
const RAW_ERR_POOL = ['', '   ', 'Bad Gateway', '<html>err</html>', '{"error":', '{"error": "unterminated', 'null', '[]', '123', '"str"', '{"message":"only msg"}', '\u4e2d\u6587\nline']

function genUploadErrSpec(rng: Prng): UploadErrSpec {
  const kind = rng.pick(['strError', 'strError', 'strError', 'messageOnly', 'nonStrError', 'rawText'] as const)
  const ok = rng.bool(0.12)
  const status = ok ? rng.pick([200, 204]) : rng.pick([400, 401, 403, 404, 409, 413, 422, 500, 502, 503])
  return {
    kind,
    ok,
    status,
    bodyNull: ok || rng.bool(0.3),
    errorText: rng.bool(0.8) ? rng.pick(ERR_TEXT_POOL) : 'srv-' + rng.int(0, 99999) + '\u4e2d',
    nonStr: rng.pick([42, 0, true, false, null, ['a'], { x: 1 }]),
    rawText: rng.pick(RAW_ERR_POOL),
    textReject: rng.bool(0.1),
  }
}

async function runUploadErrCase(s: UploadErrSpec) {
  const methods: string[] = []
  globalThis.fetch = (async (_url: unknown, init?: { method?: string }) => {
    methods.push(init?.method ?? '')
    return {
      ok: s.ok,
      status: s.status,
      body: s.bodyNull ? null : {},
      text: async () => {
        if (s.textReject) throw new Error('body stream broken')
        return uploadErrBodyText(s)
      },
    }
  }) as unknown as typeof fetch
  const api = new SshApi()
  const file = new Blob(['x']) as unknown as File
  const out = await api.uploadFile(file, 'web-1', '/tmp/a b.bin').then(
    v => ({ resolved: true, value: v.transferredBytes, e: undefined as unknown }),
    (e: unknown) => ({ resolved: false, value: undefined as unknown, e }),
  )
  const err = out.e as Error | undefined
  return {
    got: { resolved: out.resolved, name: err?.name ?? '', message: err?.message ?? '', isApiErr: out.e instanceof SshApiError },
    methods,
  }
}

describe('SshApi upload error and stream properties', () => {
  // SUT: SshApi.uploadFile non-ok / null-body error branch and extractError fallback
  it('operator receiving failed uploads extracts JSON error string verbatim or falls back with HTTP status', async () => {
    // Given 200 shrunk-capable specs across JSON error, message-only, non-string error, non-JSON and body-read failure
    const uploadErrArb: Arbitrary<UploadErrSpec> = {
      generate: genUploadErrSpec,
      *shrink(s) {
        if (s.textReject) yield { ...s, textReject: false }
        if (s.kind === 'strError' && s.errorText.length > 0) yield { ...s, errorText: s.errorText.slice(0, Math.floor(s.errorText.length / 2)) }
      },
    }
    const cases: UploadErrSpec[] = []
    const report = forAll(uploadErrArb, (s) => { cases.push(s); return true }, { seed: 0x0a88001, runs: 200 })
    const oracleMatches = (got: Record<string, unknown>, exp: Record<string, unknown>): boolean =>
      Object.keys(exp).every(k => Object.is(got[k], exp[k]))

    // When SshApi.uploadFile consumes each mocked HTTP failure response
    for (const s of cases) {
      const { got, methods } = await runUploadErrCase(s)
      const exp = { resolved: false, name: 'SshApiError', message: expectedUploadErrMessage(s), isApiErr: true }

      // Then rejection is SshApiError carrying exact error string or status fallback via one POST
      expect(got).toStrictEqual(exp)
      expect(oracleMatches(got, exp)).toBe(true)
      expect(methods).toEqual(['POST'])
    }

    const nonEmptyExtracted = cases.filter(c => c.kind === 'strError' && !c.textReject && c.errorText !== '').length
    const fixedSpec: UploadErrSpec = { kind: 'strError', ok: false, status: 413, bodyNull: false, errorText: 'quota exceeded \u4e2d\u6587', nonStr: null, rawText: '', textReject: false }
    const fixedGot = (await runUploadErrCase(fixedSpec)).got
    const fixedExp = { resolved: false, name: 'SshApiError', message: 'quota exceeded \u4e2d\u6587', isApiErr: true }
    const mutant1 = { ...fixedExp, message: 'upload failed: HTTP 413' }
    const mutant2 = { ...fixedExp, name: 'Error', isApiErr: false }
    // Then reverting to generic upload failed HTTP status or throwing plain Error fails the oracle
    expect(nonEmptyExtracted).toBeGreaterThan(20)
    expect(report.passed).toBe(200)
    expect(oracleMatches(fixedGot, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })
})

type NdjsonSpec =
  | { kind: 'raw'; text: string }
  | { kind: 'progress'; progress: TransferProgress }
  | { kind: 'resultOk'; bytes?: number }
  | { kind: 'resultErr'; error?: string }

function ndjsonLineText(s: NdjsonSpec): string {
  if (s.kind === 'raw') return s.text
  if (s.kind === 'progress') return JSON.stringify({ type: 'progress', progress: s.progress })
  if (s.kind === 'resultOk') return JSON.stringify({ type: 'result', ok: true, ...(s.bytes !== undefined ? { transferredBytes: s.bytes } : {}) })
  return JSON.stringify({ type: 'result', ok: false, ...(s.error !== undefined ? { error: s.error } : {}) })
}

function genNdjsonSpecs(rng: Prng): NdjsonSpec[] {
  const count = rng.int(0, 14)
  const out: NdjsonSpec[] = []
  for (let i = 0; i < count; i += 1) {
    const r = rng.int(0, 9)
    if (r <= 2) out.push({ kind: 'raw', text: rng.pick(['', '   ', 'not json', '{bad', '{}', '{"type":"other"}', '123']) })
    else if (r <= 5) out.push({
      kind: 'progress',
      progress: { phase: 'transferring', file: '/remote/\u4e2d ' + i + '.bin', transferred: rng.int(0, 1000), total: 1000, percent: rng.int(0, 100) },
    })
    else if (r <= 7) out.push({ kind: 'resultOk', ...(rng.bool(0.8) ? { bytes: rng.pick([0, 1, 42, 65536, Number.MAX_SAFE_INTEGER]) } : {}) })
    else out.push({ kind: 'resultErr', ...(rng.bool(0.8) ? { error: rng.pick(['disk full', '\u5931\u8d25: \u78c1\u76d8', 'q"\\\n', '']) } : {}) })
  }
  return out
}

const MISSING_RESULT_MSG = 'upload ended without a result frame \u2014 the transfer did not complete'

function refUploadNdjson(specs: readonly NdjsonSpec[]) {
  const progress: TransferProgress[] = []
  let sawResult = false
  let finalError: string | undefined
  let transferredBytes = 0
  for (const s of specs) {
    if (s.kind === 'progress') progress.push(s.progress)
    else if (s.kind === 'resultOk') { sawResult = true; transferredBytes = s.bytes ?? 0; finalError = undefined }
    else if (s.kind === 'resultErr') { sawResult = true; finalError = s.error ?? 'upload failed' }
  }
  const summary = finalError !== undefined
    ? { status: 'err', value: -1, message: finalError, isApiErr: true }
    : !sawResult
      ? { status: 'err', value: -1, message: MISSING_RESULT_MSG, isApiErr: true }
      : { status: 'ok', value: transferredBytes, message: '', isApiErr: true }
  return { summary, progress }
}

async function runUploadNdjson(linesText: string, chunkSize: number) {
  const bytes = new TextEncoder().encode(linesText)
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let off = 0; off < bytes.length; off += chunkSize) c.enqueue(bytes.subarray(off, off + chunkSize))
      c.close()
    },
  })
  globalThis.fetch = (async () => ({ ok: true, status: 200, body: stream })) as unknown as typeof fetch
  const seen: TransferProgress[] = []
  const api = new SshApi()
  const out = await api.uploadFile(new Blob(['data']) as unknown as File, 'h', '/remote/a.bin', p => { seen.push(p) }).then(
    v => ({ status: 'ok' as const, value: v.transferredBytes, message: '', isApiErr: true }),
    (e: unknown) => ({ status: 'err' as const, value: -1, message: (e as Error).message, isApiErr: e instanceof SshApiError }),
  )
  return { summary: out, progress: seen }
}

describe('SshApi upload NDJSON stream properties', () => {
  // SUT: SshApi.uploadFile NDJSON reader (stream TextDecoder, line buffer flush, progress/result frames)
  it('operator uploading NDJSON streams split at arbitrary byte offsets gets exact progress callbacks and result settlement', async () => {
    // Given random NDJSON frame sequences with Unicode, CRLF/LF, last-result-wins, optional bytes/error and missing result
    const RUNS = 100
    const rng = createPrng(0x0a88d0f)
    const oracleMatches = (got: Record<string, unknown>, exp: Record<string, unknown>): boolean =>
      got.status === exp.status && got.value === exp.value && got.message === exp.message && got.isApiErr === exp.isApiErr
    let okCount = 0
    let errCount = 0

    // When each NDJSON byte stream is delivered in small arbitrary byte chunks to real uploadFile
    for (let run = 0; run < RUNS; run += 1) {
      const specs = genNdjsonSpecs(rng)
      const sep = rng.bool(0.5) ? '\n' : '\r\n'
      const trailing = rng.bool(0.65) ? sep : ''
      const text = specs.map(ndjsonLineText).join(sep) + (specs.length > 0 ? trailing : '')
      const chunkSize = rng.int(1, 9)
      const got = await runUploadNdjson(text, chunkSize)
      const exp = refUploadNdjson(specs)
      if (got.summary.status === 'ok') okCount += 1
      else errCount += 1

      // Then decoded stream progress and terminal result match logical frame model regardless of byte splits
      expect(got.summary).toStrictEqual(exp.summary)
      expect(got.progress).toEqual(exp.progress)
      expect(got.progress).toHaveLength(exp.progress.length)
      expect(oracleMatches(got.summary, exp.summary)).toBe(true)
    }

    const p: TransferProgress = { phase: 'transferring', file: '/remote/a.bin', transferred: 5, total: 10, percent: 50 }
    const fixedText = JSON.stringify({ type: 'progress', progress: p }) + '\r\n' + JSON.stringify({ type: 'result', ok: true, transferredBytes: 10 })
    const fixed = await runUploadNdjson(fixedText, 2)
    const fixedExp = { status: 'ok', value: 10, message: '', isApiErr: true }
    const mutant1 = { ...fixedExp, value: 0 }
    const mutant2 = { status: 'err', value: -1, message: MISSING_RESULT_MSG, isApiErr: true }
    // Then dropping transferredBytes or ignoring unterminated trailing result line fails the oracle
    expect(okCount).toBeGreaterThan(0)
    expect(errCount).toBeGreaterThan(0)
    expect(fixed.progress).toEqual([p])
    expect(oracleMatches(fixed.summary, fixedExp)).toBe(true)
    expect(oracleMatches(mutant1, fixedExp)).toBe(false)
    expect(oracleMatches(mutant2, fixedExp)).toBe(false)
  })
})