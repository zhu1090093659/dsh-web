import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import { runPosixSh } from '../../../shared/testing/posix-shell.ts'
import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessSshExecChannel, HarnessSshFace } from '../src/host/harness-ssh.ts'
import { createHarnessSessionTransport } from '../src/host/harness-session-transport.ts'
import { harnessShellJoin, harnessShellQuote } from '../src/host/harness-shell.ts'
import { fakeProfile } from './harness-helpers.ts'

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function makeFakeChannel(): HarnessSshExecChannel {
  let closed = false
  return {
    write: () => !closed,
    end: () => { closed = true },
    close: () => { closed = true },
    get closed() { return closed },
    onData: () => undefined,
    onStderr: () => undefined,
    onError: () => undefined,
    onClose: () => undefined,
  }
}

function makeLaunchAdapter(argv: string[]): HarnessAdapter {
  return {
    id: 'fake-ssh-pbt',
    label: 'Fake SSH PBT',
    description: 'property test adapter',
    defaultCommand: argv[0] ?? 'echo',
    invocation: () => ({ argv }),
    interpret: () => ({ ok: true, text: '' }),
    protocol: { kind: 'acp', launch: () => ({ argv }) },
  }
}

describe('openSsh launch gate property tests', () => {
  it('operator opening remote sessions rejects hostile env keys and option-like commands before mkdir and upload', async () => {
    // Given seeded mixtures of valid and hostile env keys, quoted values and command names
    const rng = createPrng(0x0e0f00d1)
    const validKeys = ['A', '_X', 'key_1', 'Z9', '__proto__', 'lower_case']
    const hostileKeys = ['', '1A', 'A B', 'FOO=bar', 'BAD\nKEY', 'BAD\rKEY', 'A;B', 'A$(id)', 'A-B', 'A\tB', 'A`B', '-X']
    const validArgv = [['echo'], ['./run', 'a b'], ['/bin/sh', '-c', 'printf ok'], ['cli-tool', '--flag=1']]
    const hostileArgv = [['-evil'], ['--help'], ['-'], ['   ']]
    let validRuns = 0
    let invalidRuns = 0
    let shellRoundTrips = 0
    for (let trial = 0; trial < 240; trial += 1) {
      const entries = new Map<string, string>()
      const envCount = rng.int(0, 4)
      for (let k = 0; k < envCount; k += 1) {
        const key = rng.bool(0.7) ? rng.pick(validKeys) : rng.pick(hostileKeys)
        const value = 'v' + String(rng.int(0, 999)) + String.fromCharCode(39, 10, 36, 96, 34, 92) + rng.pick(['x', '\u4e2d', ''])
        entries.set(key, value)
      }
      const env = Object.fromEntries(entries)
      const envValid = Object.keys(env).every(k => KEY_RE.test(k))
      const useBadArgv = rng.bool(0.2)
      const argv = useBadArgv ? rng.pick(hostileArgv) : rng.pick(validArgv)
      const argvValid = (argv[0] ?? '').trim() !== '' && !(argv[0] ?? '').startsWith('-')
      const expectedValid = envValid && argvValid
      const execCommands: string[] = []
      const uploadedScripts: string[] = []
      const uploadedLocalPaths: string[] = []
      const uploadedRemotePaths: string[] = []
      let channelsOpened = 0
      const face: HarnessSshFace = {
        hosts: { list: () => [{ alias: 'dev' }], find: alias => (alias === 'dev' ? { alias } : undefined) },
        exec: async (_alias, command) => {
          execCommands.push(command)
          if (command === 'printf %s "$HOME"') return { success: true, exitCode: 0, timedOut: false, stdout: '/home/tester\n', stderr: '' }
          return { success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '' }
        },
        upload: async (_alias, localPath, remotePath) => {
          uploadedLocalPaths.push(localPath)
          uploadedRemotePaths.push(remotePath)
          uploadedScripts.push(readFileSync(localPath, 'utf8'))
          return { bytes: uploadedScripts[uploadedScripts.length - 1]!.length, remotePath }
        },
        openChannel: async () => {
          channelsOpened += 1
          return makeFakeChannel()
        },
      }
      const profile = fakeProfile({ transport: 'ssh', sshHost: 'dev', cwd: '/home/tester/work', env })
      const adapter = makeLaunchAdapter(argv)
      const transport = createHarnessSessionTransport({ ssh: () => face })
      // When opening the SSH session transport
      const result = await transport.open(profile, adapter, { baseCwd: '/' })
        .then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
      // Then gate rejects before mkdir/upload with exact errors, or builds an exact script that shell round-trips
      if (!expectedValid) {
        expect(result.ok).toBe(false)
        if (!result.ok) {
          const msg = result.error instanceof Error ? result.error.message : String(result.error)
          if (!argvValid) {
            if ((argv[0] ?? '').trim() === '') expect(msg).toContain('no command')
            else expect(msg).toContain('option-like command name')
          } else expect(msg).toContain('is not a variable name')
        }
        expect(execCommands).toEqual(['printf %s "$HOME"'])
        expect(uploadedScripts).toEqual([])
        expect(uploadedLocalPaths).toEqual([])
        expect(channelsOpened).toBe(0)
        invalidRuns += 1
      } else {
        expect(result.ok).toBe(true)
        expect(channelsOpened).toBe(1)
        expect(uploadedScripts).toHaveLength(1)
        const remoteDir = uploadedRemotePaths[0]!.slice(0, -'/session.sh'.length)
        const envEntries = Object.entries(env)
        const expectedExports = envEntries.map(([k, v]) => 'export ' + k + '=' + harnessShellQuote(v))
        const expectedScript = [
          'umask 077',
          'cd ' + harnessShellQuote('/home/tester/work') + ' || exit 125',
          'export PATH="$HOME/.local/bin:$HOME/Library/pnpm/bin:$HOME/Library/pnpm:$HOME/.volta/bin:$HOME/.fnm/current/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/Library/Application Support/fnm/aliases/default/bin:$HOME/.npm-global/bin:$HOME/.local/share/pnpm:$HOME/.local/share/pnpm/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.asdf/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"',
          'for _d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.local/share/fnm/node-versions"/*/installation/bin "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin; do',
          '  if [ -x "$_d/node" ]; then PATH="$_d:$PATH"; fi',
          'done',
          'export PATH',
          ...expectedExports,
          'echo $$ > ' + harnessShellQuote(remoteDir + '/pid'),
          'exec ' + harnessShellJoin(argv),
        ].join('\n') + '\n'
        expect(uploadedScripts[0]).toBe(expectedScript)
        expect(uploadedLocalPaths.every(p => !existsSync(p))).toBe(true)
        if (validRuns % 5 === 0) {
          const keys = envEntries.map(([k]) => k)
          const probeScript = expectedExports.join('\n') + '\n' + keys.map(k => 'printf "%s\\0" "$' + k + '"').join('\n')
          const result = runPosixSh(probeScript)
          expect(result.status).toBe(0)
          const decoded = result.stdout.toString('utf8').split('\u0000')
          decoded.pop()
          expect(decoded).toEqual(envEntries.map(([, v]) => v))
          shellRoundTrips += 1
        }
        validRuns += 1
      }
    }
    expect(validRuns).toBeGreaterThan(50)
    expect(invalidRuns).toBeGreaterThan(50)
    expect(shellRoundTrips).toBeGreaterThan(10)
  })
})
