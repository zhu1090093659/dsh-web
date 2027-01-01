import { ChildProcess, type spawn as nodeSpawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { bin } from 'cloudflared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { binaryRuns, createTunnelHandle, TunnelManager } from '../src/host/tunnel.ts'

const spawn = vi.fn<typeof nodeSpawn>()

function nextChild() {
  const child = Object.assign(new ChildProcess(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
  })
  spawn.mockReturnValueOnce(child)
  return child
}

function setup() {
  vi.useFakeTimers()
  const orphan = { reap: async () => 'none' as const, record: vi.fn(() => true), clear: vi.fn() }
  const manager = new TunnelManager({
    ensureBinary: async () => {},
    factory: target => createTunnelHandle(target, spawn),
    orphan, restartBaseMs: 10, timer: { setTimeout, clearTimeout },
  })
  return { manager, orphan }
}

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

describe('background cloudflared startup', () => {
  it('operator checks the installed binary without opening a console', async () => {
    // Given a runnable cloudflared binary.
    const child = nextChild()
    // When the bridge checks its version.
    const result = binaryRuns(bin, spawn)
    child.emit('exit', 0, null)
    // Then the probe stays hidden even before any tunnel opens.
    expect(await result).toBe(true)
    expect(spawn).toHaveBeenCalledWith(bin, ['--version'], { stdio: 'ignore', windowsHide: true })
  })

  it('operator keeps initial and replacement quick tunnels invisible while reading both output pipes', async () => {
    // Given an automatic tunnel with a private origin Host header.
    const { manager, orphan } = setup()
    const first = nextChild()
    const targetUrl = 'http://127.0.0.1:3080'
    manager.start({ kind: 'quick', targetUrl, originHostHeader: 'relay.example' })
    await vi.advanceTimersByTimeAsync(0)
    first.stderr.write('INF https://first.trycloud')
    first.stderr.write('flare.com |\n')
    expect(manager.info.url).toBe('https://first.trycloudflare.com')
    expect(orphan.record).toHaveBeenCalledWith(first)
    // When the connector exits and the manager retries.
    const second = nextChild()
    first.emit('exit', 1, null)
    await vi.advanceTimersByTimeAsync(10)
    second.stdout.write('INF https://second.trycloudflare.com |\r\n')
    // Then both starts use the same hidden launch and the replacement URL wins.
    expect(spawn).toHaveBeenCalledTimes(2)
    for (const n of [1, 2]) {
      expect(spawn).toHaveBeenNthCalledWith(n, bin, [
        'tunnel', '--url', targetUrl, '--no-autoupdate', '--protocol', 'http2', '--http-host-header', 'relay.example',
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    }
    expect(manager.info).toEqual({ phase: 'running', url: 'https://second.trycloudflare.com' })
    manager.stop()
    expect(second.kill).toHaveBeenCalledWith('SIGINT')
  })

  it('operator keeps a named tunnel hidden and waits for registration before announcing it', async () => {
    // Given a named tunnel, not a minted URL.
    const { manager } = setup()
    const child = nextChild()
    const publicUrl = 'https://tunnel.example'
    manager.start({ kind: 'named', token: 'test-token', publicUrl })
    await vi.advanceTimersByTimeAsync(0)
    expect(manager.info.phase).toBe('starting')
    // When the connector registers with the edge.
    child.stderr.write('INF Registered tunnel connection connIndex=0 connection=12345678-1111-4000-9000-123456789012 ip=192.0.2.1 location=HKG\n')
    // Then the fixed URL is published without a console or a token in argv.
    expect(manager.info).toEqual({ phase: 'running', url: publicUrl })
    expect(spawn).toHaveBeenCalledWith(bin, ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run'], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    manager.stop()
    expect(child.kill).toHaveBeenCalledWith('SIGINT')
  })
})
