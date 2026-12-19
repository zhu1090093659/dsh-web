// Benchmark scenarios for the dsh-agents SSH harness runner hot paths.
// Fixtures are synthetic and deterministic: no network, no real SSH host, no credentials.

import { readFileSync } from 'node:fs'
import { SshHarnessRunner } from '../../packages/dsh-agents/src/host/harness-ssh.ts'
import { harnessShellJoin, harnessShellQuote } from '../../packages/dsh-agents/src/host/harness-shell.ts'
import { boundHarnessText, firstNonEmptyLine } from '../../packages/dsh-agents/src/host/harness-runner.ts'

const QUOTE_WORDS = [
  'plain',
  'a b',
  "c'd",
  '$HOME',
  '`id`',
  'x;y|z',
  '*?[]',
  '',
  '中文' + String.fromCodePoint(0x1f642),
  'line1\nline2',
  'tab\there',
  'back\\slash',
]

const BOUND_TEXT = ('前缀中' + String.fromCodePoint(0x1f642) + 'é second line with quotes and $vars ').repeat(40)

function execOk(stdout = '', stderr = '') {
  return { success: true, exitCode: 0, timedOut: false, stdout, stderr }
}

function benchProfile(overrides = {}) {
  return {
    id: 'bench-ssh',
    name: 'Bench SSH',
    adapter: 'bench',
    enabled: true,
    transport: 'ssh',
    sshHost: 'bench-host',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function benchAdapter(overrides = {}) {
  return {
    id: 'bench',
    label: 'Bench',
    description: 'Synthetic benchmark adapter',
    defaultCommand: 'bench-cli',
    invocation: (profile, input) => ({ argv: [profile.command?.trim() || 'bench-cli', '--cwd', input.cwd], stdin: input.prompt }),
    interpret: ({ stdout, exitCode }) => ({ ok: exitCode === 0, text: stdout }),
    ...overrides,
  }
}

const probeFace = {
  hosts: {
    list: () => [{ alias: 'bench-host' }],
    find: alias => (alias === 'bench-host' ? { alias } : undefined),
  },
  exec: async (_alias, command) => {
    if (command.startsWith("'bad'")) return { success: false, exitCode: 3, timedOut: false, stdout: '', stderr: 'probe failed line\n' + 'x'.repeat(5000) }
    if (command.startsWith("'slow'")) return { success: false, exitCode: null, timedOut: true, stdout: '', stderr: '' }
    return execOk('\n  bench-cli 1.2.3  \nextra line', '')
  },
  upload: async () => ({}),
}

const LOG_BODY = Buffer.from(('log-line-中文' + String.fromCodePoint(0x1f642) + '-0123456789\n').repeat(80_000), 'utf8')

function makeRunFace() {
  const uploads = new Map()
  return {
    uploads,
    face: {
      hosts: {
        list: () => [{ alias: 'bench-host' }],
        find: alias => (alias === 'bench-host' ? { alias } : undefined),
      },
      exec: async (_alias, command) => {
        if (command === 'printf %s "$HOME"') return execOk('/home/bench')
        if (command.startsWith('wc -c < ')) {
          const size = command.includes('stdout.log') ? LOG_BODY.length : 0
          return execOk(String(size) + '\n')
        }
        if (command.startsWith('tail -c +')) {
          const match = /^tail -c \+(\d+) .* \| head -c (\d+) \| base64$/.exec(command)
          if (match === null) return { success: false, exitCode: 2, timedOut: false, stdout: '', stderr: 'bad tail command' }
          const start = Number(match[1]) - 1
          const length = Number(match[2])
          return execOk(LOG_BODY.subarray(start, start + length).toString('base64') + '\n')
        }
        if (command.includes('state=')) return execOk('state=exited\n0\n')
        if (command.startsWith('kill -')) return execOk('')
        return execOk('4321\n')
      },
      upload: async (_alias, localPath, remotePath) => {
        uploads.set(remotePath.slice(remotePath.lastIndexOf('/') + 1), readFileSync(localPath, 'utf8'))
        return {}
      },
    },
  }
}

export const agentsScenarios = [
  {
    id: 'agents.shell.quote-join',
    description: 'harnessShellQuote and harnessShellJoin over 50,000 mixed metacharacter word lists',
    units: 50000,
    iterations: 10,
    run() {
      let total = 0
      for (let i = 0; i < 50000; i += 1) {
        const a = QUOTE_WORDS[i % QUOTE_WORDS.length]
        const b = QUOTE_WORDS[(i + 3) % QUOTE_WORDS.length]
        const c = QUOTE_WORDS[(i + 7) % QUOTE_WORDS.length]
        const group = [a, b, c, String(i)]
        total += harnessShellJoin(group).length + harnessShellQuote(a).length
      }
      return total
    },
  },
  {
    id: 'agents.text.bound',
    description: 'boundHarnessText across six byte caps plus firstNonEmptyLine on multi-byte text (20,000 rounds)',
    units: 20000,
    iterations: 10,
    run() {
      const caps = [0, 1, 63, 200, 1024, 4096]
      let total = 0
      for (let i = 0; i < 20000; i += 1) {
        const cap = caps[i % caps.length]
        total += boundHarnessText(BOUND_TEXT, cap).length + (firstNonEmptyLine(BOUND_TEXT)?.length ?? 0)
      }
      return total
    },
  },
  {
    id: 'agents.ssh.probe',
    description: 'SshHarnessRunner.probe over fake ssh face: version, long stderr failure and timeout (12,000 probes)',
    units: 12000,
    iterations: 10,
    async run() {
      const runner = new SshHarnessRunner({ ssh: () => probeFace })
      const adapter = benchAdapter()
      const commands = ['good', 'bad', 'slow']
      let okCount = 0
      for (let i = 0; i < 12000; i += 1) {
        const outcome = await runner.probe(benchProfile({ command: commands[i % commands.length] }), adapter)
        if (outcome.ok) okCount += 1
      }
      return okCount
    },
  },
  {
    id: 'agents.ssh.start-status',
    description: 'SshHarnessRunner.start over fake ssh face: command build, upload, status poll and multi-chunk base64 log fetch (20 runs)',
    units: 20,
    iterations: 5,
    async run() {
      const { face, uploads } = makeRunFace()
      const runner = new SshHarnessRunner({ ssh: () => face, pollIntervalMs: 0 })
      const adapter = benchAdapter({
        invocation: (profile, input) => ({ argv: ['bench-cli', '--cwd', input.cwd, 'arg with space', "quote'arg"], stdin: input.prompt }),
      })
      const profile = benchProfile({ cwd: 'work dir', env: { BENCH_ENV: 'v1' } })
      const keepAlive = setInterval(() => {}, 1000)
      try {
        let bytes = 0
        for (let i = 0; i < 20; i += 1) {
          const handle = await runner.start(profile, adapter, { prompt: 'bench prompt ' + String(i), cwd: '/' })
          const outcome = await handle.result
          if (!outcome.ok || uploads.get('cmd.sh') === undefined) throw new Error('benchmark ssh run failed: ' + String(outcome.error))
          bytes += outcome.text.length + uploads.get('cmd.sh').length
        }
        return bytes
      } finally {
        clearInterval(keepAlive)
      }
    },
  },
]
