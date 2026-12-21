import { asJsonObject } from '../http.ts'
import {
  HARNESS_REMOTE_LABEL_MAX_LENGTH,
  HARNESS_REMOTE_OPTIONS_MAX_ITEMS,
  type RemoteHarnessCatalog,
  type RemoteHarnessOptionItem,
  type RemoteHarnessOptionSet,
  type RemoteHarnessLaunchParams,
  type RemoteHarnessPermissionMode,
  type RemoteHarnessSource,
  type RemoteHarnessTargetParams,
} from '../protocol.ts'

export const AGENTS_HARNESS_NATIVE_SERVICE = 'agentsHarnessNative'

const STREAMING_PROTOCOLS = new Set(['acp', 'claude-stream-json', 'codex-app-server'])
const ADAPTER_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/
const PROFILE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/
const MAX_CWD_LENGTH = 1_024
const MAX_ALIAS_LENGTH = 200
const MAX_PIN_LENGTH = 200
const MAX_PROMPT_LENGTH = 32_000
const MAX_WARNING_LENGTH = 1_000

const TARGET_FIELDS = ['alias', 'cwd', 'source', 'model', 'reasoningEffort', 'permissions', 'sessionMode'] as const
const OPTIONS_FIELDS = [...TARGET_FIELDS, 'refresh'] as const
const LAUNCH_FIELDS = [...TARGET_FIELDS, 'firstMessage', 'requestId'] as const

export interface HarnessServiceResult {
  status: number
  body: unknown
}

type HarnessNativeSourceLike =
  | { kind: 'adapter'; adapter: string }
  | { kind: 'profile'; profileId: string }

interface HarnessNativeTargetLike {
  sshHost: string
  cwd: string
  source: HarnessNativeSourceLike
  model?: string
  reasoningEffort?: string
  permissions?: RemoteHarnessPermissionMode
  sessionMode?: string
}

interface HarnessNativeProfileRowLike {
  id?: unknown
  name?: unknown
  adapter?: unknown
  enabled?: unknown
  model?: unknown
  reasoningEffort?: unknown
  permissions?: unknown
}

interface HarnessNativeFaceLike {
  apiVersion: 1
  available(): boolean
  catalog(): {
    adapters: Array<{ id?: unknown; label?: unknown; defaultCommand?: unknown; protocol?: unknown }>
    profiles: HarnessNativeProfileRowLike[]
  }
  options(target: HarnessNativeTargetLike, probe?: { refresh?: boolean }): Promise<unknown>
  launch(target: HarnessNativeTargetLike & { firstMessage: string; requestId?: string }): Promise<{ sessionId?: unknown }>
}

export interface RemoteHarnessBridgeDeps {
  ctx?: { get?: (name: string, strict?: boolean) => unknown }
  aliasKnown: (alias: string) => boolean
}

export type RemoteHarnessBridge = ReturnType<typeof createRemoteHarnessBridge>

function errorMessage(error: unknown): string {
  const raw = error instanceof Error && error.message !== '' ? error.message : String(error)
  return raw.length > MAX_WARNING_LENGTH ? raw.slice(0, MAX_WARNING_LENGTH) : raw
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

function statusForHarnessError(code: string | undefined): number {
  switch (code) {
    case 'invalid-request': return 400
    case 'harness-not-found':
    case 'harness-session-not-found': return 404
    case 'harness-disabled':
    case 'harness-ssh-host-unknown':
    case 'harness-session-busy':
    case 'harness-session-closed': return 409
    case 'harness-adapter-unavailable':
    case 'harness-ssh-unavailable':
    case 'harness-session-limit': return 503
    case 'harness-start-failed':
    case 'session-create-failed': return 502
    default: return 502
  }
}

function fail(status: number, code: string, message: string): HarnessServiceResult {
  return { status, body: { error: message, code } }
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !value.includes('\u0000') && !value.includes('\r') && !value.includes('\n')
}

function exactFields(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every(key => allowed.includes(key))
}

function parseSource(raw: unknown): RemoteHarnessSource | undefined {
  const record = asJsonObject(raw)
  if (record === undefined) return undefined
  if (record.kind === 'adapter') {
    if (!exactFields(record, ['kind', 'adapter'])) return undefined
    return typeof record.adapter === 'string' && ADAPTER_ID_RE.test(record.adapter) ? { kind: 'adapter', adapter: record.adapter } : undefined
  }
  if (record.kind === 'profile') {
    if (!exactFields(record, ['kind', 'profileId'])) return undefined
    return typeof record.profileId === 'string' && PROFILE_ID_RE.test(record.profileId) ? { kind: 'profile', profileId: record.profileId } : undefined
  }
  return undefined
}

function parseTarget(body: Record<string, unknown>, aliasKnown: (alias: string) => boolean):
  | { ok: true; value: RemoteHarnessTargetParams }
  | { ok: false; failure: HarnessServiceResult } {
  if (!validText(body.alias, MAX_ALIAS_LENGTH)) return { ok: false, failure: fail(400, 'invalid-request', 'alias must be non-empty host text') }
  const alias = body.alias.trim()
  if (alias === '' || alias.startsWith('-')) return { ok: false, failure: fail(400, 'invalid-request', 'alias must not start with a dash') }
  if (!aliasKnown(alias)) return { ok: false, failure: fail(404, 'harness-ssh-host-unknown', 'unknown SSH host alias: ' + alias) }
  if (!validText(body.cwd, MAX_CWD_LENGTH) || !body.cwd.trim().startsWith('/')) {
    return { ok: false, failure: fail(400, 'invalid-request', 'cwd must be an absolute POSIX path') }
  }
  const source = parseSource(body.source)
  if (source === undefined) return { ok: false, failure: fail(400, 'invalid-request', 'source must name one adapter or profile id') }
  for (const key of ['model', 'reasoningEffort', 'sessionMode'] as const) {
    if (body[key] !== undefined && !validText(body[key], MAX_PIN_LENGTH)) {
      return { ok: false, failure: fail(400, 'invalid-request', key + ' must be NUL-free text of at most ' + String(MAX_PIN_LENGTH) + ' characters') }
    }
  }
  if (body.permissions !== undefined && body.permissions !== 'auto' && body.permissions !== 'manual') {
    return { ok: false, failure: fail(400, 'invalid-request', 'permissions must be auto or manual') }
  }
  return {
    ok: true,
    value: {
      alias,
      cwd: body.cwd.trim(),
      source,
      ...(body.model !== undefined ? { model: (body.model as string).trim() } : {}),
      ...(body.reasoningEffort !== undefined ? { reasoningEffort: (body.reasoningEffort as string).trim() } : {}),
      ...(body.permissions !== undefined ? { permissions: body.permissions as RemoteHarnessPermissionMode } : {}),
      ...(body.sessionMode !== undefined ? { sessionMode: (body.sessionMode as string).trim() } : {}),
    },
  }
}

function faceTarget(target: RemoteHarnessTargetParams): HarnessNativeTargetLike {
  const source = target.source.kind === 'adapter'
    ? { kind: 'adapter' as const, adapter: target.source.adapter }
    : { kind: 'profile' as const, profileId: target.source.profileId }
  return {
    sshHost: target.alias,
    cwd: target.cwd,
    source,
    ...(target.model !== undefined ? { model: target.model } : {}),
    ...(target.reasoningEffort !== undefined ? { reasoningEffort: target.reasoningEffort } : {}),
    ...(target.permissions !== undefined ? { permissions: target.permissions } : {}),
    ...(target.sessionMode !== undefined ? { sessionMode: target.sessionMode } : {}),
  }
}

function optionItem(raw: unknown): RemoteHarnessOptionItem | undefined {
  const record = asJsonObject(raw)
  if (record === undefined || typeof record.value !== 'string' || record.value === '' || record.value.length > MAX_PIN_LENGTH) return undefined
  const label = typeof record.label === 'string' && record.label !== '' ? record.label.slice(0, HARNESS_REMOTE_LABEL_MAX_LENGTH) : record.value
  const description = typeof record.description === 'string' && record.description !== ''
    ? record.description.slice(0, MAX_WARNING_LENGTH)
    : undefined
  const efforts = Array.isArray(record.efforts)
    ? record.efforts.filter((item): item is string => typeof item === 'string' && item !== '').slice(0, HARNESS_REMOTE_OPTIONS_MAX_ITEMS)
    : undefined
  return {
    value: record.value,
    label,
    ...(description === undefined ? {} : { description }),
    ...(efforts === undefined ? {} : { efforts }),
  }
}

function boundedItems(value: unknown): RemoteHarnessOptionItem[] {
  if (!Array.isArray(value)) return []
  const out: RemoteHarnessOptionItem[] = []
  for (const entry of value) {
    if (out.length >= HARNESS_REMOTE_OPTIONS_MAX_ITEMS) break
    const item = optionItem(entry)
    if (item !== undefined) out.push(item)
  }
  return out
}

function boundedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (out.length >= HARNESS_REMOTE_OPTIONS_MAX_ITEMS) break
    if (typeof entry === 'string' && entry !== '') out.push(entry.slice(0, MAX_PIN_LENGTH))
  }
  return out
}

export function projectRemoteHarnessOptions(raw: unknown): RemoteHarnessOptionSet {
  const record = asJsonObject(raw) ?? {}
  const currentModel = typeof record.currentModel === 'string' && record.currentModel !== '' ? record.currentModel.slice(0, MAX_PIN_LENGTH) : undefined
  const currentEffort = typeof record.currentEffort === 'string' && record.currentEffort !== '' ? record.currentEffort.slice(0, MAX_PIN_LENGTH) : undefined
  const currentMode = typeof record.currentMode === 'string' && record.currentMode !== '' ? record.currentMode.slice(0, MAX_PIN_LENGTH) : undefined
  const warnings = Array.isArray(record.warnings)
    ? record.warnings.filter((w): w is string => typeof w === 'string' && w !== '').slice(0, 10).map(w => w.slice(0, MAX_WARNING_LENGTH))
    : undefined
  return {
    models: boundedItems(record.models),
    efforts: boundedStrings(record.efforts),
    modes: boundedItems(record.modes),
    ...(currentModel === undefined ? {} : { currentModel }),
    ...(currentEffort === undefined ? {} : { currentEffort }),
    ...(currentMode === undefined ? {} : { currentMode }),
    ...(warnings === undefined || warnings.length === 0 ? {} : { warnings }),
  }
}

export function createRemoteHarnessBridge(deps: RemoteHarnessBridgeDeps) {
  const readFace = (): HarnessNativeFaceLike | undefined => {
    let raw: unknown
    try {
      raw = deps.ctx?.get?.(AGENTS_HARNESS_NATIVE_SERVICE, true)
    } catch {
      return undefined
    }
    const record = asJsonObject(raw)
    if (record === undefined || record.apiVersion !== 1) return undefined
    if (typeof record.available !== 'function' || typeof record.catalog !== 'function'
      || typeof record.options !== 'function' || typeof record.launch !== 'function') return undefined
    return record as unknown as HarnessNativeFaceLike
  }

  const requireUsableFace = (): { face?: HarnessNativeFaceLike; failure?: HarnessServiceResult } => {
    const face = readFace()
    if (face === undefined) return { failure: fail(503, 'harness-adapter-unavailable', 'dsh-agents native harness service is unavailable') }
    let usable = false
    try { usable = face.available() } catch { usable = false }
    if (!usable) return { failure: fail(503, 'harness-adapter-unavailable', 'dsh-agents native harness sessions are unavailable') }
    return { face }
  }

  return {
    catalog(): HarnessServiceResult {
      const face = readFace()
      if (face === undefined) return { status: 200, body: { available: false, adapters: [], profiles: [] } satisfies RemoteHarnessCatalog }
      try {
        if (!face.available()) return { status: 200, body: { available: false, adapters: [], profiles: [] } satisfies RemoteHarnessCatalog }
        const snapshot = face.catalog()
        const adapters = [] as RemoteHarnessCatalog['adapters']
        const labels = new Map<string, string>()
        for (const item of Array.isArray(snapshot.adapters) ? snapshot.adapters : []) {
          if (typeof item?.id !== 'string' || !ADAPTER_ID_RE.test(item.id)) continue
          if (typeof item.protocol !== 'string' || !STREAMING_PROTOCOLS.has(item.protocol)) continue
          const label = typeof item.label === 'string' && item.label.trim() !== '' ? item.label : item.id
          labels.set(item.id, label)
          if (!adapters.some(entry => entry.id === item.id)) {
            adapters.push({
              id: item.id,
              label,
              defaultCommand: typeof item.defaultCommand === 'string' ? item.defaultCommand : '',
              protocol: item.protocol,
            })
          }
        }
        const profiles: RemoteHarnessCatalog['profiles'] = []
        for (const row of Array.isArray(snapshot.profiles) ? snapshot.profiles : []) {
          if (row.enabled !== true || typeof row.id !== 'string' || !PROFILE_ID_RE.test(row.id)) continue
          if (typeof row.adapter !== 'string' || !labels.has(row.adapter) || typeof row.name !== 'string') continue
          if (profiles.some(entry => entry.id === row.id)) continue
          profiles.push({
            id: row.id,
            name: row.name,
            adapter: row.adapter,
            adapterLabel: labels.get(row.adapter) ?? row.adapter,
            ...(typeof row.model === 'string' && row.model !== '' ? { model: row.model } : {}),
            ...(typeof row.reasoningEffort === 'string' && row.reasoningEffort !== '' ? { reasoningEffort: row.reasoningEffort } : {}),
            ...(row.permissions === 'auto' || row.permissions === 'manual' ? { permissions: row.permissions } : {}),
          })
        }
        return { status: 200, body: { available: true, adapters, profiles } satisfies RemoteHarnessCatalog }
      } catch {
        return { status: 200, body: { available: false, adapters: [], profiles: [] } satisfies RemoteHarnessCatalog }
      }
    },
    async options(raw: unknown): Promise<HarnessServiceResult> {
      const body = asJsonObject(raw)
      if (body === undefined || !exactFields(body, OPTIONS_FIELDS)) return fail(400, 'invalid-request', 'unexpected request fields')
      if (body.refresh !== undefined && typeof body.refresh !== 'boolean') return fail(400, 'invalid-request', 'refresh must be a boolean')
      const target = parseTarget(body, deps.aliasKnown)
      if (!target.ok) return target.failure
      const { face, failure } = requireUsableFace()
      if (face === undefined) return failure!
      try {
        const result = await face.options(faceTarget(target.value), { ...(body.refresh === true ? { refresh: true } : {}) })
        return { status: 200, body: projectRemoteHarnessOptions(result) }
      } catch (error) {
        const code = errorCode(error)
        return fail(statusForHarnessError(code), code ?? 'harness-probe-failed', errorMessage(error))
      }
    },
    async launch(raw: unknown): Promise<HarnessServiceResult> {
      const body = asJsonObject(raw)
      if (body === undefined || !exactFields(body, LAUNCH_FIELDS)) return fail(400, 'invalid-request', 'unexpected request fields')
      if (typeof body.firstMessage !== 'string' || body.firstMessage.trim() === '' || body.firstMessage.length > MAX_PROMPT_LENGTH) {
        return fail(400, 'invalid-request', 'firstMessage must be non-blank text of at most ' + String(MAX_PROMPT_LENGTH) + ' characters')
      }
      if (body.requestId !== undefined && (typeof body.requestId !== 'string' || body.requestId.length === 0 || body.requestId.length > 200 || (body.requestId.includes('\u0000') || body.requestId.includes('\r') || body.requestId.includes('\n')))) {
        return fail(400, 'invalid-request', 'requestId must be a non-empty handle of at most 200 characters')
      }
      const target = parseTarget(body, deps.aliasKnown)
      if (!target.ok) return target.failure
      const { face, failure } = requireUsableFace()
      if (face === undefined) return failure!
      try {
        const request: RemoteHarnessLaunchParams = {
          ...target.value,
          firstMessage: body.firstMessage,
          ...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
        }
        const result = await face.launch({ ...faceTarget(request), firstMessage: request.firstMessage, ...(request.requestId !== undefined ? { requestId: request.requestId } : {}) })
        if (typeof result?.sessionId !== 'string' || result.sessionId === '') {
          return fail(502, 'session-create-failed', 'the native harness launch returned no session id')
        }
        return { status: 200, body: { sessionId: result.sessionId } }
      } catch (error) {
        const code = errorCode(error)
        return fail(statusForHarnessError(code), code ?? 'harness-start-failed', errorMessage(error))
      }
    },
  }
}
