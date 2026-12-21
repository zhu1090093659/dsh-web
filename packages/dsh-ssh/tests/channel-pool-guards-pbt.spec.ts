import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { arb, createPrng, forAll } from '../../../shared/testing/pbt.ts'
import { DEFAULTS, parseJumpSpec, type PoolEngine, type PoolRecord } from '../src/engine/connection-pool.ts'
import { openExecChannelCommand } from '../src/engine/stream-exec.ts'
import { ENVELOPE_PREFIX } from '../src/remote-projects/remote-scripts.ts'
import { RemoteProbeWorker } from '../src/remote-projects/worker.ts'
import { HostStore, validateHostPayload } from '../src/store.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'

const tempDirs: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
}

async function flushImmediate(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
}

class SilentStream extends EventEmitter {
  readonly stderr = new EventEmitter()
  readonly controls: string[] = []

  signal(name: string): void { this.controls.push('signal:' + name) }
  end(): void { this.controls.push('end') }
  close(): void { this.controls.push('close') }
  destroy(): void { this.controls.push('destroy') }
}

function makePoolEngine(client: unknown) {
  const state = { clientEndCount: 0 }
  const trackedClient = client as { end?: () => void }
  trackedClient.end = () => { state.clientEndCount += 1 }
  const record: PoolRecord = {
    client: trackedClient as PoolRecord['client'],
    hops: [],
    idleAt: Date.now(),
    pinned: false,
    broken: false,
    inFlight: 0,
  }
  const pool = new Map<string, PoolRecord>([['h', record]])
  const engine = {
    store: {},
    opts: { ...DEFAULTS },
    pool,
    acquireQueue: new Map<string, Promise<PoolRecord>>(),
  } as unknown as PoolEngine
  return { engine, record, pool, state }
}

describe('openExecChannel pool slot guards', () => {
  it('operator losing an exec response until open timeout releases the pool slot and keeps the shared connection', async () => {
    // Given a pooled record whose exec request is never answered by the remote server
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const client = { exec: () => undefined }
    const { engine, record, pool, state } = makePoolEngine(client)

    // When the 15 second open timeout elapses
    const verdict = openExecChannelCommand(engine, 'h', 'long-cmd').then(
      () => 'resolved',
      (error: unknown) => (error as Error).message,
    )
    expect(record.inFlight).toBe(1)
    await vi.advanceTimersByTimeAsync(15_000)
    await flushMicrotasks()

    // Then open rejects with the timeout message, inFlight returns to zero and the shared client survives
    expect(await verdict).toBe('the remote session channel did not open in time')
    expect(record.inFlight).toBe(0)
    expect(pool.get('h')).toBe(record)
    expect(record.broken).toBe(false)
    expect(state.clientEndCount).toBe(0)
  })

  it('operator aborting an opened silent channel marks it closed once and releases its slot without ending the client', async () => {
    // Given an opened channel on a server that ignores TERM, close and destroy and never sends close
    const stream = new SilentStream()
    const client = { exec: (_command: string, cb: (error: undefined, stream: unknown) => void) => { cb(undefined, stream) } }
    const { engine, record, pool, state } = makePoolEngine(client)
    const controller = new AbortController()
    const channel = await openExecChannelCommand(engine, 'h', 'worker', { signal: controller.signal })
    const closes: Array<number | null> = []
    const errors: string[] = []
    channel.onClose((code) => { closes.push(code) })
    channel.onError((error) => { errors.push(error.message) })

    // When the abort signal fires and late stream close and error frames arrive afterwards
    controller.abort()
    controller.abort()
    stream.emit('close', 0)
    stream.emit('error', new Error('late'))
    await flushMicrotasks()

    // Then channel.closed is true, close listeners ran once with null, no error fired, inFlight is zero and client.end never ran
    expect(channel.closed).toBe(true)
    expect(closes).toEqual([null])
    expect(errors).toEqual([])
    expect(record.inFlight).toBe(0)
    expect(pool.get('h')).toBe(record)
    expect(state.clientEndCount).toBe(0)
    expect(stream.controls).toContain('signal:TERM')
  })

  it('operator aborting while exec is still pending rejects promptly and refuses a late stream without negative inFlight', async () => {
    // Given an exec call that has not yet invoked its callback on a silent server
    let lateCallback: ((error: undefined, stream: unknown) => void) | undefined
    const client = {
      exec: (_command: string, cb: (error: undefined, stream: unknown) => void) => { lateCallback = cb },
    }
    const { engine, record, state } = makePoolEngine(client)
    const controller = new AbortController()

    // When the signal aborts before exec returns a stream and a stream arrives afterwards
    const verdict = openExecChannelCommand(engine, 'h', 'slow', { signal: controller.signal }).then(
      () => 'resolved',
      (error: unknown) => (error as Error).message,
    )
    expect(record.inFlight).toBe(1)
    controller.abort()
    const message = await verdict
    const lateStream = new SilentStream()
    lateCallback?.(undefined, lateStream)
    await flushMicrotasks()

    // Then the open rejected as cancelled, inFlight settled at exactly zero and the late stream was torn down
    expect(message).toBe('command cancelled by the caller')
    expect(record.inFlight).toBe(0)
    expect(lateStream.controls).toEqual(['close', 'destroy'])
    expect(state.clientEndCount).toBe(0)
  })

  it('operator disposing channel listeners stops their callbacks while undisposed listeners and close accounting continue', async () => {
    // Given an open channel with two data listeners, two stderr listeners and two error listeners
    const stream = new SilentStream()
    const client = { exec: (_command: string, cb: (error: undefined, stream: unknown) => void) => { cb(undefined, stream) } }
    const { engine, record, state } = makePoolEngine(client)
    const channel = await openExecChannelCommand(engine, 'h', 'tap')
    const seen = { a: [] as string[], b: [] as string[], s1: [] as string[], s2: [] as string[], e1: [] as string[], e2: [] as string[], closes: [] as Array<number | null> }
    const offA = channel.onData((chunk) => { seen.a.push(chunk.toString('utf8')) })
    channel.onData((chunk) => { seen.b.push(chunk.toString('utf8')) })
    const offStderr = channel.onStderr((chunk) => { seen.s1.push(chunk.toString('utf8')) })
    channel.onStderr((chunk) => { seen.s2.push(chunk.toString('utf8')) })
    const offE1 = channel.onError((error) => { seen.e1.push(error.message) })
    channel.onError((error) => { seen.e2.push(error.message) })
    channel.onClose((code) => { seen.closes.push(code) })

    // When one of each listener is disposed (twice for idempotence) before data, stderr and stream error arrive
    expect([typeof offA, typeof offE1, typeof offStderr]).toEqual(['function', 'function', 'function'])
    offA?.()
    offA?.()
    offE1?.()
    offStderr?.()
    stream.emit('data', Buffer.from('first'))
    stream.stderr.emit('data', Buffer.from('warn'))
    stream.emit('error', new Error('broken'))
    stream.emit('close', 9)
    await flushMicrotasks()

    // Then only undisposed listeners saw the events, close notified once and the pool slot is released
    expect(seen).toEqual({ a: [], b: ['first'], s1: [], s2: ['warn'], e1: [], e2: ['broken'], closes: [null] })
    expect(channel.closed).toBe(true)
    expect(record.inFlight).toBe(0)
    expect(state.clientEndCount).toBe(0)
  })

  it('operator running seeded open, close, timeout and abort interleavings settles every channel once with zero leaked slots', async () => {
    // Given sixty-four seeded scenarios mixing chunk delivery, normal close, remote silence and abort timing
    const rng = createPrng(0x5eedc0de)
    const modes = ['close', 'open-timeout-exec', 'abort-after-open', 'abort-during-exec'] as const
    const summary = { total: 0, closedNotified: 0 }

    // When each scenario runs against a fresh pooled fake record with silent close behaviour
    for (let index = 0; index < 64; index += 1) {
      const mode = modes[index % modes.length]!
      const chunkCount = rng.int(0, 5)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let stream: SilentStream | undefined
      let pendingExec: ((error: undefined, stream: unknown) => void) | undefined
      const client = {
        exec: (_command: string, cb: (error: undefined, stream: unknown) => void) => {
          if (mode === 'open-timeout-exec' || mode === 'abort-during-exec') { pendingExec = cb; return }
          stream = new SilentStream()
          cb(undefined, stream)
        },
      }
      const { engine, record, pool, state } = makePoolEngine(client)
      const controller = new AbortController()
      const result = openExecChannelCommand(engine, 'h', 'job', { signal: controller.signal })
      const tracked = result.then(ch => ({ ok: true as const, ch }), (error: unknown) => ({ ok: false as const, error: (error as Error).message }))
      const closeCodes: Array<number | null> = []
      let trackedSettledError: string | undefined

      if (mode === 'close') {
        const ch = (await tracked)
        if (!ch.ok) throw new Error('expected channel to open')
        ch.ch.onClose((code) => { closeCodes.push(code) })
        for (let c = 0; c < chunkCount; c += 1) stream?.emit('data', Buffer.from(String(c)))
        stream?.emit('close', 7)
      } else if (mode === 'open-timeout-exec') {
        await vi.advanceTimersByTimeAsync(15_000)
      } else if (mode === 'abort-during-exec') {
        controller.abort()
      } else {
        const ch = await tracked
        if (!ch.ok) throw new Error('expected channel to open')
        ch.ch.onClose((code) => { closeCodes.push(code) })
        controller.abort()
      }
      pendingExec?.(undefined, new SilentStream())
      await flushMicrotasks()
      vi.useRealTimers()

      // Then no scenario leaks an in-flight slot, kills the shared client or notifies close twice
      expect(record.inFlight).toBe(0)
      expect(state.clientEndCount).toBe(0)
      expect(pool.get('h') === record).toBe(true)
      if (mode === 'close') expect(closeCodes).toEqual([7])
      if (mode === 'abort-after-open') expect(closeCodes).toEqual([null])
      if (mode === 'open-timeout-exec') {
        const outcome = await tracked
        trackedSettledError = outcome.ok ? undefined : outcome.error
        expect(trackedSettledError).toBe('the remote session channel did not open in time')
      }
      if (mode === 'abort-during-exec') {
        const outcome = await tracked
        trackedSettledError = outcome.ok ? undefined : outcome.error
        expect(trackedSettledError).toBe('command cancelled by the caller')
      }
      summary.total += 1
      summary.closedNotified += closeCodes.length
    }

    // Then every seeded scenario executed and close notifications matched the expected counts
    expect(summary.total).toBe(64)
    expect(summary.closedNotified).toBe(32)
  })
})

function makeWorkerChannel() {
  const dataListeners = new Set<(chunk: Buffer) => void>()
  const writes: string[] = []
  const state = { closed: false }
  return {
    writes,
    emitData(chunk: Buffer) { for (const cb of [...dataListeners]) cb(chunk) },
    channel: {
      write(data: string | Buffer) { writes.push(data.toString()); return true },
      end() {},
      close() { state.closed = true },
      get closed() { return state.closed },
      onData(cb: (chunk: Buffer) => void) { dataListeners.add(cb) },
      onStderr() {},
      onError() {},
      onClose() {},
    },
  }
}

function pendingCountOf(worker: RemoteProbeWorker): number {
  return (worker as unknown as { pending: Map<number, unknown> }).pending.size
}

describe('remote worker pending request cap', () => {
  it('operator bursting 200 requests during cold start and after connect caps in-flight work at exactly 64', async () => {
    // Given an openExecChannel that stays pending until all 200 cold-start callers have suspended on ensureChannel
    const ch = makeWorkerChannel()
    let resolveOpen: ((channel: ReturnType<typeof makeWorkerChannel>['channel']) => void) | undefined
    const gateState = { openRequested: false, openCalls: 0 }
    const openGate = new Promise<ReturnType<typeof makeWorkerChannel>['channel']>((resolve) => { resolveOpen = resolve })
    const engine = {
      exec: async () => ({ success: true, stdout: '/tmp/cap-worker.cjs\n', stderr: '', exitCode: 0, durationMs: 1 }),
      execStream: async () => ({ success: true, exitCode: 0, timedOut: false, cancelled: false, stdout: Buffer.alloc(0), stderr: '', durationMs: 1, truncated: false }),
      openExecChannel: async () => {
        gateState.openCalls += 1
        if (gateState.openCalls === 1) { gateState.openRequested = true; return await openGate }
        return ch.channel
      },
    }
    const worker = new RemoteProbeWorker(engine as never, 'h')
    const rejectMessages: string[] = []

    const burst = async (startIndex: number): Promise<void> => {
      rejectMessages.length = 0
      const beforeWrites = ch.writes.length
      const requests = Array.from({ length: 200 }, (_, index) =>
        worker.requestEnvelope('probe', { i: startIndex + index }, 5_000).then(
          (value) => ({ ok: true as const, payload: value.payload }),
          (error: unknown) => { rejectMessages.push((error as Error).message); return { ok: false as const, payload: undefined } },
        ),
      )
      for (let turn = 0; turn < 60 && rejectMessages.length < 136; turn += 1) await flushImmediate(1)
      const written = ch.writes.slice(beforeWrites)
      for (const line of written) {
        const msg = JSON.parse(line) as { id: number; input: { i: number } }
        ch.emitData(Buffer.from(ENVELOPE_PREFIX + String(msg.id) + ':raw:' + JSON.stringify(msg.input) + '\n'))
      }
      const settled = await Promise.all(requests)
      // Then fulfilled count is 64, rejected count is 136 with exact message, 64 lines written, pending drained
      expect(settled.filter(item => item.ok)).toHaveLength(64)
      expect(settled.filter(item => !item.ok)).toHaveLength(136)
      const gotInputs = settled.filter(item => item.ok).map(item => item.payload as { i: number }).sort((a, b) => a.i - b.i)
      const writtenInputs = written.map(line => (JSON.parse(line) as { input: { i: number } }).input).sort((a, b) => a.i - b.i)
      expect(gotInputs).toEqual(writtenInputs)
      expect(rejectMessages).toHaveLength(136)
      expect(new Set(rejectMessages)).toEqual(new Set(['too many pending remote worker requests']))
      expect(written).toHaveLength(64)
      expect(pendingCountOf(worker)).toBe(0)
    }

    try {
      // When all 200 cold-start requests pass the pre-await precheck and the channel later opens
      const cold = Array.from({ length: 200 }, (_, index) =>
        worker.requestEnvelope('probe', { i: index }, 30_000).then(
          (value) => ({ ok: true as const, value: value.payload }),
          (error: unknown) => ({ ok: false as const, message: (error as Error).message }),
        ),
      )
      for (let turn = 0; turn < 40 && !gateState.openRequested; turn += 1) await flushImmediate(1)
      expect(gateState.openRequested).toBe(true)
      resolveOpen?.(ch.channel)
      await flushImmediate(2)
      ch.emitData(Buffer.from(ENVELOPE_PREFIX + 'ready:raw:{}\n'))
      for (let turn = 0; turn < 60; turn += 1) await flushImmediate(1)
      expect(ch.writes).toHaveLength(64)
      const coldIds = ch.writes.map(line => (JSON.parse(line) as { id: number }).id)
      expect(new Set(coldIds).size).toBe(64)
      for (const line of ch.writes) {
        const msg = JSON.parse(line) as { id: number; input: { i: number } }
        ch.emitData(Buffer.from(ENVELOPE_PREFIX + String(msg.id) + ':raw:' + JSON.stringify(msg.input) + '\n'))
      }
      const coldResults = await Promise.all(cold)

      // Then cold start accepted exactly 64 and rejected 136, drained pending to zero, and steady state repeats identically
      expect(coldResults.filter(item => item.ok)).toHaveLength(64)
      expect(coldResults.filter(item => !item.ok)).toHaveLength(136)
      for (const item of coldResults) {
        if (!item.ok) expect(item.message).toBe('too many pending remote worker requests')
      }
      expect(pendingCountOf(worker)).toBe(0)
      await burst(1000)
      expect(ch.writes).toHaveLength(128)
      expect(gateState.openCalls).toBe(1)
    } finally {
      worker.dispose()
    }
  })
})

describe('jump port lexical guards', () => {
  it('operator naming jump ports gets pure decimal 1..65535 accepted and scientific, hex, sign and space forms refused', () => {
    // Given explicit counterexamples alongside valid and empty-port specs
    const refused = ['2e1', '0x16', '-1', '+22', '1.5', '.5', ' 22', '2 2', '', '0x10', '1e3', '0b1010', '0', '65536', 'Infinity']

    // When each token is parsed after bare host, user@host and bracketed IPv6
    const bareVerdicts = refused.map(token => parseJumpSpec('h:' + token))
    const userVerdicts = refused.map(token => parseJumpSpec('u@h:' + token))
    const v6Verdicts = refused.map(token => parseJumpSpec('[::1]:' + token))

    // Then every non-decimal or out-of-range port is refused while valid ports and omitted ports keep working
    for (const verdicts of [bareVerdicts, userVerdicts, v6Verdicts]) {
      expect(verdicts).toEqual(refused.map(() => undefined))
    }
    expect(parseJumpSpec('h:2e1')).toBeUndefined()
    expect(parseJumpSpec('h:0x16')).toBeUndefined()
    expect(parseJumpSpec('h:022')).toEqual({ host: 'h', port: 22 })
    expect(parseJumpSpec('u@[::1]:65535')).toEqual({ host: '::1', port: 65535, user: 'u' })
    expect(parseJumpSpec('bastion')).toEqual({ host: 'bastion' })
    expect(parseJumpSpec('[::1]')).toEqual({ host: '::1' })
  })

  it('operator fuzzing short port alphabets matches the decimal digit grammar over exhaustive and seeded domains', () => {
    // Given every token of length 0..4 over digits and lexical edge characters plus seeded generated tokens
    const alphabet = ['0', '2', 'e', 'E', 'x', '+', '-', '.', ' ']
    // parseJumpSpec trims outer spec padding, so trailing whitespace on the port suffix is outer spec padding
    const expectedPort = (rawToken: string): number | undefined => {
      const token = rawToken.trimEnd()
      if (!/^\d+$/.test(token)) return undefined
      const n = Number(token)
      return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : undefined
    }
    const tokens: string[] = ['']
    let frontier = ['']
    for (let len = 1; len <= 4; len += 1) {
      const next: string[] = []
      for (const prefix of frontier) for (const ch of alphabet) next.push(prefix + ch)
      tokens.push(...next)
      frontier = next
    }

    // When every token and random property sample is parsed as a jump port
    const mismatches = tokens.filter((token) => {
      const parsed = parseJumpSpec('h:' + token)
      const want = expectedPort(token)
      return want === undefined ? parsed !== undefined : parsed?.port !== want
    })
    const report = forAll(
      arb.oneOf(
        arb.map(arb.integer(1, 65535), n => String(n)),
        arb.map(arb.integer(1, 99), n => '0x' + n.toString(16)),
        arb.map(arb.integer(1, 99), n => String(n) + 'e1'),
        arb.string('0123456789eExX+-. ', 1, 8),
      ),
      (token) => {
        const want = expectedPort(token)
        const parsed = parseJumpSpec('u@h:' + token)
        if (want === undefined) expect(parsed).toBeUndefined()
        else expect(parsed).toEqual({ host: 'h', port: want, user: 'u' })
      },
      { seed: 0x70c75, runs: 500 },
    )

    // Then exhaustive and random samples agree with the decimal grammar with zero counterexamples
    expect(tokens).toHaveLength(1 + 9 + 81 + 729 + 6561)
    expect(mismatches).toEqual([])
    expect(report.passed).toBe(500)
  })
})

describe('store private key and host option-injection guards', () => {
  it('operator pasting private keys only passes when a PEM or OpenSSH header starts the trimmed key', () => {
    // Given keys with a garbage prefix line, mid-string header, wrong label, valid header or surrounding whitespace
    const cases = [
      { key: 'garbage-line\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc', ok: false },
      { key: 'prefix -----BEGIN RSA PRIVATE KEY-----\nabc', ok: false },
      { key: '-----BEGIN PUBLIC KEY-----\nabc', ok: false },
      { key: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc', ok: true },
      { key: '  \n-----BEGIN RSA PRIVATE KEY-----\nAAAA\n  ', ok: true },
    ]

    // When each key is validated and the last valid padded key is stored through HostStore
    const verdicts = cases.map(item =>
      validateHostPayload({ host: 'h.example', user: 'deploy', auth: { kind: 'key', privateKey: item.key } }) === undefined,
    )
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-pem-guard-'))
    tempDirs.push(dir)
    const store = new HostStore(join(dir, 'hosts.json'), join(dir, 'ssh-config'), createTestSecretVault())
    const created = store.create({
      alias: 'pem-box',
      host: 'h.example',
      user: 'deploy',
      auth: { kind: 'key', privateKey: cases[4]!.key },
    })

    // Then non-anchored keys fail while trimmed valid keys pass and store trimmed bytes
    expect(verdicts).toEqual(cases.map(item => item.ok))
    expect(created.auth.privateKey).toBe('-----BEGIN RSA PRIVATE KEY-----\nAAAA')
    expect(() => store.createKey({ name: 'bad', source: 'inline', privateKey: cases[0]!.key }))
      .toThrow('private key must be PEM or OpenSSH encoded')
  })

  it('operator setting a leading-dash host is refused on create and update while ProxyCommand with normal hosts passes', () => {
    // Given explicit injection hosts and a seeded set of dash-prefixed host candidates
    expect(validateHostPayload({ host: '-e/bin/sh', user: 'root', proxyCommand: 'nc %h %p' })).toBe('host must not start with -')
    expect(validateHostPayload({ host: '  -oProxyCommand=id', user: 'root', proxyCommand: 'nc %h %p' }))
      .toBe('host must not start with -')
    for (const host of ['prod.example.com', '10.0.0.1', '2001:db8::1', 'build-box.internal']) {
      expect(validateHostPayload({ host, user: 'deploy', proxyCommand: 'nc %h %p' })).toBeUndefined()
    }

    // When validating generated leading-dash hosts and storing via HostStore create and update
    const report = forAll(
      arb.string('abcXYZ019./_-', 0, 16),
      (tail) => {
        expect(validateHostPayload({ host: '-' + tail, user: 'u', proxyCommand: 'nc %h %p' })).toBe('host must not start with -')
      },
      { seed: 0x404d45, runs: 200 },
    )
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-host-dash-'))
    tempDirs.push(dir)
    const store = new HostStore(join(dir, 'hosts.json'), join(dir, 'ssh-config'), createTestSecretVault())
    store.create({ alias: 'edge', host: 'prod.example.com', user: 'deploy', proxyCommand: 'nc %h %p', auth: { kind: 'password', password: 'pw' } })
    const messages: string[] = []
    for (const run of [
      () => store.create({ alias: 'bad', host: '-e/bin/sh', user: 'root', proxyCommand: 'nc %h %p', auth: { kind: 'password', password: 'pw' } }),
      () => store.update('edge', { host: ' -e/bin/sh ' }),
    ]) {
      try { run() } catch (error) { messages.push((error as Error).message) }
    }

    // Then create and update refuse the injection and keep the stored host untouched
    expect(report.passed).toBe(200)
    expect(messages).toEqual(['host must not start with -', 'host must not start with -'])
    expect(store.list()).toHaveLength(1)
    expect(store.find('edge')?.host).toBe('prod.example.com')
    expect(store.find('edge')?.proxyCommand).toBe('nc %h %p')
  })

  it('operator timing out channel open while pool acquire is pending still settles the inner promise once acquire resolves', async () => {
    // Given an empty pool whose single-flight acquire promise is still pending when open timeout fires
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { engine } = makePoolEngine({ exec: () => undefined })
    const pool = new Map<string, PoolRecord>()
    ;(engine as { pool: Map<string, PoolRecord> }).pool = pool
    let releaseAcquire: ((record: PoolRecord) => void) | undefined
    const slowAcquire = new Promise<PoolRecord>((resolve) => { releaseAcquire = resolve })
    engine.acquireQueue.set('h', slowAcquire)

    // When the open timeout elapses before acquire resolves, then acquire finally delivers a record
    const outcome = openExecChannelCommand(engine, 'h', 'slow-open').then(
      () => 'resolved',
      (error: unknown) => (error as Error).message,
    )
    await vi.advanceTimersByTimeAsync(15_000)
    await flushMicrotasks(6)
    expect(await outcome).toBe('the remote session channel did not open in time')

    const lateRecord: PoolRecord = {
      client: { exec: () => undefined } as unknown as PoolRecord['client'],
      hops: [],
      idleAt: Date.now(),
      pinned: false,
      broken: false,
      inFlight: 0,
    }
    pool.set('h', lateRecord)
    if (releaseAcquire === undefined) throw new Error('acquire resolver missing')
    releaseAcquire(lateRecord)
    await flushMicrotasks(24)

    // Then the late fn executor still resolves its inner promise so the late record inFlight drops back to zero
    expect(lateRecord.inFlight).toBe(0)
    expect(lateRecord.inFlight >= 0).toBe(true)
  })
})
