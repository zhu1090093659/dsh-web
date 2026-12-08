/**
 * Run the user's ProxyCommand with Host privileges and expose its stdio as the
 * ssh2 transport, matching ssh(1)'s trust for the same configuration line.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { Duplex } from 'node:stream'


export interface ProxyTarget {
  host: string
  port: number
  user: string
  /** Host alias used by OpenSSH's `%n` token. */
  alias: string
}


const MAX_STDERR = 4096


const KILL_GRACE_MS = 2_000

/** Expand ProxyCommand tokens; unknown `%X` sequences remain verbatim. */
export function expandProxyTokens(command: string, target: ProxyTarget): string {
  return command.replace(/%[hprn%]/g, token => {
    switch (token) {
      case '%h': return target.host
      case '%p': return String(target.port)
      case '%r': return target.user
      case '%n': return target.alias
      default: return '%'
    }
  })
}


interface SpawnSpec {
  file: string
  args: string[]
  /** cmd.exe requires the command as one verbatim argument, matching Node's shell recipe. */
  windowsVerbatimArguments?: boolean
}

/** Use the user's shell with `-c` on POSIX and cmd.exe with verbatim arguments on Windows. */
function spawnSpec(command: string): SpawnSpec {
  if (process.platform === 'win32') {
    return {
      file: process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', '"' + command + '"'],
      windowsVerbatimArguments: true,
    }
  }
  return { file: process.env.SHELL ?? '/bin/sh', args: ['-c', command] }
}


export interface ProxyCommandProcess {

  stream: Duplex
  /** Spawned shell; ending the transport kills it and, on POSIX, its process group. */
  child: ChildProcess
}

/**
 * Bridge the command's stdio into a Duplex. Destroy it with exit status and
 * stderr tail on spawn failure or pre-handshake exit instead of waiting for
 * ssh2's ready timeout.
 */
export function startProxyCommand(rawCommand: string, target: ProxyTarget): ProxyCommandProcess {
  const command = expandProxyTokens(rawCommand, target)
  const spec = spawnSpec(command)
  const child = spawn(spec.file, spec.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(spec.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    // A POSIX process group makes chained clients die with the transport instead of leaking.
    ...(process.platform === 'win32' ? {} : { detached: true }),
  })

  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR)
  })

  let killed = false
  let exited = false
  let escalateTimer: ReturnType<typeof setTimeout> | undefined
  const clearEscalate = (): void => {
    if (escalateTimer === undefined) return
    clearTimeout(escalateTimer)
    escalateTimer = undefined
  }
  const kill = (): void => {
    if (killed || exited || child.exitCode !== null || child.signalCode !== null) return
    killed = true
    const pid = child.pid
    const group = process.platform !== 'win32' && pid !== undefined
    try {
      if (group) process.kill(-pid, 'SIGTERM')
      else child.kill()
    } catch { /* already gone */ }
    escalateTimer = setTimeout(() => {
      escalateTimer = undefined
      if (exited || child.exitCode !== null || child.signalCode !== null) return
      try {
        if (group) process.kill(-pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch { /* already gone */ }
    }, KILL_GRACE_MS)
    escalateTimer.unref()
  }

  function formatExitError(code: number | null, signal: NodeJS.Signals | null, stderrDetail: string): Error {
    const status = signal !== null ? 'signal ' + signal : 'code ' + String(code ?? 'unknown')
    const detail = stderrDetail.trim()
    return new Error('ProxyCommand exited (' + status + ')' + (detail === '' ? '' : ': ' + detail))
  }

  const stream = new Duplex({
    read() {
      child.stdout?.resume()
    },
    write(chunk, _encoding, callback) {
      const stdin = child.stdin
      if (stream.destroyed || stdin === null || stdin.destroyed) {
        callback(new Error('ProxyCommand stdin is already closed'))
        return
      }
      stdin.write(chunk, (err) => {
        if (!err) {
          callback()
          return
        }
        if ((child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null) {
          const exitErr = formatExitError(child.exitCode, child.signalCode, stderr)
          fail(exitErr)
          callback(exitErr)
          return
        }
        let resolved = false
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          if (resolved) return
          resolved = true
          clearTimeout(timer)
          const exitErr = (code !== null && code !== 0) || signal !== null
            ? formatExitError(code, signal, stderr)
            : new Error('ProxyCommand transport write failed: ' + err.message)
          fail(exitErr)
          callback(exitErr)
        }
        const timer = setTimeout(() => {
          if (resolved) return
          resolved = true
          child.removeListener('exit', onExit)
          const transportErr = new Error('ProxyCommand transport write failed: ' + err.message)
          fail(transportErr)
          callback(transportErr)
        }, 200)
        timer.unref()
        child.once('exit', onExit)
      })
    },
    final(callback) {
      const stdin = child.stdin
      if (stdin === null || stdin.destroyed) {
        callback()
        return
      }
      stdin.end((err?: Error | null) => {
        if (err) callback(new Error('ProxyCommand transport close failed: ' + err.message))
        else callback()
      })
    },
    destroy(error, callback) {
      kill()
      callback(error)
    },
  })

  // Keep a pre-ownership error listener so an early stream error cannot become unhandled.
  stream.on('error', () => { /* surfaced through the ssh2 client */ })

  let failed = false
  const fail = (error: Error): void => {
    if (failed || stream.destroyed) return
    failed = true
    stream.destroy(error)
  }

  // Report clean EOF only after stdout ends and the process exits successfully; otherwise surface its status and stderr.
  let stdoutEnded = false
  const finishIfClean = (): void => {
    if (exited && stdoutEnded && !failed && !stream.destroyed) stream.push(null)
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    if (stream.push(chunk) === false) child.stdout?.pause()
  })
  child.stdout?.on('end', () => {
    stdoutEnded = true
    finishIfClean()
  })
  child.stdout?.on('error', (error: Error) => {
    fail(new Error('ProxyCommand stdout error: ' + error.message))
  })
  let stdinErrorPending = false
  child.stdin?.on('error', (error: Error) => {
    // Early proxy exit can close stdin and emit EPIPE; keep it from becoming unhandled.
    if ((child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null) {
      fail(formatExitError(child.exitCode, child.signalCode, stderr))
      return
    }
    if (exited || child.exitCode !== null || stdinErrorPending || failed || stream.destroyed) return
    stdinErrorPending = true
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      stdinErrorPending = false
      clearTimeout(timer)
      if ((code !== null && code !== 0) || signal !== null) {
        fail(formatExitError(code, signal, stderr))
      }
    }
    const timer = setTimeout(() => {
      stdinErrorPending = false
      child.removeListener('exit', onExit)
      fail(new Error('ProxyCommand transport error: ' + error.message))
    }, 200)
    timer.unref()
    child.once('exit', onExit)
  })
  child.on('error', (error: Error) => {
    clearEscalate()
    fail(new Error('ProxyCommand could not start: ' + error.message))
  })
  child.on('exit', (code, signal) => {
    exited = true
    clearEscalate()
    if ((code !== null && code !== 0) || signal !== null) {
      fail(formatExitError(code, signal, stderr))
      return
    }
    finishIfClean()
  })

  return { stream, child }
}
