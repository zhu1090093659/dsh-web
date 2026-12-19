import { adapter } from './adapter.ts'
import {
  AGENTS_HARNESS_SERVICE,
  type AgentsHarnessContext,
  type AgentsHarnessScope,
  type AgentsHarnessServiceFace,
} from './contract.ts'

/** Loader row id; it equals the package short name. */
export const name = 'dsh-agents-claude-code'

export const PACKAGE_NAME = '@linxin666/dsh-agents-claude-code'

/** Resolve the agentsHarness face through the strict service lookup. */
export function resolve(scope: AgentsHarnessScope): AgentsHarnessServiceFace | undefined {
  try {
    const service = scope.get(AGENTS_HARNESS_SERVICE, true)
    if (typeof service !== 'object' || service === null) return undefined
    if (typeof (service as { registerAdapter?: unknown }).registerAdapter !== 'function') return undefined
    return service as AgentsHarnessServiceFace
  } catch {
    return undefined
  }
}

type InjectFace = (names: string[], callback: (scope: AgentsHarnessScope) => unknown) => unknown

function optionalInject(ctx: AgentsHarnessContext): InjectFace | undefined {
  try {
    const inject = ctx.inject
    if (typeof inject === 'function') return inject
  } catch {
    // An inject-enforcing context refuses property reads it did not declare.
  }
  return undefined
}

function registerInto(scope: AgentsHarnessScope): void {
  const effect = scope.effect
  if (typeof effect !== 'function') {
    const service = resolve(scope)
    if (service !== undefined && !service.adapterIds().includes(adapter.id)) service.registerAdapter(adapter)
    return
  }
  effect.call(scope, () => {
    const service = resolve(scope)
    if (service === undefined) return () => undefined
    if (service.adapterIds().includes(adapter.id)) return () => undefined
    return service.registerAdapter(adapter)
  }, 'dsh-agents-claude-code: adapter registration')
}

export function apply(ctx: AgentsHarnessContext): void {
  const inject = optionalInject(ctx)
  if (inject === undefined) return
  inject.call(ctx, [AGENTS_HARNESS_SERVICE], (scope) => {
    registerInto(scope)
  })
}
