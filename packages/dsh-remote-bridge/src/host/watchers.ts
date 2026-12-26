// Keep one standing stream per session with a live card so a suspended phone still receives turn-end updates.

import { isTurnStartDelta, SNAPSHOT_MAX_MESSAGES } from '../core/connection.ts'
import { deltaOfFollowFrame, MessageIndex, readFollowBaseline, SpawnCallIndex, ToolCallIndex } from '../core/dsh-frames.ts'
import { failureText, withServiceUnavailableRetry } from '../core/gateway-errors.ts'
import type { LiveActivityNotifier } from '../core/liveactivity.ts'
import { pushEventOfTurnEnd, type PushNotifier, type PushSignalMeta } from '../core/push.ts'
import { followEventSeq, isSyncFollowFrame, shouldAnnounceTurnEnd } from '../core/reconcile.ts'
import { turnNumberOfEventFrame } from '../core/session-view.ts'
import type { TurnEndQuietGate } from '../core/turn-end-quiet.ts'
import { sessionAddress, wireArgs, type BridgeGateway, type GatewayPeer } from '../core/wire.ts'

export const WATCHER_LIMIT = 64
export const WATCHER_REOPEN_MS = 1_000

export interface StandingWatcherOptions {
  readonly gateway: BridgeGateway
  readonly peer: GatewayPeer
  readonly sessions: () => readonly string[]
  readonly liveActivity?: LiveActivityNotifier
  readonly push?: PushNotifier
  readonly turnEndQuiet?: TurnEndQuietGate
  readonly log: (message: string) => void
  readonly limit?: number
  readonly reopenMs?: number
  readonly maxMessages?: number
}

interface Watching {
  readonly controller: AbortController
}

// Open no standing stream when neither push path is configured.
export class StandingWatchers {
  readonly #options: StandingWatcherOptions
  readonly #open = new Map<string, Watching>()
  readonly #refused = new Set<string>()
  readonly #timers = new Set<NodeJS.Timeout>()
  #disposed = false

  constructor(options: StandingWatcherOptions) {
    this.#options = options
  }

  get size(): number {
    return this.#open.size
  }

  get enabled(): boolean {
    return this.#options.liveActivity !== undefined || this.#options.push !== undefined
  }

  sync(): void {
    if (this.#disposed || !this.enabled) return
    let wanted: readonly string[]
    try {
      wanted = this.#options.sessions()
    } catch (error) {
      this.#options.log(`watcher reconcile failed: ${failureText(error)}`)
      return
    }
    const desired = new Set(wanted)
    for (const [sessionId, watching] of this.#open) {
      if (desired.has(sessionId)) continue
      this.#open.delete(sessionId)
      watching.controller.abort()
      this.#options.log(`watcher close session=${sessionId} reason=cards-gone`)
    }
    const limit = this.#options.limit ?? WATCHER_LIMIT
    for (const sessionId of desired) {
      if (this.#open.has(sessionId)) continue
      if (this.#open.size >= limit) {
        if (!this.#refused.has(sessionId)) {
          this.#refused.add(sessionId)
          this.#options.log(`watcher refused session=${sessionId} reason=limit(${String(limit)})`)
        }
        continue
      }
      this.#watch(sessionId)
    }
  }


  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
    for (const watching of this.#open.values()) watching.controller.abort()
    this.#open.clear()
  }


  #watch(sessionId: string): void {
    const watching: Watching = { controller: new AbortController() }
    this.#open.set(sessionId, watching)
    this.#options.log(`watcher open session=${sessionId} reason=cards`)
    void this.#run(sessionId, watching).catch((error: unknown) => {


      this.#options.log(`watcher failed session=${sessionId}: ${failureText(error)}`)
    })
  }


  async #run(sessionId: string, watching: Watching): Promise<void> {
    const signal = watching.controller.signal
    let iterator: AsyncIterator<unknown>
    try {
      const stream = await withServiceUnavailableRetry(() => this.#options.gateway.stream({
        namespace: 'session',
        method: 'follow',
        args: wireArgs('session', 'follow', {
          address: sessionAddress(sessionId),



          assistantStream: true,
          maxMessages: this.#options.maxMessages ?? SNAPSHOT_MAX_MESSAGES,
        }),
        peer: this.#options.peer,
        signal,
      }))
      iterator = stream[Symbol.asyncIterator]()
    } catch (error) {
      this.#options.log(`watcher stream refused session=${sessionId}: ${failureText(error)}`)
      // Do not re-arm a refused stream; retry only after the roster changes.

      this.#settle(sessionId, watching, false)
      return
    }
    const toolCalls = new ToolCallIndex()
    const messages = new MessageIndex()


    const memory = { subagentThread: false, spawnCalls: new SpawnCallIndex() }
    let watermark = 0
    try {
      const first = await iterator.next()
      const baseline = first.done === true ? undefined : readFollowBaseline(first.value)
      if (baseline === undefined) {
        this.#options.log(`watcher stream unusable session=${sessionId}`)
        await iterator.return?.()
        this.#settle(sessionId, watching, false)
        return
      }
      watermark = baseline.cursor
      for (;;) {
        const next = await iterator.next()
        if (next.done === true) break
        if (signal.aborted) break
        if (isSyncFollowFrame(next.value)) continue
        const eventSeq = followEventSeq(next.value)
        const watermarkBefore = watermark
        if (eventSeq !== undefined && eventSeq <= watermarkBefore) continue
        if (eventSeq !== undefined) watermark = eventSeq
        const delta = deltaOfFollowFrame(next.value, toolCalls, messages, memory)
        if (delta === undefined) continue
        // Only this session's own increment proves a new turn; child and catalog events do not.


        if (delta.kind !== 'turn-end') {
          if (isTurnStartDelta(delta)) this.#options.turnEndQuiet?.noteTurnStarted(sessionId)
          continue
        }
        if (shouldAnnounceTurnEnd({ kind: delta.kind, isSync: false, eventSeq, watermark: watermarkBefore })) {
          this.#turnEnded(sessionId, delta.reason, { turn: turnNumberOfEventFrame(next.value), eventSeq })
        }
      }
    } catch (error) {
      if (!signal.aborted) this.#options.log(`watcher stream ended session=${sessionId}: ${failureText(error)}`)
    } finally {
      this.#settle(sessionId, watching)
    }
  }

  // Report through both notification and Live Activity paths so neither surface stays stale.









  #turnEnded(sessionId: string, reason: string, meta?: PushSignalMeta): void {
    try {
      const gate = this.#options.turnEndQuiet
      if (gate !== undefined) {
        gate.noteTurnEnd(sessionId, reason, meta)


        this.#options.log(`watcher turn-end session=${sessionId} reason=${reason} held=quiet-gate`)
        return
      }
      this.#options.push?.notify(pushEventOfTurnEnd(reason), sessionId, undefined, meta)
      this.#options.liveActivity?.noteTurnEnd(sessionId, reason)
      const pushed = this.#options.liveActivity?.enabled === true ? 'card' : 'notification-only'
      this.#options.log(`watcher turn-end session=${sessionId} reason=${reason} pushed=${pushed}`)
    } catch (error) {
      this.#options.log(`watcher turn-end session=${sessionId} failed: ${failureText(error)}`)
    }
  }







  #settle(sessionId: string, watching: Watching, rearm = true): void {
    watching.controller.abort()
    if (this.#open.get(sessionId) === watching) this.#open.delete(sessionId)
    if (rearm) this.#rearm(sessionId)
  }





  #rearm(sessionId: string): void {
    if (this.#disposed || this.#open.has(sessionId)) return
    let wanted = false
    try {
      wanted = this.#options.sessions().includes(sessionId)
    } catch {
      wanted = false
    }
    if (!wanted) return
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      this.sync()
    }, this.#options.reopenMs ?? WATCHER_REOPEN_MS)
    timer.unref?.()
    this.#timers.add(timer)
  }
}
