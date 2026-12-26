export const VANISH_GUARD_WINDOW_MS = 600_000
export const PENDING_REPLACEMENT_TTL_MS = 300_000
export const LEDGER_MAX_ENTRIES = 1000
export const VANISH_GUARD_TELEMETRY_EVENT = 'thread_messages_vanish_guard_triggered'
export const OPTIMISTIC_ID_PREFIX = 'optimistic-'

export interface LedgerRow {
  readonly id: string
  readonly optimisticId?: string
  readonly slotId?: string
  readonly depth?: number
  readonly role?: string
}

export type SnapshotApplication = 'reconcile' | 'block' | 'cache-metadata'

export interface SnapshotApplicationInput {
  readonly isGenuineFetch: boolean
  readonly hasLiveState: boolean
  readonly isHandshake: boolean
}

export interface GenuineFetchInput {
  readonly requestedAt: number | undefined
  readonly entryFence: number
  readonly lastAppliedRequestedAt?: number | undefined
  readonly scopeMatches?: boolean | undefined
}

export interface ReconcileSnapshotOptions {
  // Capture before starting the fetch; reading the clock at arrival lets an old snapshot erase newer live writes.
  readonly requestedAt: number
  readonly liveWrites?: ReadonlyMap<string, number> | undefined
  readonly tombstones?: ReadonlySet<string> | undefined
}

export interface MergeRowResult<T extends LedgerRow> {
  readonly rows: T[]
  readonly dropped: string[]
}

export interface BufferedLiveItem<T> {
  readonly seq: number
  readonly row: T
  readonly tombstone?: boolean | undefined
}

export interface ResetBaselineInput<T extends LedgerRow> {
  readonly baseline: readonly T[]
  readonly baselineWatermark: number
  readonly prevWatermark?: number | undefined
  readonly tombstones?: ReadonlySet<string> | undefined
  readonly buffered?: readonly BufferedLiveItem<T>[] | undefined
}

export interface ResetBaselineResult<T extends LedgerRow> {
  readonly watermark: number
  readonly rows: T[]
}

export interface TurnEndSignalInput {
  readonly kind: string
  readonly isSync?: boolean | undefined
  readonly eventSeq?: number | null | undefined
  readonly watermark?: number | null | undefined
}

export interface VanishGuardTelemetry {
  readonly event: string
  readonly ids: readonly string[]
  readonly count: number
  readonly at: number
}

export interface VanishGuardOptions {
  readonly now: number
  readonly liveWrites?: ReadonlyMap<string, number> | undefined
  readonly tombstones?: ReadonlySet<string> | undefined
  readonly pathDropped?: ReadonlySet<string> | undefined
  readonly pendingReplacements?: ReadonlyMap<string, number> | undefined
  readonly windowMs?: number | undefined
  readonly pendingTtlMs?: number | undefined
  readonly report?: ((event: VanishGuardTelemetry) => void) | undefined
}

export interface VanishGuardResult<T extends LedgerRow> {
  readonly rows: T[]
  readonly restored: string[]
  readonly telemetry: VanishGuardTelemetry | undefined
}

export interface ReconcileSeat {
  uiRowKey(row: LedgerRow): string
  isOptimisticRow(row: LedgerRow): boolean
  isFreshFetch(requestedAt: number | undefined, entryFence: number): boolean
  isGenuineFetch(input: GenuineFetchInput): boolean
  decideSnapshotApplication(input: SnapshotApplicationInput): SnapshotApplication
  applyCacheMetadata<T extends LedgerRow>(prevRows: readonly T[] | undefined, cachedRows: readonly T[], tombstones?: ReadonlySet<string>): readonly T[]
  mergeLiveRow<T extends LedgerRow>(prev: readonly T[], incoming: T): MergeRowResult<T>
  reconcileSnapshot<T extends LedgerRow>(prev: readonly T[] | undefined, snapshot: readonly T[], options: ReconcileSnapshotOptions): MergeRowResult<T>
  reconcileResetBaseline<T extends LedgerRow>(input: ResetBaselineInput<T>): ResetBaselineResult<T>
  shouldAnnounceTurnEnd(input: TurnEndSignalInput): boolean
  findIllegitimatelyLost<T extends LedgerRow>(prev: readonly T[], next: readonly T[], options: VanishGuardOptions): T[]
  restoreLostRows<T extends LedgerRow>(next: readonly T[], lost: readonly T[], prev?: readonly T[]): T[]
  applyVanishGuard<T extends LedgerRow>(prev: readonly T[], next: readonly T[], options: VanishGuardOptions): VanishGuardResult<T>
}

function isNonEmptyString(value: string | undefined): value is string {
  return typeof value === 'string' && value !== ''
}

function withSlot<T extends LedgerRow>(row: T, slotId: string): T {
  return { ...row, slotId }
}

function withUiKey<T extends LedgerRow>(row: T, key: string): T {
  return uiRowKey(row) === key ? row : { ...row, optimisticId: key }
}

export function uiRowKey(row: LedgerRow): string {
  return row.optimisticId ?? row.id
}

export function isOptimisticRow(row: LedgerRow): boolean {
  return row.id.startsWith(OPTIMISTIC_ID_PREFIX)
}

export function isFreshFetch(requestedAt: number | undefined, entryFence: number): boolean {
  return requestedAt !== undefined && requestedAt > entryFence
}

export function isGenuineFetch(input: GenuineFetchInput): boolean {
  if (input.scopeMatches === false) return false
  if (!isFreshFetch(input.requestedAt, input.entryFence)) return false
  return input.requestedAt !== input.lastAppliedRequestedAt
}

export function decideSnapshotApplication(input: SnapshotApplicationInput): SnapshotApplication {
  if (input.isGenuineFetch) return 'reconcile'
  if (!input.hasLiveState && !input.isHandshake) return 'block'
  return 'cache-metadata'
}

export function applyCacheMetadata<T extends LedgerRow>(
  prevRows: readonly T[] | undefined,
  cachedRows: readonly T[],
  tombstones?: ReadonlySet<string>,
): readonly T[] {
  if (prevRows !== undefined) return prevRows
  return cachedRows.filter(row => tombstones?.has(row.id) !== true)
}

export function mergeLiveRow<T extends LedgerRow>(prev: readonly T[], incoming: T): MergeRowResult<T> {
  const replaceAt = (index: number, row: T): MergeRowResult<T> => {
    const rows = prev.slice()
    rows[index] = row
    return { rows, dropped: [] }
  }
  for (let index = 0; index < prev.length; index += 1) {
    const existing = prev[index] as T
    if (existing.id !== incoming.id) continue
    let chosen = incoming
    const slot = isNonEmptyString(existing.slotId) ? existing.slotId : undefined
    if (slot !== undefined && slot !== chosen.slotId) chosen = withSlot(chosen, slot)
    return replaceAt(index, withUiKey(chosen, uiRowKey(existing)))
  }
  const claim = isNonEmptyString(incoming.optimisticId) ? incoming.optimisticId : undefined
  if (claim !== undefined) {
    for (let index = 0; index < prev.length; index += 1) {
      const candidate = prev[index] as T
      if (!isOptimisticRow(candidate)) continue
      if (candidate.id !== claim && candidate.optimisticId !== claim) continue
      let chosen = incoming
      const slot = isNonEmptyString(candidate.slotId) ? candidate.slotId : undefined
      if (slot !== undefined && slot !== chosen.slotId) chosen = withSlot(chosen, slot)
      return replaceAt(index, withUiKey(chosen, uiRowKey(candidate)))
    }
  }
  if (incoming.depth !== undefined && isNonEmptyString(incoming.role)) {
    for (let index = 0; index < prev.length; index += 1) {
      const candidate = prev[index] as T
      if (!isOptimisticRow(candidate) || candidate.depth !== incoming.depth || candidate.role !== incoming.role) continue
      let chosen = incoming
      const slot = isNonEmptyString(candidate.slotId) ? candidate.slotId : undefined
      if (slot !== undefined && slot !== chosen.slotId) chosen = withSlot(chosen, slot)
      return replaceAt(index, withUiKey(chosen, uiRowKey(candidate)))
    }
  }
  const slot = isNonEmptyString(incoming.slotId) ? incoming.slotId : undefined
  if (slot !== undefined) {
    for (let index = 0; index < prev.length; index += 1) {
      const candidate = prev[index] as T
      if (candidate.slotId !== slot || candidate.id === incoming.id) continue
      const dropped = prev.slice(index).map(row => row.id).filter(id => id !== incoming.id)
      return { rows: [...prev.slice(0, index), incoming], dropped }
    }
  }
  return { rows: [...prev, incoming], dropped: [] }
}

function mergeHeldRow<T extends LedgerRow>(rows: readonly T[], held: T, prevRows: readonly T[], prevIndex: number): T[] {
  const next = mergeLiveRow(rows, held).rows
  const last = next.length - 1
  if (next.length !== rows.length + 1 || last < 0 || next[last]?.id !== held.id) return next
  const item = next[last] as T
  for (const after of prevRows.slice(prevIndex + 1)) {
    const at = next.findIndex((row, index) => index < last && (
      row.id === after.id
      || (row.optimisticId !== undefined && row.optimisticId === after.id)
      || (after.optimisticId !== undefined && row.id === after.optimisticId)
    ))
    if (at >= 0) return [...next.slice(0, at), item, ...next.slice(at, last)]
  }
  return next
}

export function reconcileSnapshot<T extends LedgerRow>(
  prev: readonly T[] | undefined,
  snapshot: readonly T[],
  options: ReconcileSnapshotOptions,
): MergeRowResult<T> {
  const isTombstoned = (id: string): boolean => options.tombstones?.has(id) === true
  if (prev === undefined) return { rows: snapshot.filter(row => !isTombstoned(row.id)), dropped: [] }

  const prevById = new Map<string, T>()
  for (const row of prev) prevById.set(row.id, row)
  const base: T[] = []
  for (const snapRow of snapshot) {
    if (isTombstoned(snapRow.id)) continue
    const liveCopy = prevById.get(snapRow.id)
    if (liveCopy === undefined) {
      base.push(snapRow)
      continue
    }
    const liveTime = options.liveWrites?.get(snapRow.id) ?? 0
    let chosen = liveTime > options.requestedAt ? liveCopy : snapRow
    const liveSlot = isNonEmptyString(liveCopy.slotId) ? liveCopy.slotId : undefined
    if (liveSlot !== undefined && chosen.slotId !== liveSlot) chosen = withSlot(chosen, liveSlot)
    base.push(chosen)
  }

  let merged = base
  const baseIds = new Set(base.map(row => row.id))
  const baseSlots = new Set(base.map(row => row.slotId).filter(isNonEmptyString))
  const baseClaims = new Set(base.map(row => row.optimisticId).filter(isNonEmptyString))
  const dropped: string[] = []

  for (let index = 0; index < prev.length; index += 1) {
    const liveRow = prev[index] as T
    if (baseIds.has(liveRow.id) || isTombstoned(liveRow.id)) continue
    if (isOptimisticRow(liveRow)) {
      if (baseClaims.has(liveRow.id)) continue
      if (liveRow.optimisticId !== undefined && baseClaims.has(liveRow.optimisticId)) continue
      if (liveRow.slotId !== undefined && baseSlots.has(liveRow.slotId)) continue
      merged = mergeHeldRow(merged, liveRow, prev, index)
      continue
    }
    const liveTime = options.liveWrites?.get(liveRow.id) ?? 0
    if (liveTime > options.requestedAt) merged = mergeHeldRow(merged, liveRow, prev, index)
    else dropped.push(liveRow.id)
  }
  return { rows: merged, dropped }
}

export function reconcileResetBaseline<T extends LedgerRow>(input: ResetBaselineInput<T>): ResetBaselineResult<T> {
  const baselineFloor = input.baselineWatermark
  const tombstones = new Set(input.tombstones ?? [])
  const buffered = input.buffered ?? []
  for (const item of buffered) {
    if (item.tombstone === true) tombstones.add(item.row.id)
  }
  let rows = input.baseline.filter(row => !tombstones.has(row.id))
  const fresh = buffered
    .filter(item => item.seq > baselineFloor && item.tombstone !== true && !tombstones.has(item.row.id))
    .slice()
    .sort((left, right) => left.seq - right.seq)
  for (const item of fresh) rows = mergeLiveRow(rows, item.row).rows
  let watermark = Math.max(input.prevWatermark ?? 0, baselineFloor)
  for (const item of buffered) {
    if (item.seq > baselineFloor && item.seq > watermark) watermark = item.seq
  }
  return { watermark, rows }
}

export function shouldAnnounceTurnEnd(input: TurnEndSignalInput): boolean {
  if (input.isSync === true || input.kind !== 'turn-end') return false
  if (input.eventSeq !== undefined && input.eventSeq !== null && input.watermark !== undefined && input.watermark !== null) {
    return input.eventSeq > input.watermark
  }
  return true
}

export function findIllegitimatelyLost<T extends LedgerRow>(
  prev: readonly T[],
  next: readonly T[],
  options: VanishGuardOptions,
): T[] {
  const nextIds = new Set(next.map(row => row.id))
  const nextKeys = new Set(next.map(row => uiRowKey(row)))
  const nextSlots = new Set(next.map(row => row.slotId).filter(isNonEmptyString))
  const windowMs = options.windowMs ?? VANISH_GUARD_WINDOW_MS
  const pendingTtlMs = options.pendingTtlMs ?? PENDING_REPLACEMENT_TTL_MS
  const lost: T[] = []
  for (const row of prev) {
    if (nextIds.has(row.id) || nextKeys.has(uiRowKey(row))) continue
    if (isOptimisticRow(row)) continue
    if (row.slotId !== undefined && nextSlots.has(row.slotId)) continue
    if (options.tombstones?.has(row.id) === true) continue
    if (options.pathDropped?.has(row.id) === true) continue
    const pendingAt = options.pendingReplacements?.get(row.id)
    if (pendingAt !== undefined && options.now - pendingAt <= pendingTtlMs) continue
    const liveTime = options.liveWrites?.get(row.id)
    if (liveTime !== undefined && options.now - liveTime < windowMs) lost.push(row)
  }
  return lost
}

export function restoreLostRows<T extends LedgerRow>(next: readonly T[], lost: readonly T[], prev?: readonly T[]): T[] {
  let merged = next.slice()
  for (const row of lost) {
    const index = prev?.findIndex(item => item.id === row.id) ?? -1
    merged = prev !== undefined && index >= 0 ? mergeHeldRow(merged, row, prev, index) : mergeLiveRow(merged, row).rows
  }
  return merged
}

export function applyVanishGuard<T extends LedgerRow>(
  prev: readonly T[],
  next: readonly T[],
  options: VanishGuardOptions,
): VanishGuardResult<T> {
  const lost = findIllegitimatelyLost(prev, next, options)
  if (lost.length === 0) return { rows: next.slice(), restored: [], telemetry: undefined }
  const rows = restoreLostRows(next, lost, prev)
  const ids = lost.map(row => row.id)
  const telemetry: VanishGuardTelemetry = { event: VANISH_GUARD_TELEMETRY_EVENT, ids, count: ids.length, at: options.now }
  options.report?.(telemetry)
  return { rows, restored: ids, telemetry }
}

export function isSyncFollowFrame(frame: unknown): boolean {
  return typeof frame === 'object' && frame !== null && (frame as { sync?: unknown }).sync === true
}

export function followEventSeq(frame: unknown): number | undefined {
  if (typeof frame !== 'object' || frame === null) return undefined
  const record = frame as { type?: unknown; event?: unknown }
  if (record.type !== 'event' || typeof record.event !== 'object' || record.event === null) return undefined
  const seq = (record.event as { seq?: unknown }).seq
  return typeof seq === 'number' && Number.isFinite(seq) ? seq : undefined
}

export const remoteReconcileSeat: ReconcileSeat = {
  uiRowKey,
  isOptimisticRow,
  isFreshFetch,
  isGenuineFetch,
  decideSnapshotApplication,
  applyCacheMetadata,
  mergeLiveRow,
  reconcileSnapshot,
  reconcileResetBaseline,
  shouldAnnounceTurnEnd,
  findIllegitimatelyLost,
  restoreLostRows,
  applyVanishGuard,
}

class BoundedStamps {
  readonly #max: number
  readonly #map = new Map<string, number>()

  constructor(max: number) {
    this.#max = max
  }

  get size(): number {
    return this.#map.size
  }

  get(id: string): number | undefined {
    return this.#map.get(id)
  }

  has(id: string): boolean {
    return this.#map.has(id)
  }

  set(id: string, value: number): void {
    this.#map.set(id, value)
    while (this.#map.size > this.#max) {
      const oldest = this.#map.keys().next()
      if (oldest.done === true) break
      this.#map.delete(oldest.value)
    }
  }

  delete(id: string): void {
    this.#map.delete(id)
  }

  keys(): IterableIterator<string> {
    return this.#map.keys()
  }

  entries(): IterableIterator<[string, number]> {
    return this.#map.entries()
  }

  view(): ReadonlyMap<string, number> {
    return this.#map
  }
}

export interface RowLedgerOptions {
  readonly now: () => number
  readonly report?: (event: VanishGuardTelemetry) => void
}

export class RowLedger<T extends LedgerRow> {
  readonly #now: () => number
  readonly #report: ((event: VanishGuardTelemetry) => void) | undefined
  readonly #liveWrites = new BoundedStamps(LEDGER_MAX_ENTRIES)
  readonly #tombstones = new BoundedStamps(LEDGER_MAX_ENTRIES)
  readonly #pathDropped = new BoundedStamps(LEDGER_MAX_ENTRIES)
  readonly #pendingReplacements = new BoundedStamps(LEDGER_MAX_ENTRIES)

  constructor(options: RowLedgerOptions) {
    this.#now = options.now
    this.#report = options.report
  }

  markLiveWrite(id: string, at?: number): void {
    this.#liveWrites.set(id, at ?? this.#now())
    this.#pathDropped.delete(id)
  }

  liveWriteTime(id: string): number | undefined {
    return this.#liveWrites.get(id)
  }

  addTombstone(id: string, at?: number): void {
    this.#tombstones.set(id, at ?? this.#now())
  }

  isTombstoned(id: string): boolean {
    return this.#tombstones.has(id)
  }

  markPathDropped(id: string, at?: number): void {
    this.#pathDropped.set(id, at ?? this.#now())
  }

  isPathDropped(id: string): boolean {
    return this.#pathDropped.has(id)
  }

  markPendingReplacement(id: string, at?: number): void {
    this.#pendingReplacements.set(id, at ?? this.#now())
  }

  clearPendingReplacement(id: string): void {
    this.#pendingReplacements.delete(id)
  }

  isPendingReplacement(id: string): boolean {
    const at = this.#pendingReplacements.get(id)
    if (at === undefined) return false
    if (this.#now() - at > PENDING_REPLACEMENT_TTL_MS) {
      this.#pendingReplacements.delete(id)
      return false
    }
    return true
  }

  tombstoneIds(): ReadonlySet<string> {
    return new Set(this.#tombstones.keys())
  }

  mergeLiveRow(prev: readonly T[], incoming: T): MergeRowResult<T> {
    const result = mergeLiveRow(prev, incoming)
    this.#recordDrops(result.dropped)
    return result
  }

  reconcileSnapshot(prev: readonly T[] | undefined, snapshot: readonly T[], requestedAt: number): MergeRowResult<T> {
    const result = reconcileSnapshot(prev, snapshot, {
      requestedAt,
      liveWrites: this.#liveWrites.view(),
      tombstones: this.tombstoneIds(),
    })
    this.#recordDrops(result.dropped)
    return result
  }

  applyCacheMetadata(prevRows: readonly T[] | undefined, cachedRows: readonly T[]): readonly T[] {
    return applyCacheMetadata(prevRows, cachedRows, this.tombstoneIds())
  }

  reconcileResetBaseline(input: Omit<ResetBaselineInput<T>, 'tombstones'> & { readonly tombstones?: ReadonlySet<string> }): ResetBaselineResult<T> {
    const merged = new Set(input.tombstones ?? [])
    for (const id of this.#tombstones.keys()) merged.add(id)
    return reconcileResetBaseline({ ...input, tombstones: merged })
  }

  applyVanishGuard(prev: readonly T[], next: readonly T[]): VanishGuardResult<T> {
    const now = this.#now()
    for (const [id, at] of this.#pendingReplacements.entries()) {
      if (now - at > PENDING_REPLACEMENT_TTL_MS) this.#pendingReplacements.delete(id)
    }
    return applyVanishGuard(prev, next, {
      now,
      liveWrites: this.#liveWrites.view(),
      tombstones: this.tombstoneIds(),
      pathDropped: new Set(this.#pathDropped.keys()),
      pendingReplacements: this.#pendingReplacements.view(),
      ...(this.#report === undefined ? {} : { report: this.#report }),
    })
  }

  #recordDrops(ids: readonly string[]): void {
    if (ids.length === 0) return
    const now = this.#now()
    for (const id of ids) this.#pathDropped.set(id, now)
  }
}
