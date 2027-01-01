import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { killVerifiedTestProcess, posixPathForShell, posixShellAvailable, posixShellEnv, posixShellPath, runPosixSh, spawnPosixSh } from '../testing/posix-shell.ts'

describe('posix-shell test helper', () => {
  it('runs quoted hostile words with exact byte round-trip through stdin', () => {
    if (!posixShellAvailable) return
    const values = ["'", '\\', "\\'", 'a b', '\n', '`id`', '$HOME', '"', '\u4e2d\u6587', '\u{1F680}']
    const quote = (v: string): string => "'" + v.split("'").join("'\\''") + "'"
    const script = "printf '%s\\0' " + values.map(quote).join(' ')
    const res = runPosixSh(script)
    expect(res.status).toBe(0)
    expect(res.stderr.toString('utf8')).toBe('')
    expect(res.stdout).toEqual(Buffer.from(values.join('\0') + '\0', 'utf8'))
  })

  it('passes script arguments and child stdin payload without mixing them', () => {
    if (!posixShellAvailable) return
    const script = 'printf "%s|%s|" "$1" "$2"; cat'
    const res = runPosixSh(script, { args: ['one', 'two words'], input: 'payload\nline2' })
    expect(res.status).toBe(0)
    expect(res.stdout.toString('utf8')).toBe('one|two words|payload\nline2')
  })

  it('puts Git usr/bin ahead of ambient PATH and normalizes HOME on Windows and passes env through otherwise', () => {
    // Given a base PATH split across case variants and a fixture HOME, When posixShellEnv runs,
    // Then Windows merges and normalizes PATH/HOME while non-Windows (or missing Git sh) merges plain keys.
    const env = posixShellEnv({ HOME: 'C:\\Users\\tester' }, { PATH: 'C:\\other', Path: 'C:\\windows\\system32' })
    if (process.platform === 'win32' && posixShellAvailable) {
      expect(env.Path).toBeUndefined()
      expect(typeof env.PATH).toBe('string')
      expect(env.HOME).toBe('C:/Users/tester')
      const entries = String(env.PATH).split(';')
      expect(entries[0]).toContain('usr\\bin')
      expect(entries.some(e => e.toLowerCase() === 'c:\\other')).toBe(true)
      expect(entries.some(e => e.toLowerCase() === 'c:\\windows\\system32')).toBe(true)
      expect(env.MSYS).toBe('disable_pcon')
      expect(posixShellEnv({ MSYS: 'disable_pcon' }, {}).MSYS).toBe('disable_pcon')
    } else {
      expect(env).toEqual({ PATH: 'C:\\other', Path: 'C:\\windows\\system32', HOME: 'C:\\Users\\tester' })
    }
  })

  it('keeps an explicit fixture PATH ahead of Git tool directories on Windows and ahead of ambient on POSIX', () => {
    // Given an explicit fixture PATH over an ambient PATH, When posixShellEnv merges them,
    // Then Windows keeps fixture, Git tools and ambient in that order while non-Windows keeps env's PATH.
    const env = posixShellEnv({ PATH: 'C:\\fixture-bin' }, { PATH: 'C:\\ambient-bin' })
    if (process.platform === 'win32' && posixShellAvailable) {
      const entries = String(env.PATH).split(';')
      expect(entries[0]).toBe('C:\\fixture-bin')
      expect(entries).toContain('C:\\ambient-bin')
      const usrBinIndex = entries.findIndex(e => /usr\\bin$/i.test(e))
      expect(usrBinIndex).toBeGreaterThan(0)
      expect(entries.indexOf('C:\\ambient-bin')).toBeGreaterThan(usrBinIndex)
    } else {
      expect(env).toEqual({ PATH: 'C:\\fixture-bin' })
    }
  })

  it('posixPathForShell uses forward slashes only on Windows', () => {
    expect(posixPathForShell('a\\b')).toBe(process.platform === 'win32' ? 'a/b' : 'a\\b')
  })

  it('spawnPosixSh supports interactive persistent stdin until closed', async () => {
    if (!posixShellAvailable) return
    const child = spawnPosixSh('while IFS= read -r line; do printf "got:%s\\n" "$line"; done')
    const chunks: string[] = []
    child.stdout.on('data', (c: Buffer) => chunks.push(c.toString('utf8')))
    child.stdin.write('first\n')
    child.stdin.write('second\n')
    child.stdin.end()
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    expect(code).toBe(0)
    expect(chunks.join('')).toBe('got:first\ngot:second\n')
  })

  it('round-trips carriage return bytes generated via printf', () => {
    if (!posixShellAvailable) return
    const script = 'cr=$(printf \'\\r\')\nprintf \'%s\' "alpha${cr}beta"'
    const res = runPosixSh(script)
    expect(res.status).toBe(0)
    expect(res.stdout).toEqual(Buffer.from('alpha\rbeta', 'utf8'))
  })

  it('kills only a spawned test process whose command line matches the marker and never self', async () => {
    expect(killVerifiedTestProcess(process.pid, 'anything')).toEqual({ killed: false })
    const marker = `dsh-posix-kill-marker-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume(); process.send(process.argv[1])', marker], {
      stdio: ['pipe', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    })
    try {
      const [ready] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) })
      expect(ready).toBe(marker)
      expect(killVerifiedTestProcess(child.pid ?? 0, 'wrong-marker-not-in-command-line')).toEqual({ killed: false })
      expect(child.exitCode).toBe(null)
      const closed = once(child, 'close')
      expect(killVerifiedTestProcess(child.pid ?? 0, marker)).toEqual({ killed: true })
      await closed
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  })

  it('posixShellPath exists when a POSIX shell is available', () => {
    expect(existsSync(posixShellPath())).toBe(posixShellAvailable)
  })
})
