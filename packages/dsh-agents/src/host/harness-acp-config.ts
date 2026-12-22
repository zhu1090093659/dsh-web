import type { HarnessOptionItem, HarnessOptionSet, HarnessProfile, HarnessRuntimePatch } from '../protocol.ts'
import { HARNESS_OPTIONS_MAX_ITEMS } from '../protocol.ts'
import { errorMessage, isRecord, type JsonRpcPeer } from './harness-driver.ts'

const RPC_TIMEOUT_MS = 30_000
const MAX_AUTH_ATTEMPTS = 4
const AUTH_CACHE_MAX = 64
const workingAuthMethods = new Map<string, string>()

export interface AcpSessionOpenResult {
  sessionId: string
  result: Record<string, unknown>
  configOptions: unknown[]
  authMethods: HarnessOptionItem[]
  authMethodUsed?: string
}

export interface AcpPatchResult {
  configOptions: unknown[]
  applied: { model?: string; reasoningEffort?: string; sessionMode?: string }
}

interface ConfigValue {
  value: string
  name: string
  description?: string
}

export function emptyHarnessOptionSet(): HarnessOptionSet {
  return { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function boundedPush(list: HarnessOptionItem[], item: HarnessOptionItem): void {
  if (list.length >= HARNESS_OPTIONS_MAX_ITEMS) return
  if (list.some(entry => entry.value === item.value)) return
  list.push(item)
}

export function readAcpAuthMethods(init: unknown): HarnessOptionItem[] {
  const out: HarnessOptionItem[] = []
  const list = isRecord(init) && Array.isArray(init.authMethods) ? init.authMethods : []
  for (const entry of list) {
    if (!isRecord(entry)) continue
    const id = nonEmpty(entry.id)
    if (id === undefined) continue
    const description = nonEmpty(entry.description)
    boundedPush(out, { value: id, label: nonEmpty(entry.name) ?? id, ...(description === undefined ? {} : { description }) })
  }
  return out
}

export function isAcpAuthRequired(error: unknown): boolean {
  if (isRecord(error) && error.code === -32000) return true
  return /authentication required|not authenticated|unauthorized/i.test(errorMessage(error))
}

function isTerminalAuthMethod(init: unknown, methodId: string): boolean {
  const list = isRecord(init) && Array.isArray(init.authMethods) ? init.authMethods : []
  for (const entry of list) {
    if (isRecord(entry) && entry.id === methodId) {
      return entry.type === 'terminal' || methodId === 'terminal'
    }
  }
  return methodId === 'terminal'
}

async function requestNewSession(peer: JsonRpcPeer, cwd: string, signal?: AbortSignal, timeoutMs = RPC_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const result = await peer.request('session/new', { cwd, mcpServers: [] }, { timeoutMs: Math.max(100, timeoutMs), ...(signal === undefined ? {} : { signal }) })
  if (!isRecord(result) || nonEmpty(result.sessionId) === undefined) {
    throw new Error('the ACP agent did not return a session id')
  }
  return result
}

function authCacheKey(profile: HarnessProfile): string {
  return [profile.adapter, profile.command ?? '', profile.appDataDir ?? '', profile.sshHost ?? ''].join('|')
}

function authCandidates(init: unknown, profile: HarnessProfile, methods: readonly HarnessOptionItem[]): string[] {
  const advertised = new Set(methods.map(item => item.value))
  const out: string[] = []
  const add = (id: string | undefined): void => {
    if (id === undefined || id.trim() === '') return
    const value = id.trim()
    if (out.includes(value)) return
    if (advertised.size > 0 && !advertised.has(value)) return
    if (isTerminalAuthMethod(init, value)) return
    out.push(value)
  }
  add(profile.authMethod)
  const cached = workingAuthMethods.get(authCacheKey(profile))
  add(cached)
  add('gemini-api-key')
  for (const item of methods) add(item.value)
  return out.slice(0, MAX_AUTH_ATTEMPTS)
}

function authGuidance(profile: HarnessProfile): string {
  if (profile.adapter === 'kimi-code') return 'for Kimi Code run kimi acp --login'
  if (profile.adapter === 'antigravity') return 'for Antigravity run agy acp --login or configure GEMINI_API_KEY'
  return 'complete the adapter sign-in flow in a terminal'
}

export async function openAcpSession(
  peer: JsonRpcPeer,
  cwd: string,
  profile: HarnessProfile,
  init: unknown,
  signal?: AbortSignal,
): Promise<AcpSessionOpenResult> {
  const authMethods = readAcpAuthMethods(init)
  try {
    const result = await requestNewSession(peer, cwd, signal)
    return {
      sessionId: result.sessionId as string,
      result,
      configOptions: Array.isArray(result.configOptions) ? result.configOptions : [],
      authMethods,
    }
  } catch (error) {
    if (!isAcpAuthRequired(error)) throw error
    const candidates = authCandidates(init, profile, authMethods)
    const deadlineAt = Date.now() + RPC_TIMEOUT_MS
    const remainingMs = (): number => Math.max(0, deadlineAt - Date.now())
    let lastFailure: unknown = error
    for (const methodId of candidates) {
      if (remainingMs() < 500 || signal?.aborted === true) break
      try {
        await peer.request('authenticate', { methodId }, { timeoutMs: remainingMs(), ...(signal === undefined ? {} : { signal }) })
      } catch (authError) {
        lastFailure = authError
        continue
      }
      try {
        if (remainingMs() < 500) break
        const result = await requestNewSession(peer, cwd, signal, remainingMs())
        const key = authCacheKey(profile)
        if (!workingAuthMethods.has(key) && workingAuthMethods.size >= AUTH_CACHE_MAX) {
          const oldest = workingAuthMethods.keys().next().value
          if (oldest !== undefined) workingAuthMethods.delete(oldest)
        }
        workingAuthMethods.set(key, methodId)
        return {
          sessionId: result.sessionId as string,
          result,
          configOptions: Array.isArray(result.configOptions) ? result.configOptions : [],
          authMethods,
          authMethodUsed: methodId,
        }
      } catch (retryError) {
        lastFailure = retryError
        if (!isAcpAuthRequired(retryError)) throw retryError
      }
    }
    throw new Error(
      'the ACP agent requires authentication and automatic sign-in did not succeed ('
      + errorMessage(lastFailure)
      + '); set the profile auth method or credentials, ' + authGuidance(profile),
      { cause: error },
    )
  }
}

export function collectConfigValues(options: unknown): ConfigValue[] {
  if (!Array.isArray(options)) return []
  const out: ConfigValue[] = []
  for (const entry of options) {
    if (!isRecord(entry)) continue
    const value = nonEmpty(entry.value)
    if (value !== undefined) {
      const description = nonEmpty(entry.description)
      out.push({ value, name: nonEmpty(entry.name) ?? value, ...(description === undefined ? {} : { description }) })
      continue
    }
    if (Array.isArray(entry.options)) out.push(...collectConfigValues(entry.options))
  }
  return out
}

function findOption(configOptions: unknown, kind: 'model' | 'effort' | 'mode'): Record<string, unknown> | undefined {
  const list = Array.isArray(configOptions) ? configOptions : []
  const isMatch = (entry: unknown): entry is Record<string, unknown> => {
    if (!isRecord(entry) || typeof entry.id !== 'string') return false
    const category = typeof entry.category === 'string' ? entry.category : ''
    if (kind === 'model') return category === 'model' || entry.id === 'model'
    if (kind === 'effort') {
      return category === 'thought_level' || category === 'reasoning_effort'
        || ['thought_level', 'reasoning_effort', 'effort', 'thinking'].includes(entry.id)
    }
    return category === 'mode' || entry.id === 'mode'
  }
  return list.find(isMatch)
}

function toOptionItems(values: readonly ConfigValue[]): HarnessOptionItem[] {
  const out: HarnessOptionItem[] = []
  for (const value of values) boundedPush(out, { value: value.value, label: value.name, ...(value.description === undefined ? {} : { description: value.description }) })
  return out
}

export function readCurrentAcpValues(configOptions: unknown, result?: unknown): { model?: string; reasoningEffort?: string; sessionMode?: string } {
  const modelOption = findOption(configOptions, 'model')
  const effortOption = findOption(configOptions, 'effort')
  const modeOption = findOption(configOptions, 'mode')
  const models = isRecord(result) && isRecord(result.models) ? result.models : undefined
  const modes = isRecord(result) && isRecord(result.modes) ? result.modes : undefined
  const model = nonEmpty(modelOption?.currentValue) ?? nonEmpty(models?.currentModelId)
  const effort = nonEmpty(effortOption?.currentValue)
  const mode = nonEmpty(modeOption?.currentValue) ?? nonEmpty(modes?.currentModeId)
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
    ...(mode === undefined ? {} : { sessionMode: mode }),
  }
}

export function buildAcpOptionSet(
  configOptions: unknown,
  extras: { result?: unknown; authMethods?: readonly HarnessOptionItem[] } = {},
): HarnessOptionSet {
  const base = emptyHarnessOptionSet()
  const modelOption = findOption(configOptions, 'model')
  const effortOption = findOption(configOptions, 'effort')
  const modeOption = findOption(configOptions, 'mode')
  if (modelOption !== undefined) base.models = toOptionItems(collectConfigValues(modelOption.options))
  if (base.models.length === 0 && isRecord(extras.result) && isRecord(extras.result.models) && Array.isArray(extras.result.models.availableModels)) {
    for (const row of extras.result.models.availableModels) {
      if (!isRecord(row)) continue
      const id = nonEmpty(row.modelId)
      if (id === undefined) continue
      boundedPush(base.models, { value: id, label: nonEmpty(row.name) ?? id })
    }
  }
  const efforts: string[] = []
  if (effortOption !== undefined) {
    for (const value of collectConfigValues(effortOption.options)) {
      if (!efforts.includes(value.value) && efforts.length < HARNESS_OPTIONS_MAX_ITEMS) efforts.push(value.value)
    }
  }
  base.efforts = efforts
  if (modeOption !== undefined) base.modes = toOptionItems(collectConfigValues(modeOption.options))
  if (base.modes.length === 0 && isRecord(extras.result) && isRecord(extras.result.modes) && Array.isArray(extras.result.modes.availableModes)) {
    for (const row of extras.result.modes.availableModes) {
      if (!isRecord(row)) continue
      const id = nonEmpty(row.id)
      if (id === undefined) continue
      boundedPush(base.modes, { value: id, label: nonEmpty(row.name) ?? id, ...(nonEmpty(row.description) === undefined ? {} : { description: nonEmpty(row.description) }) })
    }
  }
  base.authMethods = extras.authMethods === undefined ? [] : [...extras.authMethods]
  const current = readCurrentAcpValues(configOptions, extras.result)
  return { ...base, ...current }
}

function resolveOptionValue(option: Record<string, unknown>, requested: string, label: string): string {
  const values = collectConfigValues(option.options)
  const trimmed = requested.trim()
  if (values.length === 0) return trimmed
  const exact = values.find(item => item.value === trimmed)
  if (exact !== undefined) return exact.value
  const ci = values.find(item => item.value.toLowerCase() === trimmed.toLowerCase())
  if (ci !== undefined) return ci.value
  const byName = values.find(item => item.name.toLowerCase() === trimmed.toLowerCase())
  if (byName !== undefined) return byName.value
  const offered = values.slice(0, 12).map(item => item.value).join(', ')
  throw new Error('ACP ' + label + ' "' + trimmed + '" is not offered by this session; available values: ' + offered + (values.length > 12 ? ', ...' : ''))
}

async function setConfigValue(peer: JsonRpcPeer, sessionId: string, option: Record<string, unknown>, value: string): Promise<unknown> {
  const configId = option.id as string
  return await peer.request('session/set_config_option', { sessionId, configId, value }, { timeoutMs: RPC_TIMEOUT_MS })
}

export async function applyAcpConfigPatch(
  peer: JsonRpcPeer,
  sessionId: string,
  currentConfigOptions: unknown,
  patch: HarnessRuntimePatch,
  extras: { result?: unknown } = {},
): Promise<AcpPatchResult> {
  let options = Array.isArray(currentConfigOptions) ? currentConfigOptions : []
  let sessionResult = extras.result
  const applied: AcpPatchResult['applied'] = {}

  const model = patch.model?.trim()
  if (model !== undefined && model !== '') {
    const option = findOption(options, 'model')
    if (option !== undefined) {
      const target = resolveOptionValue(option, model, 'model')
      const current = nonEmpty(option.currentValue)
      if (current !== target) {
        const response = await setConfigValue(peer, sessionId, option, target)
        if (isRecord(response) && Array.isArray(response.configOptions)) {
          options = response.configOptions
          applied.model = readCurrentAcpValues(options).model ?? target
        } else applied.model = target
      } else {
        applied.model = current
      }
    } else {
      const available = isRecord(sessionResult) && isRecord(sessionResult.models) && Array.isArray(sessionResult.models.availableModels)
        ? sessionResult.models.availableModels : []
      const legacy = available.filter(isRecord).map(row => ({ modelId: nonEmpty(row.modelId), name: nonEmpty(row.name) })).filter(row => row.modelId !== undefined)
      if (legacy.length === 0) {
        throw new Error('the ACP agent does not advertise a model selector, so model pin "' + model + '" cannot be applied')
      }
      const match = legacy.find(row => row.modelId === model)
        ?? legacy.find(row => row.modelId?.toLowerCase() === model.toLowerCase() || row.name?.toLowerCase() === model.toLowerCase())
      if (match === undefined || match.modelId === undefined) {
        throw new Error('ACP model "' + model + '" is not offered by this session')
      }
      await peer.request('session/set_model', { sessionId, modelId: match.modelId }, { timeoutMs: RPC_TIMEOUT_MS })
      applied.model = match.modelId
    }
  }

  const effort = patch.reasoningEffort?.trim()
  if (effort !== undefined && effort !== '') {
    const option = findOption(options, 'effort')
    if (option === undefined) {
      throw new Error('this ACP session does not advertise a thinking level option, so reasoning effort "' + effort + '" cannot be applied')
    }
    const target = resolveOptionValue(option, effort, 'reasoning effort')
    if (nonEmpty(option.currentValue) !== target) {
      const response = await setConfigValue(peer, sessionId, option, target)
      if (isRecord(response) && Array.isArray(response.configOptions)) options = response.configOptions
    }
    applied.reasoningEffort = target
  }

  const mode = patch.sessionMode?.trim()
  if (mode !== undefined && mode !== '') {
    const option = findOption(options, 'mode')
    if (option !== undefined) {
      const target = resolveOptionValue(option, mode, 'session mode')
      if (nonEmpty(option.currentValue) !== target) {
        const response = await setConfigValue(peer, sessionId, option, target)
        if (isRecord(response) && Array.isArray(response.configOptions)) options = response.configOptions
      }
      applied.sessionMode = target
    } else {
      const modes = isRecord(sessionResult) && isRecord(sessionResult.modes) && Array.isArray(sessionResult.modes.availableModes)
        ? sessionResult.modes.availableModes.filter(isRecord) : []
      const matched = modes.find(row => row.id === mode || (typeof row.name === 'string' && row.name.toLowerCase() === mode.toLowerCase()))
      if (matched === undefined || typeof matched.id !== 'string') {
        throw new Error('this ACP session does not advertise a session mode selector, so mode "' + mode + '" cannot be applied')
      }
      await peer.request('session/set_mode', { sessionId, modeId: matched.id }, { timeoutMs: RPC_TIMEOUT_MS })
      applied.sessionMode = matched.id
    }
  }

  return { configOptions: options, applied }
}
