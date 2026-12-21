import { describe, expect, it } from 'vitest'
import type { WebSocket } from 'ws'
import { createPrng } from '../../../shared/testing/pbt.ts'
import { TerminalSessionRegistry } from '../src/engine/terminal-sessions.ts'
import type { ShellSession } from '../src/engine/pty.ts'

const CODEPOINTS = [
  0x24, 0x41, 0x7a, 0x0a, 0x1b,
  0x00a2, 0x00e9, 0x0416, 0x044f,
  0x0939, 0x20ac, 0x2500, 0x4e2d, 0x6587, 0xd799,
  0x10348, 0x10437, 0x1d11e, 0x20000,
]

function fakeSocket() {
  const sent: Array<Record<string, unknown>> = []
  const raw = {
    readyState: 1,
    bufferedAmount: 0,
    on() {},
    send(text: string, cb?: () => void) { sent.push(JSON.parse(text) as Record<string, unknown>); if (cb !== undefined) cb() },
    close() { raw.readyState = 3 },
  }
  return { ws: raw as unknown as WebSocket, sent }
}

function fakeShell() {
  return {
    onData: undefined as ((data: Buffer) => void) | undefined,
    onExit: undefined as ((code: number | null, error?: string) => void) | undefined,
    send() {}, resize() {}, close() {}, pause() {}, resume() {},
  }
}

async function openSessionFor(bytes: Buffer, cuts: number[]) {
  const shell = fakeShell()
  const first = fakeSocket()
  const registry = new TerminalSessionRegistry({ openShell: async () => shell as unknown as ShellSession, maxBufferBytes: 65536 })
  await registry.open(first.ws, 'h', { cols: 80, rows: 24 })
  const ready = first.sent.find(f => f.type === 'ready')
  const sessionId = String(ready && ready.sessionId)
  let prev = 0
  for (const cut of cuts) {
    if (shell.onData !== undefined) shell.onData(bytes.subarray(prev, cut))
    prev = cut
  }
  const out = first.sent.filter(f => f.type === 'output').map(f => String(f.data)).join('')
  return { registry, sessionId, out }
}

function randomSample(rng: ReturnType<typeof createPrng>): { text: string; bytes: Buffer; cuts: number[] } {
  const len = rng.int(0, 40)
  let text = ''
  for (let i = 0; i < len; i += 1) text += String.fromCodePoint(rng.pick(CODEPOINTS))
  const bytes = Buffer.from(text, 'utf8')
  const cuts: number[] = []
  let offset = 0
  while (offset < bytes.length) {
    const step = rng.int(1, Math.max(1, Math.min(5, bytes.length - offset)))
    offset += step
    cuts.push(offset)
  }
  return { text, bytes, cuts }
}

describe('SSH PTY UTF-8 streaming decoder properties', () => {
  it('user streaming valid multi-byte UTF-8 across arbitrary byte splits recovers exact text without replacement chars', async () => {
    // Given arbitrary 1/2/3/4-byte Unicode text split at random byte boundaries
    const rng = createPrng(0x06f801)
    const runs = 120
    let passed = 0
    // When fed into the real TerminalSessionRegistry PTY output decoder pipeline
    for (let run = 0; run < runs; run += 1) {
      const { text, bytes, cuts } = randomSample(rng)
      const { registry, sessionId, out } = await openSessionFor(bytes, cuts)
      try {
        const second = fakeSocket()
        const attached = registry.attach(second.ws, sessionId, { cols: 80, rows: 24 })
        const replay = second.sent.filter(f => f.type === 'output').map(f => String(f.data)).join('')
        // Then live output and replay match exact text without premature replacement chars
        expect(out).toBe(text)
        expect(out.includes(String.fromCharCode(0xfffd))).toBe(false)
        expect(attached).toBe(true)
        expect(replay.includes(text)).toBe(true)
        passed += 1
      } finally { registry.dispose() }
    }
    expect(passed).toBe(runs)
  })

  it('operator feeding single-byte chunks matches coarse chunking byte-for-byte for every valid sequence', async () => {
    // Given arbitrary multi-byte Unicode buffers
    const rng = createPrng(0x06f802)
    const runs = 80
    let passed = 0
    // When fed one byte at a time vs random coarse cuts through two real TerminalSessionRegistry instances
    for (let run = 0; run < runs; run += 1) {
      const { bytes, cuts } = randomSample(rng)
      const unitCuts = Array.from({ length: bytes.length }, (_, i) => i + 1)
      const fine = await openSessionFor(bytes, unitCuts)
      const coarse = await openSessionFor(bytes, cuts)
      try {
        // Then both real SUT pipelines match each other and one-shot UTF-8 decoding
        expect(fine.out).toBe(coarse.out)
        expect(fine.out).toBe(bytes.toString('utf8'))
        passed += 1
      } finally { fine.registry.dispose(); coarse.registry.dispose() }
    }
    expect(passed).toBe(runs)
  })
})
