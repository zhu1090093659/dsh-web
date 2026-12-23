import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import { runPosixSh } from '../../../shared/testing/posix-shell.ts'
import type { SshEngine, StreamExecResult } from '../src/engine.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'

const tempDirs: string[] = []
const managers: RemoteProjectsManager[] = []

afterEach(() => {
  for (const m of managers.splice(0)) {
    try { m.dispose() } catch { /* already disposed */ }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-cancel-marker-'))
  tempDirs.push(dir)
  return dir
}

function streamOk(stdout: string): StreamExecResult {
  return {
    success: true,
    exitCode: 0,
    timedOut: false,
    cancelled: false,
    stdout: Buffer.from(stdout, 'utf8'),
    stderr: '',
    durationMs: 1,
    truncated: false,
  }
}

describe('detached turn cancel marker integration', () => {
  it('operator cancelling a not-yet-started detached session writes a durable session marker and reports cancellation accepted', async () => {
    // Given a temporary dshHome with no running detached turn status files
    const root = makeTempDir()
    const dshHome = join(root, 'dsh-home')
    const store = new RemoteProjectsConfigStore(join(root, 'projects.json'), join(root, 'cache.json'))
    store.patchDevice({ alias: 'lab1', enabled: true, dshHome })
    const engine = {
      execStream: async (_alias: string, command: string): Promise<StreamExecResult> => {
        const res = runPosixSh(command, { timeoutMs: 15_000 })
        return {
          success: res.status === 0,
          exitCode: res.status ?? 1,
          timedOut: false,
          cancelled: false,
          stdout: res.stdout,
          stderr: res.stderr.toString('utf8'),
          durationMs: 1,
          truncated: false,
        }
      },
    }
    const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
    managers.push(manager)
    const sessionIds = ['session-alpha-1', 'session-beta-2', 'session_gamma-3']

    // When cancelling each session by sessionId before status.json exists and inspecting session-cancels
    const results = sessionIds.map(sessionId => manager.cancelDetachedSession('lab1', sessionId))
    const markerDir = join(dshHome, 'dsh-ssh-turns', 'session-cancels')
    const markerFiles = readdirSync(markerDir).filter(name => name.endsWith('.json'))

    // Then every cancel resolves true and each marker is a mode-0600 file bound to its own sessionId
    const flags = await Promise.all(results)
    expect(flags).toEqual([true, true, true])
    await expect(manager.cancelDetachedSession('lab1', 'bad:session')).resolves.toBe(false)
      expect(markerFiles.length).toBe(3)
      const marked = new Set<string>()
      for (const name of markerFiles) {
        const full = join(markerDir, name)
        if (process.platform !== 'win32') expect(statSync(full).mode & 0o777).toBe(0o600)
        const parsed = JSON.parse(readFileSync(full, 'utf8')) as { sessionId?: unknown }
        if (typeof parsed.sessionId !== 'string') throw new Error('marker missing sessionId')
        marked.add(parsed.sessionId)
      }
    expect([...marked].sort()).toEqual([...sessionIds].sort())
  })

  it('operator parsing detached cancel responses counts durable markers and signalled pids while rejecting failed envelopes', async () => {
    // Given randomized CANCEL stdout envelopes across ok/signalled/markerWritten combinations
    const prng = createPrng(0xc4c3e101)
    const outcomes: Array<{ body: Record<string, unknown>; stdoutText: string; expected: boolean }> = []
    for (let i = 0; i < 240; i += 1) {
      const okValue = prng.pick([true, true, false, undefined, 'true'])
      const signalCount = prng.int(0, 3)
      const markerWritten = prng.pick([true, false, undefined])
      const body: Record<string, unknown> = { signalled: Array.from({ length: signalCount }, (_, k) => 1000 + k) }
      if (okValue !== undefined) body.ok = okValue
      if (markerWritten !== undefined) body.markerWritten = markerWritten
      const okTrue = okValue === true
      const expected = okTrue && (signalCount > 0 || markerWritten === true)
      outcomes.push({ body, stdoutText: JSON.stringify(body), expected })
    }

    // When cancelDetachedSession consumes each envelope through signalDetachedTurns
    for (const item of outcomes) {
      const root = makeTempDir()
      const store = new RemoteProjectsConfigStore(join(root, 'projects.json'), join(root, 'cache.json'))
      store.patchDevice({ alias: 'lab1', enabled: true, dshHome: join(root, 'dsh-home') })
      const stdoutText = item.stdoutText
      const engine = {
        execStream: async (): Promise<StreamExecResult> => streamOk(stdoutText),
      }
      const manager = new RemoteProjectsManager(engine as unknown as SshEngine, { store })
      managers.push(manager)
      // Then the boolean result matches count > 0 or markerWritten === true under ok === true
      expect(await manager.cancelDetachedSession('lab1', 'sess-pbt')).toBe(item.expected)
    }
  })
})
