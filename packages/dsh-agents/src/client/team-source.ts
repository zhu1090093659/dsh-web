/**
 * Reads direct Lead children from the Host subagentCatalog projection.
 * agentTeam is not a member source.
 */
export interface SquadTeammateRow {
  id: string
  label?: string
  name?: string
  mode: 'one-shot' | 'continuable' | 'external' | 'unknown'
  createdAt: number
  running?: boolean
}

/** Route facts recorded by a subagent Session's modelSelection projection. */
export interface SubagentDriver {
  model: string
  provider?: string
  reasoningEffort?: string
}

/** Bounded context occupancy from the Session's contextPressure projection. */
export interface SubagentContextUse {
  usedTokens: number
  contextWindow?: number
}

export interface SubagentActivityRow {
  id: string
  parentId?: string
  label: string
  mode: SquadTeammateRow['mode']
  createdAt: number
  running?: boolean
  activeSince?: number
  driver?: SubagentDriver
  context?: SubagentContextUse
}

export type SquadTeamSnapshot =
  | { state: 'unavailable' }
  | { state: 'pending'; leadRunning?: boolean }
  | { state: 'ready'; leadSessionId: string; rows: readonly SquadTeammateRow[]; subagents?: readonly SubagentActivityRow[]; leadRunning?: boolean }

export interface SquadTeamSource {
  readonly kind: 'catalog'
  watch(sessionId: string, onChange: (snapshot: SquadTeamSnapshot) => void): () => void
}

export interface SessionSummaryFace {
  readonly running?: boolean
  readonly title?: string
  readonly formatStatus?: string
  readonly projectionValues?: {
    readonly subagentTiming?: {
      readonly active?: { readonly since?: number } | undefined
    } | undefined
    readonly modelSelection?: unknown
  }
}

export interface SessionListFace {
  getSnapshot(): {
    readonly projectionsBySession?: Readonly<Record<string, SessionProjectionFace | undefined>>
    readonly byId?: Readonly<Record<string, SessionSummaryFace | undefined>>
  }
  subscribe(listener: () => void): () => void
}

export interface SessionProjectionFace {
  readonly values: Readonly<Record<string, unknown>>
  readonly state?: string
}

export type CatalogRefresh = (sessionId: string) => Promise<unknown> | unknown

export const SUBAGENT_CATALOG_PROJECTION_KEY = 'subagentCatalog'

const CATALOG_MODES = ['one-shot', 'continuable', 'external', 'unknown'] as const

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Read the route the Session's next model step uses; falls back to the last recorded request. */
export function readSubagentDriver(value: unknown): SubagentDriver | undefined {
  const projection = recordOf(value)
  if (projection === undefined) return undefined
  for (const candidate of [projection.next, projection.lastUsed]) {
    const selection = recordOf(candidate)
    if (selection === undefined) continue
    const model = text(selection.model)
    if (model === undefined) continue
    const provider = text(selection.provider)
    const reasoningEffort = text(selection.reasoningEffort)
    return {
      model,
      ...(provider === undefined ? {} : { provider }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
  }
  return undefined
}

/** Read bounded context occupancy; fields stay absent until a provider reports them. */
export function readSubagentContext(value: unknown): SubagentContextUse | undefined {
  const pressure = recordOf(value)
  if (pressure === undefined) return undefined
  const usedTokens = countOf(pressure.projectedTokens) ?? countOf(pressure.pressureTokens)
  if (usedTokens === undefined) return undefined
  const contextWindow = countOf(pressure.contextWindow)
  return {
    usedTokens,
    ...(contextWindow === undefined || contextWindow === 0 ? {} : { contextWindow }),
  }
}

function modeOf(value: unknown): SquadTeammateRow['mode'] | undefined {
  return typeof value === 'string' && (CATALOG_MODES as readonly string[]).includes(value)
    ? value as SquadTeammateRow['mode']
    : undefined
}

/** Skip unreadable rows so one foreign entry cannot blank the roster. */
export function readCatalogValue(value: unknown): SquadTeammateRow[] | undefined {
  if (!Array.isArray(value)) return undefined
  const rows: SquadTeammateRow[] = []
  for (const candidate of value as unknown[]) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const entry = candidate as Record<string, unknown>
    const id = text(entry.id)
    const mode = modeOf(entry.mode)
    const createdAt = typeof entry.createdAt === 'number' ? entry.createdAt : undefined
    if (id === undefined || mode === undefined || createdAt === undefined) continue
    const label = text(entry.label)
    const name = text(entry.name)
    rows.push({
      id,
      mode,
      createdAt,
      ...(label === undefined ? {} : { label }),
      ...(name === undefined ? {} : { name }),
    })
  }
  return rows
}

function summaryOf(list: SessionListFace, sessionId: string): boolean | undefined {
  try {
    const running = list.getSnapshot().byId?.[sessionId]?.running
    return typeof running === 'boolean' ? running : undefined
  } catch {
    return undefined
  }
}

function withActivity(list: SessionListFace, rows: readonly SquadTeammateRow[]): SquadTeammateRow[] {
  let summaries: Readonly<Record<string, { readonly running?: boolean } | undefined>> | undefined
  try {
    summaries = list.getSnapshot().byId
  } catch {
    summaries = undefined
  }
  if (summaries === undefined || summaries === null) return [...rows]
  return rows.map(row => {
    const running = summaries?.[row.id]?.running
    return typeof running === 'boolean' ? { ...row, running } : row
  })
}

function catalogValue(list: SessionListFace, sessionId: string): unknown {
  const rows = list.getSnapshot().projectionsBySession
  if (rows === undefined || rows === null) return undefined
  const row = rows[sessionId]
  if (row === undefined || row === null) return undefined
  const values = row.values
  if (values === undefined || values === null) return undefined
  return values[SUBAGENT_CATALOG_PROJECTION_KEY]
}

function catalogEntriesIn(
  projections: Readonly<Record<string, SessionProjectionFace | undefined>> | undefined,
  sessionId: string,
): SquadTeammateRow[] | undefined {
  if (projections === undefined || projections === null) return undefined
  const row = projections[sessionId]
  if (row === undefined || row === null || row.values === undefined || row.values === null) return undefined
  return readCatalogValue(row.values[SUBAGENT_CATALOG_PROJECTION_KEY])
}

/** Pre-order reachable descendants matching the official subagent activity roster, guarded against cycles and external leaves. */
export function collectSubagentRows(
  projections: Readonly<Record<string, SessionProjectionFace | undefined>> | undefined,
  byId: Readonly<Record<string, SessionSummaryFace | undefined>> | undefined,
  rootSessionId: string,
): SubagentActivityRow[] {
  const out: SubagentActivityRow[] = []
  const visited = new Set<string>([rootSessionId])
  const visit = (parentId: string, isRoot: boolean): void => {
    const entries = catalogEntriesIn(projections, parentId)
    if (entries === undefined) return
    for (const entry of entries) {
      if (visited.has(entry.id)) continue
      visited.add(entry.id)
      const summary = byId?.[entry.id]
      const rawTitle = summary?.title
      const title = typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle : undefined
      const named = entry.name !== undefined && entry.name !== '' ? entry.name : undefined
      const fallback = entry.mode === 'continuable' || entry.mode === 'external' ? named ?? entry.id.slice(0, 8) : entry.id.slice(0, 8)
      const label = entry.label ?? title ?? fallback
      const since = summary?.projectionValues?.subagentTiming?.active?.since
      const activeSince = typeof since === 'number' && Number.isFinite(since) ? since : undefined
      const running = entry.mode === 'external' ? false : summary?.running
      const migration = summary?.formatStatus === 'migration-required' || projections?.[entry.id]?.state === 'migration-required'
      const values = projections?.[entry.id]?.values
      const driver = readSubagentDriver(values?.modelSelection) ?? readSubagentDriver(summary?.projectionValues?.modelSelection)
      const context = readSubagentContext(values?.contextPressure)
      out.push({
        id: entry.id,
        ...(isRoot ? {} : { parentId }),
        label,
        mode: entry.mode,
        createdAt: entry.createdAt,
        ...(typeof running === 'boolean' ? { running } : {}),
        ...(activeSince === undefined ? {} : { activeSince }),
        ...(driver === undefined ? {} : { driver }),
        ...(context === undefined ? {} : { context }),
      })
      if (entry.mode !== 'external' && !migration) visit(entry.id, false)
    }
  }
  visit(rootSessionId, true)
  return out
}

function sameDriver(left: SubagentDriver | undefined, right: SubagentDriver | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined
    && left.model === right.model && left.provider === right.provider && left.reasoningEffort === right.reasoningEffort)
}

function sameContext(left: SubagentContextUse | undefined, right: SubagentContextUse | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined
    && left.usedTokens === right.usedTokens && left.contextWindow === right.contextWindow)
}

function sameSubagents(left: readonly SubagentActivityRow[] | undefined, right: readonly SubagentActivityRow[] | undefined): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  return a.every((row, index) => {
    const other = b[index]
    return other !== undefined && row.id === other.id && row.parentId === other.parentId && row.label === other.label
      && row.mode === other.mode && row.createdAt === other.createdAt && row.running === other.running && row.activeSince === other.activeSince
      && sameDriver(row.driver, other.driver) && sameContext(row.context, other.context)
  })
}

function snapshotOf(list: SessionListFace, sessionId: string, value: unknown): SquadTeamSnapshot {
  const leadRunning = summaryOf(list, sessionId)
  const lead = leadRunning === undefined ? {} : { leadRunning }
  // An empty catalog means the Lead has not spawned yet, not that the squad has no members.
  if (value === undefined) return { state: 'pending', ...lead }
  const rows = readCatalogValue(value)
  // An unreadable catalog is a capability mismatch, not an empty roster.
  if (rows === undefined) return { state: 'unavailable' }
  if (rows.length === 0) return { state: 'pending', ...lead }
  let subagents: SubagentActivityRow[] = []
  try {
    const state = list.getSnapshot()
    subagents = collectSubagentRows(state.projectionsBySession, state.byId, sessionId)
  } catch {
    subagents = []
  }
  return { state: 'ready', leadSessionId: sessionId, rows: withActivity(list, rows), ...(subagents.length === 0 ? {} : { subagents }), ...lead }
}

function sameSnapshot(left: SquadTeamSnapshot, right: SquadTeamSnapshot): boolean {
  if (left.state !== right.state) return false
  if (left.state === 'unavailable' || right.state === 'unavailable') return true
  if (left.leadRunning !== right.leadRunning) return false
  if (left.state === 'pending' || right.state === 'pending') return true
  if (left.leadSessionId !== right.leadSessionId || left.rows.length !== right.rows.length) return false
  const sameRows = left.rows.every((row, index) => {
    const other = right.rows[index]
    return other !== undefined && row.id === other.id && row.label === other.label && row.name === other.name
      && row.mode === other.mode && row.createdAt === other.createdAt && row.running === other.running
  })
  return sameRows && sameSubagents(left.subagents, right.subagents)
}

export function unavailableTeamSource(): SquadTeamSource {
  return {
    kind: 'catalog',
    watch(_sessionId: string, onChange: (snapshot: SquadTeamSnapshot) => void): () => void {
      onChange({ state: 'unavailable' })
      return () => {}
    },
  }
}

export const CATALOG_REFRESH_LIMIT = 32

export function catalogTeamSource(list: SessionListFace, refreshProjections?: CatalogRefresh): SquadTeamSource {
  return {
    kind: 'catalog',
    watch(sessionId: string, onChange: (snapshot: SquadTeamSnapshot) => void): () => void {
      const requested = new Set<string>()
      let stopped = false
      const requestMissing = (): void => {
        if (refreshProjections === undefined || stopped || requested.size >= CATALOG_REFRESH_LIMIT) return
        let state: ReturnType<SessionListFace['getSnapshot']>
        try {
          state = list.getSnapshot()
        } catch {
          return
        }
        const projections = state.projectionsBySession
        const candidates: Array<{ id: string; subagent: boolean }> = [{ id: sessionId, subagent: false }]
        for (const row of collectSubagentRows(projections, state.byId, sessionId)) {
          if (row.mode === 'external') continue
          candidates.push({ id: row.id, subagent: true })
          if (candidates.length >= CATALOG_REFRESH_LIMIT) break
        }
        for (const { id, subagent } of candidates) {
          if (requested.size >= CATALOG_REFRESH_LIMIT) break
          if (requested.has(id)) continue
          if (catalogEntriesIn(projections, id) !== undefined) {
            // A cached catalog block omits summary-excluded projections such as contextPressure.
            const values = projections?.[id]?.values
            if (!subagent || (values?.modelSelection !== undefined && values?.contextPressure !== undefined)) continue
          }
          requested.add(id)
          try {
            // A failed explicit projection read must never surface as an unhandled rejection.
            void Promise.resolve(refreshProjections(id)).catch(() => {})
          } catch {
            // Keep local subscription alive when a Host bridge throws synchronously.
          }
        }
      }
      const read = (): { readable: boolean; value: unknown } => {
        try {
          return { readable: true, value: catalogValue(list, sessionId) }
        } catch {
          return { readable: false, value: undefined }
        }
      }
      const initial = read()
      if (!initial.readable) {
        onChange({ state: 'unavailable' })
        return () => {}
      }
      let current = snapshotOf(list, sessionId, initial.value)
      onChange(current)
      function publish(): void {
        const next = read()
        if (!next.readable || stopped) return
        const following = snapshotOf(list, sessionId, next.value)
        // A session can start, finish or report child activity without changing the catalog value.
        if (!sameSnapshot(current, following)) {
          current = following
          onChange(current)
        }
        requestMissing()
      }
      let stop: () => void
      try {
        stop = list.subscribe(publish)
      } catch {
        return () => { stopped = true }
      }
      requestMissing()
      return () => {
        stopped = true
        stop()
      }
    },
  }
}

export function createTeamSource(list: SessionListFace | undefined, refreshProjections?: CatalogRefresh): SquadTeamSource {
  return list === undefined ? unavailableTeamSource() : catalogTeamSource(list, refreshProjections)
}

export function sessionListFace(sessions: unknown): SessionListFace | undefined {
  if (typeof sessions !== 'object' || sessions === null) return undefined
  const list = (sessions as { list?: unknown }).list
  if (typeof list !== 'object' || list === null) return undefined
  const candidate = list as { getSnapshot?: unknown; subscribe?: unknown }
  if (typeof candidate.getSnapshot !== 'function' || typeof candidate.subscribe !== 'function') return undefined
  return candidate as SessionListFace
}
