// @vitest-environment jsdom

/**
 * Boot-patch tests (issue #987): the parse-time inline script must decide
 * rewrites exactly like the browser patch (client/remote-channel.ts), seat
 * the adoption hooks, and restore cleanly. Runs the generated script against
 * a fake window — no browser needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renderIndexInjections } from '@deepseek-ai/dsh-host-webserver'

import { BOOT_WATCHDOG_KEY, buildRemoteChannelBootScript, REMOTE_CHANNEL_BOOT_SCRIPT } from '../src/remote-channel-boot.ts'
import { REMOTE_CHANNEL_BOOT_GLOBAL, REMOTE_HOST_GRANT_GLOBAL, isLocalPage, type RemoteChannelBootSeat } from '../src/remote-channel-rules.ts'
import { installRemoteChannel, shouldRewriteFetchPath, shouldRewriteWsPath } from '../src/client/remote-channel.ts'

const PATH_MATRIX = [
  '/api/session.list',
  '/api/remote.mux',
  '/api/pair/accept',
  '/api/update/status',
  '/api/dsh-web-ui-settings/mutate',
  '/sidebar/api/fs.tree',
  '/sidebar',
  '/git/api/status',
  '/git',
  '/pet/whale/sprite.webp',
  '/pet',
  '/plugins/example/status',
  '/plugins/??example/client.js',
  '/plugins-other/example/status',
  '/remote/plugins/example/status',
  '/assets/index.js',
]

const WS_MATRIX = [
  '/api/remote.mux',
  '/sidebar/ws/terminal',
  '/sidebar/ws/agent-terminals',
  '/sidebar/ws/agent-opens',
  '/api/dsh-ssh/terminal',
  '/api/events.mux',
  '/api/session.list',
]

interface FakeWindow {
  fetch: (input: unknown, init?: unknown) => Promise<Response>
  WebSocket: unknown
  EventSource?: unknown
  location: { origin: string; href: string; hostname: string; protocol: string }
  sessionStorage: { getItem(key: string): string | null }
  [REMOTE_CHANNEL_BOOT_GLOBAL]?: RemoteChannelBootSeat
  calls: string[]
  initSeen: Array<Record<string, any> | undefined>
  wsUrls: string[]
  response: () => Response
}

function makeWindow(hostname = '192.168.1.20', port = '3080', protocol = 'http:'): FakeWindow {
  const origin = `${protocol}//${hostname}:${port}`
  const win: FakeWindow = {
    location: { origin, href: `${origin}/`, hostname, protocol },
    calls: [],
    initSeen: [],
    wsUrls: [],
    sessionStorage: { getItem: () => null },
    response: () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    fetch(input: unknown, init?: unknown) {
      const raw = typeof input === 'string' || input instanceof URL ? input.toString() : (input as Request).url
      win.calls.push(new URL(raw, win.location.href).href)
      win.initSeen.push((init ?? undefined) as Record<string, any> | undefined)
      return Promise.resolve(win.response())
    },
    WebSocket: class {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSING = 2
      static CLOSED = 3
      constructor(url: unknown) {
        win.wsUrls.push(new URL(String(url), win.location.href).href)
      }
    },
  }
  return win
}

/** Evaluate the generated script against the fake window. */
function boot(win: FakeWindow, script = buildRemoteChannelBootScript()): void {
  new Function('window', script)(win)
}

describe('remote channel boot patch (issue #987)', () => {
  it('contains no script-closing sequence and embeds the live rules', () => {
    const script = buildRemoteChannelBootScript()
    expect(script).not.toContain('</script')
    expect(script).toContain('/api/pair/')
    // The gateway stream mux must be embedded: the workspace/session streams
    // ride that one socket.
    expect(script).toContain('/api/remote.mux')
  })

  it('renders into the head ahead of the module scripts (parse-time install)', () => {
    const html = '<html><head><script type="module" src="/assets/index.js"></script></head><body></body></html>'
    const rendered = renderIndexInjections(html, [{ kind: 'script', placement: 'head', text: REMOTE_CHANNEL_BOOT_SCRIPT }])
    const bootAt = rendered.indexOf('__DSH_REMOTE_CHANNEL_BOOT__')
    const moduleAt = rendered.indexOf('type="module"')
    expect(bootAt).toBeGreaterThan(-1)
    expect(bootAt).toBeLessThan(moduleAt)
  })

  it('attaches the cookieless device credential to gated fetches and ws handshakes', async () => {
    const win = makeWindow()
    win.sessionStorage = { getItem: () => 'dev-42' }
    boot(win)
    await win.fetch('/api/session.list', { headers: { accept: 'application/json' } })
    expect(win.calls[0]).toContain('/remote/api/session.list')
    const headers = win.initSeen[0]?.headers ?? {}
    expect(headers['x-dsh-remote-device']).toBe('dev-42')
    expect(headers.accept).toBe('application/json')
    new (win.WebSocket as unknown as new (url: string) => void)('ws://192.168.1.20:3080/api/remote.mux')
    expect(win.wsUrls[0]).toContain('/remote/api/remote.mux?device=dev-42')
  })

  it('does nothing on loopback origins', () => {
    for (const hostname of ['localhost', '127.0.0.1', '127.1.2.3']) {
      const win = makeWindow(hostname)
      const originalFetch = win.fetch
      boot(win)
      expect(win.fetch).toBe(originalFetch)
      expect(win[REMOTE_CHANNEL_BOOT_GLOBAL]).toBeUndefined()
    }
  })

  // #1682: the desktop shell serves the GUI from dsh-app://app/, so the
  // parse-time patch must self-skip there exactly like it does on loopback;
  // otherwise every early official call is rewritten onto a gated prefix the
  // desktop can never satisfy.
  it('operator: the desktop shell delivery origin keeps its plain paths', () => {
    // Given the page the DSH Desktop shell loads (hostname app, scheme dsh-app).
    const win = makeWindow('app', '0', 'dsh-app:')
    const originalFetch = win.fetch
    // When the parse-time boot patch runs.
    boot(win)
    // Then it leaves the page untouched and installs no seat.
    expect(win.fetch).toBe(originalFetch)
    expect(win[REMOTE_CHANNEL_BOOT_GLOBAL]).toBeUndefined()
  })

  it('operator: a scheme-local page the transport declared host-owned keeps its plain paths', () => {
    // Given a scheme-local authority (the desktop shell's `app`) whose
    // transport hook already declares the machine the owner.
    const win = makeWindow('app', '0', 'app:') as FakeWindow & { __DSH_TRANSPORT__?: { ownsHost?: boolean } }
    win.__DSH_TRANSPORT__ = { ownsHost: true }
    const originalFetch = win.fetch
    // When the parse-time boot patch runs.
    boot(win)
    // Then the page keeps its plain paths.
    expect(win.fetch).toBe(originalFetch)
    expect(win[REMOTE_CHANNEL_BOOT_GLOBAL]).toBeUndefined()
  })

  // The plugin's own device-gated landing grants the same hook to a paired
  // LAN/tunnel page; that page must keep riding the gated channel.
  it('operator: a network page never leaves the gate, host-owned hook or not', async () => {
    // Given a LAN origin carrying the transport hook.
    const win = makeWindow('192.168.1.20') as FakeWindow & { __DSH_TRANSPORT__?: { ownsHost?: boolean } }
    win.__DSH_TRANSPORT__ = { ownsHost: true }
    // When the parse-time boot patch runs and a fenced call is issued.
    boot(win)
    await win.fetch('/api/session.list')
    // Then the call still rides the gated channel.
    expect(win.calls[0]).toBe('http://192.168.1.20:3080/remote/api/session.list')
  })

  // The inline script and the client predicate must decide from one table
  // (WEB_PAGE_PROTOCOLS): a scheme one side moves without the other following
  // would strand a shell behind a pairing page again (#1682).
  describe('page locality agrees with the client predicate', () => {
    const MATRIX: Array<{ label: string; hostname: string; protocol: string; ownsHost?: boolean }> = [
      { label: 'a loopback page', hostname: '127.0.0.1', protocol: 'http:' },
      { label: 'localhost', hostname: 'localhost', protocol: 'http:' },
      { label: 'the desktop shell delivery scheme', hostname: 'app', protocol: 'dsh-app:' },
      { label: 'an unknown application scheme', hostname: 'app', protocol: 'future-shell:' },
      { label: 'a file page', hostname: '', protocol: 'file:' },
      { label: 'a page with no readable scheme', hostname: 'box.trycloudflare.com', protocol: '' },
      { label: 'a scheme-local authority carrying the host hook', hostname: 'app', protocol: 'http:', ownsHost: true },
      { label: 'a LAN origin', hostname: '192.168.1.20', protocol: 'http:' },
      { label: 'a tunnel origin', hostname: 'box.trycloudflare.com', protocol: 'https:' },
      { label: 'a blob document a network page minted', hostname: 'box.trycloudflare.com', protocol: 'blob:' },
      { label: 'a granted LAN page', hostname: '192.168.1.20', protocol: 'http:', ownsHost: true },
    ]
    for (const row of MATRIX) {
      it(`operator: ${row.label} is gated exactly when the predicate says so`, () => {
        // Given a page with these origin facts.
        const win = makeWindow(row.hostname, '3080', row.protocol) as FakeWindow & { __DSH_TRANSPORT__?: { ownsHost?: boolean } }
        if (row.ownsHost === true) win.__DSH_TRANSPORT__ = { ownsHost: true }
        const expectedLocal = isLocalPage(row.hostname, row.protocol, row.ownsHost === true)
        // When the parse-time boot patch runs.
        boot(win)
        // Then a local page installs no seat and a remote page installs one.
        expect(win[REMOTE_CHANNEL_BOOT_GLOBAL] === undefined).toBe(expectedLocal)
      })
    }
  })

  it('rewrites fetch paths exactly like the browser patch', async () => {
    const win = makeWindow()
    boot(win)
    for (const path of PATH_MATRIX) {
      await win.fetch(path, { method: 'POST' })
    }
    win.calls.forEach((called, i) => {
      const path = PATH_MATRIX[i]
      const expected = shouldRewriteFetchPath(new URL(path, win.location.href).pathname)
        ? `http://192.168.1.20:3080/remote${path}`
        : `http://192.168.1.20:3080${path}`
      expect(called, path).toBe(expected)
    })
  })

  it.each(['boot', 'client'])('user on a paired browser loads plugin data, streams and media through the %s channel', async (phase) => {
    // Given the DOM accessors used by plugin media players.
    const streams: string[] = []
    function FakeEventSource(url: string | URL): void {
      streams.push(String(url))
    }
    const win = Object.assign(makeWindow(), {
      WebSocket, HTMLImageElement, HTMLMediaElement, HTMLSourceElement,
      EventSource: FakeEventSource as unknown as typeof EventSource,
    })
    const path = '/plugins/example/media?clip=2#t=3'
    const elements = [new Image(), new Audio(), document.createElement('video'), document.createElement('source')]
    const { origin } = win.location
    if (phase === 'boot') boot(win)
    const restore = phase === 'boot' ? win[REMOTE_CHANNEL_BOOT_GLOBAL]!.restore : installRemoteChannel(win)
    try {
      // When a plugin requests data, a stream and media on a paired origin.
      await win.fetch('/plugins/example/status')
      await win.fetch('/plugins/example/pool', { method: 'POST' })
      await win.fetch('https://other.example/plugins/example/status')
      new win.EventSource('/plugins/example/events')
      for (const element of elements) element.src = path
      // Then only same-origin plugin traffic uses the gate.
      expect(win.calls).toEqual([
        `${origin}/remote/plugins/example/status`, `${origin}/remote/plugins/example/pool`,
        'https://other.example/plugins/example/status',
      ])
      expect(streams).toEqual([`${origin}/remote/plugins/example/events`])
      for (const element of elements) {
        expect(element.getAttribute('src')).toBe(`/remote${path}`)
        element.src = `https://other.example${path}`
        expect(element.getAttribute('src')).toBe(`https://other.example${path}`)
      }
    } finally {
      restore()
    }
    for (const element of elements) {
      element.src = path
      expect(element.getAttribute('src')).toBe(path)
    }
  })

  it('rewrites WebSocket paths exactly like the browser patch', () => {
    const win = makeWindow()
    boot(win)
    for (const path of WS_MATRIX) {
      // eslint-disable-next-line no-new
      new (win.WebSocket as new (url: string) => unknown)(`ws://192.168.1.20:3080${path}`)
    }
    win.wsUrls.forEach((called, i) => {
      const path = WS_MATRIX[i]
      const expected = shouldRewriteWsPath(path)
        ? `ws://192.168.1.20:3080/remote${path}`
        : `ws://192.168.1.20:3080${path}`
      expect(called, path).toBe(expected)
    })
  })

  it('records an unpaired signal before adoption and replays it via the seat', async () => {
    const win = makeWindow()
    win.response = () => new Response(JSON.stringify({
      type: 'server-response',
      result: { ok: false, error: { code: 'unpaired', message: 'not paired' } },
    }), { status: 403, headers: { 'content-type': 'application/json' } })
    boot(win)
    const seat = win[REMOTE_CHANNEL_BOOT_GLOBAL]
    expect(seat).toBeDefined()
    await win.fetch('/api/session.list', { method: 'POST' })
    // No hooks yet: the signal parks on the seat instead of being lost.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(seat!.pendingUnpaired).toBe(true)
    let unpaired = 0
    seat!.onUnpaired = () => { unpaired += 1 }
    // Adoption replays: the client apply flushes the pending flag.
    if (seat!.pendingUnpaired) {
      seat!.pendingUnpaired = false
      seat!.onUnpaired()
    }
    expect(unpaired).toBe(1)
  })

  it('reports paired responses through the adopted hook', async () => {
    const win = makeWindow()
    boot(win)
    const seat = win[REMOTE_CHANNEL_BOOT_GLOBAL]!
    let paired = 0
    seat.onPaired = () => { paired += 1 }
    await win.fetch('/api/session.list', { method: 'POST' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(paired).toBe(1)
  })

  it('restore() unpatches everything and removes the global', async () => {
    const win = makeWindow()
    const originalFetch = win.fetch
    const OriginalWebSocket = win.WebSocket
    boot(win)
    expect(win.fetch).not.toBe(originalFetch)
    const seat = win[REMOTE_CHANNEL_BOOT_GLOBAL]!
    seat.restore()
    expect(win.fetch).toBe(originalFetch)
    expect(win.WebSocket).toBe(OriginalWebSocket)
    expect(win[REMOTE_CHANNEL_BOOT_GLOBAL]).toBeUndefined()
    await win.fetch('/api/session.list', { method: 'POST' })
    expect(win.calls).toEqual(['http://192.168.1.20:3080/api/session.list'])
  })

  it('publishes the pre-Cordis upload hook onto the patched fetch (issue #1580)', async () => {
    const win = makeWindow()
    win.sessionStorage = { getItem: () => 'dev-42' }
    boot(win)
    const hook = (win as Record<string, unknown>).__DSH_FILE_UPLOAD__ as
      | { fetch: (input: URL, init: RequestInit) => Promise<Response> }
      | undefined
    expect(hook).toBeDefined()
    // The runtime hands the hook an absolute same-origin URL (it resolves the
    // route against location.origin), exactly as customTransport does.
    const body = new Blob(['bytes'])
    // Exactly what the runtime's customTransport passes: absolute URL, the
    // octet-stream content type, and the raw body.
    await hook!.fetch(new URL('http://192.168.1.20:3080/api/session/uploadFileBinary?sessionId=s1'), {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
    })
    expect(win.calls[0]).toBe('http://192.168.1.20:3080/remote/api/session/uploadFileBinary?sessionId=s1')
    const init = win.initSeen[0] as RequestInit & { headers?: Record<string, string> }
    expect(init.method).toBe('POST')
    expect(init.body).toBe(body)
    expect(init.headers?.['content-type']).toBe('application/octet-stream')
    expect(init.headers?.['x-dsh-remote-device']).toBe('dev-42')
  })

  it('never republishes a pre-existing upload hook owned by the page', () => {
    const win = makeWindow() as FakeWindow & Record<string, unknown>
    const existing = { fetch: () => Promise.resolve(new Response('{}')) }
    win.__DSH_FILE_UPLOAD__ = existing
    boot(win)
    expect(win.__DSH_FILE_UPLOAD__).toBe(existing)
  })

  it('does not publish the upload hook on loopback origins', () => {
    const win = makeWindow('127.0.0.1') as FakeWindow & Record<string, unknown>
    boot(win)
    expect(win.__DSH_FILE_UPLOAD__).toBeUndefined()
  })

  it('flips the official UI into host mode only for a server-granted shell', () => {
    // The device-gated app landing (/pair-app) publishes the grant marker in
    // its capture script, which runs ahead of this parse-time patch.
    const granted = makeWindow('192.168.1.20') as Record<string, unknown>
    granted[REMOTE_HOST_GRANT_GLOBAL] = true
    boot(granted as never)
    const transport = granted.__DSH_TRANSPORT__ as { ownsHost?: boolean } | undefined
    expect(transport?.ownsHost).toBe(true)
    // Without the grant the shell is not the machine owner: host mode is
    // server-granted, never asserted from the origin, so an unpaired browser
    // reaching a fence-open deployment keeps the memory-scope presentation.
    const unpaired = makeWindow('192.168.1.20') as Record<string, unknown>
    boot(unpaired as never)
    expect(unpaired.__DSH_TRANSPORT__).toBeUndefined()
  })

  it('does not flip host mode on loopback origins', () => {
    const win = makeWindow('127.0.0.1') as Record<string, unknown>
    boot(win as never)
    expect(win.__DSH_TRANSPORT__).toBeUndefined()
    // And nothing else was patched either.
    expect(win[REMOTE_CHANNEL_BOOT_GLOBAL]).toBeUndefined()
  })
})

/**
 * The boot watchdog: a remote boot whose critical requests die (tunnel-edge
 * 429, dropped stream, boot-order race) leaves a permanently blank shell.
 * The watchdog rides the parse-time script, polls for the app conversation
 * surface, and reloads once when it never appears.
 */
interface WatchWindow {
  location: { hostname: string; href: string; origin: string; reload: () => void }
  document: { readyState: DocumentReadyState; querySelector: (selector: string) => unknown }
  sessionStorage: {
    store: Map<string, string>
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
  }
  setTimeout: typeof setTimeout
  /** Minimal surfaces the channel patch wraps before the watchdog runs. */
  fetch: () => Promise<unknown>
  WebSocket: new () => unknown
  reloads: number
}

function makeWatchWindow(appMounted: () => boolean, hostname = 'claire-grain-desire-relief.trycloudflare.com'): WatchWindow {
  const win: WatchWindow = {
    fetch: () => Promise.resolve({}),
    WebSocket: class extends EventTarget {},
    location: {
      hostname,
      href: `https://${hostname}/`,
      origin: `https://${hostname}`,
      reload: () => { win.reloads += 1 },
    },
    document: { readyState: 'complete', querySelector: (selector) => (appMounted() ? { marker: selector } : null) },
    sessionStorage: {
      store: new Map<string, string>(),
      getItem(key) { return win.sessionStorage.store.get(key) ?? null },
      setItem(key, value) { win.sessionStorage.store.set(key, value) },
      removeItem(key) { win.sessionStorage.store.delete(key) },
    },
    setTimeout,
    reloads: 0,
  }
  return win
}

function bootWatch(win: WatchWindow): void {
  // The served script already carries the watchdog (spliced into the IIFE).
  new Function('window', REMOTE_CHANNEL_BOOT_SCRIPT)(win)
}

/** Drive scheduled ticks until the watchdog reloads (or the queue drains). */
function driveTicks(win: WatchWindow, max = 40): void {
  for (let i = 0; i < max && win.reloads === 0 && vi.getTimerCount() > 0; i++) {
    vi.advanceTimersByTime(1_000)
  }
}

describe('boot watchdog', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

  it.each(['loading', 'interactive'] as const)('user on a slow %s page gets the full recovery wait after resources finish', (readyState) => {
    // Given: a remote shell whose first-screen resources are still downloading.
    const win = makeWatchWindow(() => false)
    win.document.readyState = readyState
    bootWatch(win)

    // When: downloading takes longer than the recovery budget.
    driveTicks(win, 30)

    // Then: the download is not interrupted and the reload latch is untouched.
    expect(win.reloads).toBe(0)
    expect(win.sessionStorage.store.has(BOOT_WATCHDOG_KEY)).toBe(false)

    // When: resources finish but the app remains blank for less than 15 seconds.
    win.document.readyState = 'complete'
    driveTicks(win, 15)

    // Then: download time has not consumed the recovery wait.
    expect(win.reloads).toBe(0)

    // When: the blank app exhausts its post-load recovery budget.
    driveTicks(win, 1)

    // Then: a single recovery reload is allowed and latched.
    expect(win.reloads).toBe(1)
    expect(win.sessionStorage.store.get(BOOT_WATCHDOG_KEY)).toBe('1')
  })

  it('user whose app mounts during loading keeps the successful page and clears a stale reload latch', () => {
    // Given: an app still downloading resources, with a previous failed-boot latch.
    let mounted = false
    const win = makeWatchWindow(() => mounted)
    win.document.readyState = 'loading'
    win.sessionStorage.store.set(BOOT_WATCHDOG_KEY, '1')
    bootWatch(win)

    // When: the app mounts before the page finishes loading.
    driveTicks(win, 5)
    mounted = true
    driveTicks(win, 30)

    // Then: the successful page is retained and future failures can recover.
    expect(win.reloads).toBe(0)
    expect(win.sessionStorage.store.has(BOOT_WATCHDOG_KEY)).toBe(false)
  })

  it('is embedded in the served boot script', () => {
    const script = buildRemoteChannelBootScript()
    expect(script).toContain(BOOT_WATCHDOG_KEY)
    expect(script).toContain('location.reload()')
    // The probe matches the official conversation surface markers.
    expect(script).toContain('[data-conversation-scroll]')
  })

  it('stays unscheduled on loopback origins', () => {
    const win = makeWatchWindow(() => false, '127.0.0.1')
    bootWatch(win)
    expect(vi.getTimerCount()).toBe(0)
    expect(win.reloads).toBe(0)
  })

  it('reloads once when the app surface never mounts, then latches', () => {
    const win = makeWatchWindow(() => false)
    bootWatch(win)
    expect(vi.getTimerCount()).toBe(1)
    driveTicks(win)
    expect(win.reloads).toBe(1)
    expect(win.sessionStorage.store.get(BOOT_WATCHDOG_KEY)).toBe('1')
    // The latch holds: a second boot on the same session never reloads.
    vi.clearAllTimers()
    const second = makeWatchWindow(() => false)
    second.sessionStorage.store.set(BOOT_WATCHDOG_KEY, '1')
    bootWatch(second)
    driveTicks(second)
    expect(second.reloads).toBe(0)
  })

  it('clears the latch and never reloads when the app surface mounts', () => {
    const win = makeWatchWindow(() => true)
    // A stale latch from a previous failed boot must not survive a success.
    win.sessionStorage.store.set(BOOT_WATCHDOG_KEY, '1')
    bootWatch(win)
    driveTicks(win)
    expect(win.reloads).toBe(0)
    expect(win.sessionStorage.store.has(BOOT_WATCHDOG_KEY)).toBe(false)
  })
})
