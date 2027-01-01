import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { clearDegraded, listDegraded, recordDegraded } from './degraded.ts'
import { RETIRED_PLUGINS as RETIRED_PLUGINS_GENERATED } from './retired-plugins.generated.ts'
import { shellState } from './state.ts'

export const inject = [] as const

export interface ShellConfig {
  readonly plugin?: string
  readonly [field: string]: unknown
}

export type ShellConfigInput = Volatile<ShellConfig> | ShellConfig | undefined

/**
 * The shell row's Config schema — deliberately shapeless.
 *
 * The shell mounts the real plugin, so the row config IS that plugin's config,
 * and the Host serves a settings form and accepts writes only for an entry
 * whose own Config schema declares the edited fields as volatile. The shell
 * cannot declare those fields: it would have to import the family module to
 * learn its schema, and importing it eagerly is the failure mode this shell
 * exists to contain. Two properties of this stand-in make the real fields
 * editable anyway:
 *
 * - `any` (not an object) keeps them at the form root: an object schema
 *   projects only its own declared keys, and every family card would read
 *   empty values.
 * - `.volatile()` is what puts the entry on the settings surface at all
 *   (`SettingsForms.describe` skips an entry with no volatile field) and what
 *   admits a write to any path. It also moves the edit to the live path: the
 *   Loader commits the new config into this entry's reference instead of
 *   remounting the row, and {@link apply} mounts the family plugin again with
 *   the committed config.
 *
 * The accepted cost: the Host cannot validate family fields at write time. The
 * family plugin's own Config validates them when the shell mounts it, and a
 * value it refuses leaves that one row degraded (the ledger and log say so)
 * instead of taking the boot down.
 */
export const Config = z.any().volatile()

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Volatile config values were committed into the running fiber without a
     * remount; dispatched to the owning fiber only. Spelled here because the
     * Loader package is not a dependency of this plugin, with the Loader's own
     * shape so the two declarations merge when a Host program carries both.
     * @param paths - changed config paths as key arrays; every value is committed before dispatch.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

/**
 * Loopback-fenced degraded-state route (installed once per shell context).
 * Payload is additive: `{ ok, degraded: [{ plugin, stage, message, reason, at }] }`
 * — the reason field is what a degraded plugin's own panel renders (#1730),
 * and a reader that predates it keeps using stage/message.
 */
function makeDegradedRoute(): WebRoute {
  return {
    kind: 'exact',
    path: '/api/dsh-web-all/degraded',
    auth: 'anonymous',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      let remote = req.socket.remoteAddress ?? ''
      if (remote.startsWith('::ffff:')) remote = remote.slice(7)
      if (remote !== '127.0.0.1' && remote !== '::1') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'forbidden: loopback-only' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, degraded: listDegraded() }))
    },
  }
}



export function _resetDegradedRouteForTest(): void {
  const routes = shellState().healthRoutes
  routes.count = 0
  try {
    routes.unregister?.()
  } catch {
  }
  routes.unregister = undefined
}

function holdHealthRoutes(ctx: Context): void {
  ctx.inject(['webServer'], (scoped) => {
    const webServer = (scoped as { webServer?: { register(route: WebRoute): () => void } }).webServer
    if (webServer === undefined) return
    const routes = shellState().healthRoutes
    if (routes.count === 0) {
      try {
        const unregisterDegraded = webServer.register(makeDegradedRoute())
        routes.unregister = () => {
          unregisterDegraded()
        }
      } catch (error) {
        console.warn('[dsh-web-all] failed to register health routes:', error)
      }
    }
    routes.count += 1
    scoped.effect(() => () => {
      routes.count -= 1
      if (routes.count <= 0) {
        routes.count = 0
        try {
          routes.unregister?.()
        } catch {
        }
        routes.unregister = undefined
      }
    }, 'dsh-web-all: health routes')
  })
}

const FIBER_STATE_PENDING = 0
const FIBER_STATE_ACTIVE = 2
const FIBER_STATE_FAILED = 3
const FIBER_STATE_DISPOSED = 4
const FIBER_ERROR_BRAND = Symbol.for('FiberError')

type FiberSettledSnapshot =
  | { readonly state: 0; readonly inject?: readonly string[] }
  | { readonly state: 2; readonly value?: unknown }
  | { readonly state: 3; readonly reason: unknown }
  | { readonly state: 4 }
  | { readonly state: 1 | 5 }

interface NestedFiber {
  readonly snapshot?: FiberSettledSnapshot
  settle?(): Promise<FiberSettledSnapshot>
  await?(): Promise<unknown>
}

interface MountedFamily {
  spec: string
  config: unknown
  dispose?: () => Promise<void>
  fiber?: NestedFiber
}

function isRowConfig(value: unknown): value is ShellConfig {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function liveRowConfig(config: ShellConfigInput): unknown {
  if (config === undefined) return undefined
  const read = (config as { get?: unknown }).get
  return typeof read === 'function' ? (read as () => unknown).call(config) : config
}

function familyConfigOf(row: ShellConfig): unknown {
  const { plugin: _spec, ...family } = row
  return Object.keys(family).length === 0 ? undefined : family
}

function sameFamilyConfig(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

function describeConfig(value: unknown): string {
  try {
    return JSON.stringify(value ?? null)
  } catch {
    return '[unrepresentable]'
  }
}

function isOverrideShape(config: unknown): boolean {
  if (config === undefined) return true
  if (!isRowConfig(config)) return false
  const keys = Object.keys(config)
  return keys.length === 0 || !('plugin' in config)
}

const RETIRED_PLUGINS = new Set(RETIRED_PLUGINS_GENERATED)

/**
 * Whether a lifecycle transition belongs to the fiber one row mounted.
 *
 * `ctx.plugin()` returns `Object.create(fiber)` — a thin wrapper whose `then`
 * forwards to the fiber's own `await()` — so the mounted handle is NOT the
 * fiber the `internal/status` event reports. The wrapper's prototype is that
 * fiber, which is what makes the two comparable.
 * @param watched - the handle `ctx.plugin()` returned for this row.
 * @param fiber - the fiber an `internal/status` transition reported.
 * @returns whether the transition is this row's own nested plugin.
 */
function isNestedFiber(watched: NestedFiber, fiber: unknown): boolean {
  return watched === fiber || Object.getPrototypeOf(watched as object) === fiber
}

/**
 * The fiber, when it can be watched for a start failure that lands LATE.
 *
 * Awaiting the fiber covers the failures that settle while the mount is still
 * in flight. It does NOT cover the shape every real family plugin has: a plugin
 * that declares injected services is created PENDING, so `ctx.plugin()` returns
 * while the plugin body has not run at all — and the promise it returns resolves
 * then. When the injected service finally appears, cordis runs the body, the
 * body throws (the task board's ledger lock: issue #1730/#1850), the fiber goes
 * FAILED — and the shell, having already watched a promise that resolved, hears
 * nothing. The row then keeps its UI entry while `/api/dsh-web-all/degraded`
 * answers an empty ledger, which is exactly the report this covers.
 *
 * So the fiber itself is watched: `fiber.await()` resolves once the fiber
 * settles and rethrows its startup error, whenever that happens. It is only
 * ever consulted on a lifecycle transition, so it adds no polling, and it
 * resolves (rather than throws) for a fiber still waiting for its services, so
 * a healthy row is never recorded as degraded.
 * @param fiber - the nested plugin fiber as `ctx.plugin()` returned it.
 * @returns the watchable face of that fiber, or undefined for a test double.
 */
function watchable(fiber: unknown): NestedFiber | undefined {
  const candidate = fiber as { await?: unknown; settle?: unknown } | undefined
  return candidate !== null && (typeof candidate?.settle === 'function' || typeof candidate?.await === 'function')
    ? candidate as NestedFiber
    : undefined
}

function isShellInactiveError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  if ((error as Record<symbol, unknown>)[FIBER_ERROR_BRAND]) return true
  const code = (error as { code?: unknown }).code
  return code === 'INACTIVE_EFFECT' || code === 'NOT_LIVE' || code === 'DISPOSED' || code === 'PENDING'
}

function waitForFiberOutcome(spec: string, fiber: NestedFiber): Promise<void> {
  if (typeof fiber.settle === 'function') {
    return fiber.settle().then((result) => {
      if (result === undefined) return
      if (result.state === FIBER_STATE_FAILED && 'reason' in result) throw result.reason
      if (result.state === FIBER_STATE_ACTIVE) clearDegraded(spec)
    })
  }
  if (typeof fiber.await === 'function') {
    return fiber.await().then(() => undefined)
  }
  return Promise.resolve()
}

function recordDeferredStartFailure(spec: string, fiber: NestedFiber): void {
  const snapshot = fiber.snapshot
  if (snapshot !== undefined && typeof snapshot.state === 'number') {
    if (snapshot.state === FIBER_STATE_FAILED && 'reason' in snapshot) {
      recordDegraded(spec, 'start', snapshot.reason)
      return
    }
    if (snapshot.state === FIBER_STATE_ACTIVE) {
      clearDegraded(spec)
      return
    }
    if (snapshot.state === FIBER_STATE_PENDING || snapshot.state === FIBER_STATE_DISPOSED || snapshot.state === 1 || snapshot.state === 5) {
      return
    }
  }
  void waitForFiberOutcome(spec, fiber).catch((error) => {
    if (isShellInactiveError(error)) return
    recordDegraded(spec, 'start', error)
  })
}

export async function apply(ctx: Context, config: ShellConfigInput): Promise<void> {
  holdHealthRoutes(ctx)
  let mounted: MountedFamily | undefined
  let tail: Promise<void> = Promise.resolve()

  const sync = async (): Promise<void> => {
    const raw = liveRowConfig(config)
    const row = isRowConfig(raw) ? raw : undefined
    if (row === undefined) {
      if (raw === undefined) return
      recordDegraded('(no plugin)', 'shape', new Error(`shell row config is not a mapping (row config: ${describeConfig(raw)}); the entry mounted empty`))
      return
    }
    const spec = row.plugin
    if (typeof spec !== 'string' || spec === '') {
      if (isOverrideShape(row)) return
      recordDegraded('(no plugin)', 'shape', new Error(`shell row config is missing the "plugin" package name (row config: ${describeConfig(row)}); the entry mounted empty`))
      return
    }
    if (RETIRED_PLUGINS.has(spec)) {
      return
    }
    const family = familyConfigOf(row)
    if (mounted !== undefined && mounted.spec === spec && sameFamilyConfig(mounted.config, family)) return
    if (mounted !== undefined) {
      const previous = mounted
      mounted = undefined
      try {
        await previous.dispose?.()
      } catch (error) {
        console.warn('[dsh-web-all] unmounting the previous family plugin failed:', error)
      }
    }
    const isFiberInactive = (): boolean => {
      const fiber = (ctx as { fiber?: { isLive?: boolean; isDisposed?: boolean; signal?: AbortSignal } }).fiber
      return fiber?.isLive === false || fiber?.isDisposed === true || fiber?.signal?.aborted === true
    }
    let mod: unknown
    try {
      mod = await import(isAbsolute(spec) ? pathToFileURL(spec).href : spec)
    } catch (error) {
      if (isFiberInactive()) return
      recordDegraded(spec, 'import', error)
      return
    }
    if (isFiberInactive()) return
    const plugin = (mod as { default?: unknown; apply?: unknown })?.default ?? mod
    if (typeof plugin !== 'function' && !(typeof plugin === 'object' && plugin !== null && typeof (plugin as { apply?: unknown }).apply === 'function')) {
      recordDegraded(spec, 'shape', new Error(`module has no usable plugin shape (expected a function or { apply })`))
      return
    }
    let mount: Context['plugin'] | undefined
    try {
      const candidate = (ctx as { use?: Context['plugin'] }).use
      if (typeof candidate === 'function') mount = candidate
    } catch {
      mount = undefined
    }
    try {
      const fiber = mount !== undefined
        ? mount.call(ctx, plugin as Parameters<Context['plugin']>[0], family)
        : ctx.plugin(plugin as Parameters<Context['plugin']>[0], family)
      const watched = watchable(fiber)
      mounted = { spec, config: family, dispose: fiber.dispose, fiber: watched }
      const pending = watched !== undefined ? waitForFiberOutcome(spec, watched) : Promise.resolve(fiber)
      void pending.then(
        () => {},
        error => {
          if (isFiberInactive() || isShellInactiveError(error)) return
          recordDegraded(spec, 'start', error)
        },
      )
    } catch (error) {
      if (isFiberInactive() || isShellInactiveError(error)) return
      recordDegraded(spec, 'start', error)
    }
  }

  const schedule = (): Promise<void> => {
    tail = tail.then(() => sync().catch((error: unknown) => {
      console.error('[dsh-web-all] applying the shell row config failed:', error)
    }))
    return tail
  }

  ctx.on('loader/volatile-update', () => { void schedule() })
  ctx.on('internal/status', (fiber: unknown) => {
    const current = mounted
    if (current?.fiber === undefined || !isNestedFiber(current.fiber, fiber)) return
    recordDeferredStartFailure(current.spec, current.fiber)
  })
  await schedule()
}