export interface PredictionJobItemLike {
  readonly owner?: unknown
  readonly status?: unknown
  readonly attached?: unknown
}

export interface PredictionJobListFrameLike {
  readonly type?: unknown
  readonly jobs?: unknown
}

export interface PredictionJobRosterSnapshot {
  readonly ready: boolean
  readonly jobs: readonly PredictionJobItemLike[]
}

export interface PredictionJobRosterLike {
  getSnapshot(sessionId: string): PredictionJobRosterSnapshot | undefined
  watch(sessionId: string): () => void
  subscribe(listener: () => void): () => void
}

export interface PredictionJobStreamItemLike {
  readonly value: PredictionJobListFrameLike
  accept(): void
}

export interface PredictionManagedJobStreamLike extends AsyncIterable<PredictionJobStreamItemLike> {
  dispose(): Promise<void>
}

export interface PredictionJobStreamOptions {
  readonly name: string
  readonly open: (signal: AbortSignal) => AsyncIterable<PredictionJobListFrameLike>
  readonly ended: (accepted: boolean) => Error
  readonly carrierFailed?: (error: unknown) => void
}

export type PredictionJobStreamFactory = (options: PredictionJobStreamOptions) => PredictionManagedJobStreamLike
export type PredictionJobListOpener = (sessionId: string, signal: AbortSignal) => AsyncIterable<PredictionJobListFrameLike>

interface JobWatchEntry {
  refs: number
  stopped: boolean
  snapshot: PredictionJobRosterSnapshot
  stream: PredictionManagedJobStreamLike | undefined
}

function isJobItem(value: unknown): value is PredictionJobItemLike {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isLiveOwnedPredictionJob(job: PredictionJobItemLike, sessionId: string): boolean {
  if (!isJobItem(job) || job.owner !== sessionId || job.attached === true) return false
  return job.status !== 'completed' && job.status !== 'killed' && job.status !== 'failed'
}

export function hasPendingPredictionJobs(snapshot: PredictionJobRosterSnapshot | undefined, sessionId: string): boolean {
  if (snapshot === undefined || !snapshot.ready) return true
  return snapshot.jobs.some(job => isLiveOwnedPredictionJob(job, sessionId))
}

/**
 * Reference-counted official job.list roster over the Gateway reconnecting stream.
 * Readiness is true only after a whole-set rows frame in the current physical
 * generation, because an empty roster carries no persistent marker of its own.
 */
export class RemotePredictionJobRoster implements PredictionJobRosterLike {
  private readonly entries = new Map<string, JobWatchEntry>()
  private readonly listeners = new Set<() => void>()
  private closed = false

  constructor(
    private readonly openList: PredictionJobListOpener,
    private readonly createStream: PredictionJobStreamFactory,
  ) {}

  getSnapshot(sessionId: string): PredictionJobRosterSnapshot | undefined {
    return this.entries.get(sessionId)?.snapshot
  }

  watch(sessionId: string): () => void {
    if (this.closed || sessionId === '') return () => {}
    let entry = this.entries.get(sessionId)
    if (entry === undefined || entry.stopped) entry = this.start(sessionId)
    const activeEntry = entry
    activeEntry.refs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      activeEntry.refs -= 1
      if (activeEntry.refs > 0) return
      if (this.entries.get(sessionId) === activeEntry) this.entries.delete(sessionId)
      activeEntry.stopped = true
      this.setSnapshot(activeEntry, false, [])
      this.disposeEntryStream(activeEntry)
    }
  }

  subscribe(listener: () => void): () => void {
    if (this.closed) return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    const open = [...this.entries.values()]
    this.entries.clear()
    for (const entry of open) {
      entry.stopped = true
      this.setSnapshot(entry, false, [])
      this.disposeEntryStream(entry)
    }
    this.listeners.clear()
  }

  private start(sessionId: string): JobWatchEntry {
    const entry: JobWatchEntry = {
      refs: 0,
      stopped: false,
      snapshot: { ready: false, jobs: [] },
      stream: undefined,
    }
    this.entries.set(sessionId, entry)
    try {
      entry.stream = this.createStream({
        name: 'liangshen prediction job rows ' + sessionId,
        open: (signal) => {
          this.markStale(entry)
          return this.openList(sessionId, signal)
        },
        ended: accepted => Object.assign(
          new Error(accepted
            ? 'job roster ' + sessionId + ' ended before release'
            : 'job roster ' + sessionId + ' ended before its first frame'),
          { code: 'gateway/carrier-lost' },
        ),
        carrierFailed: () => { this.markStale(entry) },
      })
      void this.consume(sessionId, entry, entry.stream)
    } catch {
      entry.stopped = true
      this.setSnapshot(entry, false, [])
      this.disposeEntryStream(entry)
    }
    return entry
  }

  private async consume(sessionId: string, entry: JobWatchEntry, stream: PredictionManagedJobStreamLike): Promise<void> {
    try {
      for await (const item of stream) {
        if (entry.stopped || this.closed) return
        const frame = item.value
        if (!isJobItem(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) continue
        const jobs = frame.jobs.filter(isJobItem)
        item.accept()
        if (entry.stopped || this.closed) return
        this.setSnapshot(entry, true, jobs)
        this.emit()
      }
    } catch {
    } finally {
      if (!entry.stopped && !this.closed) {
        entry.stopped = true
        this.setSnapshot(entry, false, [])
        this.emit()
      }
      this.disposeEntryStream(entry)
    }
  }

  private markStale(entry: JobWatchEntry): void {
    if (entry.stopped || this.closed || !entry.snapshot.ready) return
    this.setSnapshot(entry, false, entry.snapshot.jobs)
    this.emit()
  }

  private setSnapshot(entry: JobWatchEntry, ready: boolean, jobs: readonly PredictionJobItemLike[]): void {
    if (entry.snapshot.ready === ready && entry.snapshot.jobs === jobs) return
    entry.snapshot = { ready, jobs }
  }

  private disposeEntryStream(entry: JobWatchEntry): void {
    const stream = entry.stream
    if (stream === undefined) return
    entry.stream = undefined
    try {
      void stream.dispose().catch(() => {})
    } catch {}
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try { listener() } catch {}
    }
  }
}
