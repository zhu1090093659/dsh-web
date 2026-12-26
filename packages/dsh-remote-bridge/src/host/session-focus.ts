import { applyReadingFrameToMap, isSessionViewedInFocusedWindow, noteSessionTurnEndInMap, type SessionViewState } from '../core/session-view.ts'

interface ReadingServiceLike {
  follow?: (signal: AbortSignal) => AsyncIterable<unknown>
}

interface EventBusLike {
  on?: (event: string, listener: (session: unknown, event: unknown) => void) => unknown
  get?: (name: string) => unknown
}

export class SessionFocusTracker {
  readonly #records = new Map<string, SessionViewState>()
  readonly #controller = new AbortController()
  readonly #log: (message: string) => void
  #ready = false
  #disposed = false
  #offEvent: (() => void) | undefined

  constructor(ctx: unknown, log: (message: string) => void = () => undefined) {
    this.#log = log
    const bus = (ctx !== null && typeof ctx === 'object' ? ctx : {}) as EventBusLike
    if (typeof bus.on === 'function') {
      try {
        const off = bus.on('session/event', (session, event) => {
          const row = session !== null && typeof session === 'object' ? session as { id?: unknown } : undefined
          const ev = event !== null && typeof event === 'object' ? event as { type?: unknown; data?: unknown } : undefined
          if (row === undefined || typeof row.id !== 'string' || ev === undefined || ev.type !== 'turn/end') return
          const data = ev.data !== null && typeof ev.data === 'object' ? ev.data as { turn?: unknown } : undefined
          const turn = data !== undefined && typeof data.turn === 'number' ? data.turn : undefined
          noteSessionTurnEndInMap(this.#records, row.id, turn)
        })
        if (typeof off === 'function') this.#offEvent = off as () => void
      } catch {
        this.#offEvent = undefined
      }
    }
    const service = this.#readingService(bus)
    if (service !== undefined && typeof service.follow === 'function') {
      const follow = service.follow.bind(service)
      void this.#consume(follow)
    }
  }

  get ready(): boolean {
    return this.#ready
  }

  isViewed(sessionId: string): boolean {
    if (this.#disposed || !this.#ready) return false
    return isSessionViewedInFocusedWindow(this.#records.get(sessionId), true)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#controller.abort()
    try { this.#offEvent?.() } catch { /* listener already detached */ }
    this.#offEvent = undefined
    this.#records.clear()
  }

  #readingService(bus: EventBusLike): ReadingServiceLike | undefined {
    if (typeof bus.get !== 'function') return undefined
    try {
      const value = bus.get('sessionStatus')
      return value !== null && typeof value === 'object' ? value as ReadingServiceLike : undefined
    } catch {
      return undefined
    }
  }

  async #consume(follow: (signal: AbortSignal) => AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const frame of follow(this.#controller.signal)) {
        if (this.#disposed || this.#controller.signal.aborted) break
        if (!applyReadingFrameToMap(this.#records, frame)) continue
        if (frame !== null && typeof frame === 'object' && (frame as { type?: unknown }).type === 'baseline') this.#ready = true
      }
    } catch (error) {
      if (!this.#disposed && !this.#controller.signal.aborted) this.#log('session focus reading follow failed: ' + String(error))
    }
  }
}
