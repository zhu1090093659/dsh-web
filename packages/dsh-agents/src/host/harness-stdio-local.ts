import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { HarnessStdio, HarnessStdioExit } from './harness-driver.ts'
import { resolveHarnessCommand } from './harness-command.ts'

const KILL_GRACE_MS = 5_000
const CLOSE_FALLBACK_MS = 7_000

export interface LocalHarnessStdioOptions {
  cwd: string
  env: NodeJS.ProcessEnv
}

/** One local CLI harness process wired to the transport-neutral stdio face. */
export class LocalHarnessStdio implements HarnessStdio {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly dataListeners = new Set<(chunk: Buffer) => void>()
  private readonly stderrListeners = new Set<(chunk: Buffer) => void>()
  private readonly exitListeners = new Set<(info: HarnessStdioExit) => void>()
  private exitInfo: HarnessStdioExit | undefined
  private closing: Promise<void> | undefined
  private killTimer: NodeJS.Timeout | undefined
  private closeFallback: NodeJS.Timeout | undefined

  constructor(argv: string[], options: LocalHarnessStdioOptions) {
    if (argv.length === 0 || argv[0].trim() === '') throw new Error('the harness adapter returned no command')
    const target = resolveHarnessCommand(argv, options.env)
    this.child = spawn(target.command, target.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    this.child.stdout.on('data', (chunk: Buffer) => { for (const listener of [...this.dataListeners]) listener(chunk) })
    this.child.stderr.on('data', (chunk: Buffer) => { for (const listener of [...this.stderrListeners]) listener(chunk) })
    this.child.stdin.on('error', () => { /* A process that exits early closes the pipe. */ })
    this.child.on('error', (error: Error) => { this.finish({ code: null, error: 'the harness process could not start: ' + error.message }) })
    this.child.on('close', (code: number | null, signal: NodeJS.Signals | null) => { this.finish({ code, signal: signal ?? null }) })
  }

  get exited(): boolean { return this.exitInfo !== undefined }

  get exitCode(): number | null { return this.exitInfo?.code ?? null }

  get exitSignal(): string | null { return this.exitInfo?.signal ?? null }

  write(data: string): void {
    if (this.exitInfo !== undefined) throw new Error('the harness process is no longer running')
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) throw new Error('the harness process is not accepting input')
    this.child.stdin.write(data)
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
    if (this.closing !== undefined) return this.closing
    this.closing = new Promise<void>((resolve) => {
      if (this.exitInfo !== undefined) { resolve(); return }
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        if (this.killTimer !== undefined) clearTimeout(this.killTimer)
        if (this.closeFallback !== undefined) { clearTimeout(this.closeFallback); this.closeFallback = undefined }
        resolve()
      }
      this.exitListeners.add(() => { finish() })
      const fallback = setTimeout(finish, CLOSE_FALLBACK_MS)
      fallback.unref?.()
      this.closeFallback = fallback
      const signalGroup = (signal: NodeJS.Signals): void => {
        try {
          if (process.platform !== 'win32' && this.child.pid !== undefined) process.kill(-this.child.pid, signal)
          else this.child.kill(signal)
        } catch {
          try { this.child.kill(signal) } catch { /* The process may already be gone. */ }
        }
      }
      try { this.child.stdin.end() } catch { /* ignore */ }
      signalGroup('SIGTERM')
      this.killTimer = setTimeout(() => { signalGroup('SIGKILL') }, KILL_GRACE_MS)
      this.killTimer.unref?.()
    })
    return this.closing
  }

  private finish(info: HarnessStdioExit): void {
    if (this.exitInfo !== undefined) return
    this.exitInfo = info
    if (this.killTimer !== undefined) clearTimeout(this.killTimer)
    if (this.closeFallback !== undefined) { clearTimeout(this.closeFallback); this.closeFallback = undefined }
    for (const listener of [...this.exitListeners]) listener(info)
  }
}

export function spawnLocalHarnessStdio(argv: string[], options: LocalHarnessStdioOptions): HarnessStdio {
  return new LocalHarnessStdio(argv, options)
}
