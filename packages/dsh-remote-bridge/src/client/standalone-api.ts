export type StandaloneProviderKind = 'official' | 'standalone-v1'

export interface StandaloneLeaseView {
  readonly publicOrigin: string
  readonly instanceId: string
  readonly expiresAt: number
  readonly attached: boolean
  readonly leaseValid: boolean
  readonly routeId?: string
}

export interface StandalonePublicState {
  readonly provider: StandaloneProviderKind
  readonly phase: string
  readonly scheduleEnabled: boolean
  readonly active?: StandaloneLeaseView & { readonly routeId: string }
  readonly staged?: StandaloneLeaseView
  readonly pending?: { readonly publicOrigin: string; readonly instanceId: string }
  readonly releasePending: boolean
  readonly writePending?: boolean
  readonly error?: string
  readonly detail?: string
}

export type StandaloneStatusOutcome =
  | { readonly kind: 'ok'; readonly state: StandalonePublicState }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'failed'; readonly status: number }

export type StandaloneActionKind = 'stage' | 'confirm' | 'cancel' | 'unbind'

export type StandaloneActionOutcome =
  | { readonly kind: 'ok'; readonly released?: boolean; readonly detail?: string; readonly state?: StandalonePublicState }
  | { readonly kind: 'rejected'; readonly code: string; readonly detail?: string; readonly state?: StandalonePublicState }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unreachable' }

export type StandaloneFetch = (url: string, init: RequestInit) => Promise<Response>

export const STANDALONE_STATUS_URL = 'remote-bridge/standalone'
export const STANDALONE_ACTION_URLS: Readonly<Record<StandaloneActionKind, string>> = {
  stage: 'remote-bridge/standalone/stage',
  confirm: 'remote-bridge/standalone/confirm',
  cancel: 'remote-bridge/standalone/cancel',
  unbind: 'remote-bridge/standalone/unbind',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseLeaseView(value: unknown): StandaloneLeaseView | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.publicOrigin !== 'string' || typeof value.instanceId !== 'string') return undefined
  if (typeof value.expiresAt !== 'number' || typeof value.attached !== 'boolean' || typeof value.leaseValid !== 'boolean') return undefined
  return {
    publicOrigin: value.publicOrigin,
    instanceId: value.instanceId,
    expiresAt: value.expiresAt,
    attached: value.attached,
    leaseValid: value.leaseValid,
    ...(typeof value.routeId === 'string' ? { routeId: value.routeId } : {}),
  }
}

export function parseStandalonePublicState(value: unknown): StandalonePublicState | undefined {
  if (!isRecord(value)) return undefined
  if (value.provider !== 'official' && value.provider !== 'standalone-v1') return undefined
  if (typeof value.phase !== 'string' || typeof value.releasePending !== 'boolean') return undefined
  const active = value.active === undefined ? undefined : parseLeaseView(value.active)
  const staged = value.staged === undefined ? undefined : parseLeaseView(value.staged)
  if (value.active !== undefined && (active === undefined || typeof active.routeId !== 'string')) return undefined
  if (value.staged !== undefined && staged === undefined) return undefined
  let pending: { publicOrigin: string; instanceId: string } | undefined
  if (value.pending !== undefined) {
    if (!isRecord(value.pending) || typeof value.pending.publicOrigin !== 'string' || typeof value.pending.instanceId !== 'string') return undefined
    pending = { publicOrigin: value.pending.publicOrigin, instanceId: value.pending.instanceId }
  }
  return {
    provider: value.provider,
    phase: value.phase,
    scheduleEnabled: value.scheduleEnabled === true,
    ...(active === undefined ? {} : { active: { ...active, routeId: active.routeId ?? '' } }),
    ...(staged === undefined ? {} : { staged }),
    ...(pending === undefined ? {} : { pending }),
    releasePending: value.releasePending,
    writePending: value.writePending === true,
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
  }
}

function shortCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : fallback
}

export async function readStandaloneStatus(options: { fetchImpl?: StandaloneFetch; signal?: AbortSignal } = {}): Promise<StandaloneStatusOutcome> {
  const send = options.fetchImpl ?? (globalThis.fetch?.bind(globalThis) as StandaloneFetch | undefined)
  if (send === undefined) return { kind: 'unreachable' }
  try {
    const response = await send(STANDALONE_STATUS_URL, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'error',
      mode: 'same-origin',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (response.status === 403) return { kind: 'forbidden' }
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok || !isRecord(body) || body.ok !== true) return { kind: 'failed', status: response.status }
    const state = parseStandalonePublicState(body.state)
    return state === undefined ? { kind: 'failed', status: response.status } : { kind: 'ok', state }
  } catch {
    return { kind: 'unreachable' }
  }
}

export async function postStandaloneAction(
  action: StandaloneActionKind,
  body: Record<string, unknown>,
  options: { fetchImpl?: StandaloneFetch; signal?: AbortSignal } = {},
): Promise<StandaloneActionOutcome> {
  const send = options.fetchImpl ?? (globalThis.fetch?.bind(globalThis) as StandaloneFetch | undefined)
  if (send === undefined) return { kind: 'unreachable' }
  try {
    const response = await send(STANDALONE_ACTION_URLS[action], {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      mode: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (response.status === 403) {
      const body403: unknown = await response.json().catch(() => undefined)
      if (isRecord(body403) && typeof body403.code === 'string' && body403.code !== 'forbidden') {
        const state = parseStandalonePublicState(body403.state)
        return {
          kind: 'rejected',
          code: shortCode(body403.code, 'forbidden'),
          ...(typeof body403.detail === 'string' ? { detail: shortCode(body403.detail, 'forbidden') } : {}),
          ...(state === undefined ? {} : { state }),
        }
      }
      return { kind: 'forbidden' }
    }
    const parsed: unknown = await response.json().catch(() => undefined)
    if (!isRecord(parsed)) return { kind: 'unreachable' }
    const state = parseStandalonePublicState(parsed.state)
    if (response.ok && parsed.ok === true) {
      return {
        kind: 'ok',
        ...(typeof parsed.released === 'boolean' ? { released: parsed.released } : {}),
        ...(typeof parsed.detail === 'string' ? { detail: shortCode(parsed.detail, 'upstream') } : {}),
        ...(state === undefined ? {} : { state }),
      }
    }
    return {
      kind: 'rejected',
      code: shortCode(parsed.code, 'http-' + String(response.status)),
      ...(typeof parsed.detail === 'string' ? { detail: shortCode(parsed.detail, 'upstream') } : {}),
      ...(state === undefined ? {} : { state }),
    }
  } catch {
    return { kind: 'unreachable' }
  }
}
