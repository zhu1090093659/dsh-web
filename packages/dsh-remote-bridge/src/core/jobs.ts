// Read only the host registry's owner-fenced scopes; keep host status strings verbatim and never publish job output.

import { failureText } from './gateway-errors.ts'

// Omit output and spill paths so the projection cannot publish job bytes.
export interface JobViewLike {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly status: string
  readonly startedAt: number
  readonly finishedAt?: number
}

export interface JobEventLike {
  readonly type: string
  readonly job?: JobViewLike
  readonly owner?: string
}

export type JobEventFilterLike = { readonly owners: 'all' | 'scope' } | { readonly owner: string }

export interface JobEventsFace {
  subscribe(filter: JobEventFilterLike, listener: (event: JobEventLike) => void): () => void
}

export interface JobRegistryFace {
  list(caller?: string): readonly JobViewLike[]
  readonly events: JobEventsFace
}

export type JobScope = 'session' | 'unowned'

export interface JobRow {
  readonly id: string
  readonly kind: string
  readonly status: string
  readonly label?: string
  readonly ownerSessionId?: string
  readonly startedAt?: number
  readonly finishedAt?: number
}

export interface JobsPayload {
  readonly sessionId?: string
  readonly scope: JobScope
  readonly jobs: readonly JobRow[]
}

export const JOBS_FLUSH_MS = 100

export const JOBS_MAX_ROWS = 200

export function projectJob(job: JobViewLike): JobRow | undefined {
  if (typeof job.id !== 'string' || job.id === '') return undefined
  return {
    id: job.id,
    kind: typeof job.kind === 'string' ? job.kind : '',
    status: typeof job.status === 'string' ? job.status : '',
    ...(typeof job.label === 'string' && job.label !== '' ? { label: job.label } : {}),
    ...(typeof job.owner === 'string' && job.owner !== '' ? { ownerSessionId: job.owner } : {}),
    ...(Number.isFinite(job.startedAt) ? { startedAt: job.startedAt } : {}),
    ...(Number.isFinite(job.finishedAt) ? { finishedAt: job.finishedAt } : {}),
  }
}

export function projectJobs(jobs: readonly JobViewLike[]): readonly JobRow[] {
  const rows: JobRow[] = []
  for (const job of jobs) {
    const row = projectJob(job)
    if (row !== undefined) rows.push(row)
    if (rows.length >= JOBS_MAX_ROWS) break
  }
  return rows
}

export function scopeKey(sessionId?: string): string {
  return sessionId === undefined ? 'unowned' : `session:${sessionId}`
}










export function inScope(owner: string | undefined, sessionId?: string): boolean {
  if (sessionId === undefined) return owner === undefined
  return owner === undefined || owner === sessionId
}


interface ScopeWatch {
  readonly sessionId: string | undefined
  readonly key: string

  readonly listeners: Set<(payload: JobsPayload) => void>

  timer: NodeJS.Timeout | undefined
}


export interface JobRosterOptions {

  readonly faces: () => { readonly jobs?: JobRegistryFace | undefined }
  readonly log: (message: string) => void

  readonly flushMs?: number
}











export class JobRoster {
  readonly #options: JobRosterOptions
  readonly #flushMs: number
  readonly #watches = new Map<string, ScopeWatch>()
  #unsubscribe: (() => void) | undefined
  #disposed = false

  constructor(options: JobRosterOptions) {
    this.#options = options
    this.#flushMs = options.flushMs ?? JOBS_FLUSH_MS
  }


  get available(): boolean {
    return this.#face() !== undefined
  }










  read(sessionId?: string): JobsPayload | undefined {
    const face = this.#face()
    if (face === undefined) return undefined
    try {
      const jobs = face.list(sessionId)
      return {
        ...(sessionId === undefined ? {} : { sessionId }),
        scope: sessionId === undefined ? 'unowned' : 'session',
        jobs: projectJobs(Array.isArray(jobs) ? jobs : []),
      }
    } catch (error) {




      this.#options.log(`the background job roster could not be read: ${failureText(error)}`)
      return undefined
    }
  }

  // Watching requires an explicit jobs.list call; declaring the capability alone grants no subscription.










  watch(sessionId: string | undefined, listener: (payload: JobsPayload) => void): (() => void) | undefined {
    if (this.#disposed || this.#face() === undefined) return undefined
    const key = scopeKey(sessionId)
    let watch = this.#watches.get(key)
    if (watch === undefined) {
      watch = { sessionId, key, listeners: new Set(), timer: undefined }
      this.#watches.set(key, watch)
    }
    watch.listeners.add(listener)
    this.#subscribe()
    return () => { this.#unwatch(watch, listener) }
  }


  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const watch of this.#watches.values()) {
      if (watch.timer !== undefined) clearTimeout(watch.timer)
      watch.timer = undefined
    }
    this.#watches.clear()
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
  }


  #face(): JobRegistryFace | undefined {
    if (this.#disposed) return undefined
    try {
      return this.#options.faces().jobs
    } catch (error) {
      this.#options.log(`the background job registry could not be resolved: ${failureText(error)}`)
      return undefined
    }
  }


  #subscribe(): void {
    if (this.#unsubscribe !== undefined) return
    const face = this.#face()
    if (face === undefined) return
    try {
      // Subscribe to all registry events because each scope still applies the host's owner fence.


      this.#unsubscribe = face.events.subscribe({ owners: 'all' }, (event) => { this.#onEvent(event) })
    } catch (error) {
      this.#options.log(`the background job event stream could not be subscribed: ${failureText(error)}`)
    }
  }


  #onEvent(event: JobEventLike): void {
    // Ignore output events so the channel cannot become one frame per output byte.

    if (event.type === 'output') return
    const owner = event.job?.owner ?? event.owner
    for (const watch of this.#watches.values()) {
      if (inScope(owner, watch.sessionId)) this.#schedule(watch)
    }
  }


  #schedule(watch: ScopeWatch): void {
    if (watch.timer !== undefined) return
    const timer = setTimeout(() => {
      watch.timer = undefined
      this.#publish(watch)
    }, this.#flushMs)
    timer.unref?.()
    watch.timer = timer
  }


  #publish(watch: ScopeWatch): void {
    if (this.#disposed || this.#watches.get(watch.key) !== watch) return
    const payload = this.read(watch.sessionId)
    if (payload === undefined) return
    for (const listener of watch.listeners) listener(payload)
  }


  #unwatch(watch: ScopeWatch, listener: (payload: JobsPayload) => void): void {
    if (this.#watches.get(watch.key) !== watch) return
    watch.listeners.delete(listener)
    if (watch.listeners.size > 0) return
    if (watch.timer !== undefined) clearTimeout(watch.timer)
    watch.timer = undefined
    this.#watches.delete(watch.key)
    if (this.#watches.size > 0) return
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
  }
}
