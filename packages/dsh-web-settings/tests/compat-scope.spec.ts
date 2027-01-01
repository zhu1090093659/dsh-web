/** @vitest-environment jsdom */

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot, ConfigForms, SettingsDescribeFace, SettingsMirrorSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { RemoteFailure, RemoteResult, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { WebUiSettingsBinder, createCompatScope, type SettingsBatchRemote } from '../src/client/compat-settings-scope.ts'

function ready<T>(value: T, revision = 1): ConfigFormSnapshot<T> {
  return { status: 'ready', value, base: undefined, user: { ...(typeof value === 'object' && value !== null ? value : {}) }, revision, writable: true }
}

function mirrorView(ns: string, overrides: Partial<SettingsNamespaceView> = {}): SettingsNamespaceView {
  return {
    autoGenerate: true,
    ns,
    schema: {},
    value: {},
    applies: 'live',
    secrets: [],
    revision: 1,
    ...overrides,
  }
}

function remoteFailure(code: 'settings/rejected' | 'settings/conflict', message: string): RemoteResult<SettingsNamespaceView> {
  return { ok: false, error: Object.assign(new Error(message), { code }) as unknown as RemoteFailure }
}

interface FakeNativeForm<T> {
  form: ConfigForm<T>
  emit(next: ConfigFormSnapshot<T>): void
  activeListeners(): number
  setCalls: Array<[string, unknown]>
  unsetCalls: string[]
  mutateCalls: Array<{ ops: readonly SettingsPathOpView[]; expectedRevision: number | undefined }>
}

function makeNativeForm<T>(initial: ConfigFormSnapshot<T>): FakeNativeForm<T> {
  let current = initial
  const listeners = new Set<() => void>()
  const setCalls: Array<[string, unknown]> = []
  const unsetCalls: string[] = []
  const mutateCalls: Array<{ ops: readonly SettingsPathOpView[]; expectedRevision: number | undefined }> = []
  return {
    form: {
      getSnapshot: () => current,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      set: async (field, value) => { setCalls.push([field, value]); return true },
      unset: async (field) => { unsetCalls.push(field); return true },
      mutate: async (ops, expectedRevision) => { mutateCalls.push({ ops, expectedRevision }); return true },
    },
    emit: (next) => {
      current = next
      for (const listener of [...listeners]) listener()
    },
    activeListeners: () => listeners.size,
    setCalls,
    unsetCalls,
    mutateCalls,
  }
}

type BatchHandler = (ns: string, ops: SettingsPathOpView[], expectedRevision: number | undefined) => Promise<RemoteResult<SettingsNamespaceView>>

function harness(initialRows?: SettingsNamespaceView[]) {
  let mirrorSnapshot: SettingsMirrorSnapshot = initialRows === undefined
    ? { status: 'idle', view: undefined, error: null }
    : { status: 'ready', view: { namespaces: initialRows, writable: true, hasDocument: true }, error: null }
  const mirrorListeners = new Set<() => void>()
  const ensureCalls: Array<boolean> = []
  const acceptedViews: SettingsNamespaceView[] = []
  const getRequests: string[] = []
  const formsById = new Map<string, FakeNativeForm<never>>()
  const describeFace: SettingsDescribeFace = {
    getSnapshot: () => mirrorSnapshot,
    subscribe: (listener) => {
      mirrorListeners.add(listener)
      return () => { mirrorListeners.delete(listener) }
    },
    ensure: async (options) => { ensureCalls.push(options?.refresh === true) },
    acceptView: (view) => { acceptedViews.push(view) },
  }
  const forms = {
    get: <T,>(entryId: string): ConfigForm<T> => {
      getRequests.push(entryId)
      let held = formsById.get(entryId)
      if (held === undefined) {
        held = makeNativeForm<unknown>({ status: 'loading', value: undefined, base: undefined, user: undefined, revision: undefined, writable: false }) as unknown as FakeNativeForm<never>
        formsById.set(entryId, held)
      }
      return held.form as unknown as ConfigForm<T>
    },
    describe: () => describeFace,
  } as unknown as ConfigForms

  const remoteCalls: Array<{ ns: string; ops: SettingsPathOpView[]; expectedRevision: number | undefined }> = []
  let handler: BatchHandler | undefined
  const remote = {
    settings: {
      mutate: async (ns: string, ops: SettingsPathOpView[], expectedRevision: number | undefined) => {
        remoteCalls.push({ ns, ops: structuredClone(ops), expectedRevision })
        if (handler !== undefined) return handler(ns, ops, expectedRevision)
        const row = mirrorSnapshot.view?.namespaces.find(candidate => candidate.ns === ns)
        return { ok: true as const, value: mirrorView(ns, { user: row?.user, value: row?.value ?? {}, secrets: row?.secrets ?? [], revision: (row?.revision ?? 0) + 1 }) }
      },
    },
  } as unknown as SettingsBatchRemote

  return {
    forms,
    remote,
    remoteCalls,
    getRequests,
    ensureCalls,
    acceptedViews,
    setBatchHandler: (next: BatchHandler | undefined) => { handler = next },
    seedNative: <T,>(entryId: string, initial: ConfigFormSnapshot<T>): FakeNativeForm<T> => {
      const created = makeNativeForm(initial)
      formsById.set(entryId, created as unknown as FakeNativeForm<never>)
      return created
    },
    nativeFor: <T,>(entryId: string): FakeNativeForm<T> => {
      const held = formsById.get(entryId)
      if (held === undefined) throw new Error('native form not created for ' + entryId)
      return held as unknown as FakeNativeForm<T>
    },
    nativeIfCreated: (entryId: string): FakeNativeForm<never> | undefined => formsById.get(entryId),
    mirrorListenerCount: () => mirrorListeners.size,
    answer: (rows: SettingsNamespaceView[], writable = true) => {
      mirrorSnapshot = { status: 'ready', view: { namespaces: rows, writable, hasDocument: true }, error: null }
      for (const listener of [...mirrorListeners]) listener()
    },
  }
}

describe('createCompatScope native resolution', () => {
  it('user binds the native form immediately when describe already serves the matching row', async () => {
    // Given a ready mirror row whose native form holds a ready section
    const h = harness([mirrorView('web-ui-task-board')])
    const native = h.seedNative('web-ui-task-board', ready({ enabled: true }, 4))
    // When the compatibility form is created
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    // Then it reads and writes the native form without any HTTP transport
    expect(scope.getSnapshot()).toEqual(ready({ enabled: true }, 4))
    expect(h.getRequests).toEqual(['web-ui-task-board'])
    await expect(scope.set('enabled', false)).resolves.toBe(true)
    await expect(scope.unset('enabled')).resolves.toBe(true)
    await expect(scope.mutate([{ op: 'set', path: ['enabled'], value: true }], 4)).resolves.toBe(true)
    expect(native.setCalls).toEqual([['enabled', false]])
    expect(native.unsetCalls).toEqual(['enabled'])
    expect(native.mutateCalls).toEqual([{ ops: [{ op: 'set', path: ['enabled'], value: true }], expectedRevision: 4 }])
  })

  it('user stays loading on an unresolved mirror and binds when describe later resolves', () => {
    // Given a describe mirror that has not answered yet
    const h = harness()
    const native = h.seedNative('web-ui-task-board', ready({ enabled: true }, 2))
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    expect(scope.getSnapshot().status).toBe('loading')
    expect(h.getRequests).toEqual([])
    // When the mirror answers with the serving row
    h.answer([mirrorView('web-ui-task-board', { value: { enabled: true }, revision: 2 })])
    // Then the native form is bound and projected synchronously
    expect(scope.getSnapshot().status).toBe('ready')
    expect(scope.getSnapshot().value).toEqual({ enabled: true })
    expect(scope.getSnapshot().revision).toBe(2)
    expect(native.activeListeners()).toBe(1)
    expect(h.getRequests).toEqual(['web-ui-task-board'])
  })

  it('user prefers aggregate and standalone conventional entry ids in deterministic order', () => {
    // Given a mirror serving both aggregate and standalone rows for a family namespace
    const h = harness([mirrorView('ui-task-board'), mirrorView('web-ui-task-board')])
    h.seedNative('ui-task-board', ready({ source: 'standalone' }))
    h.seedNative('web-ui-task-board', ready({ source: 'aggregate' }))
    // When a scope binds the family namespace
    const scope = createCompatScope<{ source: string }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    // Then the aggregate profile entry id wins over the standalone ui- row
    expect(scope.getSnapshot().value).toEqual({ source: 'aggregate' })
    expect(h.getRequests).toEqual(['web-ui-task-board'])
  })

  it('user resolves standalone ui and bare rows from prefixed family namespaces', () => {
    // Given a profile serving standalone ui-task-board-ssh and bare usage rows
    const h = harness([mirrorView('ui-task-board-ssh'), mirrorView('usage')])
    h.seedNative('ui-task-board-ssh', ready({ ssh: true }))
    h.seedNative('usage', ready({ usage: true }))
    // When family namespaces are bound
    const sshScope = createCompatScope<{ ssh: boolean }>({ namespace: 'task-board-ssh', configForms: h.forms, remote: h.remote })
    const usageScope = createCompatScope<{ usage: boolean }>({ namespace: 'dsh-usage', configForms: h.forms, remote: h.remote })
    // Then each resolves its own standalone profile entry id
    expect(sshScope.getSnapshot().value).toEqual({ ssh: true })
    expect(usageScope.getSnapshot().value).toEqual({ usage: true })
    expect(h.getRequests).toEqual(['ui-task-board-ssh', 'usage'])
  })

  it('user binds a nested sub-namespace to its owning row while preserving whole-row snapshots and paths', async () => {
    // Given a skin-center row whose Config nests skin sub-namespaces (#1755)
    const rowValue = { 'skin-background': { enabled: true }, 'skin-custom-theme': { preset: 'default' } }
    const h = harness([mirrorView('web-ui-skin-center', { value: rowValue })])
    h.seedNative('web-ui-skin-center', ready(rowValue, 5))
    // When a card binds the skin-background sub-namespace
    const scope = createCompatScope<typeof rowValue>({ namespace: 'skin-background', configForms: h.forms, remote: h.remote })
    // Then it shares the row form and writes multi-segment paths straight to the native form
    expect(scope.getSnapshot().value).toEqual(rowValue)
    await expect(scope.mutate([{ op: 'set', path: ['skin-background', 'enabled'], value: false }])).resolves.toBe(true)
    const native = h.nativeFor<typeof rowValue>('web-ui-skin-center')
    expect(native.mutateCalls).toEqual([{ ops: [{ op: 'set', path: ['skin-background', 'enabled'], value: false }], expectedRevision: undefined }])
  })

  it('user binds an exact served entry id ahead of another row nested field of the same name', () => {
    // Given both a row keyed pet and an unrelated row with a nested pet object
    const h = harness([
      mirrorView('web-ui-other', { value: { pet: { enabled: false } } }),
      mirrorView('pet', { value: { enabled: true } }),
    ])
    h.seedNative('pet', ready({ enabled: true }))
    h.seedNative('web-ui-other', ready({ pet: { enabled: false } }))
    // When the pet namespace is bound
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'pet', configForms: h.forms, remote: h.remote })
    // Then the direct entry identity wins over the nested-section fallback
    expect(h.getRequests).toEqual(['pet'])
    expect(scope.getSnapshot().value).toEqual({ enabled: true })
  })

  it('user switches binding and releases the old form when a better row appears', () => {
    // Given a mirror initially serving only the standalone row
    const h = harness([mirrorView('ui-task-board')])
    const standalone = h.seedNative('ui-task-board', ready({ origin: 'ui' }))
    const aggregate = h.seedNative('web-ui-task-board', ready({ origin: 'web-ui' }))
    const scope = createCompatScope<{ origin: string }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    const seen: unknown[] = []
    scope.subscribe(() => { seen.push(scope.getSnapshot().value) })
    // When the aggregate row appears in the mirror
    h.answer([mirrorView('ui-task-board'), mirrorView('web-ui-task-board')])
    // Then the scope rebinds and stops listening to the old native form
    expect(scope.getSnapshot().value).toEqual({ origin: 'web-ui' })
    expect(standalone.activeListeners()).toBe(0)
    expect(aggregate.activeListeners()).toBe(1)
    standalone.emit(ready({ origin: 'stale' }, 9))
    expect(scope.getSnapshot().value).toEqual({ origin: 'web-ui' })
    expect(seen).toEqual([{ origin: 'web-ui' }])
  })

  it('user sees unavailable on an answered mirror without a matching row and recovers later', async () => {
    // Given a mirror answering with unrelated namespaces only
    const h = harness([mirrorView('web-ui-other')])
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    // Then reads report unavailable and writes decline without a bound form
    expect(scope.getSnapshot().status).toBe('unavailable')
    expect(scope.getSnapshot().writable).toBe(true)
    await expect(scope.set('enabled', true)).resolves.toBe(false)
    await expect(scope.unset('enabled')).resolves.toBe(false)
    await expect(scope.mutate([])).resolves.toBe(false)
    // When a matching row is registered later
    h.seedNative('web-ui-task-board', ready({ enabled: true }, 3))
    h.answer([mirrorView('web-ui-other'), mirrorView('web-ui-task-board')])
    // Then the scope binds it and becomes ready
    expect(scope.getSnapshot()).toEqual(ready({ enabled: true }, 3))
  })

  it('user decode narrows sections and retains the last accepted value on refusal', () => {
    // Given a native form with a narrow decoder
    const h = harness([mirrorView('web-ui-task-board')])
    const native = h.seedNative('web-ui-task-board', ready({ enabled: 'yes' }, 1))
    const decode = (section: unknown): { enabled: boolean } | undefined => {
      if (typeof section !== 'object' || section === null) return undefined
      const flag = (section as { enabled?: unknown }).enabled
      return flag === 'yes' ? { enabled: true } : flag === 'no' ? { enabled: false } : undefined
    }
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'web-ui-task-board', decode, configForms: h.forms, remote: h.remote })
    // When an invalid section arrives and then a valid one
    native.emit(ready({ enabled: 'bogus' }, 2))
    const retained = scope.getSnapshot()
    expect(retained.status).toBe('ready')
    expect(retained.value).toEqual({ enabled: true })
    expect(retained.revision).toBe(2)
    native.emit(ready({ enabled: 'no' }, 3))
    // Then valid decodes publish and refused decodes hold the last accepted value
    expect(scope.getSnapshot().value).toEqual({ enabled: false })
    expect(scope.getSnapshot().revision).toBe(3)
  })

  it('user decode refusal before any accepted value keeps the form loading', () => {
    // Given a native form already ready with a section its decoder rejects
    const h = harness([mirrorView('web-ui-task-board')])
    h.seedNative('web-ui-task-board', ready({ unexpected: true }))
    // When bound with a strict decoder
    const scope = createCompatScope<{ enabled: boolean }>({
      namespace: 'web-ui-task-board',
      decode: section => (typeof section === 'object' && section !== null && (section as { enabled?: unknown }).enabled === true ? { enabled: true } : undefined),
      configForms: h.forms,
      remote: h.remote,
    })
    // Then no unaccepted value leaks into the ready state
    expect(scope.getSnapshot().status).toBe('loading')
    expect(scope.getSnapshot().value).toBeUndefined()
  })

  it('user scope getSnapshot is referentially stable between native publications', () => {
    // Given a bound native scope without a decoder
    const h = harness([mirrorView('web-ui-task-board')])
    const native = h.seedNative('web-ui-task-board', ready({ enabled: true }, 1))
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'web-ui-task-board', configForms: h.forms, remote: h.remote })
    const first = scope.getSnapshot()
    // When read repeatedly and after an unrelated same-value check
    expect(scope.getSnapshot()).toBe(first)
    const next = ready({ enabled: false }, 2)
    native.emit(next)
    // Then a new snapshot replaces the reference exactly once
    expect(scope.getSnapshot()).toBe(next)
    expect(scope.getSnapshot()).not.toBe(first)
  })

  it('user dispose releases mirror and native subscriptions and stops publication', () => {
    // Given a subscribed scope over a resolved native form
    const h = harness([mirrorView('web-ui-task-board')])
    const native = h.seedNative('web-ui-task-board', ready({ enabled: true }))
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'web-ui-task-board', configForms: h.forms, remote: h.remote })
    let notifications = 0
    scope.subscribe(() => { notifications += 1 })
    expect(h.mirrorListenerCount()).toBe(1)
    expect(native.activeListeners()).toBe(1)
    // When disposed and native and mirror sources later update
    scope.dispose()
    native.emit(ready({ enabled: false }, 2))
    h.answer([mirrorView('web-ui-other')])
    // Then all upstream subscriptions are gone and no stale callback fires
    expect(h.mirrorListenerCount()).toBe(0)
    expect(native.activeListeners()).toBe(0)
    expect(notifications).toBe(0)
    expect(scope.getSnapshot().value).toEqual({ enabled: true })
  })
})

describe('createCompatScope mutateBatch over authenticated Remote', () => {
  it('user sends one atomic Remote mutate with default revision and structural read-back checks', async () => {
    // Given a served namespace at revision 7 and a Host batch response
    const h = harness([mirrorView('web-ui-task-board', { value: { baseURL: 'https://old', model: 'm0' }, user: {}, revision: 7 })])
    h.seedNative('web-ui-task-board', ready({ baseURL: 'https://old', model: 'm0' }, 7))
    const responseView = mirrorView('web-ui-task-board', {
      value: { baseURL: 'https://a/v1', model: 'm' },
      user: { baseURL: 'https://a/v1', model: 'm', nested: { list: [{ kind: 'x' }] } },
      revision: 8,
    })
    h.setBatchHandler(async () => ({ ok: true, value: responseView }))
    const scope = createCompatScope<{ baseURL: string }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    // When several fields are staged in one batch
    const result = await scope.mutateBatch([
      { field: 'baseURL', op: 'set', value: 'https://a/v1' },
      { field: 'model', op: 'set', value: 'm' },
      { field: 'missing', op: 'set', value: 'expected-but-absent' },
      { field: 'list', op: 'set', value: [{ kind: 'x' }], path: ['nested', 'list'] },
    ])
    // Then one Remote call carried every op and read-back judged each field
    expect(h.remoteCalls).toEqual([{
      ns: 'web-ui-task-board',
      expectedRevision: 7,
      ops: [
        { op: 'set', path: ['baseURL'], value: 'https://a/v1' },
        { op: 'set', path: ['model'], value: 'm' },
        { op: 'set', path: ['missing'], value: 'expected-but-absent' },
        { op: 'set', path: ['nested', 'list'], value: [{ kind: 'x' }] },
      ],
    }])
    expect(result).toEqual({
      ok: true,
      fields: [
        { field: 'baseURL', landed: true },
        { field: 'model', landed: true },
        { field: 'missing', landed: false },
        { field: 'list', landed: true },
      ],
    })
    expect(h.acceptedViews).toEqual([responseView])
  })

  it('user judges redacted secret set and unset fields by secret markers with an explicit fence', async () => {
    // Given a batch response with secret markers after set and unset
    const h = harness([mirrorView('web-ui-task-board', { revision: 4 })])
    h.seedNative('web-ui-task-board', ready({ baseURL: 'https://a' }, 4))
    h.setBatchHandler(async () => ({
      ok: true,
      value: mirrorView('web-ui-task-board', {
        user: {},
        secrets: [{ path: ['apiKey'], set: true }, { path: ['oldSecret'], set: false }],
        revision: 5,
      }),
    }))
    const scope = createCompatScope<Record<string, unknown>>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    // When secret fields are set and cleared
    const result = await scope.mutateBatch([
      { field: 'apiKey', op: 'set', value: 'sk-secret' },
      { field: 'oldSecret', op: 'unset' },
    ], 99)
    // Then both land per their markers and the explicit revision fence was sent
    expect(result).toEqual({ ok: true, fields: [{ field: 'apiKey', landed: true }, { field: 'oldSecret', landed: true }] })
    expect(h.remoteCalls[0]?.expectedRevision).toBe(99)
  })

  it('user receives native refusal code and message and a mirror revalidation on refusal', async () => {
    // Given a namespace whose Host validator refuses the batch
    const h = harness([mirrorView('web-ui-task-board', { revision: 3 })])
    h.seedNative('web-ui-task-board', ready({ baseURL: 'https://a' }, 3))
    h.setBatchHandler(async () => remoteFailure('settings/rejected', 'incoherent baseURL/model pair'))
    const scope = createCompatScope<{ baseURL: string }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    // When the batch is submitted
    const result = await scope.mutateBatch([{ field: 'baseURL', op: 'set', value: 'ftp://bad' }])
    // Then refusal facts are surfaced without reporting landed fields
    expect(result).toEqual({ ok: false, fields: [], code: 'settings/rejected', message: 'incoherent baseURL/model pair' })
    expect(h.acceptedViews).toEqual([])
    expect(h.ensureCalls).toContain(true)
  })

  it('user batch on an unserved namespace or dropped Remote call resolves to a failure result', async () => {
    // Given one scope whose namespace is unserved and one served namespace
    const unserved = harness([mirrorView('web-ui-other')])
    const unservedScope = createCompatScope({ namespace: 'task-board', configForms: unserved.forms, remote: unserved.remote })
    const served = harness([mirrorView('web-ui-task-board')])
    served.seedNative('web-ui-task-board', ready({ enabled: true }))
    served.setBatchHandler(async () => { throw new Error('carrier closed') })
    const servedScope = createCompatScope<{ enabled: boolean }>({ namespace: 'task-board', configForms: served.forms, remote: served.remote })
    // When batches are requested
    const missingResult = await unservedScope.mutateBatch([{ field: 'enabled', op: 'set', value: true }])
    const droppedResult = await servedScope.mutateBatch([{ field: 'enabled', op: 'set', value: true }])
    // Then neither rejects and no unserved call reaches the Remote surface
    expect(missingResult.ok).toBe(false)
    expect(missingResult.code).toBe('settings-unavailable')
    expect(unserved.remoteCalls).toEqual([])
    expect(droppedResult).toEqual({ ok: false, fields: [], code: 'settings-unreachable', message: 'carrier closed' })
  })

  it('user disposed scope refuses further batch calls without touching Remote', async () => {
    // Given a disposed scope that was bound
    const h = harness([mirrorView('web-ui-task-board')])
    h.seedNative('web-ui-task-board', ready({ enabled: true }))
    const scope = createCompatScope<{ enabled: boolean }>({ namespace: 'task-board', configForms: h.forms, remote: h.remote })
    scope.dispose()
    // When a batch is attempted after disposal
    const result = await scope.mutateBatch([{ field: 'enabled', op: 'set', value: false }])
    // Then no Remote mutation leaves the client
    expect(result.ok).toBe(false)
    expect(h.remoteCalls).toEqual([])
  })
})

describe('WebUiSettingsBinder native service', () => {
  const liveApps: Context[] = []
  afterEach(async () => {
    for (const app of liveApps.splice(0)) await app.fiber.dispose()
  })

  it('user binder provides webUiSettings without the deprecated alias and binds through ctx.configForms', async () => {
    // Given a real Cordis context providing native configForms and remote
    const app = new Context()
    liveApps.push(app)
    const h = harness([mirrorView('web-ui-task-board')])
    const native = h.seedNative('web-ui-task-board', ready({ enabled: true }, 6))
    app.provide('configForms', h.forms)
    app.provide('remote', h.remote)
    let binder: WebUiSettingsBinder | undefined
    const legacyKey = ['settings', 'Scope'].join('')
    let hasService = false
    let hasLegacyAlias = true
    let bound: ConfigForm<{ enabled: boolean }> | undefined
    // When the binder plugin loads in an injected child fiber
    const fiber = app.inject(['configForms', 'remote'], (sctx) => {
      binder = new WebUiSettingsBinder(sctx)
      const published = sctx.get('webUiSettings')
      hasService = typeof published?.bind === 'function'
      hasLegacyAlias = sctx.get(legacyKey) !== undefined
      bound = binder.bind<{ enabled: boolean }>({ namespace: 'task-board' })
    })
    await fiber
    // Then the service is published under webUiSettings only and reads native state
    expect(hasService).toBe(true)
    expect(hasLegacyAlias).toBe(false)
    expect(Object.hasOwn(binder!, legacyKey)).toBe(false)
    expect((binder as unknown as Record<string, unknown>)[legacyKey]).toBeUndefined()
    expect(bound?.getSnapshot()).toEqual(ready({ enabled: true }, 6))
    expect(native.activeListeners()).toBe(1)
    // When the owning fiber unloads
    await fiber.dispose()
    // Then scope subscriptions are released by the binder effect
    expect(h.mirrorListenerCount()).toBe(0)
    expect(native.activeListeners()).toBe(0)
  })

  it('user binding an unresolved describe resolves later while its fiber lives', async () => {
    // Given a real binder on an initially unresolved mirror
    const app = new Context()
    liveApps.push(app)
    const h = harness()
    h.seedNative('web-ui-task-board', ready({ enabled: false }, 1))
    app.provide('configForms', h.forms)
    app.provide('remote', h.remote)
    let liveBound: ConfigForm<{ enabled: boolean }> | undefined
    const liveFiber = app.inject(['configForms', 'remote'], (sctx) => {
      liveBound = new WebUiSettingsBinder(sctx).bind<{ enabled: boolean }>({ namespace: 'task-board' })
    })
    await liveFiber
    expect(liveBound?.getSnapshot().status).toBe('loading')
    // When describe resolves while the fiber is still live
    h.answer([mirrorView('web-ui-task-board')])
    // Then the binder resolves the namespace to the native form
    expect(liveBound?.getSnapshot().status).toBe('ready')
    expect(liveBound?.getSnapshot().value).toEqual({ enabled: false })
    await liveFiber.dispose()
    expect(h.mirrorListenerCount()).toBe(0)
  })

  it('user fiber unloaded before describe resolves never binds after the late answer', async () => {
    // Given a fiber bound on a cold mirror that is disposed before any answer
    const app = new Context()
    liveApps.push(app)
    const hCold = harness()
    app.provide('configForms', hCold.forms)
    app.provide('remote', hCold.remote)
    const coldFiber = app.inject(['configForms', 'remote'], (sctx) => {
      new WebUiSettingsBinder(sctx).bind<{ enabled: boolean }>({ namespace: 'task-board' })
    })
    await coldFiber
    await coldFiber.dispose()
    // When the mirror answers after unload
    hCold.answer([mirrorView('web-ui-task-board')])
    // Then no post-unload native form is bound
    expect(hCold.getRequests).toEqual([])
    expect(hCold.mirrorListenerCount()).toBe(0)
  })
})
