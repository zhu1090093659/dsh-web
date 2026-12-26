// Resolve both services structurally so this package works across versions or when either service is absent.

export const REMOTE_BRIDGE_SERVICE = 'remoteBridge'

export const BOARD_SERVICE = 'taskBoard'

export interface ServiceSeat {
  get(name: string): unknown
}

export interface BoardSnapshotFace {
  readonly revision: number
  readonly [key: string]: unknown
}

// Keep the host face narrow: remote clients reach the ledger only through these members.
export interface BoardFace {
  snapshot(): BoardSnapshotFace
  apply(requestId: string, action: Readonly<Record<string, unknown>>, initiator?: string): unknown
  subscribe(listener: () => void): () => void
  modelCatalogOptions(): Promise<unknown>
}

export type BoardMethodResult =
  | { readonly ok: true; readonly r?: unknown }
  | { readonly ok: false; readonly code: string; readonly msg: string }

export interface DeltaRowFace {
  readonly id: string
}

export type DeltaAnswerFace<T> =
  | { readonly mode: 'reset'; readonly token: string; readonly rows: readonly T[] }
  | { readonly mode: 'delta'; readonly token: string; readonly changed: readonly T[]; readonly removed: readonly string[] }

// The bridge owns delta rules; this package only supplies rows and wraps its answer.
export interface DeltaWindowFace<T> {
  answer(rows: readonly T[], since: string | undefined): DeltaAnswerFace<T>
}

export interface DeltaSeatFace {
  window<T extends DeltaRowFace>(key: string, limits: { readonly maxRows: number }): DeltaWindowFace<T>
  drop?(key: string): void
}

export interface ReconcileRowFace {
  readonly id: string
  readonly optimisticId?: string
  readonly slotId?: string
  readonly depth?: number
  readonly role?: string
}

export interface ReconcileOptionsFace {
  readonly requestedAt: number
  readonly liveWrites?: ReadonlyMap<string, number>
  readonly tombstones?: ReadonlySet<string>
}

export interface ResetBaselineInputFace<T extends ReconcileRowFace> {
  readonly baseline: readonly T[]
  readonly baselineWatermark: number
  readonly prevWatermark?: number
  readonly tombstones?: ReadonlySet<string>
  readonly buffered?: readonly { seq: number; row: T; tombstone?: boolean }[]
}

export interface VanishGuardOptionsFace {
  readonly now: number
  readonly liveWrites?: ReadonlyMap<string, number>
  readonly tombstones?: ReadonlySet<string>
  readonly pathDropped?: ReadonlySet<string>
  readonly pendingReplacements?: ReadonlyMap<string, number>
}

export interface ReconcileSeatFace {
  uiRowKey(row: ReconcileRowFace): string
  applyCacheMetadata<T extends ReconcileRowFace>(prevRows: readonly T[] | undefined, cachedRows: readonly T[], tombstones?: ReadonlySet<string>): readonly T[]
  mergeLiveRow<T extends ReconcileRowFace>(prev: readonly T[], incoming: T): { rows: T[]; dropped: string[] }
  reconcileSnapshot<T extends ReconcileRowFace>(prev: readonly T[] | undefined, snapshot: readonly T[], options: ReconcileOptionsFace): { rows: T[]; dropped: string[] }
  reconcileResetBaseline<T extends ReconcileRowFace>(input: ResetBaselineInputFace<T>): { watermark: number; rows: T[] }
  applyVanishGuard<T extends ReconcileRowFace>(prev: readonly T[], next: readonly T[], options: VanishGuardOptionsFace): { rows: T[]; restored: string[]; telemetry: { event: string; ids: readonly string[]; count: number; at: number } | undefined }
  decideSnapshotApplication(input: { isGenuineFetch: boolean; hasLiveState: boolean; isHandshake: boolean }): 'reconcile' | 'block' | 'cache-metadata'
  isGenuineFetch(input: { requestedAt: number | undefined; entryFence: number; lastAppliedRequestedAt?: number; scopeMatches?: boolean }): boolean
}

export interface BoardCall {
  readonly connectionId: string
  // Older bridges omit this seat; absence means no declared capabilities.
  readonly declares?: (capability: string) => boolean
  readonly deltas?: DeltaSeatFace
  readonly reconcile?: ReconcileSeatFace
}

export type BoardMethodHandler = (
  payload: Readonly<Record<string, unknown>>,
  call: BoardCall,
) => BoardMethodResult | Promise<BoardMethodResult>

export interface RemoteBridgeSeat {
  registerMethods(table: {
    readonly capability?: string
    readonly methods: Readonly<Record<string, BoardMethodHandler>>
  }): () => void
  broadcast(topic: string, payload: unknown, capability?: string): number
}

function serviceOf(seat: ServiceSeat, name: string): Record<string, unknown> | undefined {
  let value: unknown
  try {
    value = seat.get(name)
  } catch {
    return undefined
  }
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

export function boardFaceOf(seat: ServiceSeat): BoardFace | undefined {
  const face = serviceOf(seat, BOARD_SERVICE)
  if (face === undefined) return undefined
  if (typeof face.snapshot !== 'function'
    || typeof face.apply !== 'function'
    || typeof face.subscribe !== 'function'
    || typeof face.modelCatalogOptions !== 'function') return undefined
  return face as unknown as BoardFace
}

export function remoteBridgeSeatOf(seat: ServiceSeat): RemoteBridgeSeat | undefined {
  const face = serviceOf(seat, REMOTE_BRIDGE_SERVICE)
  if (face === undefined) return undefined
  if (typeof face.registerMethods !== 'function' || typeof face.broadcast !== 'function') return undefined
  return face as unknown as RemoteBridgeSeat
}

// The board has no revision-only read, so each change wave pays one snapshot clone.
export function revisionOf(face: BoardFace): number | undefined {
  try {
    const snapshot = face.snapshot()
    return typeof snapshot?.revision === 'number' ? snapshot.revision : undefined
  } catch {
    return undefined
  }
}
