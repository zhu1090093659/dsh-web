import { AgentsError, isAgentsError } from '../core/errors.ts'
import {
  HARNESS_ID_MAX_LENGTH,
  derivedHarnessToolName,
  type HarnessOptionSet,
  isHarnessId,
  isReservedHarnessToolName,
  type HarnessAdapterInfo,
  type HarnessDiscoveryResult,
  type HarnessLiveQuery,
  type HarnessLiveSessionView,
  type HarnessProfile,
  type HarnessProfileDraft,
  type HarnessRuntimePatch,
} from '../protocol.ts'
import type { HarnessAdapterRegistry } from './harness-adapter.ts'
import { findHarnessCommand } from './harness-command.ts'
import { createHarnessDriver } from './harness-driver-index.ts'
import type { HarnessDriverContext, HarnessDriver, HarnessRuntimeSnapshot, HarnessTurnOutcome } from './harness-driver.ts'
import { probeHarnessOptions } from './harness-options.ts'
import { HarnessLedger } from './harness-ledger.ts'
import { LocalHarnessRunner } from './harness-local.ts'
import {
  HarnessSessionManager,
  type HarnessSessionHandle,
  type StartHarnessSessionOptions,
  type HarnessSessionSnapshot,
} from './harness-session.ts'
import { createHarnessSessionTransport, type HarnessSessionTransport } from './harness-session-transport.ts'
import { SshHarnessRunner, type HarnessSshFace } from './harness-ssh.ts'
import type { HarnessRunHandle, HarnessRunInput, HarnessRunner } from './harness-runner.ts'

/** The harness domain AgentsHostService and the routes read; one ledger, one runner. */
export interface HarnessHostFace {
  profiles(): HarnessProfile[]
  adapterInfos(): HarnessAdapterInfo[]
  get(id: string): HarnessProfile | undefined
  save(draft: HarnessProfileDraft): HarnessProfile
  delete(id: string): void
  discover?(signal?: AbortSignal): Promise<HarnessDiscoveryResult[]>
  probe(id: string, signal?: AbortSignal): Promise<string>
  options?(draft: HarnessProfileDraft, model?: string, refresh?: boolean, signal?: AbortSignal): Promise<HarnessOptionSet>
  configureSession?(id: string, patch: HarnessRuntimePatch): Promise<HarnessLiveSessionView>
  sessionRuntime?(id: string): HarnessRuntimeSnapshot | undefined
  refreshSessionRuntime?(id: string): Promise<HarnessRuntimeSnapshot | undefined>
  startRun(profile: HarnessProfile, input: HarnessRunInput): Promise<HarnessRunHandle>
  supportsProtocol?(profile: HarnessProfile): boolean
  openSession?(profile: HarnessProfile, options?: StartHarnessSessionOptions): Promise<HarnessSessionHandle>
  runSessionTurn?(sessionId: string, prompt: string, signal?: AbortSignal): Promise<HarnessTurnOutcome>
  tagSessionActivation?(query: { id?: string; callId?: string; parentSessionId?: string }, activationName: string): void
  live?(query?: HarnessLiveQuery): HarnessLiveSessionView[]
  liveJson?(query?: HarnessLiveQuery): string
  message?(id: string, text: string): HarnessLiveSessionView
  cancelSession?(id: string): Promise<HarnessLiveSessionView>
  respondPermission?(id: string, requestId: string, optionId: string): Promise<HarnessLiveSessionView>
  closeSession?(id: string): Promise<void>
  sessionSnapshot?(id: string): HarnessSessionSnapshot | undefined
  onSessionChange?(listener: (sessionId: string) => void): () => void
  sshHosts(): string[] | undefined
  toolNameFor(profile: HarnessProfile): string
  adapterLabel(adapterId: string): string | undefined
  onChange(listener: () => void): () => void
}

export interface HarnessHostServiceOptions {
  dir?: string
  now?: () => number
  adapters: HarnessAdapterRegistry
  ssh?: () => HarnessSshFace | undefined
  local?: HarnessRunner
  remote?: HarnessRunner
  sessionTransport?: HarnessSessionTransport
  driverFactory?: (ctx: HarnessDriverContext) => HarnessDriver
  sessionIdleTtlMs?: number
  sessionClosedTtlMs?: number
  sessionMaxSessions?: number
}

function slugOf(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '')
  return slug === '' ? 'harness' : slug
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Owns the harness profile ledger and routes each profile to its local or ssh runner. */
export class HarnessHostService implements HarnessHostFace {
  private readonly adapters: HarnessAdapterRegistry
  private readonly local: HarnessRunner
  private readonly remote: HarnessRunner
  private readonly now: () => number
  private readonly ssh: () => HarnessSshFace | undefined
  private readonly ledger: HarnessLedger | undefined
  private readonly failure: AgentsError | undefined
  private readonly listeners = new Set<() => void>()
  private readonly active = new Set<HarnessRunHandle>()
  private readonly shutdown = new AbortController()
  private readonly sessions: HarnessSessionManager
  private readonly sessionTransport: HarnessSessionTransport

  constructor(options: HarnessHostServiceOptions) {
    this.adapters = options.adapters
    this.now = options.now ?? Date.now
    this.ssh = options.ssh ?? (() => undefined)
    this.local = options.local ?? new LocalHarnessRunner()
    this.remote = options.remote ?? new SshHarnessRunner({ ssh: this.ssh })
    this.sessionTransport = options.sessionTransport ?? createHarnessSessionTransport({ ssh: this.ssh })
    this.sessions = new HarnessSessionManager({
      transport: this.sessionTransport,
      driverFactory: options.driverFactory ?? (ctx => createHarnessDriver(ctx)),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.sessionIdleTtlMs === undefined ? {} : { idleTtlMs: options.sessionIdleTtlMs }),
      ...(options.sessionClosedTtlMs === undefined ? {} : { closedTtlMs: options.sessionClosedTtlMs }),
      ...(options.sessionMaxSessions === undefined ? {} : { maxSessions: options.sessionMaxSessions }),
    })
    try {
      this.ledger = HarnessLedger.open({
        ...(options.dir === undefined ? {} : { dir: options.dir }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })
    } catch (error) {
      this.ledger = undefined
      this.failure = isAgentsError(error) ? error : new AgentsError('ledger-corrupt', describeError(error))
    }
  }

  profiles(): HarnessProfile[] {
    return this.requireLedger().snapshot()
  }

  adapterInfos(): HarnessAdapterInfo[] {
    return this.adapters.infos()
  }

  get(id: string): HarnessProfile | undefined {
    return this.profiles().find(profile => profile.id === id)
  }

  toolNameFor(profile: HarnessProfile): string {
    return derivedHarnessToolName(profile.id)
  }

  adapterLabel(adapterId: string): string | undefined {
    return this.adapters.get(adapterId)?.label
  }

  save(draft: HarnessProfileDraft): HarnessProfile {
    const ledger = this.requireLedger()
    const current = ledger.snapshot()
    const now = this.now()
    let id: string | undefined
    let existing: HarnessProfile | undefined
    if (draft.id !== undefined) {
      if (!isHarnessId(draft.id)) throw new AgentsError('invalid-request', 'the harness id must be a lowercase id of at most ' + HARNESS_ID_MAX_LENGTH + ' characters')
      if (isReservedHarnessToolName(derivedHarnessToolName(draft.id))) {
        throw new AgentsError('invalid-request', 'the harness id "' + draft.id + '" derives the reserved tool name "' + derivedHarnessToolName(draft.id) + '"')
      }
      id = draft.id
      existing = current.find(profile => profile.id === id)
    }
    if (id === undefined) {
      const base = slugOf(draft.name)
      let candidate = base
      let suffix = 2
      while (current.some(profile => profile.id === candidate) || isReservedHarnessToolName(derivedHarnessToolName(candidate))) {
        candidate = base + '-' + String(suffix)
        suffix += 1
      }
      id = candidate
    }
    // An existing profile may still be edited (or disabled) after its adapter sub-plugin was removed.
    if (this.adapters.get(draft.adapter) === undefined && existing?.adapter !== draft.adapter) {
      throw new AgentsError('harness-adapter-unavailable', 'no harness adapter "' + draft.adapter + '" is registered; install its sub-plugin or choose another adapter')
    }
    const transport = draft.transport === undefined ? 'local' : draft.transport
    if (transport === 'ssh') {
      if (draft.sshHost === undefined || draft.sshHost.trim() === '') throw new AgentsError('invalid-request', 'an ssh harness names one dsh-ssh host alias')
      const face = this.ssh()
      if (face !== undefined && face.hosts.find(draft.sshHost.trim()) === undefined) {
        throw new AgentsError('harness-ssh-host-unknown', 'the dsh-ssh host registry has no host called "' + draft.sshHost.trim() + '"')
      }
    }
    const profile: HarnessProfile = {
      id,
      name: draft.name,
      adapter: draft.adapter,
      ...(draft.description === undefined ? {} : { description: draft.description }),
      enabled: draft.enabled ?? true,
      ...(draft.command === undefined ? {} : { command: draft.command }),
      ...(draft.model === undefined ? {} : { model: draft.model }),
      ...(draft.reasoningEffort === undefined ? {} : { reasoningEffort: draft.reasoningEffort }),
      ...(draft.cliProfile === undefined ? {} : { cliProfile: draft.cliProfile }),
      ...(draft.settingsPath === undefined ? {} : { settingsPath: draft.settingsPath }),
      ...(draft.settings === undefined ? {} : { settings: structuredClone(draft.settings) }),
      ...(draft.appDataDir === undefined ? {} : { appDataDir: draft.appDataDir }),
      ...(draft.agent === undefined ? {} : { agent: draft.agent }),
      ...(draft.sessionMode === undefined ? {} : { sessionMode: draft.sessionMode }),
      ...(draft.authMethod === undefined ? {} : { authMethod: draft.authMethod }),
      ...(draft.args === undefined ? {} : { args: [...draft.args] }),
      ...(draft.env === undefined ? {} : { env: { ...draft.env } }),
      ...(draft.cwd === undefined ? {} : { cwd: draft.cwd }),
      transport,
      ...(transport === 'ssh' && draft.sshHost !== undefined ? { sshHost: draft.sshHost.trim() } : {}),
      ...(draft.timeoutMs === undefined ? {} : { timeoutMs: draft.timeoutMs }),
      ...(draft.permissions === undefined ? {} : { permissions: draft.permissions }),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    ledger.mutate((harnesses) => {
      const index = harnesses.findIndex(candidate => candidate.id === id)
      if (index >= 0) harnesses[index] = profile
      else harnesses.push(profile)
    })
    this.emit()
    return profile
  }

  delete(id: string): void {
    const ledger = this.requireLedger()
    if (!ledger.snapshot().some(profile => profile.id === id)) {
      throw new AgentsError('harness-not-found', 'no harness profile has the id "' + id + '"')
    }
    ledger.mutate((harnesses) => {
      const index = harnesses.findIndex(profile => profile.id === id)
      if (index >= 0) harnesses.splice(index, 1)
    })
    this.emit()
  }

  async probe(id: string, signal?: AbortSignal): Promise<string> {
    const profile = this.get(id)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + id + '"')
    const adapter = this.adapters.get(profile.adapter)
    if (adapter === undefined) throw new AgentsError('harness-adapter-unavailable', 'no harness adapter "' + profile.adapter + '" is registered for this profile')
    const runner = profile.transport === 'ssh' ? this.remote : this.local
    const outcome = await runner.probe(profile, adapter, signal)
    if (!outcome.ok) throw new AgentsError('harness-probe-failed', outcome.error ?? 'the harness did not answer its version probe')
    return outcome.version ?? ''
  }

  /** Probe every registered adapter's default local command without reading or writing the ledger. */
  async discover(signal?: AbortSignal): Promise<HarnessDiscoveryResult[]> {
    return await Promise.all(this.adapters.list().map(async (adapter): Promise<HarnessDiscoveryResult> => {
      const defaultCommand = adapter.defaultCommand.trim()
      const command = findHarnessCommand(defaultCommand) ?? defaultCommand
      const profile: HarnessProfile = { id: 'discover', name: adapter.label, adapter: adapter.id, enabled: true, transport: 'local', command, createdAt: 0, updatedAt: 0 }
      const base = { adapter: adapter.id, label: adapter.label, command }
      try {
        const outcome = await this.local.probe(profile, adapter, signal)
        if (outcome.ok) return { ...base, available: true, ...(outcome.version === undefined ? {} : { version: outcome.version }) }
        return { ...base, available: false, error: outcome.error ?? 'the harness did not answer its version probe' }
      } catch (error) {
        return { ...base, available: false, error: describeError(error) }
      }
    }))
  }

  async startRun(profile: HarnessProfile, input: HarnessRunInput): Promise<HarnessRunHandle> {
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    const adapter = this.adapters.get(profile.adapter)
    if (adapter === undefined) throw new AgentsError('harness-adapter-unavailable', 'no harness adapter "' + profile.adapter + '" is registered for this profile')
    if (this.shutdown.signal.aborted) throw new Error('the harness host is shutting down')
    const signal = input.signal === undefined ? this.shutdown.signal : AbortSignal.any([input.signal, this.shutdown.signal])
    const runner = profile.transport === 'ssh' ? this.remote : this.local
    const handle = await runner.start(profile, adapter, { ...input, signal })
    if (this.shutdown.signal.aborted) {
      await handle.cancel().catch(() => undefined)
      throw new Error('the harness host is shutting down')
    }
    this.active.add(handle)
    const forget = (): void => { this.active.delete(handle) }
    void handle.result.then(forget, forget)
    return handle
  }

  supportsProtocol(profile: HarnessProfile): boolean {
    const adapter = this.adapters.get(profile.adapter)
    if (adapter?.protocol === undefined) return false
    if (profile.transport === 'ssh') return typeof this.ssh()?.openChannel === 'function'
    return true
  }

  async openSession(profile: HarnessProfile, options: StartHarnessSessionOptions = {}): Promise<HarnessSessionHandle> {
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    const adapter = this.adapters.get(profile.adapter)
    if (adapter === undefined) throw new AgentsError('harness-adapter-unavailable', 'no harness adapter "' + profile.adapter + '" is registered for this profile')
    if (adapter.protocol === undefined) throw new AgentsError('harness-adapter-unavailable', 'the adapter "' + adapter.id + '" declares no persistent streaming protocol')
    if (this.shutdown.signal.aborted) throw new AgentsError('harness-start-failed', 'the harness host is shutting down')
    return await this.sessions.start(profile, adapter, options)
  }

  async options(draft: HarnessProfileDraft, model?: string, refresh?: boolean, signal?: AbortSignal): Promise<HarnessOptionSet> {
    return await probeHarnessOptions({
      draft,
      adapters: this.adapters,
      sessionTransport: this.sessionTransport,
      ...(model === undefined ? {} : { model }),
      ...(refresh === undefined ? {} : { refresh }),
      ...(signal === undefined ? {} : { signal }),
    })
  }

  async configureSession(id: string, patch: HarnessRuntimePatch): Promise<HarnessLiveSessionView> {
    return await this.sessions.configure(id, patch)
  }

  sessionRuntime(id: string): HarnessRuntimeSnapshot | undefined {
    return this.sessions.runtimeSnapshot(id)
  }

  async refreshSessionRuntime(id: string): Promise<HarnessRuntimeSnapshot | undefined> {
    return await this.sessions.refreshRuntimeOptions(id)
  }

  async runSessionTurn(sessionId: string, prompt: string, signal?: AbortSignal): Promise<HarnessTurnOutcome> {
    return await this.sessions.turn(sessionId, prompt, signal === undefined ? {} : { signal })
  }

  tagSessionActivation(query: { id?: string; callId?: string; parentSessionId?: string }, activationName: string): void {
    this.sessions.tagActivation(query, activationName)
  }

  live(query: HarnessLiveQuery = {}): HarnessLiveSessionView[] {
    return this.sessions.live(query)
  }

  liveJson(query: HarnessLiveQuery = {}): string {
    return this.sessions.liveJson(query)
  }

  message(id: string, text: string): HarnessLiveSessionView {
    return this.sessions.send(id, text)
  }

  async cancelSession(id: string): Promise<HarnessLiveSessionView> {
    return await this.sessions.cancel(id)
  }

  async respondPermission(id: string, requestId: string, optionId: string): Promise<HarnessLiveSessionView> {
    return await this.sessions.respondPermission(id, requestId, optionId)
  }

  async closeSession(id: string): Promise<void> {
    await this.sessions.close(id)
  }

  sessionSnapshot(id: string): HarnessSessionSnapshot | undefined {
    return this.sessions.sessionSnapshot(id)
  }

  onSessionChange(listener: (sessionId: string) => void): () => void {
    return this.sessions.onSessionChange(listener)
  }

  sshHosts(): string[] | undefined {
    const face = this.ssh()
    if (face === undefined) return undefined
    try {
      const hosts = face.hosts.list().map(host => host.alias).filter(alias => typeof alias === 'string' && alias !== '')
      return hosts.length === 0 ? undefined : hosts
    } catch {
      return undefined
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Clean unload cancels every tracked run before its process can outlive the plugin. */
  dispose(): void {
    if (!this.shutdown.signal.aborted) this.shutdown.abort()
    for (const handle of [...this.active]) {
      void handle.cancel().catch(() => undefined)
    }
    this.active.clear()
    this.sessions.dispose()
    this.ledger?.dispose()
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* A listener failure must not break a ledger write. */ }
    }
  }

  private requireLedger(): HarnessLedger {
    if (this.ledger !== undefined) return this.ledger
    if (this.failure !== undefined) throw this.failure
    throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger is unavailable')
  }
}
