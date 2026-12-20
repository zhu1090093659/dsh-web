/** Structural restatement of the dsh-agents host contract; this package never imports dsh-agents. */
export const AGENTS_HARNESS_SERVICE = 'agentsHarness'

export const ADAPTER_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/

export type HarnessTransport = 'local' | 'ssh'

export type HarnessProtocolKind = 'acp' | 'claude-stream-json' | 'codex-app-server'

export interface HarnessProfile {
  id: string
  name: string
  adapter: string
  description?: string
  enabled: boolean
  command?: string
  model?: string
  reasoningEffort?: string
  cliProfile?: string
  settingsPath?: string
  settings?: Record<string, unknown>
  appDataDir?: string
  agent?: string
  sessionMode?: string
  authMethod?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  transport: HarnessTransport
  sshHost?: string
  timeoutMs?: number
  permissions?: 'auto' | 'manual'
}

export interface HarnessInvocationInput {
  prompt: string
  cwd: string
}

export interface HarnessInvocation {
  argv: string[]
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
  protocol?: HarnessProtocolDescriptor
}

export interface AgentsHarnessServiceFace {
  readonly apiVersion: 1
  registerAdapter(adapter: HarnessAdapter): () => void
  adapterIds(): string[]
}

export interface AgentsHarnessScope {
  get(name: string, required?: boolean): unknown
  effect?(callback: () => (() => void) | void, label?: string): (() => void) | void
}

export interface AgentsHarnessContext extends AgentsHarnessScope {
  inject?(names: string[], callback: (scope: AgentsHarnessScope) => unknown): unknown
}
