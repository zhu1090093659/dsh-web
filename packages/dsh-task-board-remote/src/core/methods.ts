import {
  BOARD_DELTA_KEY,
  BOARD_DELTA_MAX_ROWS,
  CAP_DELTA,
  CODE_BOARD_REFUSED,
  CODE_BOARD_UNAVAILABLE,
  CODE_INVALID_ARGS,
  FRAME_ENVELOPE_BYTES,
  MAX_RESPONSE_BYTES,
  METHOD_BOARD_APPLY,
  METHOD_BOARD_OPTIONS,
  METHOD_BOARD_SNAPSHOT,
  REPLAY_LIMIT,
} from '../protocol.ts'
import type { BoardCall, BoardFace, BoardMethodHandler, BoardMethodResult, BoardSnapshotFace, DeltaRowFace } from './seam.ts'

interface BoardTaskRow extends DeltaRowFace {
  readonly [key: string]: unknown
}

// Forward only keys the host set so an absent option stays distinct from a blank value.
const META_KEYS = ['sessionDefaultPermission', 'cardDefaults', 'maxSubtaskDepth'] as const

export interface BoardMethodsOptions {
  readonly board: () => BoardFace | undefined
}

// Store in-flight promises with their action fingerprint so concurrent retries share one host action and eviction stays atomic.
interface ReplayEntry {
  readonly fingerprint: string
  readonly answer: Promise<BoardMethodResult>
}

class ReplayLog {
  readonly #limit: number
  readonly #entries = new Map<string, ReplayEntry>()

  constructor(limit: number) {
    this.#limit = limit
  }

  get(key: string): ReplayEntry | undefined {
    return this.#entries.get(key)
  }

  set(key: string, fingerprint: string, answer: Promise<BoardMethodResult>): void {
    this.#entries.delete(key)
    this.#entries.set(key, { fingerprint, answer })
    while (this.#entries.size > this.#limit) {
      const oldest = this.#entries.keys().next()
      if (oldest.done === true) break
      this.#entries.delete(oldest.value)
    }
  }

  // An unavailable attempt applied nothing, so its key must remain retryable.
  forget(key: string, answer: Promise<BoardMethodResult>): void {
    if (this.#entries.get(key)?.answer === answer) this.#entries.delete(key)
  }
}

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textField(payload: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = payload[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function unavailable(msg: string): BoardMethodResult {
  return { ok: false, code: CODE_BOARD_UNAVAILABLE, msg }
}

function invalid(msg: string): BoardMethodResult {
  return { ok: false, code: CODE_INVALID_ARGS, msg }
}

const SHARED_UTF8_ENCODER = new TextEncoder()

// GitHub integrations retain the original issue body for the browser's source pane. It duplicates
// description and is large enough to push an otherwise deliverable board past the frame cap; the
// phone renders neither it nor any other integration's cached remoteBody. Keep every other field.
function slimIntegration(task: unknown): unknown {
  if (!isRecord(task) || !isRecord(task.integrations)) return task
  const integrations: Record<string, unknown> = { ...task.integrations }
  let changed = false
  for (const [name, value] of Object.entries(task.integrations)) {
    if (!isRecord(value) || !Object.hasOwn(value, 'remoteBody')) continue
    const { remoteBody: _remoteBody, ...rest } = value
    integrations[name] = rest
    changed = true
  }
  return changed ? { ...task, integrations } : task
}

function slimSnapshot(snapshot: BoardSnapshotFace): BoardSnapshotFace {
  const tasks = (snapshot as Record<string, unknown>).tasks
  if (!Array.isArray(tasks)) return snapshot
  const projected = tasks.map(slimIntegration)
  return projected.some((task, index) => task !== tasks[index]) ? { ...snapshot, tasks: projected } : snapshot
}

// Refuse oversized bodies before the bridge drops the response frame.
function carried(r: unknown): BoardMethodResult {
  let bytes: number
  try {
    bytes = SHARED_UTF8_ENCODER.encode(JSON.stringify(r)).length
  } catch {
    return unavailable('the task board answered a body that cannot be serialized')
  }
  if (bytes > MAX_RESPONSE_BYTES - FRAME_ENVELOPE_BYTES) {
    return unavailable(`the task board answered ${bytes} bytes, past the ${MAX_RESPONSE_BYTES} byte frame cap`)
  }
  return { ok: true, r }
}

function readSnapshot(board: BoardFace): { readonly ok: true; readonly snapshot: BoardSnapshotFace } | { readonly ok: false; readonly result: BoardMethodResult } {
  let snapshot: unknown
  try {
    snapshot = board.snapshot()
  } catch (error) {
    return { ok: false, result: unavailable(`the task board could not be read: ${textOf(error)}`) }
  }
  if (!isRecord(snapshot) || typeof snapshot.revision !== 'number') {
    return { ok: false, result: unavailable('the task board answered no snapshot with a revision') }
  }
  return { ok: true, snapshot: snapshot as BoardSnapshotFace }
}

function sinceOf(payload: Readonly<Record<string, unknown>>): string | undefined {
  const value = payload.since
  return typeof value === 'string' && value !== '' ? value : undefined
}

// An unkeyed row cannot be reconciled, so callers must send the whole board.
function keyedById(rows: readonly unknown[]): rows is readonly BoardTaskRow[] {
  return rows.every(row => typeof row === 'object' && row !== null && typeof (row as { id?: unknown }).id === 'string')
}

// Keep the legacy snapshot shape while adding delta fields that older clients ignore.
function snapshotAnswer(board: BoardFace | undefined, payload: Readonly<Record<string, unknown>>, call: BoardCall): BoardMethodResult {
  if (board === undefined) return unavailable('the task board is not mounted on this host')
  const read = readSnapshot(board)
  if (!read.ok) return read.result
  const snapshot = slimSnapshot(read.snapshot)
  const revision = snapshot.revision
  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : undefined
  const whole = (token: string): BoardMethodResult => carried({
    mode: 'reset',
    token,
    revision,
    // A reset used to duplicate every row in both fields. Delta-capable clients read `tasks`;
    // older clients read `snapshot`, so each gets its own copy exactly once.
    ...(call.declares?.(CAP_DELTA) === true && tasks !== undefined ? { tasks } : { snapshot }),
  })
  // Without delta support, drop any retained base and answer a reset.
  const deltas = call.deltas
  if (call.declares?.(CAP_DELTA) !== true || deltas === undefined) {
    deltas?.drop?.(BOARD_DELTA_KEY)
    return whole('')
  }
  if (tasks === undefined || !keyedById(tasks)) return whole('')
  const answer = deltas
    .window<BoardTaskRow>(BOARD_DELTA_KEY, { maxRows: BOARD_DELTA_MAX_ROWS })
    .answer(tasks, sinceOf(payload))
  if (answer.mode === 'reset') return whole(answer.token)
  return carried({ mode: 'delta', token: answer.token, revision, changed: answer.changed, removed: answer.removed })
}

async function optionsAnswer(board: BoardFace | undefined): Promise<BoardMethodResult> {
  if (board === undefined) return unavailable('the task board is not mounted on this host')
  let document: unknown
  try {
    document = await board.modelCatalogOptions()
  } catch (error) {
    return unavailable(`the task board could not resolve its model catalog: ${textOf(error)}`)
  }
  if (!isRecord(document) || !isRecord(document.catalog)) return unavailable('the task board answered no model catalog')
  const read = readSnapshot(board)
  if (!read.ok) return read.result
  const meta: Record<string, unknown> = {}
  for (const key of META_KEYS) {
    const value = read.snapshot[key]
    if (value !== undefined) meta[key] = value
  }
  // Whale clients read board.options.verification.catalog per protocol-v1 §12.3;
  // keep top-level catalog for callers that already read it directly.
  return carried({ catalog: document.catalog, verification: { catalog: document.catalog }, meta })
}

function actionRowIdOf(action: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof action.id === 'string' && action.id !== '') return action.id
  if (typeof action.taskId === 'string' && action.taskId !== '') return action.taskId
  return undefined
}

async function applyOnce(board: BoardFace, requestId: string, action: Readonly<Record<string, unknown>>, optimisticId: string | undefined): Promise<BoardMethodResult> {
  let snapshot: unknown
  try {
    // A phone is not a DSH session; a stand-in initiator would corrupt audit and workspace inheritance.
    snapshot = await board.apply(requestId, action)
  } catch (error) {
    return { ok: false, code: CODE_BOARD_REFUSED, msg: textOf(error) }
  }
  if (!isRecord(snapshot) || typeof snapshot.revision !== 'number') {
    return unavailable('the task board answered no snapshot with a revision')
  }
  const projected = slimSnapshot(snapshot as BoardSnapshotFace)
  const rowId = actionRowIdOf(action)
  return carried({
    snapshot: projected,
    revision: projected.revision,
    requestId,
    ...(optimisticId === undefined ? {} : { optimisticId }),
    ...(rowId === undefined ? {} : { rowId }),
  })
}

async function applyAnswer(
  board: BoardFace | undefined,
  payload: Readonly<Record<string, unknown>>,
  call: BoardCall,
  replay: ReplayLog,
): Promise<BoardMethodResult> {
  const requestId = textField(payload, 'requestId')
  if (requestId === undefined) return invalid('board.apply requires a non-empty requestId')
  const action = payload.action
  if (!isRecord(action)) return invalid('board.apply requires an action object')
  if (board === undefined) return unavailable('the task board is not mounted on this host')
  // Scope replay keys to the connection and bind to action fingerprint so reusing a requestId with a different action is rejected.
  let fingerprint: string
  try {
    fingerprint = JSON.stringify(action)
  } catch {
    return invalid('board.apply action must be JSON-serializable')
  }
  const key = `${call.connectionId}\u0000${requestId}`
  const replayed = replay.get(key)
  if (replayed !== undefined) {
    if (replayed.fingerprint !== fingerprint) {
      return invalid('requestId was already used for a different action')
    }
    return await replayed.answer
  }
  const optimisticId = textField(payload, 'optimisticId')
  const attempt = applyOnce(board, requestId, action, optimisticId)
  replay.set(key, fingerprint, attempt)
  const answer = await attempt
  if (answer.ok !== true && answer.code === CODE_BOARD_UNAVAILABLE) {
    replay.forget(key, attempt)
  }
  return answer
}

export function createBoardMethods(options: BoardMethodsOptions): Readonly<Record<string, BoardMethodHandler>> {
  const replay = new ReplayLog(REPLAY_LIMIT)
  return {
    [METHOD_BOARD_SNAPSHOT]: (payload, call) => snapshotAnswer(options.board(), payload, call),
    [METHOD_BOARD_OPTIONS]: () => optionsAnswer(options.board()),
    [METHOD_BOARD_APPLY]: (payload, call) => applyAnswer(options.board(), payload, call, replay),
  }
}
