import type { Context } from '@deepseek-ai/cordis'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'

export const HOST_PWSH_TOOL = 'pwsh'

/** Program transports: the kernel PTC root uses run_code; third-party Code Mode roots may use code_run. */
const PTC_RUN_TOOLS: readonly string[] = ['run_code', 'code_run']

export const SERVING_MODE: SandboxMode = 'danger-full-access'

const SANDBOX_MODES: ReadonlySet<SandboxMode> = new Set(['read-only', 'workspace-write', 'danger-full-access'])

export interface ScopedRestrictor {
  restrict(filter: { deny: readonly string[] }): () => void
}

export interface SessionPolicyReader {
  resolve(request?: { session?: unknown, mode?: SandboxMode }): { mode: SandboxMode }
}

interface AgentScopeLike {
  readonly ctx?: { readonly tools?: ScopedRestrictor }
  readonly session?: unknown
}

interface SurfaceReader {
  get?(name: string, agent?: unknown): unknown
  getAll?(agent?: unknown): unknown
  schemas?(agent?: unknown): unknown
}

interface WatchedScope {
  readonly session: unknown
  dispose?: () => void
}

export interface PwshReplacementOptions {
  readonly platform?: string
  readonly denied?: readonly string[]
  /** Logger warnings stay in the boot exporter's memory, so the default sink also writes stderr. */
  readonly warn?: (message: string) => void
  readonly policy?: SessionPolicyReader
}

type ServingVerdict = 'serves' | 'refuses' | 'unknown'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A Cordis proxy throws for an absent optional service; absence is not an error here. */
function readService(ctx: Context, name: string): unknown {
  try {
    const service: unknown = ctx.get(name)
    return service
  } catch {
    return undefined
  }
}

function isSandboxModeEvent(event: unknown): boolean {
  return event !== null && typeof event === 'object' && (event as { readonly type?: unknown }).type === 'sandbox/mode'
}

function policyReader(ctx: Context, injected: SessionPolicyReader | undefined): SessionPolicyReader | undefined {
  if (injected !== undefined) return injected
  const service = readService(ctx, 'sandboxPolicy')
  if (service === null || typeof service !== 'object') return undefined
  if (typeof (service as SessionPolicyReader).resolve !== 'function') return undefined
  return service as SessionPolicyReader
}

/**
 * Withdraw pwsh only when win_bash can serve the session: full access and a working directory.
 * A missing policy, session, cwd, or unknown mode stays unknown, which preserves pwsh.
 */
function servingVerdict(read: SessionPolicyReader | undefined, session: unknown): ServingVerdict {
  if (read === undefined || session === undefined) return 'unknown'
  const cwd = (session as { header?: { cwd?: unknown } }).header?.cwd
  if (typeof cwd !== 'string' || cwd === '') return 'refuses'
  try {
    const mode = read.resolve({ session })?.mode
    if (!SANDBOX_MODES.has(mode)) return 'unknown'
    return mode === SERVING_MODE ? 'serves' : 'refuses'
  } catch {
    return 'unknown'
  }
}

/** Under a PTC root getAll() may expose only the program transport plus a native whitelist, so denied names are read directly to verify callable bindings. */
function visibleNames(ctx: Context, agent: unknown, denied: readonly string[]): readonly string[] | undefined {
  const service = readService(ctx, 'tools') as SurfaceReader | undefined
  if (service === null || typeof service !== 'object') return undefined
  if (typeof service.get === 'function') {
    for (const runTool of PTC_RUN_TOOLS) {
      try {
        if (service.get(runTool, agent) !== undefined) return [...denied]
      } catch {
      }
    }
  }
  if (typeof service.getAll === 'function') {
    try {
      const entries = service.getAll(agent)
      if (!Array.isArray(entries)) return undefined
      return entries
        .map(entry => (entry as { name?: unknown } | undefined)?.name)
        .filter((name): name is string => typeof name === 'string' && name !== '')
    } catch {
      return undefined
    }
  }
  if (typeof service.get === 'function') {
    try {
      return denied.filter(name => service.get!(name, agent) !== undefined)
    } catch {
      return undefined
    }
  }
  if (typeof service.schemas !== 'function') return undefined
  try {
    const schemas = service.schemas(agent)
    if (!Array.isArray(schemas)) return undefined
    return schemas
      .map(schema => (schema as { name?: unknown } | undefined)?.name)
      .filter((name): name is string => typeof name === 'string' && name !== '')
  } catch {
    return undefined
  }
}

/** Call only after win_bash registers so a rejected mount never changes the host shell surface. */
export function installPwshReplacement(ctx: Context, options: PwshReplacementOptions = {}): void {
  // Return before every side effect on non-Windows hosts.
  if ((options.platform ?? process.platform) !== 'win32') return

  const denied = [...(options.denied ?? [HOST_PWSH_TOOL])]
  // Resolve on every evaluation because sandboxPolicy may register after this plugin mounts.
  const read = (): SessionPolicyReader | undefined => policyReader(ctx, options.policy)
  const watched = new Map<AgentScopeLike, WatchedScope>()
  const listenerDisposers: Array<() => void> = []
  let warned = false
  let stopped = false
  const warn = (message: string): void => {
    if (options.warn !== undefined) {
      try {
        options.warn(message)
      } catch {
      }
      return
    }
    ctx.logger?.warn?.(message)
    try {
      process.stderr.write(message + '\n')
    } catch {
    }
  }
  const warnOnce = (message: string): void => {
    if (warned) return
    warned = true
    warn(message)
  }

  /** Keep watching unrestricted scopes so a later mode switch can withdraw pwsh. */
  const watch = (scope: AgentScopeLike): WatchedScope => {
    const existing = watched.get(scope)
    if (existing !== undefined) return existing
    const record: WatchedScope = { session: scope.session }
    watched.set(scope, record)
    return record
  }

  /** Isolate disposer failures so every remaining session regains its shell. */
  const release = (scope: AgentScopeLike): void => {
    const record = watched.get(scope)
    const dispose = record?.dispose
    if (record !== undefined) record.dispose = undefined
    if (typeof dispose !== 'function') return
    try {
      dispose()
    } catch (error) {
      warn('dsh-win-bash: the host pwsh tool could not be restored for one session ('
        + messageOf(error) + '); pwsh stays hidden there until the next mount.')
    }
  }

  const forget = (scope: AgentScopeLike): void => {
    release(scope)
    watched.delete(scope)
  }

  /** restrict() rejects unknown global names; tools/change retries after the host shell mounts. */
  const evaluate = (scope: AgentScopeLike): void => {
    if (stopped || scope === null || typeof scope !== 'object') return
    const record = watch(scope)
    const verdict = servingVerdict(read(), record.session)
    if (verdict === 'unknown') {
      // An unreadable deployment-wide policy is reported once; pwsh deliberately stays visible.
      warnOnce('dsh-win-bash: the sandbox policy of a session could not be resolved, so the host pwsh tool stays'
        + ' visible beside win_bash there (win_bash refuses every call in a session whose mode is unknown).')
    }
    if (verdict !== 'serves') {
      release(scope)
      return
    }
    if (record.dispose !== undefined) return
    const visible = visibleNames(ctx, scope, denied) ?? []
    const names = denied.filter(name => visible.includes(name))
    if (names.length === 0) return
    const restrict = scope.ctx?.tools?.restrict
    if (typeof restrict !== 'function') {
      warnOnce('dsh-win-bash: this deployment exposes no scoped tools view, so the host pwsh tool stays visible beside win_bash.')
      return
    }
    // Reserve before restrict() because its tools/change event can re-enter reconciliation.
    record.dispose = () => {}
    let dispose: unknown
    try {
      dispose = restrict.call(scope.ctx?.tools, { deny: names })
    } catch (error) {
      record.dispose = undefined
      warnOnce('dsh-win-bash: the host pwsh tool could not be withdrawn from this session ('
        + messageOf(error) + '); pwsh stays visible beside win_bash.')
      return
    }
    if (typeof dispose !== 'function') {
      record.dispose = undefined
      warnOnce('dsh-win-bash: the tool registry did not confirm the pwsh restriction, so pwsh stays visible beside win_bash.')
      return
    }
    record.dispose = dispose as () => void
  }

  const reevaluate = (session: unknown): void => {
    for (const [scope, record] of [...watched]) {
      if (record.session !== session) continue
      evaluate(scope)
    }
  }

  // Serial event listeners must return undefined rather than void.
  listenerDisposers.push(ctx.on('agent/created', ({ agent }) => {
    evaluate(agent as AgentScopeLike)
    return undefined
  }))
  listenerDisposers.push(ctx.on('agent/disposed', ({ agent }) => { forget(agent as AgentScopeLike) }))
  // The host pwsh row may mount after this plugin; tools/change triggers a retry.
  listenerDisposers.push(ctx.on('tools/change', () => {
    for (const scope of [...watched.keys()]) evaluate(scope)
  }))
  // Re-run on service arrival or replacement; effect cleanup re-evaluates when the service leaves.
  let policySubscription: { dispose: () => Promise<void> } | undefined
  if (options.policy === undefined) {
    policySubscription = ctx.inject(['sandboxPolicy'], (scope) => {
      scope.effect(() => {
        for (const watchedScope of [...watched.keys()]) evaluate(watchedScope)
        return () => {
          for (const watchedScope of [...watched.keys()]) evaluate(watchedScope)
        }
      }, 'dsh-win-bash: sandbox policy lifecycle')
    })
  }
  // session/event fires after log commit and prepended sessionData folding, so the new mode is readable now.
  listenerDisposers.push(ctx.on('session/event', (session, event) => {
    if (!isSandboxModeEvent(event)) return
    reevaluate(session)
  }, { global: true }))

  const registry = readService(ctx, 'agents') as { list?: () => unknown[] } | undefined
  if (registry !== undefined && typeof registry.list === 'function') {
    try {
      for (const agent of registry.list() ?? []) evaluate(agent as AgentScopeLike)
    } catch (error) {
      warnOnce('dsh-win-bash: the session roster could not be read, so the host pwsh tool stays visible in sessions that were already open ('
        + messageOf(error) + ').')
    }
  }

  ctx.effect(() => () => {
    stopped = true
    for (const dispose of listenerDisposers.splice(0)) {
      try {
        dispose()
      } catch {
      }
    }
    if (policySubscription !== undefined) {
      void Promise.resolve(policySubscription.dispose()).catch(() => undefined)
    }
    // Snapshot before forgetting scopes because forget mutates the map.
    for (const scope of [...watched.keys()]) forget(scope)
  }, 'dsh-win-bash: host pwsh replacement')
}
