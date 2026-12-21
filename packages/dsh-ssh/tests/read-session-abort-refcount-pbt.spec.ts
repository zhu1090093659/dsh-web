import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import type { SshEngine } from '../src/engine.ts'

interface ReadCall {
  signal: AbortSignal | undefined
  resolve: (value: unknown) => void
}

interface ManagerOverrides {
  findKnownSessionFilePath: (alias: string, sessionId: string) => string
  executeSessionRead: (alias: string, sessionId: string, opts: { signal?: AbortSignal }) => Promise<unknown>
  reconcilePageRunningAsync: (page: unknown) => Promise<unknown>
}

const tempDirs: string[] = []
const managers: RemoteProjectsManager[] = []

afterEach(() => {
  for (const m of managers.splice(0)) m.dispose()
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function makeRig() {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-read-abort-'))
  tempDirs.push(dir)
  const store = new RemoteProjectsConfigStore(join(dir, 'projects.json'), join(dir, 'cache.json'))
  const engine = { find: (alias: string) => ({ alias }) } as unknown as SshEngine
  const manager = new RemoteProjectsManager(engine, { store })
  managers.push(manager)
  const calls: ReadCall[] = []
  const state = { reconcileCount: 0 }
  const ov = manager as unknown as ManagerOverrides
  ov.findKnownSessionFilePath = () => '/remote/.dsh/sessions/proj/session-abc.jsonl'
  ov.executeSessionRead = (_alias, _sessionId, opts) => new Promise<unknown>((resolve) => { calls.push({ signal: opts.signal, resolve }) })
  ov.reconcilePageRunningAsync = async (page) => { state.reconcileCount += 1; return page }
  return { manager, calls, state }
}

async function rejectionText(p: Promise<unknown>): Promise<string> {
  try { await p; return 'resolved-without-error' } catch (error) { return error instanceof Error ? error.message : String(error) }
}

async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

function abortOutcomeMatches(got: { error: string; underlyingAborted: boolean; resolved: boolean }, exp: { error: string; underlyingAborted: boolean; resolved: boolean }): boolean {
  return got.error === exp.error && got.underlyingAborted === exp.underlyingAborted && got.resolved === exp.resolved
}

describe('readSession shared in-flight cancellation invariants (C-11)', () => {
  it('operator cancelling the only consumer aborts the underlying session read signal with operation aborted rejection', async () => {
    // Given one in-flight readSession with an external caller AbortController
    const RUNS = 60
    const rng = createPrng(0xc11a01)
    let checked = 0
    // When the external caller aborts while the underlying executeSessionRead is pending
    for (let run = 0; run < RUNS; run += 1) {
      const { manager, calls } = makeRig()
      const external = new AbortController()
      const limit = rng.int(1, 200)
      const p = manager.readSession({ alias: 'lab1', sessionId: 'session-abort-1', limit, signal: external.signal })
      expect(calls.length).toBe(1)
      const innerSignal = calls[0]!.signal
      expect(typeof innerSignal?.aborted).toBe('boolean')
      const beforeAborted = innerSignal?.aborted ?? false
      external.abort()
      const err = await rejectionText(p)
      await drainMicrotasks()
      const innerAborted = innerSignal?.aborted ?? false
      // Then the underlying signal became aborted and outer rejected with exact abort reason
      const got = { error: err, underlyingAborted: innerAborted, resolved: false }
      expect(beforeAborted).toBe(false)
      expect(got).toStrictEqual({ error: 'operation aborted', underlyingAborted: true, resolved: false })
      expect(abortOutcomeMatches(got, { error: 'operation aborted', underlyingAborted: true, resolved: false })).toBe(true)
      checked += 1
    }
    // Negative-control mutants: not forwarding abort to underlying signal or wrong error text are rejected
    const expected = { error: 'operation aborted', underlyingAborted: true, resolved: false }
    expect(abortOutcomeMatches({ ...expected, underlyingAborted: false }, expected)).toBe(false)
    expect(abortOutcomeMatches({ ...expected, error: 'other error' }, expected)).toBe(false)
    expect(checked).toBe(RUNS)
  })

  it('operator aborting a subset of shared consumers never aborts remaining consumers and resolves all survivors', async () => {
    // Given K concurrent readers sharing one deduplicated underlying read
    const RUNS = 50
    const rng = createPrng(0xc11a02)
    let checked = 0
    // When only a strict subset of them aborts before the shared underlying task completes
    for (let run = 0; run < RUNS; run += 1) {
      const { manager, calls } = makeRig()
      const total = rng.int(2, 6)
      const abortCount = rng.int(1, total - 1)
      const ctrls = Array.from({ length: total }, () => new AbortController())
      const promises = ctrls.map(c => manager.readSession({ alias: 'lab1', sessionId: 'session-shared-2', limit: 40, signal: c.signal }))
      const texts = promises.map(p => p.then(v => ({ ok: true as const, value: v }), (e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) })))
      expect(calls.length).toBe(1)
      const innerSignal = calls[0]!.signal
      for (let i = 0; i < abortCount; i += 1) ctrls[i]!.abort()
      await drainMicrotasks()
      // Then underlying shared signal is still not aborted for surviving readers
      expect(innerSignal?.aborted).toBe(false)
      const survivorPage: unknown = { items: [{ seq: run + 1 }], marker: 'page-' + run, running: false }
      calls[0]!.resolve(survivorPage)
      const results = await Promise.all(texts)
      const abortedTexts = results.slice(0, abortCount).map(r => r.ok ? 'unexpected-ok' : r.message)
      const survivorOk = results.slice(abortCount).every(r => { const v: unknown = r.ok ? r.value : undefined; return r.ok && v === survivorPage })
      // Then every aborted subset rejected with abort error and every survivor got the shared page
      expect(abortedTexts).toEqual(Array.from({ length: abortCount }, () => 'operation aborted'))
      expect(survivorOk).toBe(true)
      const refModel = (k: number, m: number, survivorsGotPage: boolean, abortedMsgs: string[]) =>
        m >= 1 && m < k && survivorsGotPage && abortedMsgs.every(t => t === 'operation aborted')
      expect(refModel(total, abortCount, survivorOk, abortedTexts)).toBe(true)
      expect(refModel(total, abortCount, false, abortedTexts)).toBe(false)
      expect(refModel(total, abortCount, survivorOk, ['wrong message'])).toBe(false)
      checked += 1
    }
    expect(checked).toBe(RUNS)
  })

  it('operator completing underlying read after all consumers aborted never runs post-read cache reconciliation', async () => {
    // Given two readers sharing one underlying read who both abort before completion
    const RUNS = 40
    const rng = createPrng(0xc11a03)
    let checked = 0
    // When both abort and the late underlying resolution arrives afterwards
    for (let run = 0; run < RUNS; run += 1) {
      const { manager, calls, state } = makeRig()
      const a = new AbortController(); const b = new AbortController()
      const pa = manager.readSession({ alias: 'lab1', sessionId: 'session-late-3', limit: 25, signal: a.signal })
      const pb = manager.readSession({ alias: 'lab1', sessionId: 'session-late-3', limit: 25, signal: b.signal })
      expect(calls.length).toBe(1)
      a.abort()
      if (rng.bool()) await drainMicrotasks()
      expect(calls[0]!.signal?.aborted).toBe(false)
      b.abort()
      await Promise.all([rejectionText(pa), rejectionText(pb)])
      const abortedBeforeLateResolve = calls[0]!.signal?.aborted ?? false
      calls[0]!.resolve({ late: true, run })
      await drainMicrotasks()
      // Then underlying signal saw abort and reconciliation side effects stayed at zero
      expect(abortedBeforeLateResolve).toBe(true)
      expect(state.reconcileCount).toBe(0)
      checked += 1
    }
    expect(checked).toBe(RUNS)
  })
})
