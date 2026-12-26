import { degradedRowOf, ledgerOwnerPid } from '../core/degraded-reason.ts'
import { isTaskAttachment, type TaskAttachment, type TaskAttachmentKind } from '../core/attachment.ts'
import { TASK_BOARD_PACKAGE } from '../core/package-name.ts'
import type { TaskRecord } from '../core/tasks.ts'
import { t } from './locales.ts'
import {
  isTaskParseDraft,
  TASK_BOARD_API_PREFIX,
  type TaskBoardAction,
  type TaskBoardActionEnvelope,
  type TaskBoardEventPayload,
  type TaskBoardParseDraft,
  type TaskBoardParseRequest,
  type TaskBoardSnapshot,
} from '../protocol.ts'

const CLIENT_API_PREFIX = TASK_BOARD_API_PREFIX.slice(1)

const IMPORT_MARKER = 'dsh.taskBoard.v2.hostImported'
const SOURCE_KEY = 'dsh.taskBoard.v2.sourceId'
const IMPORT_REQUEST_KEY = 'dsh.taskBoard.v2.importRequestId'
const REQUEST_TIMEOUT_MS = 15_000
const UPLOAD_TIMEOUT_MS = 120_000
const STREAM_ERROR_NOTIFY_MS = 15_000
const TASK_PARSE_TIMEOUT_SECONDS = 45

export type HostApiFailure =
  | 'not-mounted'
  | 'ledger-locked'
  | 'degraded'
  | 'unauthorized'
  | 'forbidden'
  | 'locked'
  | 'rejected'
  | 'timeout'
  | 'unreachable'
  | 'unexpected'

export class HostApiError extends Error {
  constructor(readonly failure: HostApiFailure, message: string, readonly status?: number) {
    super(message)
    this.name = 'HostApiError'
  }
}

const FAMILY_DEGRADED_ROUTE = 'api/dsh-web-all/degraded'

const DEGRADED_LOOKUP_TIMEOUT_MS = 2_000

function degradedFailureMessage(reason: string): { failure: 'ledger-locked' | 'degraded'; message: string } {
  const pid = ledgerOwnerPid(reason)
  if (pid === undefined) return { failure: 'degraded', message: t('board.hostError.degraded', { detail: reason }) }
  return { failure: 'ledger-locked', message: t('board.hostError.ledgerLocked', { pid: String(pid), detail: reason }) }
}

async function fetchDegradedReason(fetchImpl: typeof fetch): Promise<string | undefined> {
  const controller = new AbortController()
  const timer = globalThis.setTimeout(() => { controller.abort() }, DEGRADED_LOOKUP_TIMEOUT_MS)
  try {
    const response = await fetchImpl(FAMILY_DEGRADED_ROUTE, { signal: controller.signal, headers: { accept: 'application/json' }, cache: 'no-store' })
    if (!response.ok) return undefined
    return degradedRowOf(await response.json(), TASK_BOARD_PACKAGE)?.reason
  } catch {
    return undefined
  } finally {
    globalThis.clearTimeout(timer)
  }
}

export async function missingRouteFailure(
  fallback: string = t('board.hostError.notMounted'),
  fetchImpl: typeof fetch = fetch,
): Promise<HostApiError> {
  const absent = (): HostApiError => new HostApiError('not-mounted', fallback, 404)
  const reason = await fetchDegradedReason(fetchImpl)
  if (reason === undefined || reason === '') return absent()
  const described = degradedFailureMessage(reason)
  return new HostApiError(described.failure, described.message, 404)
}

function uuid(): string {
  return globalThis.crypto?.randomUUID?.() ?? `browser-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** Never passes a non-JSON Host response to JSON.parse; an unmounted route may answer with plain text. */
async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text()
  let parsed: unknown
  let readable = false
  if (text.trim() !== '') {
    try {
      parsed = JSON.parse(text)
      readable = true
    } catch {
      readable = false
    }
  }
  const hostError = readable && typeof parsed === 'object' && parsed !== null && typeof (parsed as { error?: unknown }).error === 'string'
    ? (parsed as { error: string }).error
    : undefined
  if (response.ok) {
    if (!readable) throw new HostApiError('unexpected', t('board.hostError.unexpected', { status: String(response.status) }), response.status)
    return parsed as T
  }
  if (hostError !== undefined) {
    // The Host answered with a reason of its own. A ledger lock is the one
    // class worth naming in the panel's words; the authentication fence and
    // every other action rejection are reported as they arrive.
    if (hostError === 'forbidden') throw new HostApiError('forbidden', t('board.hostError.forbidden'), response.status)
    if (response.status === 503 || /lock/i.test(hostError)) {
      throw new HostApiError('locked', t('board.hostError.locked', { detail: hostError }), response.status)
    }
    throw new HostApiError('rejected', hostError, response.status)
  }
  if (response.status === 404) throw await missingRouteFailure()
  if (response.status === 403) throw new HostApiError('forbidden', t('board.hostError.forbidden'), 403)
  if (response.status === 401) throw new HostApiError('unauthorized', t('board.hostError.unauthorized'), 401)
  throw new HostApiError('unexpected', t('board.hostError.unexpected', { status: String(response.status) }), response.status)
}

export interface TaskBoardHostTransport {
  bootstrap(legacy: readonly TaskRecord[]): Promise<TaskBoardSnapshot>
  state(): Promise<TaskBoardSnapshot>
  action(action: TaskBoardAction, initiator?: string): Promise<TaskBoardSnapshot>
  subscribe(listener: (event?: TaskBoardEventPayload) => void): () => void
  parseDraft(request: TaskBoardParseRequest, signal?: AbortSignal): Promise<TaskBoardParseDraft>
  uploadAttachment?(file: File, kind: TaskAttachmentKind): Promise<TaskAttachment>
  uploadStagedAttachment?(file: File, kind: TaskAttachmentKind): Promise<{ stagedId?: string; attachment: TaskAttachment }>
  gatherSessions?(): Promise<{ added: number; taskIds: string[] }>
}

export function attachmentImageUrl(attachmentId: string): string {
  return `${CLIENT_API_PREFIX}/attachments/image?id=${encodeURIComponent(attachmentId)}`
}

export class HttpTaskBoardHostTransport implements TaskBoardHostTransport {
  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = globalThis.localStorage) {}

  async bootstrap(legacy: readonly TaskRecord[]): Promise<TaskBoardSnapshot> {
    const initial = await this.state()
    const ledgerId = initial.scheduler.ledgerId
    if (legacy.length > 0 && ledgerId !== undefined && this.storage?.getItem(IMPORT_MARKER) !== ledgerId) {
      let sourceId = this.storage?.getItem(SOURCE_KEY)
      if (sourceId === null || sourceId === undefined || sourceId === '') {
        sourceId = uuid()
        this.storage?.setItem(SOURCE_KEY, sourceId)
      }
      let requestId = this.storage?.getItem(IMPORT_REQUEST_KEY)
      if (requestId === null || requestId === undefined || requestId === '') {
        requestId = uuid()
        this.storage?.setItem(IMPORT_REQUEST_KEY, requestId)
      }
      const snapshot = await this.post(requestId, { kind: 'import', sourceId, tasks: [...legacy] })
      this.storage?.setItem(IMPORT_MARKER, snapshot.scheduler.ledgerId ?? ledgerId)
      return snapshot
    }
    return initial
  }

  async state(): Promise<TaskBoardSnapshot> {
    return await this.request(`${CLIENT_API_PREFIX}/state`, { cache: 'no-store' })
  }

  async action(action: TaskBoardAction, initiator?: string): Promise<TaskBoardSnapshot> {
    return await this.post(uuid(), action, initiator)
  }

  private async post(requestId: string, action: TaskBoardAction, initiator?: string): Promise<TaskBoardSnapshot> {
    const envelope: TaskBoardActionEnvelope = { requestId, action, ...(initiator === undefined || initiator === '' ? {} : { initiator }) }
    return await this.request(`${CLIENT_API_PREFIX}/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
    })
  }

  private async request(url: string, init: RequestInit): Promise<TaskBoardSnapshot> {
    const controller = new AbortController()
    const timeout = globalThis.setTimeout(() => { controller.abort() }, REQUEST_TIMEOUT_MS)
    try {
      return await readJson<TaskBoardSnapshot>(await fetch(url, { ...init, signal: controller.signal }))
    } catch (error) {
      if (error instanceof HostApiError) throw error
      if (controller.signal.aborted) throw new HostApiError('timeout', t('board.hostError.timeout', { seconds: String(REQUEST_TIMEOUT_MS / 1_000) }))
      throw new HostApiError('unreachable', t('board.hostError.unreachable'))
    } finally {
      globalThis.clearTimeout(timeout)
    }
  }

  async parseDraft(request: TaskBoardParseRequest, signal?: AbortSignal): Promise<TaskBoardParseDraft> {
    let response: Response
    try {
      response = await fetch(`${CLIENT_API_PREFIX}/parse`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        ...(signal === undefined ? {} : { signal }),
      })
    } catch {
      throw new HostApiError('unreachable', t('board.hostError.unreachable'))
    }
    const text = await response.text()
    let parsed: unknown
    let readable = false
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text)
        readable = true
      } catch {
        readable = false
      }
    }
    const record = readable && typeof parsed === 'object' && parsed !== null
      ? parsed as { code?: unknown; error?: unknown; draft?: unknown }
      : undefined
    if (response.ok) {
      if (record !== undefined && isTaskParseDraft(record.draft)) return record.draft
      throw new HostApiError('unexpected', t('new.aiParseFailed', { error: t('board.hostError.unexpected', { status: String(response.status) }) }), response.status)
    }
    if (response.status === 404) throw await missingRouteFailure(t('new.aiParseUnavailable'))
    if (response.status === 403) throw new HostApiError('forbidden', t('board.hostError.forbidden'), 403)
    if (response.status === 401) throw new HostApiError('unauthorized', t('board.hostError.unauthorized'), 401)
    const code = typeof record?.code === 'string' ? record.code : undefined
    if (code === 'no-model') throw new HostApiError('rejected', t('new.aiParseNoModel'), response.status)
    if (code === 'timeout') throw new HostApiError('timeout', t('new.aiParseTimeout', { seconds: String(TASK_PARSE_TIMEOUT_SECONDS) }), response.status)
    const detail = typeof record?.error === 'string' && record.error !== '' ? record.error : String(response.status)
    throw new HostApiError('rejected', t('new.aiParseFailed', { error: detail }), response.status)
  }

  async uploadAttachment(file: File, kind: TaskAttachmentKind): Promise<TaskAttachment> {
    return (await this.uploadStagedAttachment(file, kind)).attachment
  }

  async uploadStagedAttachment(file: File, kind: TaskAttachmentKind): Promise<{ stagedId?: string; attachment: TaskAttachment }> {
    const controller = new AbortController()
    const timer = globalThis.setTimeout(() => { controller.abort() }, UPLOAD_TIMEOUT_MS)
    try {
      const query = new URLSearchParams({ kind, name: file.name, mediaType: file.type })
      const response = await fetch(`${CLIENT_API_PREFIX}/attachments/upload?${query.toString()}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
        signal: controller.signal,
      })
      const text = await response.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = undefined
      }
      const record = parsed as { ok?: unknown; stagedId?: unknown; attachment?: unknown; error?: unknown } | undefined
      if (response.ok) {
        if (record !== undefined && isTaskAttachment(record.attachment)) {
          return typeof record.stagedId === 'string' && record.stagedId !== ''
            ? { stagedId: record.stagedId, attachment: record.attachment }
            : { attachment: record.attachment }
        }
        throw new HostApiError('unexpected', t('board.hostError.unexpected', { status: String(response.status) }), response.status)
      }
      const detail = typeof record?.error === 'string' && record.error !== '' ? record.error : String(response.status)
      throw new HostApiError('rejected', detail, response.status)
    } catch (error) {
      if (error instanceof HostApiError) throw error
      if (controller.signal.aborted) throw new HostApiError('timeout', t('board.hostError.timeout', { seconds: String(UPLOAD_TIMEOUT_MS / 1000) }))
      throw new HostApiError('unreachable', t('board.hostError.unreachable'))
    } finally {
      globalThis.clearTimeout(timer)
    }
  }

  async gatherSessions(): Promise<{ added: number; taskIds: string[] }> {
    const controller = new AbortController()
    const timer = globalThis.setTimeout(() => { controller.abort() }, UPLOAD_TIMEOUT_MS)
    try {
      const response = await fetch(`${CLIENT_API_PREFIX}/gather`, { method: 'POST', signal: controller.signal })
      const parsed = await response.json() as { ok?: unknown; added?: unknown; taskIds?: unknown; error?: unknown } | null
      if (!response.ok || parsed === null || parsed.ok !== true || typeof parsed.added !== 'number' || !Array.isArray(parsed.taskIds)) {
        const detail = typeof parsed?.error === 'string' ? parsed.error : String(response.status)
        throw new HostApiError('rejected', detail, response.status)
      }
      return { added: parsed.added, taskIds: parsed.taskIds.filter((id): id is string => typeof id === 'string') }
    } finally {
      globalThis.clearTimeout(timer)
    }
  }

  subscribe(listener: (event?: TaskBoardEventPayload) => void): () => void {
    const events = new EventSource(`${CLIENT_API_PREFIX}/events`)
    let lastStreamErrorNotify = 0
    events.onmessage = (message: MessageEvent<string>): void => {
      try {
        const parsed = JSON.parse(message.data) as TaskBoardEventPayload
        if (parsed === null || typeof parsed !== 'object' || typeof parsed.revision !== 'number') throw new Error('invalid event frame')
        listener(parsed)
      } catch {
        listener()
      }
    }
    // Every connect and every reconnect is a resynchronization point: the route
    // pushes one frame when it accepts a stream, but a frame whose revision
    // already matches the mirrored one is what the panel applies without a
    // read, so the connection itself asks for the snapshot. Without this, a
    // stream that came back after an outage would only catch up if some later
    // Host write happened to move the revision past the mirror.
    events.onopen = (): void => { listener() }
    // A stream that cannot connect at all (unmounted route, refused socket) is
// how a Host half that never mounted looks from the browser; nudge the
// panel into one state read so the failure becomes visible.
    events.onerror = (): void => {
      const now = Date.now()
      if (now - lastStreamErrorNotify < STREAM_ERROR_NOTIFY_MS) return
      lastStreamErrorNotify = now
      listener()
    }
    const onVisible = (): void => { if (document.visibilityState === 'visible') listener() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      events.close()
    }
  }
}
