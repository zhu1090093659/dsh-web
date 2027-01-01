
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  autoArchiveCandidates,
  autoDeleteSeedCandidates,
} from '../core/auto-rules.ts'
import { planDelete } from '../core/cascade.ts'
import { resolveAutoConfig, type ResolvedAutoConfig } from '../core/config.ts'
import type {
  ArchiveSessionRow,
  AutoPreviewView,
  AutoStateView,
  BatchResponse,
  InventoryView,
  OpReason,
  OpResult,
  RunStats,
  SessionPreviewView,
  WorkspaceView,
} from '../core/types.ts'
import { buildInventory, readProjcacheIndex, type BuiltInventory, type InventorySources, type ProjcacheFileEntry, type ProjcacheIndex } from './inventory.ts'
import {
  capEntries,
  deserializeAutoState,
  deserializeLedger,
  writeJsonAtomic,
  type AutoStateDocument,
  type LedgerDocument,
} from './ledger.ts'
import { DirIndexCache } from './dir-index-cache.ts'
import { TtlMemo } from './ttl-memo.ts'
import {
  assertSessionDirInsideRoot,
  canonicalSessionId,
  deleteRdbSession,
  hasOfficialSqliteMarker,
  hasRdbSession,
  indexSessionDirs,
  isSessionRdb,
  officialSqliteDbPath,
  rdbDbPaths,
  readOfficialSqliteSessionIds,
  removeSessionDir,
} from './session-files.ts'
import { dshHome as resolveDshHome } from '../dsh-home.ts'
import { combineAbortSignals, readFiberSignal, runAsFiberTask, tryRunAsFiberTask } from './fiber-lifecycle.ts'
import { archiveSession, canDeleteSessionsOf, nativeDeleteSeam, removeFromWorkspaceRows, unarchiveSeamAvailable, unarchiveSessions } from './workspace-store.ts'

export class PlanMismatchError extends Error {
  readonly plan: ReturnType<typeof planDelete>
  constructor(plan: ReturnType<typeof planDelete>) {
    super('delete plan mismatch')
    this.plan = plan
  }
}

export class BusyError extends Error {
  constructor() {
    super('another archive operation is running')
  }
}

interface DeletionReservationLike {
  delete(): Promise<void>
  release(): Promise<void>
}

interface TargetStoragePlan {
  readonly dir: string | undefined
  readonly rdbDbs: readonly string[]
}

interface SessionPersistenceDeletionFace {
  capabilities?: () => { delete?: unknown } | undefined
  reserveDeletion?: (id: string) => Promise<DeletionReservationLike>
}

type ActiveSessionPersistence = SessionPersistenceDeletionFace & {
  capabilities: () => { delete?: unknown }
  reserveDeletion: (id: string) => Promise<DeletionReservationLike>
}

function sessionPersistenceDeleteSeam(value: unknown): ActiveSessionPersistence | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const face = value as SessionPersistenceDeletionFace
  if (typeof face.capabilities !== 'function' || typeof face.reserveDeletion !== 'function') return undefined
  return face as ActiveSessionPersistence
}

/**
 * Connected target families over the inventory's parent/child edges, in
 * `targets` order. Groups are disjoint so a session selected both directly and
 * through its parent is reserved at most once, and an unreserved member never
 * leaves its family half-deleted.
 */
export function groupDeleteFamilies(rows: readonly ArchiveSessionRow[], targets: readonly string[]): string[][] {
  const targetSet = new Set(targets)
  const orderById = new Map(targets.map((id, index) => [id, index]))
  const links = new Map<string, string[]>()
  for (const row of rows) {
    if (!targetSet.has(row.id)) continue
    const neighbors = new Set<string>()
    if (row.parentId !== undefined && targetSet.has(row.parentId)) neighbors.add(row.parentId)
    for (const child of row.childIds) {
      if (targetSet.has(child)) neighbors.add(child)
    }
    links.set(row.id, [...neighbors])
  }
  const seen = new Set<string>()
  const families: string[][] = []
  for (const id of targets) {
    if (seen.has(id)) continue
    const group: string[] = []
    const queue = [id]
    seen.add(id)
    while (queue.length > 0) {
      const current = queue.shift() as string
      group.push(current)
      for (const next of links.get(current) ?? []) {
        if (seen.has(next)) continue
        seen.add(next)
        queue.push(next)
      }
    }
    group.sort((a, b) => (orderById.get(a) ?? 0) - (orderById.get(b) ?? 0))
    families.push(group)
  }
  return families
}

function persistenceErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function isDeleteUnsupported(error: unknown): boolean {
  return persistenceErrorCode(error) === 'SESSION_DELETE_UNSUPPORTED'
}

function isLockConflict(error: unknown): boolean {
  const code = persistenceErrorCode(error)
  if (code !== undefined && ['SESSION_ALREADY_OWNED', 'EBUSY', 'EAGAIN'].includes(code)) return true
  if (error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'SessionAlreadyOwnedError') return true
  const message = error instanceof Error ? error.message : String(error)
  return /already owned|write lock|already locked/i.test(message)
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)
}

interface LiveStoreFace {
  list?(): unknown[]
  get?(id: string): unknown
}

export interface ArchiveServiceOptions {
  dshHome?: string
}

const PREVIEW_MESSAGE_CAP = 6
const PREVIEW_TEXT_CAP = 400

/**
 * Ids whose archive time is unknown to the ledger even though the session is
 * archived - sessions archived from the official sidebar, which never reaches
 * this plugin. Their rows carry no `archivedAt`, so the retention clock cannot
 * start for them (`autoDeleteSeedCandidates` skips them) until something
 * records one. The order follows the row order, so a backfill is deterministic.
 *
 * Rows flagged `unreadable` or `no-data` are deliberately excluded. Those flags
 * say the plugin could not read the session's data on this pass, which is
 * usually transient (an unmounted volume, a drive that is not ready, a failed
 * read on a busy host) - the session itself is still there. Recording an
 * archive time for such a row would start a clock that ends in an
 * unrecoverable physical delete, turning a temporary read failure into
 * permanent data loss. They keep "archive time unknown" and stay outside
 * auto-delete, exactly as before this switch existed; once the data reads
 * again the flag clears and the next pass can record the time.
 */
export function observedArchiveIds(rows: readonly ArchiveSessionRow[]): string[] {
  const ids: string[] = []
  for (const row of rows) {
    if (row.archived !== true) continue
    if (row.archivedAt !== undefined) continue
    if (row.issues.includes('unreadable') || row.issues.includes('no-data')) continue
    ids.push(row.id)
  }
  return ids
}

export function projectObservedArchives(
  rows: readonly ArchiveSessionRow[],
  backfilled: ReadonlySet<string>,
  now: number,
): ArchiveSessionRow[] {
  return rows.map((row) => (backfilled.has(row.id) ? { ...row, archivedAt: now, archivedAtSource: 'observed' } : row))
}

const DIR_INDEX_TTL_MS = 2_000

const PROJCACHE_INDEX_TTL_MS = 2_000

export class ArchiveService {
  private readonly ctx: Context
  private readonly dshHome: string
  private readonly ledgerPath: string
  private readonly statePath: string

  private ledger: LedgerDocument = { version: 1, entries: {} }
  private autoState: AutoStateDocument = { version: 1 }
  private config: ResolvedAutoConfig = resolveAutoConfig(undefined)
  private readonly projcacheFiles = new Map<string, ProjcacheFileEntry | null>()
  private readonly dirIndex = new DirIndexCache({
    ttlMs: DIR_INDEX_TTL_MS,
    scan: () => indexSessionDirs(join(this.dshHome, 'sessions')),
  })
  private readonly projcacheIndex = new TtlMemo<ProjcacheIndex>({
    ttlMs: PROJCACHE_INDEX_TTL_MS,
    load: () => readProjcacheIndex(this.dshHome),
  })

  private loaded = false
  private disposed = false
  private lockHeld = false
  private readonly busy = new Set<string>()
  private cycleRunning = false
  private schedulerTimer: ReturnType<typeof setTimeout> | undefined

  constructor(ctx: Context, options: ArchiveServiceOptions = {}) {
    this.ctx = ctx
    this.dshHome = options.dshHome ?? resolveDshHome()
    this.ledgerPath = join(this.dshHome, 'dsh-session-archive', 'archive-ledger.json')
    this.statePath = join(this.dshHome, 'dsh-session-archive', 'state.json')
  }


  async start(): Promise<void> {
    const [rawLedger, rawState] = await Promise.all([
      this.readFile(this.ledgerPath),
      this.readFile(this.statePath),
    ])
    if (rawLedger !== undefined) {
      try {
        this.ledger = deserializeLedger(rawLedger)
      } catch {
        this.ledger = { version: 1, entries: {} }
      }
    }
    if (rawState !== undefined) {
      try {
        this.autoState = deserializeAutoState(rawState)
      } catch {
        this.autoState = { version: 1 }
      }
    }
    this.loaded = true
    this.armScheduler(true)
  }

  stop(): void {
    this.disposed = true
    if (this.schedulerTimer !== undefined) clearTimeout(this.schedulerTimer)
    this.schedulerTimer = undefined
  }

  applyConfig(raw: unknown): void {
    this.config = resolveAutoConfig(raw as ResolvedAutoConfig)
    if (this.loaded) this.armScheduler(false)
  }

  get autoConfig(): ResolvedAutoConfig {
    return this.config
  }

  ledgerSnapshot(): LedgerDocument {
    return this.ledger
  }


  private readFile(path: string): Promise<string | undefined> {
    return import('node:fs/promises').then((fs) => fs.readFile(path, 'utf8')).catch(() => undefined)
  }

  private async flushLedger(): Promise<void> {
    if (!this.loaded) return
    await writeJsonAtomic(this.ledgerPath, this.ledger).catch(() => {})
  }

  private async flushState(): Promise<void> {
    if (!this.loaded) return
    await writeJsonAtomic(this.statePath, this.autoState).catch(() => {})
  }


  private async recordObservedArchives(built: BuiltInventory, now: number): Promise<string[]> {
    if (!this.config.recordManualArchive) return []
    const ids = observedArchiveIds(built.rows)
    for (const id of ids) this.ledger.entries[id] = { archivedAt: now, source: 'observed' }
    if (ids.length > 0) await this.flushLedger()
    return ids
  }


  private sources(): InventorySources {
    const feed = this.serviceFace<{ list(request: unknown, signal: AbortSignal): Promise<{ items?: unknown[] }> }>('sessionController')
    const registry = this.serviceFace<{ list(): unknown[]; archivedSessionIds: readonly string[] }>('workspaceRegistry')
    return {
      feed: feed as never,
      registry: registry as never,
      dshHome: this.dshHome,
      ledger: this.ledger,
      projcacheFiles: this.projcacheFiles,
      dirIndex: this.dirIndex.get(),
      projcacheIndex: this.projcacheIndex.get(),
      hostProtectedReason: this.hostProtectedReasons(),
    }
  }

  private serviceFace<T>(name: string): T | undefined {
    try {
      return (this.ctx as unknown as { get(name: string): unknown }).get(name) as T | undefined
    } catch {
      return undefined
    }
  }

  private liveSessionIds(): Set<string> {
    const store = this.serviceFace<LiveStoreFace>('sessions')
    const ids = new Set<string>()
    if (store === undefined || typeof store.list !== 'function') return ids
    try {
      for (const session of store.list() ?? []) {
        const id = (session as { id?: unknown })?.id
        if (typeof id === 'string') ids.add(canonicalSessionId(id))
      }
    } catch {
    }
    return ids
  }

  private hostProtectedReasons(): Map<string, 'attached' | 'in-flight'> {
    const map = new Map<string, 'attached' | 'in-flight'>()
    for (const id of this.liveSessionIds()) map.set(id, 'attached')
    for (const id of this.busy) map.set(canonicalSessionId(id), 'in-flight')
    return map
  }

  private pinnedSessionIds(): Set<string> | undefined {
    try {
      const registry = this.ctx.workspaceRegistry as unknown as { pinnedSessionIds?: readonly string[] } | undefined
      if (registry === undefined || !('pinnedSessionIds' in registry)) return undefined
      const pinned = registry.pinnedSessionIds
      if (!Array.isArray(pinned)) return undefined
      return new Set(pinned.map((id) => canonicalSessionId(id)))
    } catch {
      return undefined
    }
  }

  private automaticPinBlock(id: string): OpResult | undefined {
    const pinned = this.pinnedSessionIds()
    if (pinned === undefined) {
      return { id, status: 'failed', reason: 'error', detail: 'workspace pin state unavailable' }
    }
    return pinned.has(id) ? { id, status: 'skipped', reason: 'pinned' } : undefined
  }

  private protectedReason(currentSessionId: string | undefined, rows?: readonly ArchiveSessionRow[]): Map<string, string> {
    const map = new Map<string, string>()
    // Live-store members are held open by the running harness process even
    // when the feed reports them idle — a distinct, honest skip reason.
    for (const id of this.liveSessionIds()) map.set(id, 'attached')
    // Feed-reported running agents are protected even when the live store
    // lookup fails or lags.
    if (rows !== undefined) {
      for (const row of rows) {
        if (row.running && !map.has(row.id)) map.set(row.id, 'running')
      }
    }
    if (currentSessionId !== undefined && currentSessionId !== '') map.set(canonicalSessionId(currentSessionId), 'current')
    for (const id of this.busy) map.set(id, 'in-flight')
    return map
  }

  private statsFrom(results: readonly OpResult[], at: number): RunStats {
    let ok = 0
    let skipped = 0
    let failed = 0
    const entries: OpResult[] = []
    for (const result of results) {
      if (result.status === 'ok') ok += 1
      else if (result.status === 'skipped') {
        skipped += 1
        entries.push(result)
      } else {
        failed += 1
        entries.push(result)
      }
    }
    return { at, total: results.length, ok, skipped, failed, entries: capEntries(entries) }
  }


  async inventory(): Promise<InventoryView> {
    const signal = combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000)
    const built = await buildInventory(this.sources(), signal)
    const workspaces: WorkspaceView[] = built.workspaces
    const canDelete = canDeleteSessionsOf(this.ctx.workspaceRegistry, this.serviceFace<unknown>('sessionPersistence'))
    return {
      generatedAt: Date.now(),
      rows: built.rows,
      workspaces,
      archivedSessionIds: built.archivedSessionIds,
      ...(canDelete !== undefined ? { canDeleteSessions: canDelete } : {}),
      auto: this.autoView(),
    }
  }

  autoView(): AutoStateView {
    return {
      ...(this.autoState.lastArchiveRun !== undefined ? { lastArchiveRun: this.autoState.lastArchiveRun } : {}),
      ...(this.autoState.lastDeleteRun !== undefined ? { lastDeleteRun: this.autoState.lastDeleteRun } : {}),
      ...(this.autoState.nextCheckAt !== undefined ? { nextCheckAt: this.autoState.nextCheckAt } : {}),
      cycleRunning: this.cycleRunning,
    }
  }


  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (this.lockHeld) return Promise.reject(new BusyError())
    this.lockHeld = true
    const run = (async () => fn())()
    const release = (): void => {
      this.lockHeld = false
    }
    run.then(release, release)
    return run
  }

  async archive(ids: readonly string[], source: 'manual' | 'auto', currentSessionId?: string): Promise<BatchResponse> {
    return this.withLock(async () => {
      const results: OpResult[] = []
      const now = Date.now()
      const built = await buildInventory(this.sources(), combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000))
      const byId = new Map(built.rows.map((row) => [row.id, row]))
      for (const id of ids) {
        const row = byId.get(id)
        if (row === undefined) {
          results.push({ id, status: 'skipped', reason: 'not-found' })
          continue
        }
        if (row.archived) {
          results.push({ id, status: 'skipped', reason: 'already-archived' })
          continue
        }
        if (source === 'auto') {
          const pinBlock = this.automaticPinBlock(id)
          if (pinBlock !== undefined) {
            results.push(pinBlock)
            continue
          }
          const protectedMap = this.protectedReason(currentSessionId, built.rows)
          const reason = protectedMap.get(id)
          if (reason !== undefined) {
            results.push({ id, status: 'skipped', reason: reason as OpResult['reason'] })
            continue
          }
        }
        this.busy.add(id)
        try {
          // The registry records the harness's native id spelling; rows and
          // ledger keys stay canonical.
          await archiveSession(this.ctx, built.nativeIds[id] ?? id)
          this.ledger.entries[id] = { archivedAt: now, source }
          results.push({ id, status: 'ok' })
        } catch (error) {
          results.push({ id, status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
        } finally {
          this.busy.delete(id)
        }
      }
      await this.flushLedger()
      return { results, freedBytes: 0 }
    })
  }

  async unarchive(ids: readonly string[]): Promise<BatchResponse> {
    return this.withLock(async () => {
      const results: OpResult[] = []
      const built = await buildInventory(this.sources(), combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000))
      const byId = new Map(built.rows.map((row) => [row.id, row]))
      const toUnarchive: string[] = []
      for (const id of ids) {
        const row = byId.get(id)
        if (row === undefined) {
          results.push({ id, status: 'skipped', reason: 'not-found' })
          continue
        }
        if (!row.archived) {
          results.push({ id, status: 'skipped', reason: 'not-archived' })
          continue
        }
        toUnarchive.push(id)
      }
      try {
        // The registry records the harness's native id spelling; rows and
        // ledger keys stay canonical.
        await unarchiveSessions(this.ctx.workspaceRegistry, toUnarchive.map((id) => built.nativeIds[id] ?? id))
        for (const id of toUnarchive) {
          delete this.ledger.entries[id]
          const native = built.nativeIds[id]
          if (native !== undefined && native !== id) delete this.ledger.entries[native]
          results.push({ id, status: 'ok' })
        }
      } catch (error) {
        for (const id of toUnarchive) {
          results.push({ id, status: 'failed', reason: 'missing-seam', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
        }
      }
      await this.flushLedger()
      return { results, freedBytes: 0 }
    })
  }


  async deleteSessions(ids: readonly string[], options: { currentSessionId?: string; expectedTotal?: number; source?: 'manual' | 'auto' } = {}): Promise<BatchResponse> {
    return runAsFiberTask(this.ctx, () => this.withLock(async () => {
      const built = await buildInventory(this.sources(), combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000))
      const protectedMap = this.protectedReason(options.currentSessionId, built.rows)
      const plan = planDelete(built.rows, ids, protectedMap)
      // A mismatch only matters when the host would delete MORE than the user
      // confirmed. Fewer targets mean the host protected sessions the client
      // did not know about — those surface as skipped results, never as an
      // error that blocks the whole batch.
      if (typeof options.expectedTotal === 'number' && plan.targets.length > options.expectedTotal) {
        throw new PlanMismatchError(plan)
      }
      if (nativeDeleteSeam(this.ctx.workspaceRegistry) === undefined && !unarchiveSeamAvailable(this.ctx.workspaceRegistry)) {
        return {
          results: plan.targets.map((id) => ({ id, status: 'failed' as const, reason: 'missing-seam' as const, detail: 'workspace registry seam unavailable' })),
          freedBytes: 0,
        }
      }
      for (const id of plan.targets) this.busy.add(id)
      try {
        return await this.executeDelete(plan, built, options.currentSessionId)
      } finally {
        for (const id of plan.targets) this.busy.delete(id)
      }
    }))
  }

  /**
   * The deletion pipeline, in the crash-safe order: archive markers, then
   * workspace rows, then per-session storage (`reservation.delete()` when the
   * persistence seam supports deletion, else rdb rows and session dirs), then
   * the projection cache, then the archive ledger. Reservations are taken and
   * lock-checked before any of those steps; every held reservation is released
   * in `finally` (`release` is idempotent after `delete`).
   */
  private async executeDelete(
    plan: ReturnType<typeof planDelete>,
    built: Awaited<ReturnType<typeof buildInventory>>,
    currentSessionId?: string,
  ): Promise<BatchResponse> {
    const sizeById = new Map(built.rows.map((row) => [row.id, row.sizeBytes]))
    const native = nativeDeleteSeam(this.ctx.workspaceRegistry)
    if (native !== undefined) {
      return await this.executeNativeDelete(plan, built, sizeById, native, currentSessionId)
    }
    const officialSqliteIds = readOfficialSqliteSessionIds(officialSqliteDbPath(this.dshHome))
    const seam = sessionPersistenceDeleteSeam(this.serviceFace<unknown>('sessionPersistence'))
    if (seam !== undefined) {
      return await this.executeReservedDelete(plan, new Map<string, OpResult>(), built, sizeById, seam, officialSqliteIds)
    }

    const results = new Map<string, OpResult>()
    const legacyTargets: string[] = []
    for (const id of plan.targets) {
      if (officialSqliteIds.has(id) || hasOfficialSqliteMarker(this.dshHome, id, built.nativeIds[id])) {
        results.set(id, {
          id,
          status: 'failed',
          reason: 'missing-seam',
          detail: 'session is stored in official SQLite persistence (.segments/sessions.sqlite), which does not expose a delete seam',
        })
      } else {
        legacyTargets.push(id)
      }
    }
    if (legacyTargets.length === 0) return this.deleteBatchResponse(plan, results, 0)
    return await this.executeLegacyDelete(plan, legacyTargets, results, built, sizeById)
  }

  private async executeNativeDelete(
    plan: ReturnType<typeof planDelete>,
    built: Awaited<ReturnType<typeof buildInventory>>,
    sizeById: ReadonlyMap<string, number | undefined>,
    native: NonNullable<ReturnType<typeof nativeDeleteSeam>>,
    currentSessionId?: string,
  ): Promise<BatchResponse> {
    const results = new Map<string, OpResult>()
    if (!native.canDeleteSessions) {
      for (const id of plan.targets) {
        results.set(id, {
          id,
          status: 'failed',
          reason: 'missing-seam',
          detail: 'workspace registry reports session deletion is unsupported for this persistence backend',
        })
      }
      return this.deleteBatchResponse(plan, results, 0)
    }

    const rowById = new Map(built.rows.map((row) => [row.id, row]))
    const deleted = new Set<string>()
    const canonicalCurrent = currentSessionId === undefined ? undefined : canonicalSessionId(currentSessionId)

    for (const family of groupDeleteFamilies(built.rows, plan.targets)) {
      const familySet = new Set(family)
      const roots = family.filter((id) => {
        const parent = rowById.get(id)?.parentId
        return parent === undefined || !familySet.has(parent)
      })
      const targets = roots.length > 0 ? roots : [family[0]!]
      const precondition = (): boolean => {
        // Upstream has already stopped this deletion set and holds its write
        // reservations before calling the precondition, so re-reading
        // ctx.sessions.list() here would reject sessions whose release is still
        // settling. Keep only the current-session guard; planDelete already
        // filters attached, running, busy, and current sessions before this.
        if (canonicalCurrent === undefined) return true
        return family.every((member) => canonicalSessionId(member) !== canonicalCurrent)
      }
      for (const rootId of targets) {
        try {
          const removed = await native.deleteSession(built.nativeIds[rootId] ?? rootId, { precondition })
          const removedSet = new Set(removed.map((id) => canonicalSessionId(id)))
          if (removedSet.size === 0) {
            for (const member of family) {
              if (!results.has(member)) {
                results.set(member, {
                  id: member,
                  status: 'skipped',
                  reason: 'current',
                  detail: 'workspace registry declined session deletion precondition',
                })
              }
            }
            continue
          }
          for (const member of family) {
            const canon = canonicalSessionId(member)
            const nativeId = built.nativeIds[member]
            if (removedSet.has(canon) || (nativeId !== undefined && removedSet.has(canonicalSessionId(nativeId)))) {
              deleted.add(member)
              results.set(member, { id: member, status: 'ok' })
            }
          }
        } catch (error) {
          const name = error !== null && typeof error === 'object' ? String((error as { name?: unknown }).name ?? '') : ''
          const code = persistenceErrorCode(error)
          if (name === 'WorkspaceSessionDeleteOriginError') {
            for (const member of family) {
              if (!results.has(member)) {
                results.set(member, { id: member, status: 'skipped', reason: 'family-protected', detail: detailOf(error) })
              }
            }
            continue
          }
          if (name === 'WorkspaceUnknownSessionError' || code === 'SESSION_NOT_FOUND') {
            for (const member of family) {
              if (rowById.get(member)?.issues.includes('no-data') === true) {
                try {
                  if (unarchiveSeamAvailable(this.ctx.workspaceRegistry)) await unarchiveSessions(this.ctx.workspaceRegistry, [member])
                  await removeFromWorkspaceRows(this.ctx.workspaceRegistry, [member])
                } catch {
                }
                deleted.add(member)
                results.set(member, { id: member, status: 'ok' })
              } else if (!results.has(member)) {
                results.set(member, { id: member, status: 'skipped', reason: 'not-found' })
              }
            }
            continue
          }
          if (name === 'WorkspaceSessionDeleteUnsupportedError' || isDeleteUnsupported(error)) {
            for (const member of family) {
              if (!results.has(member)) results.set(member, { id: member, status: 'failed', reason: 'missing-seam', detail: detailOf(error) })
            }
            continue
          }
          if (name === 'WorkspaceSessionReleaseTimeoutError' || isLockConflict(error)) {
            for (const member of family) {
              if (!results.has(member)) results.set(member, { id: member, status: 'failed', reason: 'busy', detail: detailOf(error) })
            }
            continue
          }
          if (name === 'WorkspaceSessionDeleteFailedError' && error !== null && typeof error === 'object') {
            const rawRemaining = (error as { remainingSessionIds?: unknown }).remainingSessionIds
            const remainingSet = new Set(Array.isArray(rawRemaining) ? rawRemaining.map((id) => canonicalSessionId(String(id))) : family.map(canonicalSessionId))
            for (const member of family) {
              const canon = canonicalSessionId(member)
              const nativeId = built.nativeIds[member]
              const stillThere = remainingSet.has(canon) || (nativeId !== undefined && remainingSet.has(canonicalSessionId(nativeId)))
              if (stillThere) {
                results.set(member, { id: member, status: 'failed', reason: 'error', detail: detailOf(error) })
              } else {
                deleted.add(member)
                results.set(member, { id: member, status: 'ok' })
              }
            }
            continue
          }
          for (const member of family) {
            if (!results.has(member)) results.set(member, { id: member, status: 'failed', reason: 'error', detail: detailOf(error) })
          }
        }
      }
      for (const member of family) {
        if (!results.has(member)) results.set(member, { id: member, status: 'skipped', reason: 'not-found' })
      }
    }

    await this.finishDeletedBookkeeping(deleted, built, { scrubCache: false })
    return this.deleteBatchResponse(plan, results, this.freedBytesOf(deleted, sizeById))
  }

  private deleteBatchResponse(
    plan: ReturnType<typeof planDelete>,
    results: ReadonlyMap<string, OpResult>,
    freedBytes: number,
  ): BatchResponse {
    return {
      results: [...plan.skipped, ...plan.targets.map((id): OpResult => results.get(id) ?? { id, status: 'failed', reason: 'error' })],
      freedBytes,
    }
  }

  private async finishDeletedBookkeeping(
    deleted: ReadonlySet<string>,
    built: Awaited<ReturnType<typeof buildInventory>>,
    options: { readonly scrubCache?: boolean } = {},
  ): Promise<void> {
    if (deleted.size > 0) {
      this.dirIndex.invalidate()
      // The native workspace/session-deleted listener owns projection-cache row
      // deletion on the host path; drop the retained parse and leave the
      // storage-domain write chain to that owner.
      if (options.scrubCache === false) this.projcacheIndex.invalidate()
    }
    if (options.scrubCache !== false) await this.scrubProjcache(deleted, built.nativeIds)
    for (const id of deleted) {
      delete this.ledger.entries[id]
      const native = built.nativeIds[id]
      if (native !== undefined && native !== id) delete this.ledger.entries[native]
    }
    await this.flushLedger()
  }

  private freedBytesOf(deleted: ReadonlySet<string>, sizeById: ReadonlyMap<string, number | undefined>): number {
    let freedBytes = 0
    for (const id of deleted) {
      const size = sizeById.get(id)
      if (typeof size === 'number') freedBytes += size
    }
    return freedBytes
  }

  private prepareTargetStoragePlan(
    id: string,
    built: Awaited<ReturnType<typeof buildInventory>>,
    rowById: ReadonlyMap<string, ArchiveSessionRow>,
    rdbPaths: readonly string[],
  ): { ok: true; storage: TargetStoragePlan } | { ok: false; reason: OpReason; detail: string } {
    const dir = built.dirIndex.byId.get(id)
    if (dir !== undefined) {
      try {
        assertSessionDirInsideRoot(dir, join(this.dshHome, 'sessions'))
      } catch (error) {
        return { ok: false, reason: 'error', detail: detailOf(error) }
      }
    }
    const native = built.nativeIds[id]
    const spellings = native !== undefined && native !== id ? [id, native] : [id]
    const rdbDbs: string[] = []
    try {
      for (const dbPath of rdbPaths) {
        if (spellings.some(spelling => hasRdbSession(dbPath, spelling))) rdbDbs.push(dbPath)
      }
    } catch (error) {
      return { ok: false, reason: 'error', detail: `session rdb check failed: ${detailOf(error)}` }
    }
    if (dir === undefined && rdbDbs.length === 0 && rowById.get(id)?.issues.includes('no-data') !== true) {
      return { ok: false, reason: 'unreadable', detail: 'no session storage found' }
    }
    return { ok: true, storage: { dir, rdbDbs } }
  }

  private async executeReservedDelete(
    plan: ReturnType<typeof planDelete>,
    results: Map<string, OpResult>,
    built: Awaited<ReturnType<typeof buildInventory>>,
    sizeById: ReadonlyMap<string, number | undefined>,
    seam: ActiveSessionPersistence,
    officialSqliteIds: ReadonlySet<string>,
  ): Promise<BatchResponse> {
    let deleteCapable = false
    let capabilityError: unknown
    try {
      deleteCapable = seam.capabilities()?.delete === true
    } catch (error) {
      capabilityError = error
      deleteCapable = false
    }
    if (!deleteCapable) {
      const detail = capabilityError === undefined
        ? 'session persistence backend does not support session deletion (capabilities().delete is false)'
        : `session persistence capabilities() failed: ${detailOf(capabilityError)}`
      for (const id of plan.targets) {
        results.set(id, { id, status: 'failed', reason: 'missing-seam', detail })
      }
      return this.deleteBatchResponse(plan, results, 0)
    }

    const rdbPaths = rdbDbPaths(this.dshHome).filter((path) => isSessionRdb(path))
    const rowById = new Map(built.rows.map((row) => [row.id, row]))
    const storageById = new Map<string, TargetStoragePlan>()
    const reservations = new Map<string, DeletionReservationLike>()
    const releaseHeld = async (held: Iterable<DeletionReservationLike>): Promise<void> => {
      for (const reservation of [...held].reverse()) {
        try {
          await reservation.release()
        } catch {
        }
      }
    }

    try {
      const refused = new Set<string>()
      for (const family of groupDeleteFamilies(built.rows, plan.targets)) {
        const refuseFamily = (reason: OpReason, detail: string): void => {
          for (const id of family) {
            refused.add(id)
            results.set(id, { id, status: 'failed', reason, detail })
          }
        }

        if (family.some(id => officialSqliteIds.has(id) || hasOfficialSqliteMarker(this.dshHome, id, built.nativeIds[id]))) {
          refuseFamily('missing-seam', 'session is stored in official SQLite persistence (.segments/sessions.sqlite), which does not expose a delete seam')
          continue
        }

        let storageFailure: { reason: OpReason; detail: string } | undefined
        for (const id of family) {
          if (storageFailure !== undefined) break
          const prepared = this.prepareTargetStoragePlan(id, built, rowById, rdbPaths)
          if (prepared.ok) storageById.set(id, prepared.storage)
          else storageFailure = { reason: prepared.reason, detail: prepared.detail }
        }
        if (storageFailure !== undefined) {
          refuseFamily(storageFailure.reason, storageFailure.detail)
          continue
        }

        const familyHeld: DeletionReservationLike[] = []
        let failure: unknown
        let failed = false
        for (const id of family) {
          if (storageById.get(id)?.dir === undefined) continue
          try {
            const reservation = await seam.reserveDeletion(built.nativeIds[id] ?? id)
            familyHeld.push(reservation)
            reservations.set(id, reservation)
          } catch (error) {
            failed = true
            failure = error
            break
          }
        }
        if (failed) {
          await releaseHeld(familyHeld)
          for (const id of family) reservations.delete(id)
          const reason = isDeleteUnsupported(failure) ? 'missing-seam' : isLockConflict(failure) ? 'busy' : 'error'
          const prefix = isDeleteUnsupported(failure)
            ? 'SESSION_DELETE_UNSUPPORTED'
            : reason === 'busy'
              ? 'session write lock conflict'
              : 'session deletion reservation failed'
          refuseFamily(reason, `${prefix}: ${detailOf(failure)}`)
        }
      }

      const readyTargets = plan.targets.filter((id) => !refused.has(id))
      if (readyTargets.length === 0) return this.deleteBatchResponse(plan, results, 0)

      try {
        await unarchiveSessions(this.ctx.workspaceRegistry, readyTargets.map((id) => built.nativeIds[id] ?? id))
      } catch (error) {
        const detail = detailOf(error)
        for (const id of readyTargets) {
          results.set(id, { id, status: 'failed', reason: 'missing-seam', detail })
        }
        return this.deleteBatchResponse(plan, results, 0)
      }

      try {
        await removeFromWorkspaceRows(this.ctx.workspaceRegistry, readyTargets)
      } catch {
      }

      const deleted = new Set<string>()
      for (const id of readyTargets) {
        const storage = storageById.get(id)
        if (storage === undefined) {
          results.set(id, { id, status: 'failed', reason: 'error', detail: 'missing target storage plan' })
          continue
        }
        const native = built.nativeIds[id]
        const spellings = native !== undefined && native !== id ? [id, native] : [id]
        let failureDetail: string | undefined

        if (storage.rdbDbs.length > 0) {
          try {
            let removedAny = false
            for (const dbPath of storage.rdbDbs) {
              for (const spelling of spellings) removedAny = deleteRdbSession(dbPath, spelling) || removedAny
            }
            let remaining = false
            for (const dbPath of rdbPaths) {
              for (const spelling of spellings) if (hasRdbSession(dbPath, spelling)) remaining = true
            }
            if (!removedAny || remaining) failureDetail = 'session rdb row was not removed'
          } catch (error) {
            failureDetail = detailOf(error)
          }
        }

        if (failureDetail === undefined && storage.dir !== undefined) {
          const reservation = reservations.get(id)
          if (reservation === undefined) {
            failureDetail = 'missing deletion reservation for session directory'
          } else {
            try {
              await reservation.delete()
              if (existsSync(storage.dir)) failureDetail = 'session directory still present after reservation.delete()'
            } catch (error) {
              failureDetail = detailOf(error)
            }
          }
        }

        if (failureDetail === undefined) {
          deleted.add(id)
          results.set(id, { id, status: 'ok' })
        } else {
          results.set(id, { id, status: 'failed', reason: 'error', detail: failureDetail })
        }
      }

      await this.finishDeletedBookkeeping(deleted, built)
      return this.deleteBatchResponse(plan, results, this.freedBytesOf(deleted, sizeById))
    } finally {
      await releaseHeld(reservations.values())
    }
  }

  private async executeLegacyDelete(
    plan: ReturnType<typeof planDelete>,
    deletableTargets: readonly string[],
    results: Map<string, OpResult>,
    built: Awaited<ReturnType<typeof buildInventory>>,
    sizeById: ReadonlyMap<string, number | undefined>,
  ): Promise<BatchResponse> {
    try {
      await unarchiveSessions(this.ctx.workspaceRegistry, deletableTargets.map((id) => built.nativeIds[id] ?? id))
    } catch (error) {
      const detail = detailOf(error)
      for (const id of deletableTargets) {
        results.set(id, { id, status: 'failed', reason: 'missing-seam', detail })
      }
      return this.deleteBatchResponse(plan, results, 0)
    }

    try {
      await removeFromWorkspaceRows(this.ctx.workspaceRegistry, deletableTargets)
    } catch {
    }

    const rdbPaths = rdbDbPaths(this.dshHome).filter((path) => isSessionRdb(path))
    const rowById = new Map(built.rows.map((row) => [row.id, row]))
    const deleted = new Set<string>()
    for (const id of deletableTargets) {
      try {
        const native = built.nativeIds[id]
        for (const dbPath of rdbPaths) {
          deleteRdbSession(dbPath, id)
          if (native !== undefined && native !== id) deleteRdbSession(dbPath, native)
        }
        const dir = built.dirIndex.byId.get(id)
        if (dir !== undefined) {
          removeSessionDir(dir, join(this.dshHome, 'sessions'))
        } else if (rdbPaths.length === 0 && rowById.get(id)?.issues.includes('no-data') !== true) {
          results.set(id, { id, status: 'failed', reason: 'unreadable', detail: 'no session storage found' })
          continue
        }
        deleted.add(id)
        results.set(id, { id, status: 'ok' })
      } catch (error) {
        results.set(id, { id, status: 'failed', reason: 'error', detail: detailOf(error) })
      }
    }

    await this.finishDeletedBookkeeping(deleted, built)
    return this.deleteBatchResponse(plan, results, this.freedBytesOf(deleted, sizeById))
  }

  private async scrubProjcache(ids: ReadonlySet<string>, nativeIds: Record<string, string> = {}): Promise<void> {
    const indexPath = join(this.dshHome, 'storages', 'session_projcache.json')
    // The index this pass rewrites is the memo's input: drop the retained parse
    // first, so a pass that follows a physical delete cannot answer with the
    // removed sessions' facts even while the window is still open.
    if (ids.size > 0) this.projcacheIndex.invalidate()
    try {
      if (existsSync(indexPath)) {
        const parsed = JSON.parse(this.readSync(indexPath)) as { tables?: { sessions?: Record<string, unknown> } }
        const sessions = parsed.tables?.sessions
        if (sessions !== undefined) {
          for (const id of ids) {
            delete sessions[id]
            const native = nativeIds[id]
            if (native !== undefined && native !== id) delete sessions[native]
          }
          // Awaited so the scrub lands on disk before deleteSessions reports
          // success; a fire-and-forget write raced the caller's readers.
          await writeJsonAtomic(indexPath, parsed)
        }
      }
    } catch {
    }
    const perSessionDir = join(this.dshHome, 'storages', 'session_projcache', 'sessions')
    try {
      for (const id of ids) {
        for (const spelling of [id, nativeIds[id]]) {
          if (spelling === undefined) continue
          const file = join(perSessionDir, `${spelling}.json`)
          if (existsSync(file)) unlinkSync(file)
        }
      }
    } catch {
    }
  }

  private readSync(path: string): string {
    return readFileSync(path, 'utf8')
  }


  async autoPreview(): Promise<AutoPreviewView> {
    const built = await buildInventory(this.sources(), combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000))
    const now = Date.now()
    const protectedSet = new Set(this.protectedReason(undefined, built.rows).keys())
    const pinned = this.pinnedSessionIds()
    const archiveProtectedSet = new Set(protectedSet)
    if (pinned !== undefined) {
      for (const id of pinned) archiveProtectedSet.add(id)
    }
    const archiveCandidates = this.config.autoArchiveEnabled && pinned !== undefined
      ? autoArchiveCandidates(built.rows, { days: this.config.autoArchiveDays, now, protectedIds: archiveProtectedSet })
      : []
    const seedRows = this.config.recordManualArchive
      ? projectObservedArchives(built.rows, new Set(observedArchiveIds(built.rows)), now)
      : built.rows
    const deleteSeeds = this.config.autoDeleteEnabled
      ? autoDeleteSeedCandidates(seedRows, { retainDays: this.config.autoDeleteDays, now, runStartedAt: now, protectedIds: protectedSet })
      : []
    const plan = planDelete(built.rows, deleteSeeds.map((seed) => seed.id), this.protectedReason(undefined, built.rows))
    let deleteBytes = 0
    for (const id of plan.targets) {
      const size = built.rows.find((row) => row.id === id)?.sizeBytes
      if (typeof size === 'number') deleteBytes += size
    }
    return {
      archiveCandidates,
      deleteCandidates: plan.targets
        .map((id) => {
          const row = built.rows.find((entry) => entry.id === id)
          return { id, archivedAt: row?.archivedAt ?? 0, ...(row?.sizeBytes !== undefined ? { sizeBytes: row.sizeBytes } : {}) }
        }),
      deleteBytes,
    }
  }

  async runAutoCycle(kind: 'archive' | 'delete', currentSessionId?: string): Promise<RunStats> {
    return this.withLock(async () => {
      this.cycleRunning = true
      const startedAt = Date.now()
      try {
        if (kind === 'archive') {
          const built = await buildInventory(this.sources(), combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000))
          const protectedSet = new Set(this.protectedReason(currentSessionId, built.rows).keys())
          const pinned = this.pinnedSessionIds()
          if (pinned === undefined) {
            const stats: RunStats = {
              at: startedAt,
              total: 0, ok: 0, skipped: 0, failed: 1,
              entries: [{ id: 'cycle', status: 'failed', reason: 'error', detail: 'workspace pin state unavailable' }],
            }
            this.autoState.lastArchiveRun = stats
            await this.flushState()
            return stats
          }
          for (const id of pinned) protectedSet.add(id)
          const candidates = autoArchiveCandidates(built.rows, { days: this.config.autoArchiveDays, now: startedAt, protectedIds: protectedSet })
          const response = await this.archiveInternal(candidates.map((entry) => entry.id), 'auto', built.nativeIds)
          const stats = this.statsFrom(response.results, startedAt)
          this.autoState.lastArchiveRun = stats
          await this.flushState()
          return stats
        }
        const built = await buildInventory(this.sources(), combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000))
        const protectedMap = this.protectedReason(currentSessionId, built.rows)
        const protectedSet = new Set(protectedMap.keys())
        const observed = await this.recordObservedArchives(built, startedAt)
        const seedRows = observed.length === 0 ? built.rows : projectObservedArchives(built.rows, new Set(observed), startedAt)
        const seeds = autoDeleteSeedCandidates(seedRows, { retainDays: this.config.autoDeleteDays, now: startedAt, runStartedAt: startedAt, protectedIds: protectedSet })
        if (seeds.length === 0) {
          const stats: RunStats = { at: startedAt, total: 0, ok: 0, skipped: 0, failed: 0, entries: [] }
          this.autoState.lastDeleteRun = stats
          await this.flushState()
          return stats
        }
        const plan = planDelete(built.rows, seeds.map((seed) => seed.id), protectedMap)
        const response = await this.executeDelete(plan, built)
        const stats = this.statsFrom(response.results, startedAt)
        this.autoState.lastDeleteRun = stats
        await this.flushState()
        return stats
      } finally {
        this.cycleRunning = false
      }
    })
  }

  private cycleObservedArchives(): Promise<number> {
    return this.withLock(async () => {
      const now = Date.now()
      const built = await buildInventory(this.sources(), combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000))
      return (await this.recordObservedArchives(built, now)).length
    })
  }

  private async archiveInternal(ids: readonly string[], source: 'manual' | 'auto', nativeIds: Readonly<Record<string, string>>): Promise<BatchResponse> {
    const results: OpResult[] = []
    const now = Date.now()
    for (const id of ids) {
      if (source === 'auto') {
        const pinBlock = this.automaticPinBlock(id)
        if (pinBlock !== undefined) {
          results.push(pinBlock)
          continue
        }
      }
      this.busy.add(id)
      try {
        await archiveSession(this.ctx, nativeIds[id] ?? id)
        this.ledger.entries[id] = { archivedAt: now, source }
        results.push({ id, status: 'ok' })
      } catch (error) {
        results.push({ id, status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) })
      } finally {
        this.busy.delete(id)
      }
    }
    await this.flushLedger()
    return { results, freedBytes: 0 }
  }


  private armScheduler(catchUp: boolean): void {
    if (this.schedulerTimer !== undefined) clearTimeout(this.schedulerTimer)
    if (this.disposed) return
    const intervalMs = Math.max(15, this.config.checkIntervalMin) * 60_000
    const due = this.autoState.nextCheckAt
    const delay = catchUp && due !== undefined && due <= Date.now()
      ? 2_000
      : Math.max(2_000, due === undefined ? intervalMs : due - Date.now())
    this.autoState.nextCheckAt = Date.now() + delay
    void this.flushState()
    this.schedulerTimer = setTimeout(() => {
      void this.tick()
    }, delay)
  }

  async handleExternalSessionsDeleted(sessionIds: readonly string[]): Promise<number> {
    if (this.disposed || !this.loaded || sessionIds.length === 0) return 0
    let removed = 0
    for (const rawId of sessionIds) {
      if (typeof rawId !== 'string' || rawId === '') continue
      const canonical = canonicalSessionId(rawId)
      for (const key of canonical === rawId ? [rawId] : [rawId, canonical]) {
        if (Object.hasOwn(this.ledger.entries, key)) {
          delete this.ledger.entries[key]
          removed += 1
        }
      }
    }
    this.dirIndex.invalidate()
    this.projcacheIndex.invalidate()
    if (removed > 0) await this.flushLedger()
    return removed
  }

  private async tick(): Promise<void> {
    if (this.disposed || readFiberSignal(this.ctx)?.aborted === true) return
    await tryRunAsFiberTask(this.ctx, async () => {
      if (this.disposed) return
      const anythingEnabled = this.config.autoArchiveEnabled || this.config.autoDeleteEnabled || this.config.recordManualArchive
      if (anythingEnabled) {
        const currentSessionId = undefined
        try {
          if (this.config.autoArchiveEnabled) await this.runAutoCycle('archive', currentSessionId)
        } catch (error) {
          if (!(error instanceof BusyError)) {
            this.autoState.lastArchiveRun = {
              at: Date.now(),
              total: 0, ok: 0, skipped: 0, failed: 1,
              entries: [{ id: 'cycle', status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) }],
            }
            await this.flushState()
          }
        }
        if (this.config.recordManualArchive && !this.config.autoDeleteEnabled) {
          try {
            await this.cycleObservedArchives()
          } catch (error) {
            if (!(error instanceof BusyError)) {
              this.autoState.lastDeleteRun = {
                at: Date.now(),
                total: 0, ok: 0, skipped: 0, failed: 1,
                entries: [{ id: 'cycle', status: 'failed', reason: 'error', detail: `observed-archive backfill: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}` }],
              }
              await this.flushState()
            }
          }
        }
        try {
          if (this.config.autoDeleteEnabled) await this.runAutoCycle('delete', currentSessionId)
        } catch (error) {
          if (!(error instanceof BusyError)) {
            this.autoState.lastDeleteRun = {
              at: Date.now(),
              total: 0, ok: 0, skipped: 0, failed: 1,
              entries: [{ id: 'cycle', status: 'failed', reason: 'error', detail: error instanceof Error ? error.message.slice(0, 200) : String(error) }],
            }
            await this.flushState()
          }
        }
      }
      this.autoState.nextCheckAt = Date.now() + Math.max(15, this.config.checkIntervalMin) * 60_000
      await this.flushState()
      this.armScheduler(false)
    })
  }


  async preview(id: string): Promise<SessionPreviewView> {
    const controller = this.serviceFace<{ inspect?(sessionId: string, signal?: AbortSignal): Promise<{ meta?: { createdAt?: number; cwd?: string }; events?: readonly unknown[] }> }>('sessionController')
    const signal = combineAbortSignals(AbortSignal.timeout(30_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(30_000)
    const built = await buildInventory(this.sources(), signal)
    const row: ArchiveSessionRow | undefined = built.rows.find((entry) => entry.id === id)
    if (row === undefined) {
      throw new Error('session not found')
    }
    let meta = { createdAt: row.createdAt, cwd: row.cwd }
    let excerpt: SessionPreviewView['excerpt'] = []
    let messageCount = 0
    if (controller !== undefined && typeof controller.inspect === 'function') {
      try {
        const inspect = await controller.inspect(built.nativeIds[id] ?? id, combineAbortSignals(AbortSignal.timeout(15_000), readFiberSignal(this.ctx)) ?? AbortSignal.timeout(15_000))
        if (meta.createdAt === undefined && inspect.meta?.createdAt !== undefined) meta = { ...meta, createdAt: inspect.meta.createdAt }
        if (meta.cwd === undefined && inspect.meta?.cwd !== undefined) meta = { ...meta, cwd: inspect.meta.cwd }
        const messages = extractMessages(inspect.events ?? [])
        messageCount = messages.total
        excerpt = messages.excerpt
      } catch {
      }
    }
    return {
      id,
      ...(row.title !== undefined ? { title: row.title } : {}),
      ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(row.sizeBytes !== undefined ? { sizeBytes: row.sizeBytes } : {}),
      messageCount,
      excerpt,
    }
  }
}

export function extractMessages(events: readonly unknown[]): { total: number; excerpt: { role: string; text: string }[] } {
  const excerpt: { role: string; text: string }[] = []
  let total = 0
  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    const record = event as { type?: unknown; data?: unknown }
    if (typeof record.type !== 'string') continue
    if (record.type !== 'user/message' && record.type !== 'assistant/message') continue
    const text = messageText(record.data)
    if (text === undefined) continue
    total += 1
    if (excerpt.length < PREVIEW_MESSAGE_CAP) {
      excerpt.push({ role: record.type === 'user/message' ? 'user' : 'assistant', text: text.length > PREVIEW_TEXT_CAP ? `${text.slice(0, PREVIEW_TEXT_CAP)}…` : text })
    }
  }
  return { total, excerpt }
}

function messageText(data: unknown): string | undefined {
  if (typeof data === 'string') return data
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as { text?: unknown; content?: unknown; message?: unknown }
  if (typeof record.text === 'string') return record.text
  const content = record.content ?? record.message
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (typeof block === 'string') parts.push(block)
      else if (typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string') {
        parts.push((block as { text: string }).text)
      }
    }
    const joined = parts.join('\n').trim()
    return joined === '' ? undefined : joined
  }
  return undefined
}
