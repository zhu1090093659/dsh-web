import type { ReconcileRowFace, ReconcileSeatFace } from './seam.ts'

export interface BoardFoldContext {
  readonly requestedAt: number
  readonly watermark?: number
  readonly liveWrites?: ReadonlyMap<string, number>
  readonly tombstones?: ReadonlySet<string>
  readonly pathDropped?: ReadonlySet<string>
}

export type BoardAnswerShape<T extends ReconcileRowFace> =
  | { readonly mode: 'reset'; readonly rows: readonly T[]; readonly revision?: number }
  | { readonly mode: 'delta'; readonly changed: readonly T[]; readonly removed: readonly string[]; readonly revision?: number }

export interface BoardFoldResult<T extends ReconcileRowFace> {
  readonly rows: T[]
  readonly tombstones: ReadonlySet<string>
  readonly pathDropped: ReadonlySet<string>
  readonly watermark: number
}

// Fold a fetched board answer into live rows: delta removed ids are tombstones, and a reset reconciles recency without dropping live rows.
export function foldBoardSnapshotAnswer<T extends ReconcileRowFace>(
  prev: readonly T[] | undefined,
  answer: BoardAnswerShape<T>,
  context: BoardFoldContext,
  reconcile: ReconcileSeatFace,
): BoardFoldResult<T> {
  const tombstones = new Set(context.tombstones ?? [])
  const pathDropped = new Set(context.pathDropped ?? [])
  const watermark = Math.max(context.watermark ?? 0, answer.revision ?? 0)
  if (answer.mode === 'delta') {
    for (const id of answer.removed) tombstones.add(id)
    let rows = (prev ?? []).filter(row => !tombstones.has(row.id))
    for (const row of answer.changed) {
      if (tombstones.has(row.id)) continue
      const existing = rows.find(item => item.id === row.id)
      const liveTime = context.liveWrites?.get(row.id)
      if (existing !== undefined && liveTime !== undefined && liveTime > context.requestedAt) continue
      rows = reconcile.mergeLiveRow(rows, row).rows
    }
    return { rows, tombstones, pathDropped, watermark }
  }
  const reconciled = reconcile.reconcileSnapshot(prev, answer.rows, {
    requestedAt: context.requestedAt,
    ...(context.liveWrites === undefined ? {} : { liveWrites: context.liveWrites }),
    tombstones,
  })
  for (const id of reconciled.dropped) pathDropped.add(id)
  return { rows: reconciled.rows, tombstones, pathDropped, watermark }
}

// Claim an optimistic row using board.apply correlation fields and the matching server row.
export function claimAppliedBoardRow<T extends ReconcileRowFace>(
  prev: readonly T[],
  serverRows: readonly T[],
  correlation: { readonly rowId?: string; readonly optimisticId?: string },
  reconcile: ReconcileSeatFace,
): T[] {
  const target = correlation.rowId === undefined ? undefined : serverRows.find(row => row.id === correlation.rowId)
  if (target === undefined) return prev.slice()
  const claim = correlation.optimisticId ?? target.optimisticId
  const tagged: T = claim === undefined || target.optimisticId !== undefined ? target : { ...target, optimisticId: claim }
  return reconcile.mergeLiveRow(prev, tagged).rows
}

export interface BoardChangeFeedOptions {
  readonly revision: () => number | undefined
  readonly publish: (revision: number) => void
}

export class BoardChangeFeed {
  readonly #options: BoardChangeFeedOptions
  #scheduled = false
  #disposed = false

  constructor(options: BoardChangeFeedOptions) {
    this.#options = options
  }

  // Read the revision at delivery so the whole notification wave publishes the latest state.
  queue(): void {
    if (this.#scheduled || this.#disposed) return
    this.#scheduled = true
    queueMicrotask(() => {
      this.#scheduled = false
      if (this.#disposed) return
      const revision = this.#options.revision()
      if (revision === undefined) return
      this.#options.publish(revision)
    })
  }

  dispose(): void {
    this.#disposed = true
  }
}
