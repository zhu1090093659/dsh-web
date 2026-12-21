import { AgentsError } from '../core/errors.ts'
import {
  gateHarnessDraft,
  HARNESS_CWD_MAX_LENGTH,
  HARNESS_MODEL_MAX_LENGTH,
  HARNESS_NAME_MAX_LENGTH,
  HARNESS_PERMISSION_MODES,
  HARNESS_PROMPT_MAX_LENGTH,
  isHarnessId,
  PIN_MAX_LENGTH,
  type HarnessAdapterInfo,
  type HarnessOptionSet,
  type HarnessPermissionMode,
  type HarnessProfile,
  type HarnessProfileDraft,
  type HarnessProtocolKind,
} from '../protocol.ts'
import type { HarnessHostFace } from './harness-service.ts'
import type { NativeAgentMirror } from './native-mirror.ts'

export const AGENTS_HARNESS_NATIVE_SERVICE = 'agentsHarnessNative'

export type AgentsRemoteHarnessSource =
  | { kind: 'adapter'; adapter: string }
  | { kind: 'profile'; profileId: string }

export interface AgentsRemoteHarnessTarget {
  sshHost: string
  cwd: string
  source: AgentsRemoteHarnessSource
  model?: string
  reasoningEffort?: string
  permissions?: HarnessPermissionMode
  sessionMode?: string
}

export interface AgentsRemoteHarnessCatalog {
  adapters: HarnessAdapterInfo[]
  profiles: HarnessProfile[]
}

/** Host-internal capability face for peer plugins (such as dsh-ssh); catalog rows carry env/settings and must be projected before HTTP. */
export interface AgentsHarnessNativeFace {
  readonly apiVersion: 1
  available(): boolean
  catalog(): AgentsRemoteHarnessCatalog
  options(target: AgentsRemoteHarnessTarget, probe?: { refresh?: boolean; signal?: AbortSignal }): Promise<HarnessOptionSet>
  launch(target: AgentsRemoteHarnessTarget & { firstMessage?: string; title?: string; requestId?: string }): Promise<{ sessionId: string }>
}

export interface RemoteHarnessProfileBuild {
  profile: HarnessProfile
  title: string
  protocolKind: HarnessProtocolKind
}

function fail(message: string): never {
  throw new AgentsError('invalid-request', message)
}

function hasForbiddenChars(value: string): boolean {
  return value.includes('\u0000') || value.includes('\r') || value.includes('\n')
}

function cleanPin(value: string | undefined, fallback: string | undefined, max: number, label: string): string | undefined {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || hasForbiddenChars(value)) fail('the ' + label + ' must not contain control line breaks or NUL')
  const trimmed = value.trim()
  if (trimmed.length > max) fail('the ' + label + ' exceeds ' + String(max) + ' characters')
  return trimmed === '' ? undefined : trimmed
}

function validateSshHost(value: unknown): string {
  if (typeof value !== 'string') fail('sshHost must be a string')
  if (hasForbiddenChars(value)) fail('sshHost must not contain line breaks or NUL')
  const alias = value.trim()
  if (alias === '' || alias.startsWith('-') || alias.length > PIN_MAX_LENGTH) {
    fail('sshHost must be a non-empty host alias of at most ' + String(PIN_MAX_LENGTH) + ' characters')
  }
  return alias
}

function validateRemoteCwd(value: unknown): string {
  if (typeof value !== 'string') fail('cwd must be a string')
  if (hasForbiddenChars(value)) fail('cwd must not contain line breaks or NUL')
  const cwd = value.trim()
  if (cwd === '' || !cwd.startsWith('/') || cwd.length > HARNESS_CWD_MAX_LENGTH) {
    fail('cwd must be an absolute POSIX path of at most ' + String(HARNESS_CWD_MAX_LENGTH) + ' characters')
  }
  return cwd
}

const CROSS_HOST_PATH_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'NODE_OPTIONS',
])

function profileEnvForHost(env: Record<string, string> | undefined, sameSshHost: boolean): Record<string, string> | undefined {
  if (env === undefined) return undefined
  const entries = Object.entries(env).filter(([key]) => sameSshHost || !CROSS_HOST_PATH_ENV_KEYS.has(key))
  return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

function bareCommandOnCrossHost(command: string | undefined, sameSshHost: boolean): string | undefined {
  const trimmed = command?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  if (!sameSshHost && (trimmed.includes('/') || trimmed.includes('\\'))) return undefined
  return trimmed
}

export function buildRemoteHarnessProfile(
  target: AgentsRemoteHarnessTarget,
  harness: HarnessHostFace,
): RemoteHarnessProfileBuild {
  const sshHost = validateSshHost(target.sshHost)
  const cwd = validateRemoteCwd(target.cwd)
  const source = target.source as AgentsRemoteHarnessSource | undefined
  if (source === null || typeof source !== 'object') fail('source is required')
  const adapterInfos = harness.adapterInfos()
  let base: HarnessProfile | undefined
  let adapterId: string
  let protocolKind: HarnessProtocolKind
  let title: string

  if (source.kind === 'adapter') {
    const adapter = typeof source.adapter === 'string' ? source.adapter.trim() : ''
    if (adapter === '' || adapter.length > 64 || hasForbiddenChars(adapter)) fail('source.adapter must be a non-empty adapter id')
    const info = adapterInfos.find(candidate => candidate.id === adapter)
    if (info === undefined) throw new AgentsError('harness-adapter-unavailable', 'no harness adapter "' + adapter + '" is registered')
    if (info.protocol === undefined) {
      throw new AgentsError('harness-adapter-unavailable', 'the adapter "' + adapter + '" declares no persistent streaming protocol')
    }
    adapterId = info.id
    protocolKind = info.protocol
    title = info.label
  } else if (source.kind === 'profile') {
    const profileId = typeof source.profileId === 'string' ? source.profileId : ''
    if (!isHarnessId(profileId)) fail('source.profileId must be a lowercase harness profile id')
    const found = harness.get(profileId)
    if (found === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + profileId + '"')
    if (!found.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + found.name + '" is disabled')
    base = found
    const info = adapterInfos.find(candidate => candidate.id === found.adapter)
    if (info === undefined || info.protocol === undefined) {
      throw new AgentsError('harness-adapter-unavailable', 'the adapter "' + found.adapter + '" declares no persistent streaming protocol')
    }
    adapterId = info.id
    protocolKind = info.protocol
    title = base.name
  } else {
    fail('source.kind must be adapter or profile')
  }

  const model = cleanPin(target.model, base?.model, HARNESS_MODEL_MAX_LENGTH, 'model')
  const reasoningEffort = cleanPin(target.reasoningEffort, base?.reasoningEffort, PIN_MAX_LENGTH, 'reasoning effort')
  const permissions = target.permissions ?? base?.permissions ?? 'auto'
  if (!(HARNESS_PERMISSION_MODES as readonly string[]).includes(permissions)) fail('permissions must be auto or manual')
  const requestedMode = cleanPin(target.sessionMode, undefined, PIN_MAX_LENGTH, 'session mode')
  if (requestedMode !== undefined && protocolKind !== 'acp') fail('sessionMode is only supported by ACP harness adapters')
  const sessionMode = protocolKind === 'acp' ? (target.sessionMode !== undefined ? requestedMode : base?.sessionMode) : undefined
  const sameSshHost = base !== undefined && base.transport === 'ssh' && base.sshHost === sshHost
  const env = profileEnvForHost(base?.env, sameSshHost)
  const command = bareCommandOnCrossHost(base?.command, sameSshHost)
  const settings = base?.settings === undefined ? undefined : (JSON.parse(JSON.stringify(base.settings)) as Record<string, unknown>)

  const draft: HarnessProfileDraft = {
    name: title.slice(0, HARNESS_NAME_MAX_LENGTH),
    adapter: adapterId,
    enabled: true,
    transport: 'ssh',
    sshHost,
    cwd,
    permissions,
    ...(command !== undefined && command !== '' ? { command } : {}),
    ...(base?.args !== undefined ? { args: [...base.args] } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(sameSshHost && base?.settingsPath !== undefined ? { settingsPath: base.settingsPath } : {}),
    ...(sameSshHost && base?.appDataDir !== undefined ? { appDataDir: base.appDataDir } : {}),
    ...(base?.agent !== undefined ? { agent: base.agent } : {}),
    ...(base?.authMethod !== undefined ? { authMethod: base.authMethod } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(sessionMode !== undefined ? { sessionMode } : {}),
  }
  const gated = gateHarnessDraft(draft)
  if ('reason' in gated) fail(gated.reason)
  const profile: HarnessProfile = {
    ...gated.value,
    id: base?.id ?? 'remote-harness',
    enabled: true,
    transport: 'ssh',
    sshHost,
    cwd,
    createdAt: 0,
    updatedAt: 0,
  }
  if (harness.supportsProtocol !== undefined && !harness.supportsProtocol(profile)) {
    throw new AgentsError('harness-ssh-unavailable', 'the dsh-ssh service offers no interactive channel, so an ssh harness session cannot run')
  }
  return { profile, title, protocolKind }
}

export function createAgentsHarnessNativeFace(deps: {
  harness: HarnessHostFace
  mirror: NativeAgentMirror
}): AgentsHarnessNativeFace {
  return {
    apiVersion: 1,
    available() {
      return typeof deps.harness.options === 'function'
        && typeof deps.harness.openSession === 'function'
        && typeof deps.harness.message === 'function'
        && deps.harness.adapterInfos().some(info => info.protocol !== undefined)
    },
    catalog() {
      return { adapters: deps.harness.adapterInfos(), profiles: deps.harness.profiles() }
    },
    async options(target, probe) {
      const { profile } = buildRemoteHarnessProfile(target, deps.harness)
      const options = deps.harness.options
      if (options === undefined) throw new AgentsError('harness-adapter-unavailable', 'the harness options probe is unavailable')
      return await options.call(deps.harness, profile, profile.model, probe?.refresh, probe?.signal)
    },
    async launch(target) {
      const { profile, title } = buildRemoteHarnessProfile(target, deps.harness)
      let customTitle: string | undefined
      if (target.title !== undefined) {
        if (typeof target.title !== 'string' || target.title.includes('\u0000') || target.title.trim().length > HARNESS_NAME_MAX_LENGTH) {
          fail('title must be NUL-free text of at most ' + String(HARNESS_NAME_MAX_LENGTH) + ' characters')
        }
        customTitle = target.title.trim() === '' ? undefined : target.title.trim()
      }
      if (target.firstMessage !== undefined) {
        if (typeof target.firstMessage !== 'string' || target.firstMessage.trim() === '' || target.firstMessage.length > HARNESS_PROMPT_MAX_LENGTH) {
          fail('firstMessage must be non-blank text of at most ' + String(HARNESS_PROMPT_MAX_LENGTH) + ' characters')
        }
      }
      if (target.requestId !== undefined) {
        if (typeof target.requestId !== 'string' || target.requestId === '' || target.requestId.length > 200 || target.requestId.includes('\u0000')) {
          fail('requestId must be a non-empty handle of at most 200 characters')
        }
      }
      const opened = await deps.mirror.open({
        profile,
        title: customTitle ?? title,
        baseCwd: target.cwd,
      })
      if (target.firstMessage !== undefined) {
        try {
          await deps.mirror.prompt({
            localSessionId: opened.sessionId,
            text: target.firstMessage,
            ...(target.requestId === undefined ? {} : { requestId: target.requestId }),
          })
        } catch (error) {
          try { await deps.mirror.discard(opened.sessionId) } catch { /* preserve original launch failure */ }
          throw error
        }
      }
      return { sessionId: opened.sessionId }
    },
  }
}
