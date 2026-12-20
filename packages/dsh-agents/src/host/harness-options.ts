import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  HARNESS_OPTIONS_MAX_ITEMS,
  isCodexCliProfileName,
  type HarnessOptionItem,
  type HarnessOptionSet,
  type HarnessProfile,
  type HarnessProfileDraft,
} from '../protocol.ts'
import { applyAcpConfigPatch, buildAcpOptionSet, emptyHarnessOptionSet, openAcpSession } from './harness-acp-config.ts'
import { findHarnessCommand } from './harness-command.ts'
import { errorMessage, isRecord, JsonRpcPeer, NdjsonLineReader, type HarnessStdio } from './harness-driver.ts'
import type { HarnessAdapter, HarnessAdapterRegistry } from './harness-adapter.ts'
import type { HarnessSessionTransport } from './harness-session-transport.ts'

const PROBE_RPC_TIMEOUT_MS = 12_000
const CLOSE_RPC_TIMEOUT_MS = 1_500
const MAGPIE_HTTP_TIMEOUT_MS = 3_000
const CACHE_SUCCESS_MS = 30_000
const CACHE_FAILURE_MS = 10_000
const MAX_CACHED_PROBES = 64
const DEFAULT_MAGPIE_ORIGIN = 'http://127.0.0.1:3425'

interface CacheEntry {
  expiresAt: number
  value: HarnessOptionSet
}

const optionsCache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<HarnessOptionSet>>()

export interface ProbeHarnessOptionsInput {
  draft: HarnessProfileDraft
  adapters: HarnessAdapterRegistry
  sessionTransport: HarnessSessionTransport
  model?: string
  refresh?: boolean
  signal?: AbortSignal
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function pushBounded(list: HarnessOptionItem[], item: HarnessOptionItem): void {
  if (list.length >= HARNESS_OPTIONS_MAX_ITEMS || list.some(entry => entry.value === item.value)) return
  list.push(item)
}

function toProfile(draft: HarnessProfileDraft): HarnessProfile {
  return {
    ...draft,
    id: draft.id ?? 'probe',
    enabled: draft.enabled ?? true,
    transport: draft.transport ?? 'local',
    createdAt: 0,
    updatedAt: 0,
  }
}

function cacheKeyOf(profile: HarnessProfile, model: string | undefined): string {
  return JSON.stringify([
    profile.adapter, profile.command ?? '', profile.transport, profile.sshHost ?? '', profile.cwd ?? '',
    profile.model ?? '', model ?? '', profile.cliProfile ?? '', profile.settingsPath ?? '', profile.settings ?? null,
    profile.appDataDir ?? '', profile.agent ?? '', profile.authMethod ?? '', profile.permissions ?? '',
    profile.args ?? [], profile.env ?? {},
  ])
}

function rememberCache(key: string, value: HarnessOptionSet, ttl: number): void {
  if (optionsCache.size >= MAX_CACHED_PROBES) {
    const oldest = optionsCache.keys().next().value
    if (oldest !== undefined) optionsCache.delete(oldest)
  }
  optionsCache.set(key, { expiresAt: Date.now() + ttl, value })
}

function unsupportedRpcError(): Error {
  const error = new Error('options probe does not handle server requests') as Error & { code?: number }
  error.code = -32601
  return error
}

function createProbePeer(stdio: HarnessStdio): JsonRpcPeer {
  return new JsonRpcPeer(stdio, {
    onNotification: () => undefined,
    onRequest: (method) => {
      if (method === 'session/request_permission') return { outcome: { outcome: 'cancelled' } }
      throw unsupportedRpcError()
    },
    onProtocolError: () => undefined,
  })
}

function mergeOptionSet(target: HarnessOptionSet, patch: Partial<HarnessOptionSet>): void {
  if (patch.models !== undefined) for (const item of patch.models) pushBounded(target.models, item)
  if (patch.efforts !== undefined) for (const effort of patch.efforts) {
    if (!target.efforts.includes(effort) && target.efforts.length < HARNESS_OPTIONS_MAX_ITEMS) target.efforts.push(effort)
  }
  if (patch.modes !== undefined) for (const item of patch.modes) pushBounded(target.modes, item)
  if (patch.agents !== undefined) for (const item of patch.agents) pushBounded(target.agents, item)
  if (patch.authMethods !== undefined) for (const item of patch.authMethods) pushBounded(target.authMethods, item)
  if (target.currentModel === undefined && patch.currentModel !== undefined) target.currentModel = patch.currentModel
  if (target.currentEffort === undefined && patch.currentEffort !== undefined) target.currentEffort = patch.currentEffort
  if (target.currentMode === undefined && patch.currentMode !== undefined) target.currentMode = patch.currentMode
}

function readTomlString(content: string, key: string): string | undefined {
  const match = new RegExp('^\\s*' + key + '\\s*=\\s*"([^"\r\n]{1,160})"', 'm').exec(content)
  return match?.[1]
}

function codexHomeOf(profile: HarnessProfile): string {
  return nonEmpty(profile.env?.CODEX_HOME) ?? nonEmpty(process.env.CODEX_HOME) ?? join(homedir(), '.codex')
}

function discoverCodexProfiles(codexHome: string): HarnessOptionItem[] {
  const out: HarnessOptionItem[] = []
  try {
    for (const name of readdirSync(codexHome)) {
      if (!name.endsWith('.config.toml') || name === '.config.toml') continue
      const value = name.slice(0, -'.config.toml'.length)
      if (!isCodexCliProfileName(value)) continue
      let description: string | undefined
      try {
        const text = readFileSync(join(codexHome, name), 'utf8').slice(0, 32_768)
        const model = readTomlString(text, 'model')
        const effort = readTomlString(text, 'model_reasoning_effort')
        const summary = [model, effort].filter((entry): entry is string => entry !== undefined).join(' · ')
        description = summary === '' ? undefined : summary
      } catch { /* Unreadable profile files still appear by name. */ }
      pushBounded(out, { value, label: value, ...(description === undefined ? {} : { description }) })
    }
  } catch { /* Missing Codex home simply yields no native profiles. */ }
  return out
}

function discoverSettingsFiles(adapterId: string): HarnessOptionItem[] {
  const out: HarnessOptionItem[] = []
  const home = homedir()
  const scan = (dir: string, prefix: string): void => {
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue
        if (!/^settings[._-]/i.test(name) && name !== 'settings.json') continue
        const full = join(dir, name)
        try { if (!statSync(full).isFile()) continue } catch { continue }
        pushBounded(out, { value: full, label: prefix + name })
      }
    } catch { /* Optional settings directory. */ }
  }
  if (adapterId === 'claude-code') {
    scan(join(home, '.claude'), '')
    scan(join(home, '.claude', 'profiles'), 'profiles/')
  } else if (adapterId === 'antigravity') {
    const gemini = join(home, '.gemini')
    scan(gemini, '.gemini/')
    try {
      for (const entry of readdirSync(gemini)) {
        const sub = join(gemini, entry)
        try { if (statSync(sub).isDirectory()) scan(sub, entry + '/') } catch { /* skip */ }
      }
    } catch { /* Missing .gemini. */ }
  }
  return out
}

function discoverAppDataDirs(adapterId: string): HarnessOptionItem[] {
  if (adapterId !== 'antigravity') return []
  const out: HarnessOptionItem[] = []
  const root = join(homedir(), '.gemini')
  try {
    for (const name of readdirSync(root)) {
      if (name.startsWith('.')) continue
      try { if (!statSync(join(root, name)).isDirectory()) continue } catch { continue }
      pushBounded(out, { value: name, label: name })
    }
  } catch { /* Missing .gemini. */ }
  return out
}

function discoverCommands(adapterId: string, adapter: HarnessAdapter, profile: HarnessProfile): string[] {
  const out: string[] = []
  const configured = profile.command?.trim()
  if (configured) out.push(findHarnessCommand(configured) ?? configured)
  const defaultFound = findHarnessCommand(adapter.defaultCommand)
  if (defaultFound !== undefined && !out.includes(defaultFound)) out.push(defaultFound)
  const wrappers = adapterId === 'antigravity'
    ? ['agy-magpie']
    : adapterId === 'claude-code' ? ['claude-magpie'] : adapterId === 'codex' ? ['codex-magpie'] : []
  for (const name of wrappers) {
    const found = findHarnessCommand(name)
    if (found !== undefined && !out.includes(found)) out.push(found)
  }
  return out
}

function magpieOriginFor(profile: HarnessProfile): string {
  const explicit = nonEmpty(process.env.MAGPIE_BASE_URL) ?? nonEmpty(profile.env?.MAGPIE_BASE_URL)
  const envInSettings = isRecord(profile.settings?.env) ? nonEmpty(profile.settings?.env?.ANTHROPIC_BASE_URL) : undefined
  const raw = explicit ?? envInSettings
  if (raw !== undefined) {
    try {
      const url = new URL(raw)
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return url.origin
    } catch { /* Ignore non-URL override. */ }
  }
  return DEFAULT_MAGPIE_ORIGIN
}

async function probeMagpieModels(profile: HarnessProfile, signal?: AbortSignal): Promise<{ baseUrl: string; models: HarnessOptionItem[] } | undefined> {
  if (profile.transport === 'ssh') return undefined
  const origin = magpieOriginFor(profile)
  const timeout = AbortSignal.timeout(MAGPIE_HTTP_TIMEOUT_MS)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  try {
    const response = await fetch(origin + '/v1/models', { headers: { Accept: 'application/json' }, signal: combined })
    if (!response.ok) return undefined
    const payload: unknown = await response.json()
    if (!isRecord(payload) || !Array.isArray(payload.data)) return undefined
    const models: HarnessOptionItem[] = []
    for (const entry of payload.data) {
      if (!isRecord(entry)) continue
      const id = nonEmpty(entry.id)
      if (id === undefined) continue
      const levels = Array.isArray(entry.reasoning_levels)
        ? entry.reasoning_levels.filter((level): level is string => typeof level === 'string' && level !== '')
        : Array.isArray(entry.supported_reasoning_levels)
          ? entry.supported_reasoning_levels.map(row => isRecord(row) ? nonEmpty(row.effort) : undefined).filter((level): level is string => level !== undefined)
          : undefined
      pushBounded(models, {
        value: id,
        label: nonEmpty(entry.display_name) ?? nonEmpty(entry.magpie_label) ?? id,
        ...(nonEmpty(entry.magpie_label) === undefined ? {} : { description: nonEmpty(entry.magpie_label) }),
        ...(levels === undefined ? {} : { efforts: levels }),
      })
    }
    return { baseUrl: origin, models }
  } catch {
    return undefined
  }
}

async function probeAcp(
  profile: HarnessProfile,
  adapter: HarnessAdapter,
  transport: HarnessSessionTransport,
  probeModel: string | undefined,
  signal?: AbortSignal,
): Promise<Partial<HarnessOptionSet>> {
  const opened = await transport.open(profile, adapter, { baseCwd: profile.cwd || process.cwd() })
  const peer = createProbePeer(opened.stdio)
  let sessionId: string | undefined
  let sessionCloseSupported = false
  try {
    const init = await peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false } },
      clientInfo: { name: 'dsh-agents', version: '1.0.0' },
    }, { timeoutMs: PROBE_RPC_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) })
    if (isRecord(init) && isRecord(init.agentCapabilities) && isRecord(init.agentCapabilities.sessionCapabilities)) {
      sessionCloseSupported = isRecord(init.agentCapabilities.sessionCapabilities.close)
    }
    const created = await openAcpSession(peer, opened.cwd, profile, init, signal)
    sessionId = created.sessionId
    let configOptions = created.configOptions
    const targetModel = probeModel ?? profile.model
    const warnings: string[] = []
    if (targetModel !== undefined && targetModel.trim() !== '') {
      try {
        const patched = await applyAcpConfigPatch(peer, sessionId, configOptions, { model: targetModel }, { result: created.result })
        configOptions = patched.configOptions
      } catch (error) {
        warnings.push(errorMessage(error))
      }
    }
    const built = buildAcpOptionSet(configOptions, { result: created.result, authMethods: created.authMethods })
    return { ...built, ...(warnings.length === 0 ? {} : { warnings }) }
  } finally {
    if (sessionId !== undefined && sessionCloseSupported) {
      await peer.request('session/close', { sessionId }, { timeoutMs: CLOSE_RPC_TIMEOUT_MS }).catch(() => undefined)
    }
    peer.close()
    await opened.stdio.close().catch(() => undefined)
  }
}

async function probeClaude(
  profile: HarnessProfile,
  adapter: HarnessAdapter,
  transport: HarnessSessionTransport,
): Promise<Partial<HarnessOptionSet>> {
  const opened = await transport.open(profile, adapter, { baseCwd: profile.cwd || process.cwd() })
  let offData: (() => void) | undefined
  let offExit: (() => void) | undefined
  try {
    const payload = await new Promise<Record<string, unknown>>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let settled = false
      const finish = (error?: Error, value?: Record<string, unknown>): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        offData?.()
        offExit?.()
        if (error !== undefined) reject(error)
        else resolve(value ?? {})
      }
      const reader = new NdjsonLineReader((line) => {
        try {
          const frame: unknown = JSON.parse(line)
          if (!isRecord(frame) || frame.type !== 'control_response' || !isRecord(frame.response)) return
          if (frame.response.request_id !== 'dsh-agents-options-init') return
          if (frame.response.subtype === 'error') {
            finish(new Error(nonEmpty(frame.response.error) ?? 'Claude initialize failed'))
            return
          }
          finish(undefined, isRecord(frame.response.response) ? frame.response.response : {})
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)))
        }
      }, () => undefined)
      timer = setTimeout(() => finish(new Error('the Claude CLI did not answer initialize within ' + String(PROBE_RPC_TIMEOUT_MS) + ' ms')), PROBE_RPC_TIMEOUT_MS)
      timer.unref?.()
      offData = opened.stdio.onData((chunk) => reader.push(chunk))
      offExit = opened.stdio.onExit((info) => {
        finish(new Error('the Claude CLI exited before initialize answered (' + String(info.code) + ')'))
      })
      try {
        opened.stdio.write(JSON.stringify({ type: 'control_request', request_id: 'dsh-agents-options-init', request: { subtype: 'initialize' } }) + '\n')
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    const models: HarnessOptionItem[] = []
    const efforts: string[] = []
    for (const entry of Array.isArray(payload.models) ? payload.models : []) {
      if (!isRecord(entry) || nonEmpty(entry.value) === undefined) continue
      const value = nonEmpty(entry.value) as string
      const entryEfforts = Array.isArray(entry.supportedEffortLevels)
        ? entry.supportedEffortLevels.filter((level): level is string => typeof level === 'string' && level !== '')
        : undefined
      pushBounded(models, {
        value,
        label: nonEmpty(entry.displayName) ?? value,
        ...(nonEmpty(entry.description) === undefined ? {} : { description: nonEmpty(entry.description) }),
        ...(entryEfforts === undefined ? {} : { efforts: entryEfforts }),
      })
      for (const level of entryEfforts ?? []) if (!efforts.includes(level) && efforts.length < HARNESS_OPTIONS_MAX_ITEMS) efforts.push(level)
    }
    const agents: HarnessOptionItem[] = []
    for (const entry of Array.isArray(payload.agents) ? payload.agents : []) {
      if (!isRecord(entry) || nonEmpty(entry.name) === undefined) continue
      const name = nonEmpty(entry.name) as string
      pushBounded(agents, { value: name, label: name, ...(nonEmpty(entry.description) === undefined ? {} : { description: nonEmpty(entry.description) }) })
    }
    return { models, efforts, agents }
  } finally {
    offData?.()
    offExit?.()
    await opened.stdio.close().catch(() => undefined)
  }
}

async function probeCodex(
  profile: HarnessProfile,
  adapter: HarnessAdapter,
  transport: HarnessSessionTransport,
): Promise<Partial<HarnessOptionSet>> {
  const opened = await transport.open(profile, adapter, { baseCwd: profile.cwd || process.cwd() })
  const peer = createProbePeer(opened.stdio)
  try {
    await peer.request('initialize', {
      clientInfo: { name: 'dsh-agents', title: 'DSH Agents', version: '1.0.0' },
      capabilities: { experimentalApi: false },
    }, { timeoutMs: PROBE_RPC_TIMEOUT_MS })
    peer.notify('initialized')
    const result = await peer.request('model/list', { limit: 100, includeHidden: false }, { timeoutMs: PROBE_RPC_TIMEOUT_MS })
    const models: HarnessOptionItem[] = []
    const efforts: string[] = []
    for (const entry of isRecord(result) && Array.isArray(result.data) ? result.data : []) {
      if (!isRecord(entry) || entry.hidden === true) continue
      const value = nonEmpty(entry.model) ?? nonEmpty(entry.id)
      if (value === undefined) continue
      const entryEfforts: string[] = []
      for (const level of Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : []) {
        const id = isRecord(level) ? nonEmpty(level.reasoningEffort) : undefined
        if (id !== undefined && !entryEfforts.includes(id)) entryEfforts.push(id)
        if (id !== undefined && !efforts.includes(id) && efforts.length < HARNESS_OPTIONS_MAX_ITEMS) efforts.push(id)
      }
      pushBounded(models, {
        value,
        label: nonEmpty(entry.displayName) ?? value,
        ...(nonEmpty(entry.description) === undefined ? {} : { description: nonEmpty(entry.description) }),
        ...(Array.isArray(entry.supportedReasoningEfforts) ? { efforts: entryEfforts } : {}),
      })
    }
    return { models, efforts }
  } finally {
    peer.close()
    await opened.stdio.close().catch(() => undefined)
  }
}

export async function probeHarnessOptions(input: ProbeHarnessOptionsInput): Promise<HarnessOptionSet> {
  const profile = toProfile(input.draft)
  const adapter = input.adapters.get(profile.adapter)
  const key = cacheKeyOf(profile, input.model)
  if (input.refresh !== true) {
    const cached = optionsCache.get(key)
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value
    const running = inflight.get(key)
    if (running !== undefined) return await running
  }

  const task = (async (): Promise<HarnessOptionSet> => {
    const set = emptyHarnessOptionSet()
    if (profile.adapter === 'codex' && profile.transport === 'local') {
      set.cliProfiles = discoverCodexProfiles(codexHomeOf(profile))
    }
    if (profile.transport === 'local') {
      set.settingsFiles = discoverSettingsFiles(profile.adapter)
      set.appDataDirs = discoverAppDataDirs(profile.adapter)
    }
    if (adapter !== undefined) {
      set.commands = discoverCommands(profile.adapter, adapter, profile)
    } else {
      set.warnings = ['the adapter "' + profile.adapter + '" is not installed; only local catalogs are shown']
    }

    const tasks: Array<Promise<void>> = [probeMagpieModels(profile, input.signal).then((magpie) => {
      if (magpie !== undefined) {
        set.magpieBaseUrl = magpie.baseUrl
        set.magpieModels = magpie.models
      }
    })]

    if (adapter?.protocol !== undefined) {
      const kind = adapter.protocol.kind
      const probe = kind === 'acp'
        ? probeAcp(profile, adapter, input.sessionTransport, input.model, input.signal)
        : kind === 'claude-stream-json' ? probeClaude(profile, adapter, input.sessionTransport)
          : probeCodex(profile, adapter, input.sessionTransport)
      tasks.push(probe.then(patch => mergeOptionSet(set, patch), (error: unknown) => {
        set.warnings = [...(set.warnings ?? []), errorMessage(error)]
      }))
    }

    await Promise.all(tasks)
    rememberCache(key, set, set.warnings !== undefined && set.models.length === 0 ? CACHE_FAILURE_MS : CACHE_SUCCESS_MS)
    return set
  })()

  inflight.set(key, task)
  try {
    return await task
  } finally {
    if (inflight.get(key) === task) inflight.delete(key)
  }
}
