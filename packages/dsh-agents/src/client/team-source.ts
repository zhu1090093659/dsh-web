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

export type SquadTeamSnapshot =
  | { state: 'unavailable' }
  | { state: 'pending'; leadRunning?: boolean }
  | { state: 'ready'; leadSessionId: string; rows: readonly SquadTeammateRow[]; leadRunning?: boolean }

export interface SquadTeamSource {
  readonly kind: 'catalog'
  watch(sessionId: string, onChange: (snapshot: SquadTeamSnapshot) => void): () => void
}

export interface SessionListFace {
  getSnapshot(): {
    readonly projectionsBySession?: Readonly<Record<string, SessionProjectionFace | undefined>>
    readonly byId?: Readonly<Record<string, { readonly running?: boolean } | undefined>>
  }
  subscribe(listener: () => void): () => void
}

export interface SessionProjectionFace {
  readonly values: Readonly<Record<string, unknown>>
}

export const SUBAGENT_CATALOG_PROJECTION_KEY = 'subagentCatalog'

const CATALOG_MODES = ['one-shot', 'continuable', 'external', 'unknown'] as const

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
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

function snapshotOf(list: SessionListFace, sessionId: string, value: unknown): SquadTeamSnapshot {
  const leadRunning = summaryOf(list, sessionId)
  const lead = leadRunning === undefined ? {} : { leadRunning }
  // An empty catalog means the Lead has not spawned yet, not that the squad has no members.
  if (value === undefined) return { state: 'pending', ...lead }
  const rows = readCatalogValue(value)
  // An unreadable catalog is a capability mismatch, not an empty roster.
  if (rows === undefined) return { state: 'unavailable' }
  if (rows.length === 0) return { state: 'pending', ...lead }
  return { state: 'ready', leadSessionId: sessionId, rows: withActivity(list, rows), ...lead }
}

function sameSnapshot(left: SquadTeamSnapshot, right: SquadTeamSnapshot): boolean {
  if (left.state !== right.state) return false
  if (left.state === 'unavailable' || right.state === 'unavailable') return true
  if (left.leadRunning !== right.leadRunning) return false
  if (left.state === 'pending' || right.state === 'pending') return true
  if (left.leadSessionId !== right.leadSessionId || left.rows.length !== right.rows.length) return false
  return left.rows.every((row, index) => {
    const other = right.rows[index]
    return other !== undefined && row.id === other.id && row.label === other.label && row.name === other.name
      && row.mode === other.mode && row.createdAt === other.createdAt && row.running === other.running
  })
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

export function catalogTeamSource(list: SessionListFace): SquadTeamSource {
  return {
    kind: 'catalog',
    watch(sessionId: string, onChange: (snapshot: SquadTeamSnapshot) => void): () => void {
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
        if (!next.readable) return
        const following = snapshotOf(list, sessionId, next.value)
        // A session can start, finish or report child activity without changing the catalog value.
        if (sameSnapshot(current, following)) return
        current = following
        onChange(current)
      }
      let stop: () => void
      try {
        stop = list.subscribe(publish)
      } catch {
        return () => {}
      }
      return () => { stop() }
    },
  }
}

export function createTeamSource(list: SessionListFace | undefined): SquadTeamSource {
  return list === undefined ? unavailableTeamSource() : catalogTeamSource(list)
}

export function sessionListFace(sessions: unknown): SessionListFace | undefined {
  if (typeof sessions !== 'object' || sessions === null) return undefined
  const list = (sessions as { list?: unknown }).list
  if (typeof list !== 'object' || list === null) return undefined
  const candidate = list as { getSnapshot?: unknown; subscribe?: unknown }
  if (typeof candidate.getSnapshot !== 'function' || typeof candidate.subscribe !== 'function') return undefined
  return candidate as SessionListFace
}
