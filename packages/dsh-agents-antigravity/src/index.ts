import { adapter } from './adapter.ts'
import {
  AGENTS_HARNESS_SERVICE,
  type AgentsHarnessContext,
  type AgentsHarnessScope,
  type AgentsHarnessServiceFace,
} from './contract.ts'

/** Loader row id; it equals the package short name. */
export const name = 'dsh-agents-antigravity'

export const PACKAGE_NAME = '@linxin666/dsh-agents-antigravity'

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

interface MountEntry {
  disposed: boolean
  holds: boolean
  release: (() => void) | undefined
}

interface MountQueue {
  entries: MountEntry[]
}

const QUEUE_KEY = Symbol.for('dsh-agents-adapter-mount-queue:' + adapter.id)
const localQueues = new WeakMap<AgentsHarnessServiceFace, MountQueue>()

function mountQueueFor(service: AgentsHarnessServiceFace): MountQueue {
  const holder = service as AgentsHarnessServiceFace & Record<symbol, MountQueue | undefined>
  if (holder[QUEUE_KEY] !== undefined) return holder[QUEUE_KEY]
  const existing = localQueues.get(service)
  if (existing !== undefined) return existing
  const state: MountQueue = { entries: [] }
  try {
    Object.defineProperty(service, QUEUE_KEY, { value: state, configurable: true, enumerable: false })
    localQueues.set(service, holder[QUEUE_KEY] ?? state)
    return holder[QUEUE_KEY] ?? state
  } catch {
    localQueues.set(service, state)
    return state
  }
}

function pumpQueue(service: AgentsHarnessServiceFace, queue: MountQueue): void {
  if (queue.entries.some(entry => !entry.disposed && entry.holds)) return
  if (service.adapterIds().includes(adapter.id)) return
  const next = queue.entries.find(entry => !entry.disposed)
  if (next === undefined) return
  next.release = service.registerAdapter(adapter)
  next.holds = true
}

function releaseMount(service: AgentsHarnessServiceFace, queue: MountQueue, entry: MountEntry): void {
  if (entry.disposed) return
  entry.disposed = true
  const index = queue.entries.indexOf(entry)
  if (index >= 0) queue.entries.splice(index, 1)
  const release = entry.release
  const held = entry.holds
  entry.release = undefined
  entry.holds = false
  if (held && release !== undefined) release()
  pumpQueue(service, queue)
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
    const queue = mountQueueFor(service)
    const entry: MountEntry = { disposed: false, holds: false, release: undefined }
    queue.entries.push(entry)
    pumpQueue(service, queue)
    return () => { releaseMount(service, queue, entry) }
  }, 'dsh-agents-antigravity: adapter registration')
}

export function apply(ctx: AgentsHarnessContext): void {
  const inject = optionalInject(ctx)
  if (inject === undefined) return
  inject.call(ctx, [AGENTS_HARNESS_SERVICE], (scope) => {
    registerInto(scope)
  })
}
