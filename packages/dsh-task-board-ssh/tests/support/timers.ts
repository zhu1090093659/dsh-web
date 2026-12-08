import type { HostTimerFace } from '../../src/host/timers.ts'

export interface ManualTimers {
  face: HostTimerFace
  advance(ms: number): void
  armed(): number
  dispose(): void
}

interface ArmedTimer {
  dueAt: number
  every?: number
  callback: () => void
}

export function createManualTimers(start = 0): ManualTimers {
  let now = start
  let sequence = 0
  const armed = new Map<number, ArmedTimer>()

  const face: HostTimerFace = {
    timeout(callback, delay) {
      sequence += 1
      const id = sequence
      armed.set(id, { dueAt: now + Math.max(0, delay), callback })
      return () => { armed.delete(id) }
    },
    interval(callback, delay) {
      sequence += 1
      const id = sequence
      const every = Math.max(1, delay)
      armed.set(id, { dueAt: now + every, every, callback })
      return () => { armed.delete(id) }
    },
  }

  return {
    face,
    advance(ms) {
      const target = now + Math.max(0, ms)
      for (;;) {
        let nextId: number | undefined
        let next: ArmedTimer | undefined
        for (const [id, timer] of armed) {
          if (timer.dueAt > target) continue
          if (next === undefined || timer.dueAt < next.dueAt) {
            nextId = id
            next = timer
          }
        }
        if (next === undefined || nextId === undefined) break
        now = next.dueAt
        if (next.every === undefined) armed.delete(nextId)
        else next.dueAt = now + next.every
        next.callback()
      }
      now = target
    },
    armed: () => armed.size,
    dispose: () => { armed.clear() },
  }
}

export async function flush(turns = 60): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
}
