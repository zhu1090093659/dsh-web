import { mkdtemp, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  CHROME_INSTALL_CANDIDATES,
  CHROME_PATH_ENV,
  ChromeProcess,
  chromeLaunchEnv,
  chromeLaunchArgs,
  chromePathCandidates,
  pickFreePort,
  probeBrowserAlive,
  removeTempProfile,
  resolveChromePath,
  settleBrowserDispose,
  waitForDevToolsEndpoint,
} from '../../src/core/chrome.ts'

describe('chrome path candidates', () => {
  it('operator sets CHROME_PATH and the override leads the candidate list', () => {
    // Given the CHROME_PATH variable naming one binary
    // When discovery builds its candidate list
    // Then the override is the first candidate
    const candidates = chromePathCandidates({ [CHROME_PATH_ENV]: 'D:\\tools\\chrome.exe' })
    expect(candidates[0]).toBe('D:\\tools\\chrome.exe')
  })

  it('operator sets a blank CHROME_PATH and discovery falls back to the install locations', () => {
    // Given CHROME_PATH set to whitespace
    // When discovery builds its candidate list
    // Then the first candidate is the first install location and no empty string is listed
    const candidates = chromePathCandidates({ [CHROME_PATH_ENV]: '   ' })
    expect(candidates[0]).toBe(CHROME_INSTALL_CANDIDATES[0])
    expect(candidates).not.toContain('')
  })

  it('operator runs without an override and the Windows install locations are probed', () => {
    // Given an environment without CHROME_PATH
    // When discovery builds its candidate list
    // Then the Program Files install location is among the candidates
    const candidates = chromePathCandidates({})
    expect(candidates).toContain('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  })
})

describe('resolveChromePath', () => {
  it('operator has Chrome in a default location and discovery returns that exact path', () => {
    // Given a probe that reports only the second install location as a file
    // When the path is resolved
    // Then that exact path is returned
    const target = CHROME_INSTALL_CANDIDATES[1]
    const found = resolveChromePath({ env: {}, isFile: path => path === target })
    expect(found).toBe(target)
  })

  it('operator has both an override and an installed binary and the override wins', () => {
    // Given both the override and the first install location exist
    // When the path is resolved
    // Then the returned path is the override
    const override = 'D:\\tools\\chrome.exe'
    const found = resolveChromePath({
      env: { [CHROME_PATH_ENV]: override },
      isFile: path => path === override || path === CHROME_INSTALL_CANDIDATES[0],
    })
    expect(found).toBe(override)
  })

  it('operator has no Chrome installed and discovery reports no path', () => {
    // Given a probe that finds nothing on disk
    // When the path is resolved
    // Then the result is undefined
    expect(resolveChromePath({ env: {}, isFile: () => false })).toBeUndefined()
  })

  it('operator launches without Chrome installed and the failure names the probed paths', async () => {
    // Given no Chrome binary and no override on the machine
    // When a launch is attempted
    // Then it rejects with a message naming CHROME_PATH and the probed Program Files paths
    await expect(ChromeProcess.launch({ discovery: { env: {}, isFile: () => false } }))
      .rejects.toThrow(/No Chrome binary found.*CHROME_PATH.*Program Files/)
  })
})

describe('chromeLaunchEnv', () => {
  it('operator launches on Windows with the App Health detector layer and the browser environment drops it without changing the parent', () => {
    // Given a Windows host carrying the Program Compatibility Assistant layer
    const source = { __COMPAT_LAYER: 'DetectorsAppHealth', PATH: 'C:\\Windows' }

    // When the browser launch environment is built
    const env = chromeLaunchEnv(source, 'win32')

    // Then the automatic layer is absent, other variables survive, and the source is untouched
    expect(env).toEqual({ PATH: 'C:\\Windows' })
    expect(source).toEqual({ __COMPAT_LAYER: 'DetectorsAppHealth', PATH: 'C:\\Windows' })
  })

  it('operator carries user-chosen layers beside automatic detector layers and only the automatic ones are removed', () => {
    // Given mixed-case keys and whitespace with user layers, an unrelated Detectors-containing layer, and duplicates

    // When the browser launch environment is built
    const env = chromeLaunchEnv(
      { __compat_layer: 'RunAsInvoker  deteCtorsAppHealth\tDetectorsSomething MyDetectorsLayer RunAsInvoker', PATH: 'C:\\Windows' },
      'win32',
    )

    // Then user tokens keep their order and duplicates, automatic tokens disappear, and the key remains for user layers
    expect(env).toEqual({ __compat_layer: 'RunAsInvoker MyDetectorsLayer RunAsInvoker', PATH: 'C:\\Windows' })
  })

  it('operator carries only automatic detector layers under two spellings and the compatibility variable is removed', () => {
    // Given the same Windows variable under two key spellings, each holding only automatic layers

    // When the browser launch environment is built
    const env = chromeLaunchEnv({ __COMPAT_LAYER: 'DetectorsAppHealth', __compat_layer: 'DetectorsOther' }, 'win32')

    // Then neither spelling survives
    expect(env).toEqual({})
  })

  it('operator runs a non-Windows host with a detector layer and the launch environment keeps it unchanged', () => {
    // Given a layer name in a non-Windows process environment
    const source = { __COMPAT_LAYER: 'RunAsInvoker DetectorsAppHealth', PATH: '/usr/bin' }

    // When the browser launch environment is built
    const env = chromeLaunchEnv(source, 'linux')

    // Then every value is preserved in a fresh object
    expect(env).toEqual(source)
    expect(env).not.toBe(source)
  })
})

describe('waitForDevToolsEndpoint', () => {
  async function listenHttp(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createHttpServer(handler)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { resolve() })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('expected a TCP port')
    return {
      port: address.port,
      close: async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error)
            else resolve()
          })
        })
      },
    }
  }

  it('operator relaunches Edge after the launcher exits 0 and launch waits for the later endpoint', async () => {
    // Given a launcher that already exited 0 and an endpoint that answers only after two not-ready polls
    let requests = 0
    const endpoint = 'ws://127.0.0.1:4321/devtools/browser/relaunched'
    const server = await listenHttp((_request, response) => {
      requests++
      if (requests <= 2) {
        response.statusCode = 503
        response.end('starting')
        return
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ webSocketDebuggerUrl: endpoint }))
    })
    try {
      // When startup waits on the endpoint
      const found = await waitForDevToolsEndpoint({ port: server.port, child: { exitCode: 0, signalCode: null }, timeoutMs: 2_000, retryDelayMs: 5 })

      // Then the endpoint from the real browser is returned after polling past the launcher exit
      expect(found).toBe(endpoint)
      expect(requests).toBe(3)
    } finally {
      await server.close()
    }
  })

  it('operator waits through a zero-exit launcher whose endpoint never appears and launch fails at its deadline with that context', async () => {
    // Given a launcher that exited 0 and a port that keeps reporting not ready
    const server = await listenHttp((_request, response) => { response.statusCode = 503; response.end('starting') })
    try {
      // When startup waits only briefly
      const waiting = waitForDevToolsEndpoint({ port: server.port, child: { exitCode: 0, signalCode: null }, timeoutMs: 60, retryDelayMs: 5 })

      // Then it still times out and names the zero exit instead of reporting success
      await expect(waiting).rejects.toThrow(/Chrome did not open its DevTools endpoint.*launcher exited with code 0/)
    } finally {
      await server.close()
    }
  })

  it('operator fails the launcher before DevTools opens and startup rejects immediately with that exit code', async () => {
    // Given a launcher that failed before opening DevTools
    const child = { exitCode: 7, signalCode: null }

    // When startup waits
    const waiting = waitForDevToolsEndpoint({ port: 9, child, timeoutMs: 1_000 })

    // Then the nonzero exit is fatal rather than polled until the deadline
    await expect(waiting).rejects.toThrow(/Chrome exited before its DevTools endpoint came up \(exit code 7\)/)
  })

  it('operator kills the launcher by signal and startup rejects immediately with that signal', async () => {
    // Given a launcher terminated by signal
    const child = { exitCode: null, signalCode: 'SIGKILL' as const }

    // When startup waits
    const waiting = waitForDevToolsEndpoint({ port: 9, child, timeoutMs: 1_000 })

    // Then the signal is fatal rather than polled until the deadline
    await expect(waiting).rejects.toThrow(/Chrome exited before its DevTools endpoint came up \(signal SIGKILL\)/)
  })
})

describe('ChromeProcess compatibility-layer relaunch', () => {
  it('operator hands off from the Windows launcher with exit 0 and launch drops automatic layers, waits for the endpoint, and dispose closes the real browser', async () => {
    // Given a DevTools server that answers Browser.close and only then stops advertising itself
    const methods: string[] = []
    let browserClosed = false
    const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve, reject) => {
      sockets.once('listening', () => { resolve() })
      sockets.once('error', reject)
    })
    const address = sockets.address()
    if (address === null || typeof address === 'string') throw new Error('expected a WebSocket port')
    const webSocketDebuggerUrl = `ws://127.0.0.1:${address.port}/devtools/browser/relaunched`
    sockets.on('connection', (socket) => {
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as { id?: number; method?: string }
        if (message.method === undefined) return
        methods.push(message.method)
        if (message.method === 'Browser.close') {
          browserClosed = true
          socket.send(JSON.stringify({ id: message.id, result: {} }))
        }
      })
    })
    vi.stubGlobal('fetch', async () => {
      if (browserClosed) throw new Error('connection refused')
      return new Response(JSON.stringify({ webSocketDebuggerUrl }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    let spawnOptions: SpawnOptions | undefined
    const child = Object.assign(new EventEmitter(), { pid: undefined, exitCode: 0, signalCode: null }) as unknown as ChildProcess
    try {
      // When the launcher hands off with exit 0 to a separate browser process
      const chrome = await ChromeProcess.launch({
        chromePath: 'C:\\fake\\msedge.exe',
        platform: 'win32',
        env: { __COMPAT_LAYER: 'RunAsInvoker DetectorsAppHealth', PATH: 'C:\\Windows' },
        spawnProcess: (_command, _args, options) => {
          spawnOptions = options
          return child
        },
      })

      // Then the launcher env kept the user's layer, the live endpoint counts as running, and disposal closes that browser and removes its profile
      expect(spawnOptions?.env).toEqual({ __COMPAT_LAYER: 'RunAsInvoker', PATH: 'C:\\Windows' })
      const exited = vi.fn()
      const stopWatching = chrome.onExit(exited)
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(exited).not.toHaveBeenCalled()
      const disposed = await chrome.dispose()
      stopWatching()
      expect(methods).toContain('Browser.close')
      expect(disposed).toEqual({ stopped: true, profileRemoved: true })
      await expect(stat(chrome.info.userDataDir)).rejects.toThrow()
    } finally {
      vi.unstubAllGlobals()
      for (const client of sockets.clients) client.terminate()
      await new Promise<void>((resolve, reject) => {
        sockets.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    }
  })

  it('operator times out startup before the handed-off browser advertises DevTools and cleanup closes the browser before removing its profile', async () => {
    // Given a handoff whose endpoint is not advertised before startup expires but answers during cleanup
    const methods: string[] = []
    let browserClosed = false
    const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve, reject) => {
      sockets.once('listening', () => { resolve() })
      sockets.once('error', reject)
    })
    const address = sockets.address()
    if (address === null || typeof address === 'string') throw new Error('expected a WebSocket port')
    const webSocketDebuggerUrl = `ws://127.0.0.1:${address.port}/devtools/browser/late`
    sockets.on('connection', (socket) => {
      socket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as { id?: number; method?: string }
        if (message.method === undefined) return
        methods.push(message.method)
        if (message.method === 'Browser.close') {
          browserClosed = true
          socket.send(JSON.stringify({ id: message.id, result: {} }))
        }
      })
    })
    vi.stubGlobal('fetch', async (_url: string, init?: { signal?: AbortSignal }) => {
      if (init?.signal !== undefined) {
        if (browserClosed) throw new Error('connection refused')
        return new Response(JSON.stringify({ webSocketDebuggerUrl }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('starting', { status: 503 })
    })
    const child = Object.assign(new EventEmitter(), { pid: undefined, exitCode: 0, signalCode: null }) as unknown as ChildProcess
    const { readdir } = await import('node:fs/promises')
    const existing = new Set((await readdir(tmpdir())).filter(name => name.startsWith('dsh-browser-view-')))
    try {
      // When startup times out and disposal runs
      const launching = ChromeProcess.launch({
        chromePath: 'C:\\fake\\msedge.exe',
        startupTimeoutMs: 20,
        spawnProcess: () => child,
      })

      // Then the launch still fails at its deadline, but cleanup closes the browser through the late endpoint and removes the profile
      await expect(launching).rejects.toThrow(/Chrome did not open its DevTools endpoint.*launcher exited with code 0/)
      expect(methods).toContain('Browser.close')
      const remaining = (await readdir(tmpdir())).filter(name => name.startsWith('dsh-browser-view-') && !existing.has(name))
      expect(remaining).toEqual([])
    } finally {
      vi.unstubAllGlobals()
      for (const client of sockets.clients) client.terminate()
      await new Promise<void>((resolve, reject) => {
        sockets.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    }
  })
})

describe('pickFreePort', () => {
  it('operator asks for a free port and the returned one binds immediately', async () => {
    // Given no server bound to an ephemeral port
    // When a free port is picked and then bound
    // Then the port is in range and the bind succeeds
    const port = await pickFreePort()
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThan(65_536)
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject)
      server.listen(port, '127.0.0.1', () => resolve())
    })
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  })

  it('operator asks for two ports in a row and never receives the same number twice', async () => {
    // Given a port already handed out
    // When a second free port is picked
    // Then it differs from the first and is still in range
    const first = await pickFreePort()
    const second = await pickFreePort()
    expect(second).toBeGreaterThan(0)
    expect(first).not.toBe(second)
  })
})

describe('chromeLaunchArgs', () => {
  it('operator launches headless and the args carry a private profile and pinned window size', () => {
    // Given a headless launch with a private profile and a 1280x800 viewport
    // When the launch args are built
    // Then they carry headless=new, the debug port, the profile dir, the window size and end with about:blank
    const args = chromeLaunchArgs({
      port: 9222,
      userDataDir: 'C:\\temp\\profile',
      headless: true,
      viewport: { width: 1280, height: 800 },
    })
    expect(args).toContain('--headless=new')
    expect(args).toContain('--remote-debugging-port=9222')
    expect(args).toContain('--user-data-dir=C:\\temp\\profile')
    expect(args).toContain('--window-size=1280,800')
    expect(args.at(-1)).toBe('about:blank')
  })

  it('operator asks for headful with extra switches and headless is omitted while the extras come last', () => {
    // Given a headful launch with one extra switch
    // When the launch args are built
    // Then no headless switch appears and the extra switch is last
    const args = chromeLaunchArgs({
      port: 9223,
      userDataDir: 'C:\\temp\\profile',
      headless: false,
      viewport: { width: 800, height: 600 },
      extraArgs: ['--lang=en-US'],
    })
    expect(args.some(arg => arg.startsWith('--headless'))).toBe(false)
    expect(args.at(-1)).toBe('--lang=en-US')
  })
})

describe('removeTempProfile', () => {
  it('operator disposes a launch and the nested profile directory is gone', async () => {
    // Given a profile directory holding a nested cache and a Local State file
    // When the profile is removed
    // Then the directory no longer exists
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bv-clean-'))
    await mkdir(join(dir, 'Default', 'Cache'), { recursive: true })
    await writeFile(join(dir, 'Default', 'Cache', 'data.bin'), 'x', 'utf8')
    await writeFile(join(dir, 'Local State'), '{}', 'utf8')

    await removeTempProfile(dir)

    await expect(stat(dir)).rejects.toThrow()
  })

  it('operator disposes a profile that holds a junction and the linked tree survives', async () => {
    // Given a profile directory holding a junction to a tree outside it
    // When the profile is removed
    // Then the linked tree still holds its file and the profile root is gone
    const outside = await mkdtemp(join(tmpdir(), 'dsh-bv-outside-'))
    await writeFile(join(outside, 'keep.txt'), 'keep', 'utf8')
    const inside = await mkdtemp(join(tmpdir(), 'dsh-bv-inside-'))
    await symlink(outside, join(inside, 'linked'), 'junction')

    await removeTempProfile(inside)

    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('keep')
    await expect(stat(inside)).rejects.toThrow()
    await removeTempProfile(outside)
  })

  it('operator disposes a path outside the OS temp directory and nothing is touched', async () => {
    // Given a path that resolves outside the OS temp directory
    // When the profile is removed
    // Then the marker file outside survives untouched
    // The escape directory must be writable and outside the temp root on every platform.
    const root = resolve(tmpdir())
    const outside = await mkdtemp(join(homedir(), '.dsh-bv-guard-'))
    expect(outside.startsWith(root)).toBe(false)
    await writeFile(join(outside, 'marker.txt'), 'keep', 'utf8')

    await removeTempProfile(outside)

    expect(await readFile(join(outside, 'marker.txt'), 'utf8')).toBe('keep')
    // Delete only the named marker and its now-empty directory.
    const { unlink, rmdir } = await import('node:fs/promises')
    await unlink(join(outside, 'marker.txt'))
    await rmdir(outside)
  })

  it('operator launches a binary that exits early and the temporary profile does not leak (#2051)', async () => {
    // Given a binary that immediately exits before opening DevTools
    const { readdir } = await import('node:fs/promises')
    const dirTag = `dsh-browser-view-`
    const existing = new Set((await readdir(tmpdir())).filter(name => name.startsWith(dirTag)))

    // When ChromeProcess.launch rejects on early process exit
    await expect(ChromeProcess.launch({ chromePath: process.execPath })).rejects.toThrow(/Chrome exited before its DevTools endpoint came up/)

    // Then removeTempProfile cleaned up the created temporary profile directory
    const remaining = (await readdir(tmpdir())).filter(name => name.startsWith(dirTag) && !existing.has(name))
    expect(remaining).toEqual([])
  })
})
describe('dispose decides on evidence', () => {
  it('operator disposes a browser whose launcher exited while DevTools still answers and the profile survives', async () => {
    // Given a launch whose spawned process is gone but whose browser still answers
    // When the disposal runs
    // Then it reports the browser as running and never touches the profile directory
    const removals: string[] = []
    const result = await settleBrowserDispose({
      terminate: async () => undefined,
      probeAlive: async () => true,
      removeProfile: async () => { removals.push('profile') },
    })
    expect(result).toEqual({ stopped: false, profileRemoved: false })
    expect(removals).toEqual([])
  })

  it('operator disposes a browser that is confirmed gone and the profile is removed', async () => {
    // Given a launch that no longer answers on its port and whose process is gone
    // When the disposal runs
    // Then it reports a complete cleanup and the profile directory is removed once
    const removals: string[] = []
    const result = await settleBrowserDispose({
      terminate: async () => undefined,
      probeAlive: async () => false,
      removeProfile: async () => { removals.push('profile') },
    })
    expect(result).toEqual({ stopped: true, profileRemoved: true })
    expect(removals).toEqual(['profile'])
  })

  it('operator probes a browser whose launched pid died while DevTools answers and it counts as running', async () => {
    // Given a launcher pid that is gone and a DevTools endpoint that still answers
    // When the liveness probe runs
    // Then the browser counts as running, because the endpoint is the browser itself
    const alive = await probeBrowserAlive({ pid: 4242, port: 9222 }, {
      isAlive: () => false,
      fetchEndpoint: async () => true,
    })
    expect(alive).toBe(true)
  })

  it('operator probes a browser whose process and port are both gone and it counts as stopped', async () => {
    // Given a pid that is gone and an endpoint that does not answer
    // When the liveness probe runs
    // Then the browser counts as stopped
    const alive = await probeBrowserAlive({ pid: 4242, port: 9222 }, {
      isAlive: () => false,
      fetchEndpoint: async () => false,
    })
    expect(alive).toBe(false)
  })

  it('operator probes a browser whose process still answers and the port is never queried', async () => {
    // Given a live pid and an endpoint that would say no
    // When the liveness probe runs
    // Then the pid alone settles it and no network probe is spent
    let queried = false
    const alive = await probeBrowserAlive({ pid: 7, port: 1 }, {
      isAlive: () => true,
      fetchEndpoint: async () => {
        queried = true
        return false
      },
    })
    expect(alive).toBe(true)
    expect(queried).toBe(false)
  })

  it('operator probes a browser whose endpoint query throws and it counts as stopped', async () => {
    // Given a pid that is gone and an endpoint query that fails outright
    // When the liveness probe runs
    // Then the failure is bounded and the browser counts as stopped
    const alive = await probeBrowserAlive({ pid: 4242, port: 9222 }, {
      isAlive: () => false,
      fetchEndpoint: async () => {
        throw new Error('probe transport failed')
      },
    })
    expect(alive).toBe(false)
  })

  it('operator disposes a browser whose spawned handle never ran and the profile is still cleaned', async () => {
    // Given a launch whose process already exited before disposal started
    // When the disposal runs
    // Then the terminal step still runs first and the profile is removed
    const steps: string[] = []
    const result = await settleBrowserDispose({
      terminate: async () => { steps.push('terminate') },
      probeAlive: async () => {
        steps.push('probe')
        return false
      },
      removeProfile: async () => { steps.push('remove') },
    })
    expect(steps).toEqual(['terminate', 'probe', 'remove'])
    expect(result.profileRemoved).toBe(true)
  })
})
