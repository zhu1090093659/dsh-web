import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentsError } from '../core/errors.ts'
import type { HarnessProfile } from '../protocol.ts'
import type { HarnessAdapter } from './harness-adapter.ts'
import type { HarnessStdio, HarnessStdioExit } from './harness-driver.ts'
import type { HarnessSshExecChannel, HarnessSshFace } from './harness-ssh.ts'
import { harnessEnvironment, resolveHarnessCwd } from './harness-runner.ts'
import { assertSshLaunchCommand, harnessShellJoin, harnessShellQuote } from './harness-shell.ts'
import { spawnLocalHarnessStdio, type LocalHarnessStdioOptions } from './harness-stdio-local.ts'

const REMOTE_SESSIONS_RELATIVE = '/.dsh/dsh-agents/harness-sessions'

/** Non-interactive SSH sh skips login rc files; prepend common CLI and Node install directories. */
const REMOTE_HARNESS_PATH_SETUP = [
  'export PATH="$HOME/.local/bin:$HOME/Library/pnpm/bin:$HOME/Library/pnpm:$HOME/.volta/bin:$HOME/.fnm/current/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/Library/Application Support/fnm/aliases/default/bin:$HOME/.npm-global/bin:$HOME/.local/share/pnpm:$HOME/.local/share/pnpm/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.asdf/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'for _d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.local/share/fnm/node-versions"/*/installation/bin "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin; do',
  '  if [ -x "$_d/node" ]; then PATH="$_d:$PATH"; fi',
  'done',
  'export PATH',
].join('\n')
const REMOTE_KILL_TIMEOUT_MS = 5_000
const REMOTE_KILL_GRACE_MS = 1_500
const REMOTE_CLOSE_FALLBACK_MS = 7_000
const REMOTE_CLEANUP_BUDGET_MS = 2_500

export interface HarnessSessionTransportOpen {
  cwd: string
  stdio: HarnessStdio
}

export interface HarnessSessionTransport {
  open(profile: HarnessProfile, adapter: HarnessAdapter, input: { baseCwd: string }): Promise<HarnessSessionTransportOpen>
}

export interface HarnessSessionTransportOptions {
  ssh?: () => HarnessSshFace | undefined
  spawnLocal?: (argv: string[], options: LocalHarnessStdioOptions) => HarnessStdio
}

function remoteCwd(profileCwd: string | undefined, remoteHome: string): string {
  const trimmed = profileCwd?.trim() ?? ''
  if (trimmed === '') return remoteHome
  if (trimmed.startsWith('/')) return trimmed
  return remoteHome.replace(/\/+$/, '') + '/' + trimmed
}

function killScript(pidFile: string, signal: 'TERM' | 'KILL'): string {
  const quoted = harnessShellQuote(pidFile)
  return 'p=$(cat ' + quoted + ' 2>/dev/null); if [ -n "$p" ]; then kill -' + signal + ' -"$p" 2>/dev/null || kill -' + signal + ' "$p" 2>/dev/null || true; fi'
}

class SshHarnessStdio implements HarnessStdio {
  private readonly channel: HarnessSshExecChannel
  private readonly face: HarnessSshFace
  private readonly alias: string
  private readonly directory: string
  private readonly pidFile: string
  private readonly dataListeners = new Set<(chunk: Buffer) => void>()
  private readonly stderrListeners = new Set<(chunk: Buffer) => void>()
  private readonly exitListeners = new Set<(info: HarnessStdioExit) => void>()
  private stderrTail = ''
  private exitInfo: HarnessStdioExit | undefined
  private closing: Promise<void> | undefined

  constructor(face: HarnessSshFace, alias: string, directory: string, channel: HarnessSshExecChannel) {
    this.face = face
    this.alias = alias
    this.directory = directory
    this.pidFile = directory + '/pid'
    this.channel = channel
    channel.onData((chunk) => { for (const listener of [...this.dataListeners]) listener(chunk) })
    channel.onStderr((chunk) => {
      const text = chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-4096)
      for (const listener of [...this.stderrListeners]) listener(chunk)
    })
    channel.onClose((code) => { this.finish({ code }) })
    channel.onError((error) => { this.finish({ code: null, error: error.message }) })
  }

  get exited(): boolean { return this.exitInfo !== undefined }

  get exitCode(): number | null { return this.exitInfo?.code ?? null }

  get exitSignal(): string | null { return this.exitInfo?.signal ?? null }

  write(data: string): void {
    if (this.exitInfo !== undefined) throw new Error('the remote harness session is no longer running')
    this.channel.write(data)
  }

  onData(listener: (chunk: Buffer) => void): () => void {
    this.dataListeners.add(listener)
    return () => { this.dataListeners.delete(listener) }
  }

  onStderr(listener: (chunk: Buffer) => void): () => void {
    if (this.stderrTail !== '') listener(Buffer.from(this.stderrTail, 'utf8'))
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
    this.closing = this.closeRemote()
    return this.closing
  }

  private async killAndClose(): Promise<void> {
    if (this.exitInfo !== undefined) return
    try { this.channel.end() } catch { /* ignore */ }
    try { await this.face.exec(this.alias, killScript(this.pidFile, 'TERM'), { timeoutMs: REMOTE_KILL_TIMEOUT_MS }) } catch { /* ignore */ }
    const exited = await this.waitExit(REMOTE_KILL_GRACE_MS)
    if (!exited) {
      try { await this.face.exec(this.alias, killScript(this.pidFile, 'KILL'), { timeoutMs: REMOTE_KILL_TIMEOUT_MS }) } catch { /* ignore */ }
      await this.waitExit(800)
    }
    try { this.channel.close() } catch { /* ignore */ }
    this.finish({ code: this.exitCode })
  }

  private async closeRemote(): Promise<void> {
    let fallback: NodeJS.Timeout | undefined
    const timeout = new Promise<void>((resolve) => {
      fallback = setTimeout(() => {
        this.finish({ code: this.exitCode })
        try { this.channel.end() } catch { /* ignore */ }
        try { this.channel.close() } catch { /* ignore */ }
        resolve()
      }, REMOTE_CLOSE_FALLBACK_MS)
      fallback.unref?.()
    })
    try {
      await Promise.race([this.killAndClose(), timeout])
    } finally {
      if (fallback !== undefined) clearTimeout(fallback)
    }
    let cleanupTimer: NodeJS.Timeout | undefined
    const cleanupTimeout = new Promise<void>((resolve) => {
      cleanupTimer = setTimeout(resolve, REMOTE_CLEANUP_BUDGET_MS)
      cleanupTimer.unref?.()
    })
    try {
      await Promise.race([
        this.face.exec(this.alias, 'rm -rf ' + harnessShellQuote(this.directory), { timeoutMs: REMOTE_KILL_TIMEOUT_MS }).catch(() => undefined),
        cleanupTimeout,
      ])
    } finally {
      if (cleanupTimer !== undefined) clearTimeout(cleanupTimer)
    }
  }

  private waitExit(ms: number): Promise<boolean> {
    if (this.exitInfo !== undefined) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let done = false
      const finish = (value: boolean): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.exitListeners.delete(listener)
        resolve(value)
      }
      const listener = (): void => { finish(true) }
      this.exitListeners.add(listener)
      const timer = setTimeout(() => { finish(false) }, ms)
      timer.unref?.()
    })
  }

  private finish(info: HarnessStdioExit): void {
    if (this.exitInfo !== undefined) return
    this.exitInfo = info
    for (const listener of [...this.exitListeners]) listener(info)
  }
}

async function openSsh(profile: HarnessProfile, adapter: HarnessAdapter, face: HarnessSshFace): Promise<HarnessSessionTransportOpen> {
  if (typeof face.upload !== 'function' || typeof face.openChannel !== 'function') {
    throw new AgentsError('harness-ssh-unavailable', 'the dsh-ssh service offers no interactive channel, so an ssh harness session cannot run')
  }
  const alias = profile.sshHost
  if (alias === undefined || alias.trim() === '') throw new AgentsError('harness-ssh-host-unknown', 'this harness profile names no dsh-ssh host alias')
  if (face.hosts.find(alias) === undefined) throw new AgentsError('harness-ssh-host-unknown', 'the dsh-ssh host registry has no host called "' + alias + '"')
  const protocol = adapter.protocol
  if (protocol === undefined) throw new Error('the harness adapter declares no persistent streaming protocol')
  const home = await face.exec(alias, 'printf %s "$HOME"', { timeoutMs: 10_000 })
  const remoteHome = home.stdout.trim()
  if (!home.success || home.exitCode !== 0 || remoteHome === '' || remoteHome.includes('\n') || !remoteHome.startsWith('/')) {
    throw new Error('the ssh harness session could not resolve the remote home directory: ' + (home.error ?? 'exit ' + String(home.exitCode)))
  }
  const cwd = remoteCwd(profile.cwd, remoteHome)
  const directory = remoteHome.replace(/\/+$/, '') + REMOTE_SESSIONS_RELATIVE + '/' + randomUUID()
  const launch = protocol.launch(profile)
  assertSshLaunchCommand(profile.env, launch.argv)
  const lines = ['umask 077', 'cd ' + harnessShellQuote(cwd) + ' || exit 125', REMOTE_HARNESS_PATH_SETUP]
  for (const [key, value] of Object.entries(profile.env ?? {})) lines.push('export ' + key + '=' + harnessShellQuote(value))
  lines.push('echo $$ > ' + harnessShellQuote(directory + '/pid'))
  lines.push('exec ' + harnessShellJoin(launch.argv))
  const script = lines.join('\n') + '\n'
  try {
    const made = await face.exec(alias, 'umask 077 && mkdir -p ' + harnessShellQuote(directory) + ' && chmod 700 ' + harnessShellQuote(directory), { timeoutMs: 10_000 })
    if (!made.success || made.exitCode !== 0) throw new Error('the remote session directory could not be created: ' + (made.error ?? 'exit ' + String(made.exitCode)))
    const scratch = mkdtempSync(join(tmpdir(), 'dsh-agents-session-'))
    try {
      const localPath = join(scratch, 'session.sh')
      writeFileSync(localPath, script, { encoding: 'utf8', mode: 0o600 })
      await face.upload(alias, localPath, directory + '/session.sh')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
    const scriptPath = harnessShellQuote(directory + '/session.sh')
    const launchCommand = 'chmod 600 ' + scriptPath + ' && if setsid --wait true >/dev/null 2>&1; then exec setsid --wait sh ' + scriptPath + '; else exec sh ' + scriptPath + '; fi'
    const channel = await face.openChannel(alias, launchCommand)
    return { cwd, stdio: new SshHarnessStdio(face, alias, directory, channel) }
  } catch (error) {
    try { await face.exec(alias, 'rm -rf ' + harnessShellQuote(directory), { timeoutMs: 10_000 }) } catch { /* best-effort cleanup */ }
    throw error
  }
}

/** Opens the transport-specific stdio of one persistent harness session. */
export function createHarnessSessionTransport(options: HarnessSessionTransportOptions): HarnessSessionTransport {
  const spawnLocal = options.spawnLocal ?? spawnLocalHarnessStdio
  return {
    async open(profile, adapter, input) {
      const protocol = adapter.protocol
      if (protocol === undefined) throw new Error('the harness adapter declares no persistent streaming protocol')
      if (profile.transport === 'ssh') {
        const face = options.ssh?.()
        if (face === undefined) throw new AgentsError('harness-ssh-unavailable', 'the dsh-ssh service is not available, so an ssh harness session cannot run')
        return await openSsh(profile, adapter, face)
      }
      const cwd = resolveHarnessCwd(profile.cwd, input.baseCwd)
      const launch = protocol.launch(profile)
      if (launch.argv.length === 0 || launch.argv[0].trim() === '') throw new Error('the harness adapter returned no command')
      const stdio = spawnLocal(launch.argv, { cwd, env: harnessEnvironment(profile) })
      return { cwd, stdio }
    },
  }
}
