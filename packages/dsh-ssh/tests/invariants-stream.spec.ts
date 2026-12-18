/**
 * Invariant register proofs for SSH output caps, streaming exec, terminal
 * scrollback, ssh_config include graphs and the remote-projects config store.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { describe, expect, it } from 'vitest'
import type { WebSocket } from 'ws'
import type { Client } from 'ssh2'
import type { ShellSession } from '../src/engine/pty.ts'
import type { RemoteDeviceSnapshot } from '../src/protocol.ts'
import { createPrng, forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { DEFAULTS, appendOutput, type PoolEngine, type PoolRecord } from '../src/engine/connection-pool.ts'
import { execStreamCommand } from '../src/engine/stream-exec.ts'
import { TerminalSessionRegistry } from '../src/engine/terminal-sessions.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { readSshConfigBlocks } from '../src/ssh-config.ts'

const CODEPOINTS = [0x24, 0x41, 0x7a, 0x0a, 0x00a2, 0x00e9, 0x0416, 0x4e2d, 0x6587, 0xd799, 0x10348, 0x10437, 0x1d11e, 0x20000]
const TRUNCATION_MARKER = '…[output truncated]'

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function randomTextAndChunks(rng: Prng): { text: string; chunks: Buffer[]; maxBytes: number } {
  let text = ''
  const length = rng.int(0, 30)
  for (let index = 0; index < length; index += 1) text += String.fromCodePoint(rng.pick(CODEPOINTS))
  const bytes = Buffer.from(text, 'utf8')
  const chunks: Buffer[] = []
  let offset = 0
  while (offset < bytes.length) {
    const step = rng.int(1, Math.min(6, bytes.length - offset))
    chunks.push(bytes.subarray(offset, offset + step))
    offset += step
  }
  return { text, chunks, maxBytes: rng.int(0, 40) }
}

function utf8Tail(text: string, cap: number): string {
  if (cap <= 0) return ''
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.byteLength <= cap) return text
  let start = buffer.byteLength - cap
  while (start < buffer.byteLength && (buffer[start]! & 0xc0) === 0x80) start += 1
  return buffer.subarray(start).toString('utf8')
}

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter()
  readonly controls: string[] = []
  stdinPayload: Buffer | string | undefined
  signal(signal: string): void { this.controls.push('signal:' + signal) }
  end(payload?: Buffer | string): void {
    if (payload !== undefined) this.stdinPayload = payload
    this.controls.push('end')
  }
  close(): void { this.controls.push('close') }
  destroy(): void { this.controls.push('destroy') }
}

function streamEngine(client: unknown, broken = false) {
  const record: PoolRecord = {
    client: client as Client,
    hops: [],
    idleAt: Date.now(),
    pinned: false,
    broken,
    inFlight: 0,
  }
  const pool = new Map<string, PoolRecord>([['h', record]])
  const engine = {
    store: {},
    opts: { ...DEFAULTS },
    pool,
    acquireQueue: new Map<string, Promise<PoolRecord>>(),
  } as unknown as PoolEngine
  return { engine, record, pool }
}

describe('exec output buffer invariants', () => {
  it('operator receiving any split UTF-8 stream gets a byte-bounded, code-point-safe, frozen-at-truncation buffer', () => {
    // Given random valid UTF-8 text split at arbitrary byte boundaries with a random byte cap
    const gen = { generate: (rng: Prng) => randomTextAndChunks(rng) }

    // When chunks are appended through the same StringDecoder contract execCommand uses
    const report = forAll(gen, ({ text, chunks, maxBytes }) => {
      const target = { text: '', truncated: false, bytes: 0 }
      const decoder = new StringDecoder('utf8')
      for (const chunk of chunks) appendOutput(target, chunk, maxBytes, decoder)
      const totalBytes = Buffer.byteLength(text, 'utf8')

      // Then the buffer never exceeds the cap plus the marker, never splits a code point and stops accepting data once truncated
      if (target.truncated) decoder.end()
      else expect(decoder.end()).toBe('')
      expect(target.text.includes('\ufffd')).toBe(false)
      expect(hasLoneSurrogate(target.text)).toBe(false)
      expect(Buffer.byteLength(target.text, 'utf8')).toBeLessThanOrEqual(maxBytes + Buffer.byteLength(TRUNCATION_MARKER, 'utf8'))
      if (totalBytes <= maxBytes) {
        expect(target.truncated).toBe(false)
        expect(target.text).toBe(text)
      } else {
        expect(target.truncated).toBe(true)
        expect(target.text.endsWith(TRUNCATION_MARKER)).toBe(true)
        const prefix = target.text.slice(0, target.text.length - TRUNCATION_MARKER.length)
        expect(text.startsWith(prefix)).toBe(true)
        expect(Buffer.byteLength(prefix, 'utf8')).toBeLessThanOrEqual(maxBytes)
        expect(target.bytes).toBe(maxBytes)
      }
      if (target.truncated) {
        const frozen = target.text
        appendOutput(target, Buffer.from('zz'), maxBytes, decoder)
        expect(target.text).toBe(frozen)
      }
    }, { seed: 0x51a7c0, runs: 250 })

    // Then every generated stream satisfies the buffer contract
    expect(report.passed).toBe(250)
  })
})

describe('streaming exec invariants', () => {
  it('operator reading a stream with every small stdout cap gets exactly the capped prefix and the truncation flag', async () => {
    // Given the same ten-byte output under five stdout caps while stderr stays under its cap
    const pieces = ['ab', 'cde', 'f', 'ghij']
    const full = pieces.join('')
    const caps = [0, 1, 5, 10, 100]
    const verdicts: Array<{ size: number; truncated: boolean; success: boolean; live: string[] }> = []

    // When each cap is applied to a streamed execution
    for (const cap of caps) {
      const channel = new FakeChannel()
      let execs = 0
      const client = {
        exec: (_command: string, callback: (error: undefined, stream: FakeChannel) => void) => {
          execs += 1
          callback(undefined, channel)
        },
      }
      const { engine } = streamEngine(client)
      const live: string[] = []
      const result = execStreamCommand(engine, 'h', 'cmd', {
        timeoutMs: 0,
        maxStdoutBytes: cap,
        maxStderrBytes: 100,
        onStdout: chunk => { live.push(chunk.toString('utf8')) },
      })
      for (const piece of pieces) channel.emit('data', Buffer.from(piece))
      channel.stderr.emit('data', Buffer.from('err'))
      channel.emit('close', 0)
      const settled = await result
      verdicts.push({ size: settled.stdout.length, truncated: settled.truncated, success: settled.success, live })
      expect(settled.exitCode).toBe(0)
      expect(settled.stdout.toString('utf8')).toBe(full.slice(0, Math.min(cap, full.length)))
      expect(settled.stderr).toBe('err')
      expect(execs).toBe(1)
    }

    // Then accumulation is capped while the live callbacks still see every chunk
    expect(verdicts).toEqual(caps.map(cap => ({
      size: Math.min(cap, full.length),
      truncated: full.length > cap,
      success: true,
      live: pieces,
    })))
  })

  it('operator reading stderr with every small cap sees it bounded independently of stdout', async () => {
    // Given a ten-byte stderr stream under three caps while stdout stays under its cap
    const pieces = ['ab', 'cde', 'f', 'ghij']
    const caps = [0, 3, 100]
    const verdicts: Array<{ bytes: number; truncated: boolean }> = []

    // When each cap is applied to stderr
    for (const cap of caps) {
      const channel = new FakeChannel()
      const client = {
        exec: (_command: string, callback: (error: undefined, stream: FakeChannel) => void) => {
          callback(undefined, channel)
        },
      }
      const { engine } = streamEngine(client)
      const result = execStreamCommand(engine, 'h', 'cmd', { timeoutMs: 0, maxStdoutBytes: 100, maxStderrBytes: cap })
      channel.emit('data', Buffer.from('stdout'))
      for (const piece of pieces) channel.stderr.emit('data', Buffer.from(piece))
      channel.emit('close', 0)
      const settled = await result
      verdicts.push({ bytes: Buffer.byteLength(settled.stderr, 'utf8'), truncated: settled.truncated })
      expect(settled.stdout.toString('utf8')).toBe('stdout')
      expect(settled.stderr).toBe(pieces.join('').slice(0, Math.min(cap, 10)))
    }

    // Then stderr bytes never exceed the cap and truncation flags the cut stream
    expect(verdicts).toEqual(caps.map(cap => ({ bytes: Math.min(cap, 10), truncated: 10 > cap })))
  })

  it('operator streaming without collecting stdout still reaches every live callback and sends stdin once', async () => {
    // Given a stream that ignores collection and carries a stdin payload
    const channel = new FakeChannel()
    const client = {
      exec: (_command: string, callback: (error: undefined, stream: FakeChannel) => void) => {
        callback(undefined, channel)
      },
    }
    const { engine } = streamEngine(client)
    const live: string[] = []
    // When the command streams without collection
    const result = execStreamCommand(engine, 'h', 'cmd', {
      timeoutMs: 0,
      collectStdout: false,
      maxStdoutBytes: 1,
      stdin: 'hello stdin',
      onStdout: chunk => { live.push(chunk.toString('utf8')) },
    })
    channel.emit('data', Buffer.from('abcdef'))
    channel.emit('close', 7)
    const settled = await result

    // Then stdout is empty, truncation stayed false, stdin was written once and the nonzero exit fails the result
    expect(settled.stdout.length).toBe(0)
    expect(settled.truncated).toBe(false)
    expect(live).toEqual(['abcdef'])
    expect(channel.stdinPayload).toEqual(Buffer.from('hello stdin', 'utf8'))
    expect(channel.controls.filter(control => control === 'end')).toHaveLength(1)
    expect(settled.success).toBe(false)
    expect(settled.exitCode).toBe(7)
  })

  it('operator cancelling before exec or losing a broken link gets no replay beyond the single default attempt', async () => {
    // Given a pre-aborted stream request and a broken link that errors mid-stream
    const preChannel = new FakeChannel()
    let preExecs = 0
    const preClient = {
      exec: (_command: string, callback: (error: undefined, stream: FakeChannel) => void) => {
        preExecs += 1
        callback(undefined, preChannel)
      },
    }
    // When the first request is aborted before exec and the second link breaks mid-stream
    const preController = new AbortController()
    preController.abort()
    const pre = await execStreamCommand(streamEngine(preClient).engine, 'h', 'cmd', { timeoutMs: 0, signal: preController.signal })

    const channel = new FakeChannel()
    let execs = 0
    const client = {
      exec: (_command: string, callback: (error: undefined, stream: FakeChannel) => void) => {
        execs += 1
        callback(undefined, channel)
      },
    }
    const { engine, record, pool } = streamEngine(client)
    const run = execStreamCommand(engine, 'h', 'cmd', { timeoutMs: 0 })
    record.broken = true
    channel.emit('error', new Error('channel died mid-stream'))
    const message = await run.then(() => 'resolved', (error: Error) => error.message)

    // Then the pre-aborted request returned cancelled without an exec and the broken link was not replayed
    expect(pre.cancelled).toBe(true)
    expect(pre.error).toBe('command cancelled by the caller')
    expect(preExecs).toBe(0)
    expect(message).toBe('channel died mid-stream')
    expect(execs).toBe(1)
    expect(pool.has('h')).toBe(false)
  })
})

describe('terminal scrollback invariants', () => {
  function fakeSocket() {
    const frames: Array<Record<string, unknown>> = []
    const socket = {
      readyState: 1,
      bufferedAmount: 0,
      send(text: string) { frames.push(JSON.parse(text) as Record<string, unknown>) },
      close() {},
      on() {},
    }
    return { socket: socket as unknown as WebSocket, frames }
  }

  function fakeShell() {
    const shell = {
      onData: undefined as ((data: Buffer) => void) | undefined,
      onExit: undefined as ((code: number | null, error?: string) => void) | undefined,
      closed: false,
      send() {},
      resize() {},
      close() { shell.closed = true },
      pause() {},
      resume() {},
    }
    return shell
  }

  it('operator reattaching after any chunk sequence gets the newest UTF-8-safe suffix under the byte cap', async () => {
    // Given random sequences of multi-byte chunks with a small scrollback cap, from a fixed-seed generator
    const pieces = ['a', 'é', '中', String.fromCodePoint(0x1d11e), 'Z']
    const rng = createPrng(0x7e4a11)
    const runs = 120

    // When each sequence is streamed into a registry and replayed to an attaching socket
    for (let run = 0; run < runs; run += 1) {
      const chunks: string[] = []
      const count = rng.int(0, 8)
      for (let index = 0; index < count; index += 1) {
        let chunk = ''
        const width = rng.int(1, 4)
        for (let part = 0; part < width; part += 1) chunk += rng.pick(pieces)
        chunks.push(chunk)
      }
      const cap = rng.int(4, 24)
      const shell = fakeShell()
      const registry = new TerminalSessionRegistry({ openShell: async () => shell as unknown as ShellSession, maxBufferBytes: cap })
      const first = fakeSocket()
      await registry.open(first.socket, 'h', { cols: 80, rows: 24 })
      const ready = first.frames.find(frame => frame.type === 'ready')
      const sessionId = String(ready?.sessionId)
      for (const chunk of chunks) shell.onData?.(Buffer.from(chunk, 'utf8'))
      const second = fakeSocket()
      expect(registry.attach(second.socket, sessionId, { cols: 80, rows: 24 })).toBe(true)
      const replayed = second.frames
        .filter(frame => frame.type === 'output')
        .map(frame => String(frame.data))
        .join('')
      const full = chunks.join('')
      const totalBytes = Buffer.byteLength(full, 'utf8')
      const lastChunk = chunks.length === 0 ? '' : chunks[chunks.length - 1]!
      registry.dispose()

      // Then the replay is a UTF-8-safe suffix bounded by the cap and the newest chunk is never lost
      expect(Buffer.byteLength(replayed, 'utf8')).toBeLessThanOrEqual(cap)
      expect(full.endsWith(replayed)).toBe(true)
      expect(replayed.endsWith(utf8Tail(lastChunk, cap))).toBe(true)
      if (totalBytes <= cap) expect(replayed).toBe(full)
      if (Buffer.byteLength(lastChunk, 'utf8') > cap) expect(replayed).toBe(utf8Tail(lastChunk, cap))
      expect(replayed.includes('\ufffd')).toBe(false)
      expect(hasLoneSurrogate(replayed)).toBe(false)
    }

    // Then every generated sequence keeps the scrollback contract
    expect(runs).toBe(120)
  })
})

describe('ssh config include graph invariants', () => {
  it('operator writing every directed two-node include graph gets termination and each block included at most once', () => {
    // Given all sixteen directed graphs over two files that include themselves and each other
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-include-graph-'))
    try {
      const seen: number[] = []
      for (let mask = 0; mask < 16; mask += 1) {
        const has = (bit: number): boolean => (mask & (1 << bit)) !== 0
        writeFileSync(join(dir, 'a.conf'), (has(0) ? 'Include b.conf\n' : '') + (has(2) ? 'Include a.conf\n' : '') + 'Host alpha\n  HostName alpha.example\n')
        writeFileSync(join(dir, 'b.conf'), (has(1) ? 'Include a.conf\n' : '') + (has(3) ? 'Include b.conf\n' : '') + 'Host beta\n  HostName beta.example\n')

        // When the root file is imported
        const { blocks, skipped } = readSshConfigBlocks(join(dir, 'a.conf'))
        const patterns = blocks.map(block => block.pattern)

        // Then every block appears once, the root always appears and nothing was skipped
        expect(new Set(patterns).size).toBe(patterns.length)
        expect(patterns.length).toBeGreaterThanOrEqual(1)
        expect(patterns.length).toBeLessThanOrEqual(2)
        expect(patterns.includes('alpha')).toBe(true)
        expect(skipped).toEqual([])
        if (patterns.includes('beta')) {
          expect(blocks.find(block => block.pattern === 'beta')?.props.hostname).toBe('beta.example')
        }
        seen.push(patterns.length)
      }
      expect(seen).toHaveLength(16)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('operator following a twenty-five file include chain stops after seventeen levels', () => {
    // Given a chain of twenty-five files each including the next before declaring its Host
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-include-depth-'))
    try {
      for (let index = 0; index < 25; index += 1) {
        const include = index < 24 ? 'Include f' + (index + 1) + '.conf\n' : ''
        writeFileSync(join(dir, 'f' + index + '.conf'), include + 'Host h' + index + '\n  HostName h' + index + '.example\n')
      }

      // When the chain root is imported
      const { blocks } = readSshConfigBlocks(join(dir, 'f0.conf'))

      // Then depths zero through sixteen are read and nothing deeper is
      expect(blocks).toHaveLength(17)
      expect(blocks.map(block => block.pattern).sort()).toEqual(Array.from({ length: 17 }, (_, index) => 'h' + index).sort())
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('remote projects config store invariants', () => {
  it('operator pinning seventy projects keeps the newest sixty-four deduplicated under owner-only storage', () => {
    // Given a fresh config store and seventy added pinned paths
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-projects-config-'))
    try {
      const configPath = join(dir, 'projects.json')
      const store = new RemoteProjectsConfigStore(configPath, join(dir, 'cache.json'))
      for (let index = 0; index < 70; index += 1) store.addPinnedProject('h', '/p' + index)

      // When the device is read back and one path re-added
      const device = store.getDevice('h')
      const reAdded = store.addPinnedProject('h', '/p30')

      // Then the newest sixty-four survive, re-adding moves the path to the front without duplicating it
      expect(device.enabled).toBe(true)
      expect(device.pinnedProjects).toHaveLength(64)
      expect(device.pinnedProjects[0]!.path).toBe('/p69')
      expect(device.pinnedProjects.map(item => item.path)).not.toContain('/p0')
      expect(reAdded.pinnedProjects[0]!.path).toBe('/p30')
      expect(reAdded.pinnedProjects.filter(item => item.path === '/p30')).toHaveLength(1)
      if (process.platform !== 'win32') expect(statSync(configPath).mode & 0o777).toBe(0o600)
      expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('operator reading a hand-edited config gets duplicate, invalid and over-limit devices normalized', () => {
    // Given a config file with duplicate aliases, invalid entries, control characters and eighty pins
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-projects-normalize-'))
    try {
      const configPath = join(dir, 'projects.json')
      const pins: Array<Record<string, unknown>> = Array.from({ length: 80 }, (_, index) => ({ path: '/x' + index }))
      pins.push({ path: '/x0' }, { path: 'bad\u0001path' }, { path: '  ' }, { title: 'no-path' })
      writeFileSync(configPath, JSON.stringify({
        version: 1,
        devices: [
          { alias: 'a', enabled: true, pinnedProjects: pins },
          { alias: 'a', enabled: false },
          { alias: 'bad\u0002', enabled: true },
          { alias: '  b  ', enabled: 1, dshHome: ' /home/x ', dshBin: '   ' },
          { alias: '', enabled: true },
          null,
        ],
      }))
      const store = new RemoteProjectsConfigStore(configPath, join(dir, 'cache.json'))

      // When the config is read
      const normalized = store.readConfig()

      // Then devices are trimmed and deduplicated, pins are capped and sanitized, and blank paths stay absent
      expect(normalized.devices.map(device => device.alias)).toEqual(['a', 'b'])
      expect(normalized.devices[0]!.pinnedProjects).toHaveLength(64)
      expect(normalized.devices[0]!.pinnedProjects[0]!.path).toBe('/x0')
      expect(normalized.devices[0]!.pinnedProjects.every(item => !item.path.includes('\u0001'))).toBe(true)
      expect(normalized.devices[1]!.dshHome).toBe('/home/x')
      expect('dshBin' in normalized.devices[1]!).toBe(false)
      expect(normalized.devices[1]!.enabled).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('operator caching forty device snapshots keeps only the bounded heads and marks them stale', () => {
    // Given forty oversized snapshots with a syncing device at the front
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-projects-cache-'))
    try {
      const cachePath = join(dir, 'cache.json')
      const store = new RemoteProjectsConfigStore(join(dir, 'projects.json'), cachePath)
      const snapshots = Array.from({ length: 40 }, (_, index) => ({
        alias: 'h' + index,
        host: 'h',
        user: 'u',
        port: 22,
        enabled: true,
        status: index === 0 ? 'syncing' : 'online',
        dshAvailable: true,
        models: Array.from({ length: 250 }, (_, item) => 'm' + item),
        agentPresets: Array.from({ length: 150 }, (_, item) => 'p' + item),
        projects: Array.from({ length: 90 }, (_, project) => ({
          id: 'p' + project,
          path: '/p' + project,
          title: 't',
          sessions: Array.from({ length: 60 }, (_, session) => ({ id: 's' + session })),
        })),
        ungroupedSessions: Array.from({ length: 60 }, (_, session) => ({ id: 'u' + session })),
      })) as unknown as RemoteDeviceSnapshot[]

      // When the snapshots are written and read back
      store.writeCache(snapshots)
      const cached = store.readCache()

      // Then only the first thirty-two devices survive with every list capped and every snapshot stale
      expect(cached).toHaveLength(32)
      expect(cached.every(snapshot => snapshot.stale === true)).toBe(true)
      expect(cached[0]!.status).toBe('idle')
      expect(cached[1]!.status).toBe('online')
      for (const snapshot of cached) {
        expect(snapshot.models?.length ?? 0).toBe(200)
        expect(snapshot.agentPresets?.length ?? 0).toBe(100)
        expect(snapshot.ungroupedSessions).toHaveLength(50)
        expect(snapshot.projects).toHaveLength(80)
        for (const project of snapshot.projects) expect(project.sessions).toHaveLength(50)
      }
      if (process.platform !== 'win32') expect(statSync(cachePath).mode & 0o777).toBe(0o600)

      // And a cache from a newer schema is ignored, while removing an alias drops it from both files
      writeFileSync(cachePath, JSON.stringify({ version: 2, devices: [{ alias: 'x', projects: [] }] }))
      expect(store.readCache()).toEqual([])
      store.patchDevice({ alias: 'h0', enabled: true })
      store.writeCache(snapshots.slice(0, 2))
      store.removeAlias('h0')
      expect(store.readCache().map(snapshot => snapshot.alias)).toEqual(['h1'])
      expect(store.getDevice('h0')).toEqual({ alias: 'h0', enabled: false, pinnedProjects: [] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
