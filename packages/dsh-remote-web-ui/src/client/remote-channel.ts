/**
 * The remote desktop channel — browser half. On a non-loopback origin (LAN
 * address or public tunnel) fenced host routes refuse the request, and
 * pairing is the real access control — so same-origin traffic the desktop
 * issues is rewritten onto this plugin's gated `/remote` prefix (host half
 * in src/remote-api.ts). The host then re-issues the call to 127.0.0.1 so
 * plugin loopback fences pass.
 *
 * The rewrite is deliberately narrow:
 * - loopback origins are untouched (the desktop at 127.0.0.1 keeps original paths);
 * - the pairing routes (`/api/pair/*`) stay where they are — accept must
 *   work BEFORE a device is paired;
 * - the update endpoints (`/api/update/*`) stay loopback-only;
 * - the family settings bridge (`/api/dsh-web-ui-settings/*`) stays
 *   loopback-only (same plane as SDK settings.*);
 * - `/api/*` (SDK methods and `/api/<plugin>/...` plugin namespaces),
 *   `/sidebar/*`, `/git/*`, `/pet/*`, and `/plugins/<name>/*` ride the channel;
 * - fetch, EventSource, WebSocket, and resource `src` are patched;
 *   everything else calls the original unchanged.
 *
 * Pure helpers are exported for unit tests; `installRemoteChannel` patches
 * the given window and returns their restore.
 */

import {
  isLoopbackHostname as isLoopbackName,
  isLocalPage,
  REMOTE_API_PREFIX,
  REMOTE_CHANNEL_RULES,
  REMOTE_PREFIX,
} from '../remote-channel-rules.ts'

export { REMOTE_API_PREFIX, REMOTE_PREFIX }
export type { RemoteChannelBootSeat } from '../remote-channel-rules.ts'
export { REMOTE_CHANNEL_BOOT_GLOBAL } from '../remote-channel-rules.ts'

const RULES = REMOTE_CHANNEL_RULES

/** Minimal settings snapshot used by the remote channel decision. */
export interface RemoteChannelSettingsSnapshot {
  status: 'ready' | 'loading' | 'unavailable' | string
  value?: { enabled?: boolean; requirePairingForLan?: boolean }
}

/**
 * Facts about the live page that decide whether it is local. Defaults come
 * from `window` so ordinary call sites stay argument-free; tests pass them
 * explicitly.
 */
export interface PageOriginFacts {
  hostname: string
  protocol?: string
  transportOwnsHost?: boolean
}

/**
 * Read the page-origin facts from a window-like object: the hostname and
 * protocol of the page itself plus the official transport's host-owner flag
 * (`__DSH_TRANSPORT__.ownsHost`, set by the desktop shell before any boot
 * entry, and by this plugin's own paired landing).
 * @param win - the window to read (defaults to the real one).
 * @returns the facts `isLocalPage`/`remoteChannelRequired` decide from.
 */
export function pageOriginFacts(win: Pick<Window, 'location'> & Partial<Pick<Window, 'navigator'>> = window): PageOriginFacts {
  const transport = (win as unknown as { __DSH_TRANSPORT__?: { ownsHost?: unknown } }).__DSH_TRANSPORT__
  return {
    hostname: win.location.hostname,
    protocol: win.location.protocol,
    ...(transport?.ownsHost === true ? { transportOwnsHost: true } : {}),
  }
}

/** Decide whether a remote desktop channel is required from local or host policy. */
export function remoteChannelRequired(
  origin: PageOriginFacts,
  snapshot: RemoteChannelSettingsSnapshot,
  hostPairingPolicy: boolean | undefined,
): boolean {
  if (isLocalPage(origin.hostname, origin.protocol, origin.transportOwnsHost)) return false
  if (snapshot.status === 'ready') {
    return (snapshot.value?.enabled ?? true) && (snapshot.value?.requirePairingForLan ?? true)
  }
  // Install provisionally while the host probe is pending so early SDK calls
  // cannot escape onto the plain remote origin. A confirmed false retires it.
  return hostPairingPolicy !== false
}

/**
 * Browser-safe loopback classification for the page origin. The definition
 * lives once in the rules module, which the inlined boot script mirrors
 * verbatim, so the browser half and the parse-time patch can never disagree
 * (an IPv6-loopback origin judged remote would rewrite every call onto a
 * channel it can never pair on).
 */
export const isLoopbackHostname = isLoopbackName

/**
 * Whether one same-origin path must ride the gated channel (fetch, EventSource,
 * resource src).
 * @param pathname - the request URL pathname.
 */
export function shouldRewriteFetchPath(pathname: string): boolean {
  if (pathname.startsWith(RULES.pairPrefix)) return false
  if (pathname.startsWith(RULES.updatePrefix)) return false
  if (pathname === RULES.settingsBridgePrefix || pathname.startsWith(`${RULES.settingsBridgePrefix}/`)) return false
  if (pathname.startsWith(RULES.apiPrefix)) return true
  if (pathname.startsWith(RULES.sidebarPrefix) || pathname === '/sidebar') return true
  if (pathname.startsWith(RULES.gitPrefix) || pathname === '/git') return true
  if (pathname.startsWith(RULES.petPrefix) || pathname === '/pet') return true
  // The anonymous combo loader uses `/plugins/??...` with no name in the pathname.
  if (pathname !== RULES.pluginsPrefix && pathname.startsWith(RULES.pluginsPrefix)) return true
  return false
}

/**
 * Whether one WebSocket path must ride the gated channel.
 * @param pathname - the WebSocket URL pathname.
 */
export function shouldRewriteWsPath(pathname: string): boolean {
  return RULES.wsPaths.includes(pathname)
}

/** The gated twin of one fenced path (`/remote` + original pathname). */
export function rewritePath(pathname: string): string {
  return `${REMOTE_PREFIX}${pathname}`
}

/**
 * Rewrite one raw URL string when it is same-origin and fenced. Relative
 * inputs stay relative so resource loaders do not unexpectedly absolutize.
 */
export function rewriteRawUrl(raw: string, baseHref: string, origin: string): string {
  let url: URL
  try {
    url = new URL(raw, baseHref)
  } catch {
    return raw
  }
  if (url.origin !== origin) return raw
  if (!shouldRewriteFetchPath(url.pathname)) return raw
  url.pathname = rewritePath(url.pathname)
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    return `${url.pathname}${url.search}${url.hash}`
  }
  return url.href
}

/** A constructor that exposes a configurable `src` on its prototype. */
interface SrcConstructor {
  prototype: object
}

/** The subset of window the channel needs (injectable for tests). */
export interface ChannelWindow {
  fetch: typeof globalThis.fetch
  WebSocket: typeof WebSocket
  EventSource?: typeof EventSource
  HTMLImageElement?: SrcConstructor
  HTMLScriptElement?: SrcConstructor
  HTMLIFrameElement?: SrcConstructor
  HTMLMediaElement?: SrcConstructor
  HTMLSourceElement?: SrcConstructor
  location: { origin: string; href: string }
  sessionStorage?: { getItem(key: string): string | null }
}

/** Options for {@link installRemoteChannel}. */
export interface RemoteChannelOptions {
  /** Called when a gated call came back unpaired (code `unpaired`). */
  onUnpaired?: () => void
  /** Called when a gated call succeeded (an unpaired banner can retire). */
  onPaired?: () => void
}

/** Read an unpaired code from either the SDK envelope or a plugin JSON body. */
function unpairedCodeOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { result?: unknown; error?: unknown }
  const nested = record.result
  if (typeof nested === 'object' && nested !== null) {
    const error = (nested as { error?: unknown }).error
    if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
      return (error as { code: string }).code
    }
  }
  const error = record.error
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return undefined
}

/**
 * Whether a gated 403 is the unpaired-device fence (not a loopback-only
 * method denial, which uses the same status with code `forbidden`).
 */
export async function isUnpairedDenied(response: Response): Promise<boolean> {
  if (response.status !== 403) return false
  try {
    return unpairedCodeOf(await response.json()) === 'unpaired'
  } catch {
    return false
  }
}

/**
 * Wrap a prototype `src` setter so fenced same-origin URLs ride `/remote`.
 * No-ops when the constructor is missing or `src` is not configurable.
 */
function patchSrcAccessor(ctor: SrcConstructor | undefined, rewrite: (value: string) => string): () => void {
  if (ctor === undefined) return () => {}
  const descriptor = Object.getOwnPropertyDescriptor(ctor.prototype, 'src')
  if (descriptor === undefined || descriptor.configurable === false) return () => {}
  if (descriptor.set === undefined) return () => {}
  const originalSet = descriptor.set
  const originalGet = descriptor.get
  Object.defineProperty(ctor.prototype, 'src', {
    configurable: true,
    enumerable: descriptor.enumerable ?? true,
    get: originalGet,
    set(this: unknown, value: unknown) {
      originalSet.call(this, rewrite(String(value)))
    },
  })
  return () => {
    Object.defineProperty(ctor.prototype, 'src', descriptor)
  }
}

/**
 * Patch `fetch`, `EventSource`, `WebSocket`, and resource `src` accessors on
 * one window to route fenced traffic through the gated channel.
 * @param window - the browser window (or a test double).
 * @param options - the unpaired callback.
 * @returns a function restoring the originals.
 */
export function installRemoteChannel(window: ChannelWindow, options: RemoteChannelOptions = {}): () => void {
  const originalFetch = window.fetch
  const OriginalWebSocket = window.WebSocket
  const OriginalEventSource = window.EventSource
  // Publish the official upload hook before the file-upload service reads it
  // (issue #1580); removed again by the restore below.
  const restoreUploadHook = installFileUploadHook(window as unknown as UploadHookWindow)

  const sameOrigin = (url: URL): boolean => url.origin === window.location.origin
  const rewrite = (raw: string): string => rewriteRawUrl(raw, window.location.href, window.location.origin)

  // The cookieless device credential (set by the /pair-app capture script):
  // attaches as a header on gated fetches and as the device query on WS and
  // EventSource handshakes, mirroring the boot patch exactly.
  const device = (() => {
    try {
      return window.sessionStorage?.getItem(RULES.deviceKey) ?? null
    } catch {
      return null
    }
  })()
  const attach = (init?: RequestInit): RequestInit | undefined => {
    if (device === null) return init
    const headers = init?.headers
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      // Copy instead of mutating: the instance belongs to the caller, which may
      // reuse it for a request this channel does not rewrite (the device
      // credential must not ride along there).
      try {
        const copy = new Headers(headers)
        copy.set(RULES.deviceHeader, device)
        return { ...init, headers: copy }
      } catch {
        return init
      }
    }
    if (typeof headers === 'object' && headers !== null) {
      return { ...init, headers: { ...(headers as Record<string, string>), [RULES.deviceHeader]: device } } as RequestInit
    }
    return init
  }
  const withDeviceQuery = (url: URL): URL => {
    if (device !== null) url.searchParams.set(RULES.deviceQuery, device)
    return url
  }

  const patchedFetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input.toString() : input.url,
      window.location.href,
    )
    if (sameOrigin(url) && shouldRewriteFetchPath(url.pathname)) {
      const rewritten = new URL(url)
      rewritten.pathname = rewritePath(url.pathname)
      const next: RequestInfo | URL = typeof input === 'string' || input instanceof URL
        ? rewritten.toString()
        : new Request(rewritten, input)
      return Promise.resolve(originalFetch.call(window, next, attach(init))).then(async (response) => {
        // The clone tees the response body; only the 403 branch inspects it, so
        // every other status skips the copy (a large upload or session dump
        // would otherwise be duplicated per gated request).
        if (response.status === 403 && await isUnpairedDenied(response.clone())) options.onUnpaired?.()
        else options.onPaired?.()
        return response
      })
    }
    return originalFetch.call(window, input, init)
  }

  class PatchedWebSocket extends OriginalWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const parsed = new URL(url.toString(), window.location.href)
      const wsOrigin = parsed.protocol === 'wss:' ? `https://${parsed.host}` : parsed.protocol === 'ws:' ? `http://${parsed.host}` : ''
      if (wsOrigin !== '' && wsOrigin === window.location.origin && shouldRewriteWsPath(parsed.pathname)) {
        const rewritten = new URL(parsed)
        rewritten.pathname = rewritePath(parsed.pathname)
        super(withDeviceQuery(rewritten), protocols)
        return
      }
      super(url, protocols)
    }
  }

  const restoreSrc = [
    patchSrcAccessor(window.HTMLImageElement, rewrite),
    patchSrcAccessor(window.HTMLScriptElement, rewrite),
    patchSrcAccessor(window.HTMLIFrameElement, rewrite),
    patchSrcAccessor(window.HTMLMediaElement, rewrite),
    patchSrcAccessor(window.HTMLSourceElement, rewrite),
  ]

  window.fetch = patchedFetch
  window.WebSocket = PatchedWebSocket as typeof WebSocket
  if (OriginalEventSource !== undefined) {
    class PatchedEventSource extends OriginalEventSource {
      constructor(url: string | URL, eventSourceInitDict?: EventSourceInit) {
        const parsed = new URL(url.toString(), window.location.href)
        if (sameOrigin(parsed) && shouldRewriteFetchPath(parsed.pathname)) {
          const rewritten = new URL(parsed)
          rewritten.pathname = rewritePath(parsed.pathname)
          super(withDeviceQuery(rewritten), eventSourceInitDict)
          return
        }
        super(url, eventSourceInitDict)
      }
    }
    window.EventSource = PatchedEventSource
  }

  return () => {
    window.fetch = originalFetch
    window.WebSocket = OriginalWebSocket
    if (OriginalEventSource !== undefined) window.EventSource = OriginalEventSource
    for (const restore of restoreSrc) restore()
    restoreUploadHook()
  }
}

/** Page global the official pre-Cordis upload hook is published under. */
export const FILE_UPLOAD_HOOK_GLOBAL = '__DSH_FILE_UPLOAD__'

/** The subset of window the upload hook needs (injectable for tests). */
export interface UploadHookWindow {
  fetch: typeof globalThis.fetch
  location: { href: string; origin: string }
  /** Pre-existing hook owner; left untouched when present. */
  __DSH_FILE_UPLOAD__?: {
    fetch: (input: string | URL, init?: RequestInit) => Promise<Response>
  }
}

/**
 * Publish the official pre-Cordis upload hook so background uploads keep
 * riding the patched main-thread fetch (issue #1580).
 *
 * `@deepseek-ai/dsh-client-file-upload` reads `globalThis.__DSH_FILE_UPLOAD__`
 * once when its runtime is constructed; without it the carrier is a Web
 * Worker, whose own globals no main-thread patch reaches. That worker's XHR
 * goes straight to `<origin>/api/session/uploadFileBinary` with neither the
 * `/remote` rewrite nor the cookieless device credential, so the harness
 * browser-auth fence answers 401 and every upload from a paired browser
 * fails. Rewriting the worker URL cannot fix it: a worker context carries
 * neither the pairing cookie nor the device header.
 *
 * The hook hands the runtime the same transport the rest of the page uses -
 * the boot script publishes an identical one (remote-channel-boot.ts), and
 * this is the fallback for pages served without it.
 *
 * @param window - the browser window (or a test double), BEFORE the channel patch.
 * @returns a function retiring the hook (a pre-existing one is left alone).
 */
export function installFileUploadHook(window: UploadHookWindow): () => void {
  if (window.__DSH_FILE_UPLOAD__ !== undefined) return () => {}
  const originalFetch = window.fetch
  const hook = {
    fetch: (input: string | URL, init?: RequestInit): Promise<Response> => {
      const raw = typeof input === 'string' ? input : input.href
      let url: URL
      try {
        url = new URL(raw, window.location.href)
      } catch {
        return originalFetch.call(window, input, init)
      }
      // Delegate the whole decision to the patched fetch: rewriting the path
      // here first would make it skip its own rewrite branch and drop the
      // device credential the fence requires.
      if (url.origin === window.location.origin && url.pathname === RULES.uploadPath) {
        return window.fetch(raw, init)
      }
      return originalFetch.call(window, input, init)
    },
  }
  window.__DSH_FILE_UPLOAD__ = hook
  return () => {
    if (window.__DSH_FILE_UPLOAD__ === hook) delete window.__DSH_FILE_UPLOAD__
  }
}

/**
 * The remote-channel lifecycle transition between two steady states:
 * running (active + installed) and retired (inactive + not installed).
 * The client apply drives the channel with this decision and retires the
 * unpaired fence notice together with the channel itself — a notice raised
 * while the channel was briefly active must not outlive it (issue #808).
 */
export type ChannelTransition = 'install' | 'retire' | 'none'

/**
 * Decide what the channel lifecycle must do next.
 * @param active - whether the gated remote channel should be running now.
 * @param installed - whether it currently is (disposer !== undefined).
 * @returns the transition to apply.
 */
export function channelTransition(active: boolean, installed: boolean): ChannelTransition {
  if (active && !installed) return 'install'
  if (!active && installed) return 'retire'
  return 'none'
}
