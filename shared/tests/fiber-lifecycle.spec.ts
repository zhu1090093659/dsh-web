import { describe, expect, it } from 'vitest'
import {
  bindFiberAbort,
  combineAbortSignals,
  readFiberSignal,
  runAsFiberTask,
  tryRunAsFiberTask,
} from '../host/fiber-lifecycle.ts'

describe('shared fiber lifecycle helpers', () => {
  it('host plugin reads fiber.signal only when it exposes an AbortSignal shape', () => {
    // Given contexts with a valid signal, an invalid signal, and no fiber
    const controller = new AbortController()

    // When readFiberSignal inspects each context
    const valid = readFiberSignal({ fiber: { signal: controller.signal } })
    const invalid = readFiberSignal({ fiber: { signal: {} } })
    const absent = readFiberSignal({})

    // Then only the valid AbortSignal is returned
    expect([valid, invalid, absent]).toEqual([controller.signal, undefined, undefined])
  })

  it('host plugin aborts a bound controller when fiber.signal fires or is already aborted', () => {
    // Given a live fiber signal and an already-aborted fiber signal
    const live = new AbortController()
    const bound = new AbortController()
    const detach = bindFiberAbort({ fiber: { signal: live.signal } }, bound)
    const stopped = new AbortController()
    stopped.abort(new Error('already unloading'))
    const preBound = new AbortController()

    // When both controllers are bound and the live signal later aborts
    bindFiberAbort({ fiber: { signal: stopped.signal } }, preBound)
    const beforeAbort = bound.signal.aborted
    live.abort(new Error('unload now'))
    detach()

    // Then pre-aborted binds immediately and live binds follow the later abort
    expect([preBound.signal.aborted, beforeAbort, bound.signal.aborted]).toEqual([true, false, true])
  })

  it('host plugin combines optional abort signals and skips inactive fiber tasks', async () => {
    // Given two abort controllers and contexts with live, aborted, and inactive fibers
    const first = new AbortController()
    const second = new AbortController()
    const combined = combineAbortSignals(undefined, first.signal, second.signal)
    second.abort()
    let calls = 0
    const liveCtx = {
      fiber: {
        task: <T>(callback: () => Promise<T> | T) => {
          calls += 1
          return Promise.resolve(callback())
        },
      },
    }
    const aborted = new AbortController()
    aborted.abort()
    const inactiveCtx = {
      fiber: {
        task: () => Promise.reject(Object.assign(new Error('inactive'), { code: 'INACTIVE_EFFECT' })),
      },
    }
    const notLiveCtx = {
      fiber: {
        task: () => Promise.reject(Object.assign(new Error('not live'), { code: 'NOT_LIVE' })),
      },
    }
    const disposedErrCtx = {
      fiber: {
        task: () => Promise.reject(Object.assign(new Error('disposed'), { code: 'DISPOSED' })),
      },
    }
    const notLiveFlagCtx = { fiber: { isLive: false, task: liveCtx.fiber.task } }
    const disposedFlagCtx = { fiber: { isDisposed: true, task: liveCtx.fiber.task } }

    // When signals are combined and tasks run under each fiber state
    const tracked = await runAsFiberTask(liveCtx, async () => 'done')
    const plain = await runAsFiberTask({}, async () => 'fallback')
    const skippedAborted = await tryRunAsFiberTask({ fiber: { signal: aborted.signal, task: liveCtx.fiber.task } }, async () => 'nope')
    const skippedInactive = await tryRunAsFiberTask(inactiveCtx, async () => 'nope')
    const skippedNotLive = await tryRunAsFiberTask(notLiveCtx, async () => 'nope')
    const skippedDisposedErr = await tryRunAsFiberTask(disposedErrCtx, async () => 'nope')
    const skippedNotLiveFlag = await tryRunAsFiberTask(notLiveFlagCtx, async () => 'nope')
    const skippedDisposedFlag = await tryRunAsFiberTask(disposedFlagCtx, async () => 'nope')

    // Then abort propagates, live work is tracked, and inactive fibers return undefined
    expect([combined?.aborted, tracked, plain, calls, skippedAborted, skippedInactive, skippedNotLive, skippedDisposedErr, skippedNotLiveFlag, skippedDisposedFlag]).toEqual([true, 'done', 'fallback', 1, undefined, undefined, undefined, undefined, undefined, undefined])
    await expect(tryRunAsFiberTask(liveCtx, async () => { throw new Error('real fault') })).rejects.toThrow('real fault')
  })
})
