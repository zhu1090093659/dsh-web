import { HARNESS_PROTOCOL_KINDS, type HarnessAdapterInfo, type HarnessProfile, type HarnessProtocolKind } from '../protocol.ts'

export interface HarnessInvocationInput {
  prompt: string
  cwd: string
}

export interface HarnessInvocation {
  /** Full argv, command first. */
  argv: string[]
  /** Prompt text piped to standard input; omitted closes standard input. */
  stdin?: string
}

export interface HarnessOutputInput {
  stdout: string
  stderr: string
  exitCode: number | null
}

export interface HarnessOutput {
  ok: boolean
  text: string
  error?: string
  sessionId?: string
}

/** Launch plan for one persistent streaming protocol session; cwd and env are applied by the session host. */
export interface HarnessProtocolLaunch {
  argv: string[]
}

/** Declares that the adapter's CLI can be driven through a persistent streaming protocol. */
export interface HarnessProtocolDescriptor {
  readonly kind: HarnessProtocolKind
  launch(profile: HarnessProfile): HarnessProtocolLaunch
}

/** A CLI harness adapter registered by one harness sub-plugin package. */
export interface HarnessAdapter {
  id: string
  label: string
  description: string
  defaultCommand: string
  defaultArgs?: readonly string[]
  docsUrl?: string
  versionArgs?: readonly string[]
  invocation(profile: HarnessProfile, input: HarnessInvocationInput): HarnessInvocation
  interpret(input: HarnessOutputInput): HarnessOutput
  /** When present, the harness host prefers this persistent streaming protocol over one-shot invocation. */
  protocol?: HarnessProtocolDescriptor
}

/** Cordis service name the host half publishes for harness sub-plugin packages. */
export const AGENTS_HARNESS_SERVICE = 'agentsHarness'

/** The registration face another plugin restates without importing this package. */
export interface AgentsHarnessServiceFace {
  readonly apiVersion: 1
  registerAdapter(adapter: HarnessAdapter): () => void
  adapterIds(): string[]
}

const ADAPTER_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/

export function adapterInfo(adapter: HarnessAdapter): HarnessAdapterInfo {
  return {
    id: adapter.id,
    label: adapter.label,
    description: adapter.description,
    defaultCommand: adapter.defaultCommand,
    defaultArgs: adapter.defaultArgs === undefined ? [] : [...adapter.defaultArgs],
    ...(adapter.docsUrl === undefined ? {} : { docsUrl: adapter.docsUrl }),
    ...(adapter.protocol === undefined ? {} : { protocol: adapter.protocol.kind }),
  }
}

function assertAdapter(adapter: HarnessAdapter): void {
  if (typeof adapter?.id !== 'string' || !ADAPTER_ID_RE.test(adapter.id)) throw new Error('a harness adapter id must be a lowercase slug of at most 48 characters')
  if (typeof adapter.label !== 'string' || adapter.label.trim() === '') throw new Error('harness adapter ' + String(adapter?.id) + ' has no label')
  if (typeof adapter.description !== 'string' || adapter.description.trim() === '') throw new Error('harness adapter ' + adapter.id + ' has no description')
  if (typeof adapter.defaultCommand !== 'string' || adapter.defaultCommand.trim() === '') throw new Error('harness adapter ' + adapter.id + ' has no default command')
  if (typeof adapter.invocation !== 'function' || typeof adapter.interpret !== 'function') throw new Error('harness adapter ' + adapter.id + ' must implement invocation and interpret')
  if (adapter.protocol !== undefined) {
    if (typeof adapter.protocol !== 'object' || adapter.protocol === null) throw new Error('harness adapter ' + adapter.id + ' has an invalid protocol descriptor')
    if (!(HARNESS_PROTOCOL_KINDS as readonly string[]).includes(adapter.protocol.kind)) throw new Error('harness adapter ' + adapter.id + ' names an unknown protocol kind')
    if (typeof adapter.protocol.launch !== 'function') throw new Error('harness adapter ' + adapter.id + ' must implement protocol.launch')
  }
}

/** In-process registry published to harness sub-plugin packages as the agentsHarness service. */
export class HarnessAdapterRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>()
  private readonly listeners = new Set<() => void>()

  register(adapter: HarnessAdapter): () => void {
    assertAdapter(adapter)
    if (this.adapters.has(adapter.id)) throw new Error('harness adapter "' + adapter.id + '" is already registered')
    this.adapters.set(adapter.id, adapter)
    this.emit()
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.adapters.get(adapter.id) === adapter) {
        this.adapters.delete(adapter.id)
        this.emit()
      }
    }
  }

  get(id: string): HarnessAdapter | undefined {
    return this.adapters.get(id)
  }

  list(): HarnessAdapter[] {
    return [...this.adapters.values()]
  }

  infos(): HarnessAdapterInfo[] {
    return this.list().map(adapterInfo)
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* A listener failure must not break adapter registration. */ }
    }
  }
}
