/**
 * Keep the sshd stderr sink open for the child's lifetime: it writes a second
 * warning after serving starts, and closing early raises an unhandled
 * write-after-end that fails the suite.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type WriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'

/** Every spawned sshd, for orphan cleanup if the test process exits early. */
const spawned: ChildProcess[] = []

/** Bound one teardown step so a wedged sshd cannot hang the suite. */
const SHUTDOWN_TIMEOUT_MS = 2_000

/** Register exit before signaling so a fast exit cannot be missed; SIGKILL after the bound. */
async function killAndWait(child: ChildProcess): Promise<void> {
  const alreadyGone = child.exitCode !== null || child.signalCode !== null
  const exited = alreadyGone
    ? Promise.resolve()
    : once(child, 'exit', { signal: AbortSignal.timeout(SHUTDOWN_TIMEOUT_MS) }).then(() => undefined, () => undefined)
  if (!alreadyGone) {
    try { child.kill() } catch { /* already gone */ }
  }
  await exited
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }
}

/** Detach stderr before closing its sink so a late write cannot escape as write-after-end. */
async function closeSink(child: ChildProcess, logStream: WriteStream): Promise<void> {
  child.stderr?.unpipe(logStream)
  await new Promise<void>((resolve) => { logStream.end(() => resolve()) })
}


async function waitPort(port: number, timeoutMs: number, spawnError?: () => Error | undefined): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const error = spawnError?.()
    if (error !== undefined) throw error
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port })
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => { socket.destroy(); resolve(false) })
    })
    if (ok) return
    if (Date.now() > deadline) throw new Error('sshd did not start listening in time')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}


export class TestSshd {
  readonly port: number

  readonly clientKey: string

  readonly root: string
  private readonly process: ChildProcess
  private readonly dir: string
  /** The child's stderr sink, open until stop() confirms the child is gone. */
  private readonly logStream: WriteStream
  /** Shared teardown promise prevents concurrent stop() calls from racing. */
  private stopping: Promise<void> | undefined

  private constructor(
    port: number,
    clientKey: string,
    root: string,
    process: ChildProcess,
    dir: string,
    logStream: WriteStream,
  ) {
    this.port = port
    this.clientKey = clientKey
    this.root = root
    this.process = process
    this.dir = dir
    this.logStream = logStream
  }


  static async start(): Promise<TestSshd> {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-sshd-'))
    const root = join(dir, 'remote')
    mkdirSync(join(dir, 'etc'), { recursive: true })
    mkdirSync(join(dir, 'home', '.ssh'), { recursive: true })
    mkdirSync(root, { recursive: true })
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', join(dir, 'etc', 'host_key'), '-N', '', '-q'], { stdio: 'ignore' })
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', join(dir, 'client'), '-N', '', '-q'], { stdio: 'ignore' })
    const authorized = join(dir, 'home', '.ssh', 'authorized_keys')
    writeFileSync(authorized, readFileSync(join(dir, 'client.pub'), 'utf8'), 'utf8')
    chmodSync(authorized, 0o600)

    const port = 22_000 + Math.floor(Math.random() * 5_000)
    const config = [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${join(dir, 'etc', 'host_key')}`,
      `PidFile ${join(dir, 'sshd.pid')}`,
      `AuthorizedKeysFile ${authorized}`,
      'PasswordAuthentication no',
      'PubkeyAuthentication yes',
      'UsePAM no',
      'UsePrivilegeSeparation no',
      'StrictModes no',
      `AllowUsers ${process.env.USER}`,
      'Subsystem sftp internal-sftp',
      'LogLevel ERROR',
    ].join('\n')
    writeFileSync(join(dir, 'sshd_config'), config + '\n', 'utf8')
    const log = join(dir, 'sshd.log')
    const logStream = createWriteStream(log)
    const child = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    spawned.push(child)
    // Capture sshd stderr so startup failures remain diagnosable.
    child.stderr?.pipe(logStream)
    let spawnError: Error | undefined
    child.once('error', (error) => { spawnError = error })
    try {
      await waitPort(port, 8_000, () => spawnError !== undefined
        ? new Error(`failed to spawn /usr/sbin/sshd: ${spawnError.message}`)
        : undefined)
    } catch (error) {
      await killAndWait(child)
      await closeSink(child, logStream)
      let detail = ''
      try {
        detail = readFileSync(log, 'utf8').slice(0, 2000)
      } catch { /* no log */ }
      rmSync(dir, { recursive: true, force: true })
      throw new Error(`sshd failed to start: ${String(error)} ${detail}`, { cause: error })
    }
    // Leave the sink open because the child writes until stop() confirms it is gone.
    return new TestSshd(port, join(dir, 'client'), root, child, dir, logStream)
  }

  /** Stop sshd, then close the sink and remove the sandbox in that order. */
  stop(): Promise<void> {
    this.stopping ??= this.shutdown()
    return this.stopping
  }


  private async shutdown(): Promise<void> {
    await killAndWait(this.process)
    await closeSink(this.process, this.logStream)
    rmSync(this.dir, { recursive: true, force: true })
  }
}

// Best-effort orphan cleanup when the test process exits without stop().
process.on('exit', () => {
  for (const child of spawned) {
    try { child.kill() } catch { /* gone */ }
  }
})
