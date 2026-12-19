import { describe, expect, it } from 'vitest'
import { adapter } from '../src/adapter.ts'
import {
  AGENTS_HARNESS_SERVICE,
  type AgentsHarnessContext,
  type AgentsHarnessScope,
  type AgentsHarnessServiceFace,
  type HarnessAdapter,
} from '../src/contract.ts'
import { apply, name, PACKAGE_NAME } from '../src/index.ts'

interface TestHost {
  readonly ctx: AgentsHarnessContext
  readonly registered: HarnessAdapter[]
  readonly injectedNames: string[][]
  readonly getCalls: Array<{ name: string; required: unknown }>
  readonly effectLabels: string[]
  isDisposed(): boolean
  disposeEffect(): void
}

function createTestHost(available: boolean, preloaded: HarnessAdapter[] = []): TestHost {
  const registered: HarnessAdapter[] = [...preloaded]
  const injectedNames: string[][] = []
  const getCalls: Array<{ name: string; required: unknown }> = []
  const effectLabels: string[] = []
  let disposed = false
  let effectDisposer: (() => void) | undefined
  const service: AgentsHarnessServiceFace = {
    apiVersion: 1,
    registerAdapter(entry: HarnessAdapter): () => void {
      registered.push(entry)
      return () => { disposed = true }
    },
    adapterIds(): string[] {
      return registered.map(entry => entry.id)
    },
  }
  const scope: AgentsHarnessScope = {
    effect(callback, label) {
      effectLabels.push(label ?? '')
      const cleanup = callback()
      if (typeof cleanup === 'function') effectDisposer = cleanup
      return cleanup
    },
    get(target, required) {
      getCalls.push({ name: target, required })
      return target === AGENTS_HARNESS_SERVICE && available ? service : undefined
    },
  }
  const ctx: AgentsHarnessContext = {
    effect: scope.effect,
    get: scope.get,
    inject(names, callback) {
      injectedNames.push([...names])
      callback(scope)
      return { dispose: () => undefined }
    },
  }
  return {
    ctx,
    registered,
    injectedNames,
    getCalls,
    effectLabels,
    isDisposed: () => disposed,
    disposeEffect: () => { effectDisposer?.() },
  }
}

describe('Antigravity adapter registration', () => {
  it('operator registers the adapter through the agentsHarness service', () => {
    // Given a context whose agentsHarness service records registered adapters,
    const host = createTestHost(true)
    // When apply runs,
    apply(host.ctx)
    // Then the adapter is registered with one strict lookup and one labeled effect.
    expect(name).toBe('dsh-agents-antigravity')
    expect(PACKAGE_NAME).toBe('@linxin666/dsh-agents-antigravity')
    expect(host.injectedNames).toEqual([['agentsHarness']])
    expect(host.getCalls).toEqual([{ name: 'agentsHarness', required: true }])
    expect(host.registered).toEqual([adapter])
    expect(host.registered[0]).toBe(adapter)
    expect(host.effectLabels).toEqual(['dsh-agents-antigravity: adapter registration'])
  })

  it('operator releases the registered adapter when the effect is disposed', () => {
    // Given a host where apply has registered the adapter,
    const host = createTestHost(true)
    apply(host.ctx)
    const before = host.isDisposed()
    // When the registration effect is disposed,
    host.disposeEffect()
    // Then the service disposer from registerAdapter has run.
    expect(before).toBe(false)
    expect(host.isDisposed()).toBe(true)
  })

  it('operator mounts idempotently when the adapter id is already registered', () => {
    // Given a service that already holds this adapter id,
    const host = createTestHost(true, [adapter])
    // When apply runs,
    apply(host.ctx)
    // Then no second registration is attempted and the effect label is still recorded.
    expect(host.registered).toEqual([adapter])
    expect(host.effectLabels).toEqual(['dsh-agents-antigravity: adapter registration'])
  })

  it('operator mounts without registering when the agentsHarness service is absent', () => {
    // Given a context whose agentsHarness service is not available,
    const host = createTestHost(false)
    // When apply runs,
    apply(host.ctx)
    // Then nothing is registered, the lookup is still recorded, and disposal is safe.
    expect(host.registered).toEqual([])
    expect(host.getCalls).toEqual([{ name: 'agentsHarness', required: true }])
    expect(() => { host.disposeEffect() }).not.toThrow()
    expect(host.isDisposed()).toBe(false)
  })

  it('operator ignores a context that exposes no inject face', () => {
    // Given a context object without an inject method,
    const ctx = {} as unknown as AgentsHarnessContext
    // When apply runs,
    // Then it returns quietly without throwing.
    expect(() => { apply(ctx) }).not.toThrow()
  })
})
