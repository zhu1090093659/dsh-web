import { describe, expect, it } from 'vitest'
import {
  RemotePredictionJobRoster,
  hasPendingPredictionJobs,
  isLiveOwnedPredictionJob,
  type PredictionJobListFrameLike,
  type PredictionJobStreamOptions,
  type PredictionJobStreamFactory,
  type PredictionJobStreamItemLike,
  type PredictionJobListOpener,
  type PredictionManagedJobStreamLike,
} from '../src/client/prediction-jobs.ts'

const EMPTY_ITERABLE: AsyncIterable<PredictionJobListFrameLike> = {
  [Symbol.asyncIterator]: () => ({
    next: () => Promise.resolve({ value: undefined, done: true as const }),
  }),
}

class FakeJobStream implements PredictionManagedJobStreamLike {
  private readonly queue: PredictionJobStreamItemLike[] = []
  private pending: PromiseWithResolvers<IteratorResult<PredictionJobStreamItemLike>> | undefined
  private finished = false
  private failure: unknown
  private hasFailure = false
  disposedCount = 0
  acceptedCount = 0

  constructor(readonly options: PredictionJobStreamOptions) {}

  [Symbol.asyncIterator](): AsyncIterator<PredictionJobStreamItemLike> {
    return {
      next: (): Promise<IteratorResult<PredictionJobStreamItemLike>> => {
        const item = this.queue.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.finished) {
          if (this.hasFailure) return Promise.reject(this.failure)
          return Promise.resolve({ value: undefined, done: true })
        }
        const pending = Promise.withResolvers<IteratorResult<PredictionJobStreamItemLike>>()
        this.pending = pending
        return pending.promise
      },
      return: (): Promise<IteratorResult<PredictionJobStreamItemLike>> => Promise.resolve({ value: undefined, done: true }),
    }
  }

  push(frame: PredictionJobListFrameLike): void {
    if (this.finished) return
    const item: PredictionJobStreamItemLike = {
      value: frame,
      accept: () => { this.acceptedCount += 1 },
    }
    const pending = this.pending
    this.pending = undefined
    if (pending !== undefined) pending.resolve({ value: item, done: false })
    else this.queue.push(item)
  }

  fail(error: unknown): void {
    if (this.finished) return
    this.finished = true
    this.hasFailure = true
    this.failure = error
    const pending = this.pending
    this.pending = undefined
    pending?.reject(error)
  }

  private end(): void {
    if (this.finished) return
    this.finished = true
    const pending = this.pending
    this.pending = undefined
    pending?.resolve({ value: undefined, done: true })
  }

  dispose(): Promise<void> {
    this.disposedCount += 1
    this.end()
    return Promise.resolve()
  }
}

function makeRosterHarness() {
  const streams: FakeJobStream[] = []
  const openedLists: Array<{ sessionId: string; signal: AbortSignal }> = []
  const openList: PredictionJobListOpener = (sessionId, signal) => {
    openedLists.push({ sessionId, signal })
    return EMPTY_ITERABLE
  }
  const createStream: PredictionJobStreamFactory = (options) => {
    const stream = new FakeJobStream(options)
    streams.push(stream)
    return stream
  }
  const roster = new RemotePredictionJobRoster(openList, createStream)
  return { roster, streams, openedLists }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

describe('RemotePredictionJobRoster', () => {
  it('user roster stays unready before a valid rows frame and becomes ready on an empty roster', async () => {
    // Given: a watched session whose roster stream has not delivered a rows frame yet
    const { roster, streams } = makeRosterHarness()
    let notifications = 0
    roster.subscribe(() => { notifications += 1 })
    const release = roster.watch('s1')
    const initial = roster.getSnapshot('s1')
    // When: non-rows or malformed frames arrive before a valid whole-set rows frame
    streams[0]?.push({ type: 'progress', jobs: [] })
    streams[0]?.push({ type: 'rows', jobs: 'invalid' })
    const beforeRows = roster.getSnapshot('s1')
    await flushMicrotasks()
    streams[0]?.push({ type: 'rows', jobs: [] })
    await flushMicrotasks()
    const afterRows = roster.getSnapshot('s1')
    // Then: only the valid rows frame marks readiness, including an explicit empty list
    expect(initial).toEqual({ ready: false, jobs: [] })
    expect(beforeRows).toEqual({ ready: false, jobs: [] })
    expect(afterRows).toEqual({ ready: true, jobs: [] })
    expect(hasPendingPredictionJobs(afterRows, 's1')).toBe(false)
    expect(streams[0]?.acceptedCount).toBe(1)
    expect(notifications).toBe(1)
    release()
  })

  it('user live job predicate counts owned non-attached jobs and fails closed on unknown states', () => {
    // Given: live, settled, unknown-status, foreign, unowned and attached job rows for session s1
    const statuses = ['running', 'stopping', 'completed', 'failed', 'killed', 'paused']
    // When: each status is evaluated as an owned job of s1
    const ownedResults = statuses.map(status => isLiveOwnedPredictionJob({ owner: 's1', status }, 's1'))
    // Then: only terminal statuses settle while every non-terminal status still blocks
    expect(ownedResults).toEqual([true, true, false, false, false, true])
    expect(isLiveOwnedPredictionJob({ status: 'running' }, 's1')).toBe(false)
    expect(isLiveOwnedPredictionJob({ owner: 'other', status: 'running' }, 's1')).toBe(false)
    expect(isLiveOwnedPredictionJob({ owner: 's1', status: 'running', attached: true }, 's1')).toBe(false)
    expect(hasPendingPredictionJobs(undefined, 's1')).toBe(true)
    expect(hasPendingPredictionJobs({ ready: false, jobs: [] }, 's1')).toBe(true)
    expect(hasPendingPredictionJobs({ ready: true, jobs: [{ owner: 's1', status: 'stopping' }] }, 's1')).toBe(true)
  })

  it('user roster shares one stream per session and isolates a new watch from stale releases', async () => {
    // Given: two watchers of the same session share one reference-counted stream
    const { roster, streams } = makeRosterHarness()
    const releaseFirst = roster.watch('s1')
    const releaseSecond = roster.watch('s1')
    streams[0]?.push({ type: 'rows', jobs: [{ owner: 's1', status: 'running' }] })
    await flushMicrotasks()
    // When: one watcher releases and then both release before a fresh watch starts
    releaseFirst()
    const afterOneRelease = { snapshot: roster.getSnapshot('s1'), disposed: streams[0]?.disposedCount }
    releaseSecond()
    releaseFirst()
    const afterAllReleased = roster.getSnapshot('s1')
    const releaseThird = roster.watch('s1')
    releaseSecond()
    // Then: release is reference-counted and an old closure cannot dispose the replacement stream
    expect(streams).toHaveLength(2)
    expect(afterOneRelease).toEqual({ snapshot: { ready: true, jobs: [{ owner: 's1', status: 'running' }] }, disposed: 0 })
    expect(afterAllReleased).toBeUndefined()
    expect(streams[0]?.disposedCount).toBe(1)
    expect(streams[1]?.disposedCount).toBe(0)
    releaseThird()
    expect(streams[1]?.disposedCount).toBe(1)
  })

  it('user roster revokes readiness while a generation reopens or carrier fails until fresh rows arrive', async () => {
    // Given: a session whose current roster reports no live jobs
    const { roster, streams, openedLists } = makeRosterHarness()
    const release = roster.watch('s1')
    streams[0]?.push({ type: 'rows', jobs: [{ owner: 's1', status: 'completed' }] })
    await flushMicrotasks()
    // When: the carrier fails and the next physical generation opens its baseline
    streams[0]?.options.carrierFailed?.(new Error('socket lost'))
    const duringOutage = hasPendingPredictionJobs(roster.getSnapshot('s1'), 's1')
    streams[0]?.options.open(new AbortController().signal)
    const duringOpen = roster.getSnapshot('s1')
    streams[0]?.push({ type: 'rows', jobs: [{ owner: 's1', status: 'running' }] })
    await flushMicrotasks()
    const withNewJob = hasPendingPredictionJobs(roster.getSnapshot('s1'), 's1')
    // Then: stale settled rows never release the gate and the replacement snapshot does
    expect(duringOutage).toBe(true)
    expect(duringOpen?.ready).toBe(false)
    expect(openedLists.map(entry => entry.sessionId)).toEqual(['s1'])
    expect(withNewJob).toBe(true)
    expect(streams[0]?.options.ended(true)).toMatchObject({ code: 'gateway/carrier-lost' })
    release()
  })

  it('user roster stream failure closes readiness and a later watch starts a fresh stream', async () => {
    // Given: a ready session roster whose stream later fails terminally
    const { roster, streams } = makeRosterHarness()
    const releaseFirst = roster.watch('s1')
    streams[0]?.push({ type: 'rows', jobs: [] })
    await flushMicrotasks()
    // When: the stream rejects its iterator and the user session is watched again
    streams[0]?.fail(new Error('terminal stream failure'))
    await flushMicrotasks()
    const afterFailure = roster.getSnapshot('s1')
    releaseFirst()
    const releaseNext = roster.watch('s1')
    streams[1]?.push({ type: 'rows', jobs: [] })
    await flushMicrotasks()
    // Then: failure fails closed, disposes once, and the fresh watch receives its own baseline
    expect(afterFailure).toEqual({ ready: false, jobs: [] })
    expect(streams[0]?.disposedCount).toBe(1)
    expect(streams).toHaveLength(2)
    expect(roster.getSnapshot('s1')).toEqual({ ready: true, jobs: [] })
    releaseNext()
  })

  it('user roster dispose closes active streams and ignores later frames or watches', async () => {
    // Given: a watched session with a subscribed listener
    const { roster, streams } = makeRosterHarness()
    let notifications = 0
    roster.subscribe(() => { notifications += 1 })
    const release = roster.watch('s1')
    // When: the roster is disposed and stale producers push or re-watch afterwards
    roster.dispose()
    streams[0]?.push({ type: 'rows', jobs: [] })
    release()
    const releaseAfterDispose = roster.watch('s2')
    releaseAfterDispose()
    await flushMicrotasks()
    // Then: no new stream starts and no state or listener survives disposal
    expect(streams).toHaveLength(1)
    expect(streams[0]?.disposedCount).toBe(1)
    expect(roster.getSnapshot('s1')).toBeUndefined()
    expect(roster.getSnapshot('s2')).toBeUndefined()
    expect(notifications).toBe(0)
  })
})
