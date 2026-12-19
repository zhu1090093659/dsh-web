import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessDriverContext, HarnessDriverEvents, HarnessStdio, HarnessStdioExit } from '../src/host/harness-driver.ts'
import type { HarnessPermissionView, HarnessProfile, HarnessProtocolKind, HarnessToolView } from '../src/protocol.ts'

/** In-memory HarnessStdio that records writes and lets a test script server frames. */
export class FakeStdio implements HarnessStdio {
  readonly writes: string[] = []
  readonly lines: string[] = []
  closeCount = 0
  private readonly dataListeners = new Set<(chunk: Buffer) => void>()
  private readonly stderrListeners = new Set<(chunk: Buffer) => void>()
  private readonly exitListeners = new Set<(info: HarnessStdioExit) => void>()
  private readonly writeListeners = new Set<(line: string, parsed: unknown) => void>()
  private exitInfo: HarnessStdioExit | undefined
  private pendingWrite = ''

  get exited(): boolean { return this.exitInfo !== undefined }

  get exitCode(): number | null { return this.exitInfo?.code ?? null }

  get exitSignal(): string | null { return this.exitInfo?.signal ?? null }

  write(data: string): void {
    if (this.exitInfo !== undefined) throw new Error('the harness process is no longer running')
    this.writes.push(data)
    this.pendingWrite += data
    for (;;) {
      const newline = this.pendingWrite.indexOf('\n')
      if (newline < 0) break
      const line = this.pendingWrite.slice(0, newline)
      this.pendingWrite = this.pendingWrite.slice(newline + 1)
      if (line.trim() === '') continue
      this.lines.push(line)
      let parsed: unknown
      try { parsed = JSON.parse(line) } catch { parsed = undefined }
      for (const listener of [...this.writeListeners]) listener(line, parsed)
    }
  }

  onData(listener: (chunk: Buffer) => void): () => void {
    this.dataListeners.add(listener)
    return () => { this.dataListeners.delete(listener) }
  }

  onStderr(listener: (chunk: Buffer) => void): () => void {
    this.stderrListeners.add(listener)
    return () => { this.stderrListeners.delete(listener) }
  }

  onExit(listener: (info: HarnessStdioExit) => void): () => void {
    if (this.exitInfo !== undefined) {
      listener(this.exitInfo)
      return () => undefined
    }
    this.exitListeners.add(listener)
    return () => { this.exitListeners.delete(listener) }
  }

  close(): Promise<void> {
    this.closeCount += 1
    return Promise.resolve()
  }

  onWrite(listener: (line: string, parsed: unknown) => void): () => void {
    this.writeListeners.add(listener)
    return () => { this.writeListeners.delete(listener) }
  }

  /** Feeds the given text or buffer to every stdout listener. */
  push(data: string | Buffer): void {
    const chunk = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    for (const listener of [...this.dataListeners]) listener(chunk)
  }

  pushLine(value: unknown): void {
    this.push((typeof value === 'string' ? value : JSON.stringify(value)) + '\n')
  }

  pushStderr(text: string): void {
    const chunk = Buffer.from(text, 'utf8')
    for (const listener of [...this.stderrListeners]) listener(chunk)
  }

  exit(info: HarnessStdioExit = { code: 0 }): void {
    if (this.exitInfo !== undefined) return
    this.exitInfo = info
    for (const listener of [...this.exitListeners]) listener(info)
  }

  /** Resolves with the first newly written JSON line that matches the predicate. */
  waitForLine(predicate: (parsed: unknown, line: string) => boolean = () => true): Promise<unknown> {
    return new Promise((resolve) => {
      const off = this.onWrite((line, parsed) => {
        if (!predicate(parsed, line)) return
        off()
        resolve(parsed)
      })
    })
  }

  writtenFrames(): Record<string, unknown>[] {
    return this.lines.map(line => JSON.parse(line) as Record<string, unknown>)
  }
}

/** Let queued microtasks (JSON-RPC request handlers, response writes) run. */
export async function flushMicrotasks(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve()
}

export type RecordedDriverEvent =
  | { type: 'sessionId'; sessionId: string }
  | { type: 'delta'; kind: 'assistant' | 'thought'; text: string }
  | { type: 'assistant'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool'; tool: HarnessToolView }
  | { type: 'status'; text: string }
  | { type: 'permission'; request: HarnessPermissionView }
  | { type: 'permissionCancelled'; requestId: string }

export function makeProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'fake-harness',
    name: 'Fake harness',
    adapter: 'fake',
    enabled: true,
    transport: 'local',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

export function makeAdapter(kind?: HarnessProtocolKind): HarnessAdapter {
  return {
    id: 'fake',
    label: 'Fake CLI',
    description: 'A fake streaming CLI adapter.',
    defaultCommand: 'fake',
    invocation: () => ({ argv: ['fake'] }),
    interpret: () => ({ ok: true, text: '' }),
    ...(kind === undefined ? {} : { protocol: { kind, launch: () => ({ argv: ['fake'] }) } }),
  }
}

export interface DriverFixture {
  readonly stdio: FakeStdio
  readonly ctx: HarnessDriverContext
  readonly recorded: RecordedDriverEvent[]
}

export function makeDriverFixture(options: {
  protocol: HarnessProtocolKind
  profile?: Partial<HarnessProfile>
  cwd?: string
}): DriverFixture {
  const stdio = new FakeStdio()
  const recorded: RecordedDriverEvent[] = []
  const events: HarnessDriverEvents = {
    onSessionId: (sessionId) => { recorded.push({ type: 'sessionId', sessionId }) },
    onDelta: (kind, text) => { recorded.push({ type: 'delta', kind, text }) },
    onAssistantMessage: (text) => { recorded.push({ type: 'assistant', text }) },
    onThoughtMessage: (text) => { recorded.push({ type: 'thought', text }) },
    onToolUpdate: (tool) => { recorded.push({ type: 'tool', tool }) },
    onStatus: (text) => { recorded.push({ type: 'status', text }) },
    onPermission: (request) => { recorded.push({ type: 'permission', request }) },
    onPermissionCancelled: (requestId) => { recorded.push({ type: 'permissionCancelled', requestId }) },
  }
  const profile = makeProfile(options.profile)
  const adapter = makeAdapter(options.protocol)
  const ctx: HarnessDriverContext = {
    profile,
    adapter,
    cwd: options.cwd ?? '/tmp/dsh-agents-driver-test',
    stdio,
    events,
    permissions: profile.permissions ?? 'auto',
    now: () => 1,
  }
  return { stdio, ctx, recorded }
}