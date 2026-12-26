export interface SessionViewState {
  readonly completedTurn: number
  readonly readTurn: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function mergeReadingRecord(map: Map<string, SessionViewState>, raw: unknown): boolean {
  const row = asRecord(raw)
  if (row === undefined) return false
  const id = row.sessionId
  const completed = row.completedTurn
  const read = row.readTurn
  if (typeof id !== 'string' || id === '' || typeof completed !== 'number' || !Number.isFinite(completed) || typeof read !== 'number' || !Number.isFinite(read)) return false
  const prev = map.get(id)
  map.set(id, {
    completedTurn: Math.max(prev?.completedTurn ?? 0, completed),
    readTurn: Math.max(prev?.readTurn ?? 0, read),
  })
  return true
}

export function applyReadingFrameToMap(map: Map<string, SessionViewState>, frame: unknown): boolean {
  const record = asRecord(frame)
  if (record === undefined) return false
  if (record.type === 'baseline' && Array.isArray(record.items)) {
    for (const item of record.items) mergeReadingRecord(map, item)
    return true
  }
  if (record.type === 'changed') return mergeReadingRecord(map, record.state)
  return false
}

export function noteSessionTurnEndInMap(map: Map<string, SessionViewState>, sessionId: string, turn?: number): void {
  if (sessionId === '') return
  const prev = map.get(sessionId)
  const completedTurn = typeof turn === 'number' && Number.isFinite(turn)
    ? Math.max(prev?.completedTurn ?? 0, turn)
    : (prev?.completedTurn ?? 0) + 1
  map.set(sessionId, { completedTurn, readTurn: prev?.readTurn ?? 0 })
}

export function isSessionViewedInFocusedWindow(state: SessionViewState | undefined, baselineReady: boolean): boolean {
  if (!baselineReady || state === undefined) return false
  return state.completedTurn > 0 && state.readTurn >= state.completedTurn
}

export function turnNumberOfEventFrame(frame: unknown): number | undefined {
  const record = asRecord(frame)
  if (record === undefined || record.type !== 'event') return undefined
  const event = asRecord(record.event)
  if (event === undefined) return undefined
  const data = asRecord(event.data)
  const turn = data?.turn
  return typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined
}
