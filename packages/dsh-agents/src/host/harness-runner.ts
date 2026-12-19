import { resolve } from 'node:path'
import type { HarnessProfile } from '../protocol.ts'
import type { HarnessAdapter, HarnessOutput, HarnessOutputInput } from './harness-adapter.ts'

export const HARNESS_DIAGNOSTIC_MAX_BYTES = 4096

export const HARNESS_STDOUT_MAX_BYTES = 16 * 1024 * 1024

export const HARNESS_STDERR_MAX_BYTES = 256 * 1024

export const HARNESS_PROBE_TIMEOUT_MS = 15_000

export const HARNESS_POLL_INTERVAL_MS = 1_000

export const HARNESS_START_TIMEOUT_MS = 30_000

export interface HarnessRunInput {
  prompt: string
  cwd: string
  signal?: AbortSignal
}

export interface HarnessRunOutcome {
  ok: boolean
  text: string
  error?: string
  aborted?: boolean
}

export interface HarnessRunHandle {
  readonly result: Promise<HarnessRunOutcome>
  cancel(): Promise<void>
}

export interface HarnessProbeOutcome {
  ok: boolean
  version?: string
  error?: string
}

export interface HarnessRunner {
  start(profile: HarnessProfile, adapter: HarnessAdapter, input: HarnessRunInput): Promise<HarnessRunHandle>
  probe(profile: HarnessProfile, adapter: HarnessAdapter, signal?: AbortSignal): Promise<HarnessProbeOutcome>
}

/** Keeps the last maxBytes of a stream; the head is dropped once the cap is crossed. */
export class HarnessTailBuffer {
  private chunks: Buffer[] = []
  private bytes = 0
  private readonly maxBytes: number

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes
  }

  get size(): number {
    return this.bytes
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return
    if (chunk.length >= this.maxBytes) {
      this.chunks = [Buffer.from(chunk.subarray(chunk.length - this.maxBytes))]
      this.bytes = this.maxBytes
      return
    }
    this.chunks.push(Buffer.from(chunk))
    this.bytes += chunk.length
    while (this.bytes > this.maxBytes) {
      const excess = this.bytes - this.maxBytes
      const first = this.chunks[0]
      if (first.length <= excess) {
        this.chunks.shift()
        this.bytes -= first.length
      } else {
        this.chunks[0] = first.subarray(excess)
        this.bytes -= excess
      }
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

export function boundHarnessText(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8')
  const limit = Math.max(0, Math.floor(Number.isNaN(maxBytes) ? 0 : maxBytes))
  if (buffer.length <= limit) return text
  let end = limit
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8') + '...'
}

export function firstNonEmptyLine(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

export function interpretHarnessOutcome(adapter: HarnessAdapter, input: HarnessOutputInput): HarnessRunOutcome {
  let parsed: HarnessOutput
  try {
    parsed = adapter.interpret(input)
  } catch (error) {
    return { ok: false, text: '', error: 'the harness output could not be read: ' + (error instanceof Error ? error.message : String(error)) }
  }
  if (input.exitCode === 0) {
    if (parsed.ok) return { ok: true, text: parsed.text }
    return { ok: false, text: parsed.text, error: boundHarnessText(parsed.error ?? 'the harness reported a failure', HARNESS_DIAGNOSTIC_MAX_BYTES) }
  }
  const parsedError = parsed.ok ? undefined : parsed.error
  const detail = parsedError ?? firstNonEmptyLine(input.stderr) ?? firstNonEmptyLine(input.stdout)
  const fallback = input.exitCode === null ? 'the harness process ended without an exit code' : 'the harness exited with code ' + String(input.exitCode)
  return { ok: false, text: parsed.text, error: boundHarnessText(detail ?? fallback, HARNESS_DIAGNOSTIC_MAX_BYTES) }
}

export function resolveHarnessCwd(profileCwd: string | undefined, baseCwd: string): string {
  if (profileCwd === undefined || profileCwd.trim() === '') return baseCwd
  return resolve(baseCwd, profileCwd)
}

export function harnessEnvironment(profile: HarnessProfile): NodeJS.ProcessEnv {
  return { ...process.env, ...profile.env }
}
