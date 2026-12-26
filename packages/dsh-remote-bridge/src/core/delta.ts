
import { randomBytes } from 'node:crypto'
import { remoteReconcileSeat, type ReconcileSeat } from './reconcile.ts'

export const ROSTER_DELTA_MAX_ROWS = 5000
export const BOARD_DELTA_MAX_ROWS = 2000

export const DELTA_CHANGED_RATIO = 0.6

// Bind tokens to this boot so a token from another process cannot select a delta base.
const BOOT_ID = randomBytes(8).toString('hex')

export interface DeltaRow {
  readonly id: string
}

export type DeltaAnswer<T> =
  | {
    readonly mode: 'reset'
    readonly token: string
    readonly rows: readonly T[]
  }
  | {
    readonly mode: 'delta'
    readonly token: string
    readonly changed: readonly T[]
    readonly removed: readonly string[]
  }

export interface DeltaLimits {
  readonly maxRows: number
}

export class DeltaWindow<T extends DeltaRow> {
  readonly #maxRows: number
  readonly #secret = randomBytes(8).toString('hex')
  #sent = new Map<string, string>()
  #revision = 0
  #token: string | undefined

  constructor(limits: DeltaLimits) {
    this.#maxRows = limits.maxRows
  }

  answer(rows: readonly T[], since: string | undefined): DeltaAnswer<T> {
    const current = new Map<string, string>()
    for (const row of rows) {
      if (!current.has(row.id) && current.size >= this.#maxRows) return this.#forget(rows)
      current.set(row.id, JSON.stringify(row))
    }
    // Accept only tokens issued by this window; any other base must reset.
    if (since === undefined || this.#token === undefined || since !== this.#token) {
      return this.#reset(rows, current)
    }
    const changed: T[] = []
    for (const row of rows) if (this.#sent.get(row.id) !== current.get(row.id)) changed.push(row)
    const removed: string[] = []
    for (const id of this.#sent.keys()) if (!current.has(id)) removed.push(id)
    if (changed.length > DELTA_CHANGED_RATIO * rows.length) return this.#reset(rows, current)
    this.#sent = current
    return { mode: 'delta', token: this.#nextToken(), changed, removed }
  }

  #reset(rows: readonly T[], current: Map<string, string>): DeltaAnswer<T> {
    this.#sent = current
    return { mode: 'reset', token: this.#nextToken(), rows }
  }

  #forget(rows: readonly T[]): DeltaAnswer<T> {
    this.#sent.clear()
    this.#token = undefined
    this.#revision += 1
    return { mode: 'reset', token: '', rows }
  }

  #nextToken(): string {
    this.#revision += 1
    this.#token = `d1.${BOOT_ID}.${this.#secret}.${this.#revision}`
    return this.#token
  }
}








export class RemoteBridgeDeltas {
  readonly #windows = new Map<string, DeltaWindow<DeltaRow>>()
  readonly reconcile: ReconcileSeat = remoteReconcileSeat






  window<T extends DeltaRow>(key: string, limits: DeltaLimits): DeltaWindow<T> {
    const known = this.#windows.get(key)
    if (known !== undefined) return known as DeltaWindow<T>
    const created = new DeltaWindow<T>(limits)
    this.#windows.set(key, created as unknown as DeltaWindow<DeltaRow>)
    return created
  }








  drop(key: string): void {
    this.#windows.delete(key)
  }


  clear(): void {
    this.#windows.clear()
  }
}
