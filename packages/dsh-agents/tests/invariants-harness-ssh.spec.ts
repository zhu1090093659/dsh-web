import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng, forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { posixShellEnv, posixShellPath, runPosixSh } from '../../../shared/testing/posix-shell.ts'
import { AgentsError } from '../src/core/errors.ts'
import type { HarnessAdapter, HarnessOutputInput } from '../src/host/harness-adapter.ts'
import { SshHarnessRunner, type HarnessSshExecOptions, type HarnessSshExecResult, type HarnessSshFace } from '../src/host/harness-ssh.ts'
import { harnessShellJoin, harnessShellQuote } from '../src/host/harness-shell.ts'
import {
  HARNESS_DIAGNOSTIC_MAX_BYTES,
  HARNESS_STDERR_MAX_BYTES,
  HARNESS_STDOUT_MAX_BYTES,
  boundHarnessText,
  firstNonEmptyLine,
  interpretHarnessOutcome,
  type HarnessProbeOutcome,
  type HarnessRunOutcome,
} from '../src/host/harness-runner.ts'
import type { HarnessProfile } from '../src/protocol.ts'
import { fakeLocalPath, fakeProfile, fakeRemoteHome, makeFakeSshFace } from './harness-helpers.ts'

const NUL = String.fromCharCode(0)
const SMILE = String.fromCodePoint(0x1f642)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const WRAPPER_SCRIPT = 'umask 077\nsh cmd.sh\ncode=$?\nprintf \'%s\\n\' "$code" > exit.tmp\nmv exit.tmp exit\n'

const roots: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function execResult(partial: Partial<HarnessSshExecResult> = {}): HarnessSshExecResult {
  return { success: true, exitCode: 0, timedOut: false, stdout: '', stderr: '', ...partial }
}

function firstLineRef(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

function boundRef(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  const limit = Math.max(0, Math.floor(Number.isNaN(maxBytes) ? 0 : maxBytes))
  if (bytes.length <= limit) return text
  let end = limit
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8') + '...'
}

function remoteCwdRef(profileCwd: string | undefined, remoteHome: string): string {
  const trimmed = (profileCwd ?? '').trim()
  if (trimmed === '') return remoteHome
  if (trimmed.startsWith('/')) return trimmed
  let base = remoteHome
  while (base.endsWith('/')) base = base.slice(0, -1)
  return base + '/' + trimmed
}

function testAdapter(overrides: Partial<HarnessAdapter> = {}): HarnessAdapter {
  return {
    id: 'fake',
    label: 'Fake',
    description: 'Deterministic test adapter',
    defaultCommand: 'fake-cli',
    invocation: () => ({ argv: ['fake-cli'] }),
    interpret: ({ exitCode, stdout }) => ({ ok: exitCode === 0, text: stdout }),
    ...overrides,
  }
}

function sshProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return fakeProfile({ transport: 'ssh', sshHost: 'dev', ...overrides })
}

interface RecordedUpload {
  remotePath: string
  name: string
  content: string
}

interface ScriptedSshOptions {
  hosts?: readonly string[]
  home?: Partial<HarnessSshExecResult> | Error
  mkdir?: Partial<HarnessSshExecResult>
  uploadError?: Error
  launch?: Partial<HarnessSshExecResult> | Error
  polls?: Array<Partial<HarnessSshExecResult> | Error>
  killSuccess?: boolean
  onKill?: (command: string) => void
  logs?: { stdout?: Buffer; stderr?: Buffer }
  wcStdout?: Partial<HarnessSshExecResult>
  wcStderr?: Partial<HarnessSshExecResult>
  tailFail?: { stream: 'stdout' | 'stderr'; call: number; stderr?: string; throwError?: string }
  cleanupThrows?: boolean
  omitUpload?: boolean
}

function makeScriptedSsh(options: ScriptedSshOptions = {}) {
  const hostAliases = options.hosts ?? ['dev']
  const commands: string[] = []
  const execOptions: Array<HarnessSshExecOptions | undefined> = []
  const uploads: RecordedUpload[] = []
  const stdoutTails: string[] = []
  const stderrTails: string[] = []
  const pollQueue = [...(options.polls ?? [{ stdout: 'state=exited\n0\n' }])]
  const stdoutLog = options.logs?.stdout ?? Buffer.alloc(0)
  const stderrLog = options.logs?.stderr ?? Buffer.alloc(0)
  let statusCalls = 0

  const nextPoll = (): Partial<HarnessSshExecResult> | Error | undefined => {
    if (pollQueue.length > 1) return pollQueue.shift()
    return pollQueue[0]
  }

  const face: HarnessSshFace = {
    hosts: {
      list: () => hostAliases.map(alias => ({ alias })),
      find: alias => (hostAliases.includes(alias) ? { alias } : undefined),
    },
    exec: async (_alias, command, opts) => {
      commands.push(command)
      execOptions.push(opts)
      if (command === 'printf %s "$HOME"') {
        if (options.home instanceof Error) throw options.home
        return execResult({ stdout: '/remote/home', ...options.home })
      }
      if (command.startsWith('umask 077 && mkdir -p ')) return execResult(options.mkdir)
      if (command.includes('cat pid')) {
        if (options.launch instanceof Error) throw options.launch
        return execResult({ stdout: '4321\n', ...options.launch })
      }
      if (command.includes('state=')) {
        statusCalls += 1
        const item = nextPoll()
        if (item instanceof Error) throw item
        return execResult(item)
      }
      if (command.startsWith('kill -')) {
        options.onKill?.(command)
        const ok = options.killSuccess ?? true
        return execResult({ success: ok, exitCode: ok ? 0 : 1 })
      }
      if (command.startsWith('wc -c < ')) {
        const isStdout = command.includes('/stdout.log')
        const override = isStdout ? options.wcStdout : options.wcStderr
        if (override !== undefined) return execResult(override)
        return execResult({ stdout: String((isStdout ? stdoutLog : stderrLog).length) + '\n' })
      }
      if (command.startsWith('tail -c +')) {
        const isStdout = command.includes('/stdout.log')
        const list = isStdout ? stdoutTails : stderrTails
        list.push(command)
        const fail = options.tailFail
        if (fail !== undefined && fail.stream === (isStdout ? 'stdout' : 'stderr') && fail.call === list.length) {
          if (fail.throwError !== undefined) throw new Error(fail.throwError)
          return execResult({ success: false, exitCode: 1, stderr: fail.stderr ?? 'tail failed' })
        }
        const match = /^tail -c \+(\d+) .* \| head -c (\d+) \| base64$/.exec(command)
        if (match === null) return execResult({ success: false, exitCode: 2, stderr: 'bad tail command' })
        const start = Number(match[1]) - 1
        const length = Number(match[2])
        const buf = isStdout ? stdoutLog : stderrLog
        const encoded = buf.subarray(start, start + length).toString('base64').replace(/(.{76})/g, '$1\n') + '\n'
        return execResult({ stdout: encoded })
      }
      if (command.startsWith('rm -rf ')) {
        if (options.cleanupThrows) throw new Error('cleanup transport failed')
        return execResult({})
      }
      return execResult({})
    },
    upload: async (_alias, localPath, remotePath) => {
      if (options.uploadError !== undefined) throw options.uploadError
      uploads.push({ remotePath, name: remotePath.slice(remotePath.lastIndexOf('/') + 1), content: readFileSync(localPath, 'utf8') })
      return {}
    },
  }
  if (options.omitUpload) delete (face as { upload?: unknown }).upload
  return {
    face,
    commands,
    execOptions,
    uploads,
    stdoutTails,
    stderrTails,
    statusCalls: () => statusCalls,
    cleanupCommands: () => commands.filter(command => command.startsWith('rm -rf ')),
    killCommands: () => commands.filter(command => command.startsWith('kill -')),
  }
}

async function captureError(run: () => Promise<unknown>): Promise<{ name: string; message: string; code?: string }> {
  try {
    await run()
    return { name: '', message: '' }
  } catch (error) {
    if (error instanceof AgentsError) return { name: error.name, message: error.message, code: error.code }
    if (error instanceof Error) return { name: error.name, message: error.message }
    return { name: 'unknown', message: String(error) }
  }
}

function scratchDirs(): Set<string> {
  return new Set(readdirSync(tmpdir()).filter(name => name.startsWith('dsh-agents-harness-') && !name.startsWith('dsh-agents-harness-service-')))
}

function interpretRef(adapter: HarnessAdapter, input: HarnessOutputInput): HarnessRunOutcome {
  let parsed: { ok: boolean; text: string; error?: string }
  try {
    parsed = adapter.interpret(input)
  } catch (error) {
    return { ok: false, text: '', error: 'the harness output could not be read: ' + (error instanceof Error ? error.message : String(error)) }
  }
  if (input.exitCode === 0) {
    if (parsed.ok) return { ok: true, text: parsed.text }
    return { ok: false, text: parsed.text, error: boundRef(parsed.error ?? 'the harness reported a failure', HARNESS_DIAGNOSTIC_MAX_BYTES) }
  }
  const parsedError = parsed.ok ? undefined : parsed.error
  const detail = parsedError ?? firstLineRef(input.stderr) ?? firstLineRef(input.stdout)
  const fallback = input.exitCode === null ? 'the harness process ended without an exit code' : 'the harness exited with code ' + String(input.exitCode)
  return { ok: false, text: parsed.text, error: boundRef(detail ?? fallback, HARNESS_DIAGNOSTIC_MAX_BYTES) }
}

function probeRef(result: HarnessSshExecResult): HarnessProbeOutcome {
  if (result.timedOut) return { ok: false, error: 'the version probe timed out' }
  if (result.success && result.exitCode === 0) {
    return { ok: true, version: boundRef(firstLineRef(result.stdout) ?? firstLineRef(result.stderr) ?? '', 200) }
  }
  const detail = firstLineRef(result.stderr) ?? result.error ?? ('the version probe exited with code ' + String(result.exitCode))
  return { ok: false, error: boundRef(detail, HARNESS_DIAGNOSTIC_MAX_BYTES) }
}

function shRoundtripWords(words: readonly string[]): string[] {
  const script = 'set -- ' + harnessShellJoin(words) + '; printf \'%s\\n\' "$#"; for w do printf \'%s\\0\' "$w"; done'
  const result = runPosixSh(script, { timeoutMs: 10_000 })
  expect(result.status).toBe(0)
  const text = result.stdout.toString('utf8')
  const newlineAt = text.indexOf('\n')
  const count = Number(text.slice(0, newlineAt))
  const body = text.slice(newlineAt + 1)
  const parts = body === '' ? [] : body.split(NUL).slice(0, -1)
  expect(count).toBe(words.length)
  return parts
}

const WORD_PIECES = ['a', 'Z', '0', "'", '"', '$', '`', '\\', '\n', '\t', ' ', ';', '|', '&', '*', '?', '(', ')', '<', '>', '#', '-', '/', '.', '中', 'é', SMILE]

function randomWord(rng: Prng, maxPieces: number): string {
  let out = ''
  const count = rng.int(0, maxPieces)
  for (let index = 0; index < count; index += 1) out += rng.pick(WORD_PIECES)
  return out
}

describe('harness shell quoting invariants', () => {
  it('operator quoting every short metacharacter word gets identical bytes back from a real /bin/sh', () => {
    // Given the exhaustive domain of words up to length three over a 12-character shell-special alphabet plus all non-NUL ASCII bytes
    const alphabet = ['a', "'", '"', '$', '`', '\\', '\n', ' ', ';', '|', '*', '\t']
    const values: string[] = ['']
    for (const one of alphabet) values.push(one)
    for (const one of alphabet) for (const two of alphabet) values.push(one + two)
    for (const one of alphabet) for (const two of alphabet) for (const three of alphabet) values.push(one + two + three)
    let allAscii = ''
    for (let code = 1; code < 128; code += 1) allAscii += String.fromCharCode(code)
    const unicodeSamples = ['中文', 'é', SMILE, '\u2028\u2029', 'a' + String.fromCharCode(1) + 'b' + String.fromCharCode(31)]

    // When each value is quoted and expanded by /bin/sh via printf
    const script = "printf '%s\\0' " + values.map(harnessShellQuote).join(' ')
    const executed = runPosixSh(script, { timeoutMs: 10_000 })
    expect(executed.status).toBe(0)
    const raw = executed.stdout
    const pieces = raw.toString('utf8').split(NUL)
    pieces.pop()
    const quotedAscii = harnessShellQuote(allAscii)
    const asciiScript = process.platform === 'win32' ? quotedAscii.replaceAll('\r', "'\"$DSH_TEST_CR\"'") : quotedAscii
    const asciiResult = runPosixSh('printf %s ' + asciiScript, { timeoutMs: 10_000, ...(process.platform === 'win32' ? { env: posixShellEnv({ DSH_TEST_CR: '\r' }) } : {}) })
    const unicodeResult = runPosixSh("printf '%s\\0' " + unicodeSamples.map(harnessShellQuote).join(' '), { timeoutMs: 10_000 })
    expect(asciiResult.status).toBe(0)
    expect(unicodeResult.status).toBe(0)
    const asciiRaw = asciiResult.stdout
    const unicodeRaw = unicodeResult.stdout
    const unicodePieces = unicodeRaw.toString('utf8').split(NUL)
    unicodePieces.pop()

    // Then every expansion is byte-identical to the original value and every quoted word is single-quoted
    expect(values).toHaveLength(1885)
    expect(pieces).toEqual(values)
    expect(asciiRaw.equals(Buffer.from(allAscii, 'utf8'))).toBe(true)
    expect(unicodePieces).toEqual(unicodeSamples)
    for (const value of values) {
      const quoted = harnessShellQuote(value)
      expect(quoted.startsWith("'")).toBe(true)
      expect(quoted.endsWith("'")).toBe(true)
    }
  })

  it('operator quoting a word containing NUL at any position gets a RangeError before sh runs', () => {
    // Given words with NUL at the start, middle, end or alone
    const candidates = [NUL, NUL + 'a', 'a' + NUL, 'a' + NUL + 'b', '中' + NUL + SMILE]

    // When each candidate is quoted
    const errors = candidates.map(value => captureSyncError(() => harnessShellQuote(value)))

    // Then every candidate throws RangeError
    expect(errors).toEqual(candidates.map(() => 'RangeError'))
  })

  it('operator joining words hands each word to /bin/sh as its own word and empty lists expand to zero words', () => {
    // Given fixed hostile word groups plus 200 fixed-seed random word lists
    const fixed = [
      [],
      [''],
      ['a b', "c'd"],
      ['$HOME', '`id`', '*', ';', '|', '> /tmp/x'],
      ['', 'x', '', '  '],
      ['中文', SMILE, 'line1\nline2'],
    ]
    const rng = createPrng(0x5a11c0)
    const groups = [...fixed]
    for (let run = 0; run < 200; run += 1) {
      const count = rng.int(0, 8)
      const group: string[] = []
      for (let index = 0; index < count; index += 1) group.push(randomWord(rng, 6))
      groups.push(group)
    }

    // When each group is joined and expanded by /bin/sh
    const expanded = groups.map(group => shRoundtripWords(group))

    // Then each group expands to exactly its own words and join equals the single-space concatenation of quotes
    expect(expanded).toEqual(groups)
    expect(harnessShellJoin([])).toBe('')
    for (const group of groups) expect(harnessShellJoin(group)).toBe(group.map(harnessShellQuote).join(' '))
  }, 30_000)

  it('operator joining a list with a NUL word at any index gets a RangeError', () => {
    // Given lists whose NUL word sits at index 0, middle or last
    const groups = [
      [NUL, 'safe'],
      ['safe', NUL, 'other'],
      ['safe', 'other', 'x' + NUL + 'y'],
    ]

    // When each list is joined
    const errors = groups.map(group => captureSyncError(() => harnessShellJoin(group)))

    // Then every list is refused with RangeError
    expect(errors).toEqual(['RangeError', 'RangeError', 'RangeError'])
  })
})

function captureSyncError(run: () => unknown): string {
  try {
    run()
    return ''
  } catch (error) {
    return error instanceof Error ? error.name : 'unknown'
  }
}

describe('harness text and outcome invariants', () => {
  it('operator reading the first non-empty line gets the trimmed first non-blank line or undefined', () => {
    // Given random texts mixing LF, CRLF, lone CR, whitespace and Unicode lines
    const pieces = ['', ' ', '\t', '\r', 'a', ' b ', '\u00a0x\u00a0', '中', 'v1.2']
    const arb = {
      generate: (rng: Prng): string => {
        let text = ''
        const count = rng.int(0, 12)
        for (let index = 0; index < count; index += 1) text += rng.pick(pieces) + rng.pick(['\n', '\r\n', '\r'])
        return text
      },
    }

    // When firstNonEmptyLine is applied to each text
    const report = forAll(arb, (text) => {
      const line = firstNonEmptyLine(text)
      // Then the result matches the line-splitting reference and is non-empty and trimmed
      expect(line).toBe(firstLineRef(text))
      if (line !== undefined) {
        expect(line.trim()).toBe(line)
        expect(line.length).toBeGreaterThan(0)
      }
    }, { seed: 0x1f37a9, runs: 300 })

    // Then all 300 generated texts satisfy the contract and blank-only texts return undefined
    expect(report.passed).toBe(300)
    expect(firstNonEmptyLine('')).toBeUndefined()
    expect(firstNonEmptyLine(' \r\n\t\n  ')).toBeUndefined()
  })

  it('operator bounding text by bytes keeps under-cap text lossless and bounds over-cap output', () => {
    // Given random multi-byte strings and non-negative integer byte caps from 0 to 80
    const codepoints = [0x61, 0x62, 0x20, 0xe9, 0x4e2d, 0x1f642, 0x80, 0x7ff, 0x800]
    const arb = {
      generate: (rng: Prng): { text: string; maxBytes: number } => {
        let text = ''
        const count = rng.int(0, 30)
        for (let index = 0; index < count; index += 1) text += String.fromCodePoint(rng.pick(codepoints))
        return { text, maxBytes: rng.int(0, 80) }
      },
    }

    // When boundHarnessText is applied with each cap
    const report = forAll(arb, ({ text, maxBytes }) => {
      const out = boundHarnessText(text, maxBytes)
      const totalBytes = Buffer.byteLength(text, 'utf8')
      // Then under-cap text is unchanged and over-cap text carries the ellipsis marker within the byte budget
      expect(out).toBe(boundRef(text, maxBytes))
      if (totalBytes <= maxBytes) {
        expect(out).toBe(text)
      } else {
        expect(out.endsWith('...')).toBe(true)
        expect(out.includes('\uFFFD')).toBe(false)
        expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(maxBytes + 3)
      }
    }, { seed: 0x77b0d1, runs: 400 })

    // Then every generated pair satisfies the byte-bound model
    expect(report.passed).toBe(400)
    // And explicit multi-byte, negative and NaN caps cut on code point boundaries
    expect(boundHarnessText('中'.repeat(10), 4)).toBe('中...')
    expect(boundHarnessText('中'.repeat(10), 2)).toBe('...')
    expect(boundHarnessText('abc', -1)).toBe('...')
    expect(boundHarnessText('abc', Number.NaN)).toBe('...')
    expect(boundHarnessText('a中', 2)).toBe('a...')
  })

  it('operator interpreting harness output follows exit code, adapter verdict and diagnostic priority', () => {
    // Given random exit codes, adapter verdicts, errors and stdout/stderr payloads
    const texts = ['', 'out line', '\n  out first  \nsecond', '中'.repeat(1500), 'x'.repeat(5000)]
    const errTexts = ['', 'err line', '  \n err first \n', 'e'.repeat(5000)]
    const arb = {
      generate: (rng: Prng) => ({
        exitCode: rng.pick([0, 0, 1, 7, -1, null] as Array<number | null>),
        parsedOk: rng.bool(),
        parsedText: rng.pick(['', 'parsed text', 't'.repeat(50)]),
        parsedError: rng.pick([undefined, '', 'adapter error', 'p'.repeat(5000)] as Array<string | undefined>),
        stdout: rng.pick(texts),
        stderr: rng.pick(errTexts),
        throws: rng.bool(0.1),
      }),
    }

    // When interpretHarnessOutcome runs with an adapter returning or throwing those values
    const report = forAll(arb, (item) => {
      const adapter = testAdapter({
        interpret: () => {
          if (item.throws) throw new Error('parse exploded')
          return { ok: item.parsedOk, text: item.parsedText, ...(item.parsedError === undefined ? {} : { error: item.parsedError }) }
        },
      })
      const input: HarnessOutputInput = { stdout: item.stdout, stderr: item.stderr, exitCode: item.exitCode }
      // Then the outcome matches the exit-code-first reference model
      expect(interpretHarnessOutcome(adapter, input)).toEqual(interpretRef(adapter, input))
      if (!item.throws && item.exitCode !== 0) expect(interpretHarnessOutcome(adapter, input).ok).toBe(false)
    }, { seed: 0x33c9e2, runs: 300 })

    // Then all 300 cases match and non-Error throws are stringified
    expect(report.passed).toBe(300)
    const nonError = interpretHarnessOutcome(testAdapter({ interpret: () => { throw 'plain failure' } }), { stdout: '', stderr: '', exitCode: 0 })
    expect(nonError).toEqual({ ok: false, text: '', error: 'the harness output could not be read: plain failure' })
  })
})

describe('ssh harness probe invariants', () => {
  it('operator probing without a face or with an unknown host gets a failure outcome without exec', async () => {
    // Given a missing ssh face, a missing alias, a blank alias and an unregistered alias
    const scripted = makeScriptedSsh({ hosts: ['dev'] })
    const noFace = new SshHarnessRunner({ ssh: () => undefined })
    const withFace = new SshHarnessRunner({ ssh: () => scripted.face })
    const adapter = testAdapter()

    // When probe is called for each invalid configuration
    const outcomes = [
      await noFace.probe(sshProfile(), adapter),
      await withFace.probe(sshProfile({ sshHost: undefined }), adapter),
      await withFace.probe(sshProfile({ sshHost: '   ' }), adapter),
      await withFace.probe(sshProfile({ sshHost: 'ghost' }), adapter),
    ]

    // Then every probe returns ok:false with a specific error and never calls exec
    expect(outcomes[0]).toEqual({ ok: false, error: 'the dsh-ssh service is not available, so an ssh harness cannot be probed' })
    expect(outcomes[1]).toEqual({ ok: false, error: 'the dsh-ssh host registry has no host called "undefined"' })
    expect(outcomes[2]).toEqual({ ok: false, error: 'the dsh-ssh host registry has no host called "   "' })
    expect(outcomes[3]).toEqual({ ok: false, error: 'the dsh-ssh host registry has no host called "ghost"' })
    expect(scripted.commands).toEqual([])
  })

  it('operator probing a host quotes the selected command and version args and forwards timeout and signal', async () => {
    // Given profiles with custom, blank and absent command overrides plus default and custom versionArgs
    const scripted = makeScriptedSsh()
    const runner = new SshHarnessRunner({ ssh: () => scripted.face })
    const controller = new AbortController()
    const cases: Array<{ profile: HarnessProfile; adapter: HarnessAdapter; signal?: AbortSignal; expected: string }> = [
      { profile: sshProfile({ command: '  /opt/my cli  ' }), adapter: testAdapter({ versionArgs: ['--ver', 'a b'] }), signal: controller.signal, expected: harnessShellJoin(['/opt/my cli', '--ver', 'a b']) },
      { profile: sshProfile({ command: '   ' }), adapter: testAdapter({ defaultCommand: '/usr/bin/def', versionArgs: ['-V'] }), expected: harnessShellJoin(['/usr/bin/def', '-V']) },
      { profile: sshProfile(), adapter: testAdapter({ defaultCommand: 'def-tool' }), expected: harnessShellJoin(['def-tool', '--version']) },
    ]

    // When each probe runs
    for (const item of cases) await runner.probe(item.profile, item.adapter, item.signal)

    // Then each exec receives the exact quoted command line, 15000 ms timeout and the caller signal
    expect(scripted.commands).toEqual(cases.map(item => item.expected))
    for (let index = 0; index < cases.length; index += 1) {
      expect(scripted.execOptions[index]?.timeoutMs).toBe(15_000)
      expect(scripted.execOptions[index]?.signal).toBe(cases[index]!.signal)
    }
  })

  it('operator probing across random exec results gets status-mapped versions and byte-bounded errors', async () => {
    // Given a fixed-seed generator over timedOut, success, exitCode, multi-line stdout/stderr and long errors
    const rng = createPrng(0x70b3aa)
    const stdoutChoices = ['', '\n  \n', 'v1.0.0\nsecond', '  v2.3.4  \n', 'a'.repeat(199) + '中', 'é'.repeat(150), 'x'.repeat(500)]
    const stderrChoices = ['', 'stderr version 9\n', '  \n err first \nsecond', '中'.repeat(2000), 'e'.repeat(5000)]
    const runs = 200

    // When each generated exec result drives probe
    for (let run = 0; run < runs; run += 1) {
      const result = execResult({
        timedOut: rng.bool(0.15),
        success: rng.bool(0.6),
        exitCode: rng.pick([0, 0, 1, 3, null] as Array<number | null>),
        stdout: rng.pick(stdoutChoices),
        stderr: rng.pick(stderrChoices),
        ...(rng.bool(0.3) ? { error: rng.pick(['transport err', '']) } : {}),
      })
      const scripted = makeScriptedSsh({ launch: result })
      const probeFace: HarnessSshFace = { ...scripted.face, exec: async () => result }
      const runner = new SshHarnessRunner({ ssh: () => probeFace })
      const outcome = await runner.probe(sshProfile(), testAdapter())

      // Then the outcome equals the probe reference model and respects byte budgets
      expect(outcome).toEqual(probeRef(result))
      if (outcome.ok) {
        expect(Buffer.byteLength(outcome.version ?? '', 'utf8')).toBeLessThanOrEqual(205)
      } else {
        expect(Buffer.byteLength(outcome.error ?? '', 'utf8')).toBeLessThanOrEqual(HARNESS_DIAGNOSTIC_MAX_BYTES + 5)
      }
    }
    expect(runs).toBe(200)
  })

  it('operator probing when exec rejects gets a bounded error outcome instead of a rejection', async () => {
    // Given an exec face that throws an Error, a string and a long multi-byte Error
    const thrown: unknown[] = [new Error('boom'), 'string failure', new Error('中'.repeat(2000))]
    const outcomes: HarnessProbeOutcome[] = []

    // When probe is called for each throwing face
    for (const item of thrown) {
      const face: HarnessSshFace = {
        hosts: { list: () => [{ alias: 'dev' }], find: () => ({ alias: 'dev' }) },
        exec: async () => { throw item },
        upload: async () => ({}),
      }
      outcomes.push(await new SshHarnessRunner({ ssh: () => face }).probe(sshProfile(), testAdapter()))
    }

    // Then each rejection is converted to ok:false with bounded error text
    expect(outcomes[0]).toEqual({ ok: false, error: 'boom' })
    expect(outcomes[1]).toEqual({ ok: false, error: 'string failure' })
    expect(outcomes[2]!.ok).toBe(false)
    expect(Buffer.byteLength(outcomes[2]!.error ?? '', 'utf8')).toBeLessThanOrEqual(HARNESS_DIAGNOSTIC_MAX_BYTES + 5)
    expect(outcomes[2]!.error?.endsWith('...')).toBe(true)
  })

  it('operator probing with NUL in command or version args gets a failure outcome and zero exec calls', async () => {
    // Given NUL in profile.command, adapter.defaultCommand or adapter.versionArgs
    const scripted = makeScriptedSsh()
    const runner = new SshHarnessRunner({ ssh: () => scripted.face })

    // When probe is called for each NUL-bearing configuration
    const outcomes = [
      await runner.probe(sshProfile({ command: 'bad' + NUL + 'cmd' }), testAdapter()),
      await runner.probe(sshProfile(), testAdapter({ defaultCommand: 'bad' + NUL + 'cmd' })),
      await runner.probe(sshProfile(), testAdapter({ versionArgs: ['--' + NUL + 'v'] })),
    ]

    // Then probe resolves with ok:false and the NUL diagnostic instead of rejecting, without calling exec
    for (const outcome of outcomes) expect(outcome).toEqual({ ok: false, error: 'a shell word cannot carry a NUL byte' })
    expect(scripted.commands).toEqual([])
  })
})

describe('ssh harness start preparation and command invariants', () => {
  it('operator starting with missing face, missing upload, bad alias or pre-aborted signal gets stable refusals', async () => {
    // Given a runner without face, a face without upload, unknown/blank aliases and a pre-aborted signal
    const scripted = makeScriptedSsh()
    const noUpload = makeScriptedSsh({ omitUpload: true })
    const adapter = testAdapter()
    const controller = new AbortController()
    controller.abort()

    // When start is attempted for each invalid precondition
    const errors = [
      await captureError(() => new SshHarnessRunner({ ssh: () => undefined }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })),
      await captureError(() => new SshHarnessRunner({ ssh: () => noUpload.face }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })),
      await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile({ sshHost: ' ' }), adapter, { prompt: 'x', cwd: '/' })),
      await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile({ sshHost: undefined }), adapter, { prompt: 'x', cwd: '/' })),
      await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile({ sshHost: 'ghost' }), adapter, { prompt: 'x', cwd: '/' })),
      await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/', signal: controller.signal })),
    ]

    // Then each refusal carries its documented error code or message and no remote command ran
    expect(errors[0]).toMatchObject({ code: 'harness-ssh-unavailable' })
    expect(errors[1]).toMatchObject({ code: 'harness-ssh-unavailable' })
    expect(errors[2]).toMatchObject({ code: 'harness-ssh-host-unknown' })
    expect(errors[3]).toMatchObject({ code: 'harness-ssh-host-unknown' })
    expect(errors[4]).toMatchObject({ code: 'harness-ssh-host-unknown' })
    expect(errors[5]).toEqual({ name: 'Error', message: 'the harness run was cancelled before it started' })
    expect(scripted.commands).toEqual([])
  })

  it('operator starting when remote HOME is invalid gets a home-resolution error before mkdir or upload', async () => {
    // Given remote HOME answers that fail, are empty, relative or span multiple lines
    const homes: Array<Partial<HarnessSshExecResult>> = [
      { success: false, exitCode: 1, stdout: '', stderr: 'denied' },
      { success: true, exitCode: 0, stdout: '' },
      { success: true, exitCode: 0, stdout: '   ' },
      { success: true, exitCode: 0, stdout: 'relative/home' },
      { success: true, exitCode: 0, stdout: '/home/a\n/home/b' },
    ]

    // When start runs against each HOME answer
    for (const home of homes) {
      const scripted = makeScriptedSsh({ home })
      const runner = new SshHarnessRunner({ ssh: () => scripted.face })
      const error = await captureError(() => runner.start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' }))

      // Then start rejects with the home-resolution diagnostic and creates nothing remotely
      expect(error.name).toBe('Error')
      expect(error.message.startsWith('the ssh harness could not resolve the remote home directory: ')).toBe(true)
      expect(scripted.commands).toEqual(['printf %s "$HOME"'])
      expect(scripted.uploads).toEqual([])
    }
  })

  it('operator starting when mkdir or upload fails cleans the remote directory and leaves no local scratch', async () => {
    // Given a failing mkdir and an upload that throws with TMPDIR pointed at a private parent
    const scratchParent = tempDir('dsh-agents-inv-scratch-')
    const previousTmpdir = process.env.TMPDIR
    process.env.TMPDIR = scratchParent
    try {
      const beforeScratch = scratchDirs()
      const mkdirFail = makeScriptedSsh({ mkdir: { success: false, exitCode: 1, stderr: 'permission denied' } })
      const uploadFail = makeScriptedSsh({ uploadError: new Error('sftp down') })

      // When start runs against both failures
      const mkdirError = await captureError(() => new SshHarnessRunner({ ssh: () => mkdirFail.face }).start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' }))
      const uploadError = await captureError(() => new SshHarnessRunner({ ssh: () => uploadFail.face }).start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' }))

      // Then both wrap the cause, remove the remote run directory and leak no local scratch directory
      expect(mkdirError.message).toBe('the ssh harness files could not be prepared: the remote run directory could not be created: permission denied')
      expect(mkdirFail.uploads).toEqual([])
      expect(mkdirFail.cleanupCommands()).toHaveLength(1)
      expect(uploadError.message).toBe('the ssh harness files could not be prepared: sftp down')
      expect(uploadFail.cleanupCommands()).toHaveLength(1)
      const afterScratch = scratchDirs()
      expect([...afterScratch].filter(name => !beforeScratch.has(name))).toEqual([])
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previousTmpdir
    }
  })

  it('operator starting with random cwd, env and argv gets normalized remoteCwd and faithfully quoted cmd.sh', async () => {
    // Given a fixed-seed generator over HOME variants, relative/absolute/blank cwd, env values and hostile argv
    const rng = createPrng(0x9c4d21)
    const homes = ['/home/u', '/home/u/', '/home/u///', '/var/root', '/']
    const cwds: Array<string | undefined> = [undefined, '', '   ', 'sub', ' sub dir ', '/abs/path', '/abs path/', 'a/b', './rel', '../up', "q'uote", '中 文']
    const values = ['', 'x', "v'\n$`", '中' + SMILE, 'a b']
    const argPool = ['a b', "c'd", '$HOME', '`id`', '*', '', '中', '-n', '--flag=1']
    const runs = 60

    // When each generated profile and invocation runs through start
    for (let run = 0; run < runs; run += 1) {
      const home = rng.pick(homes)
      const cwd = rng.pick(cwds)
      const env: Record<string, string> = {}
      const envCount = rng.int(0, 3)
      for (let index = 0; index < envCount; index += 1) env['KEY_' + String(index)] = rng.pick(values)
      const command = rng.pick(['/bin/echo', 'cli-tool', '/opt/my cli/bin'])
      const argv = [command]
      const argCount = rng.int(0, 4)
      for (let index = 0; index < argCount; index += 1) argv.push(rng.pick(argPool))
      const stdin = rng.bool() ? rng.pick(['', 'prompt\nline2', "p'rompt"]) : undefined
      const scripted = makeScriptedSsh({ home: { stdout: home + '\n' } })
      const runner = new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 })
      let seenCwd = ''
      const adapter = testAdapter({
        invocation: (_profile, input) => {
          seenCwd = input.cwd
          return { argv, ...(stdin === undefined ? {} : { stdin }) }
        },
      })
      const handle = await runner.start(sshProfile({ ...(cwd === undefined ? {} : { cwd }), env }), adapter, { prompt: 'ignored', cwd: '/' })
      const outcome = await handle.result

      // Then runCwd matches remoteCwd rules and cmd.sh/wrapper.sh/prompt.txt match the exact quoted layout
      const expectedCwd = remoteCwdRef(cwd, home)
      expect(seenCwd).toBe(expectedCwd)
      expect(expectedCwd.startsWith('/')).toBe(true)
      expect(outcome.ok).toBe(true)
      const names = scripted.uploads.map(item => item.name)
      expect(names).toEqual(stdin === undefined ? ['cmd.sh', 'wrapper.sh'] : ['cmd.sh', 'wrapper.sh', 'prompt.txt'])
      const firstUpload = scripted.uploads[0]!
      expect(firstUpload.remotePath.endsWith('/cmd.sh')).toBe(true)
      const directory = firstUpload.remotePath.slice(0, -'/cmd.sh'.length)
      const homeBase = home.replace(/\/+$/, '')
      expect(directory.startsWith(homeBase + '/.dsh/dsh-agents/harness-runs/')).toBe(true)
      expect(UUID_RE.exec(directory.slice(directory.lastIndexOf('/') + 1)) !== null).toBe(true)
      const lines = ['cd ' + harnessShellQuote(expectedCwd) + ' || exit 125']
      for (const [key, value] of Object.entries(env)) lines.push('export ' + key + '=' + harnessShellQuote(value))
      const redirect = stdin === undefined ? ' < /dev/null' : ' < ' + harnessShellQuote(directory + '/prompt.txt')
      lines.push('exec ' + harnessShellJoin(argv) + redirect + ' > ' + harnessShellQuote(directory + '/stdout.log') + ' 2> ' + harnessShellQuote(directory + '/stderr.log'))
      const expectedCmd = lines.join('\n') + '\n'
      expect(firstUpload.content).toBe(expectedCmd)
      expect(scripted.uploads[1]!.content).toBe(WRAPPER_SCRIPT)
      if (stdin !== undefined) expect(scripted.uploads[2]!.content).toBe(stdin)
      const syntax = spawnSync(posixShellPath(), ['-n'], { input: expectedCmd, env: posixShellEnv(), timeout: 10_000 , windowsHide: true })
      expect(syntax.status).toBe(0)
    }
    expect(runs).toBe(60)
  })

  it('operator starting with NUL in cwd, env value, argv or remote HOME gets RangeError before mkdir', async () => {
    // Given NUL placed in each shell-quoted input position
    const cases: Array<{ profile: HarnessProfile; adapter: HarnessAdapter; home?: string }> = [
      { profile: sshProfile({ cwd: 'a' + NUL + 'b' }), adapter: testAdapter() },
      { profile: sshProfile({ env: { GOOD: 'a' + NUL + 'b' } }), adapter: testAdapter() },
      { profile: sshProfile(), adapter: testAdapter({ invocation: () => ({ argv: ['cmd', 'x' + NUL] }) }) },
      { profile: sshProfile(), adapter: testAdapter(), home: '/home/u' + NUL + 'x' },
    ]

    // When start runs for each case
    for (const item of cases) {
      const scripted = makeScriptedSsh(item.home === undefined ? {} : { home: { stdout: item.home } })
      const runner = new SshHarnessRunner({ ssh: () => scripted.face })
      const error = await captureError(() => runner.start(item.profile, item.adapter, { prompt: 'x', cwd: '/' }))

      // Then start rejects with RangeError and never creates a remote directory or uploads files
      expect(error.name).toBe('RangeError')
      expect(scripted.commands).toEqual(['printf %s "$HOME"'])
      expect(scripted.uploads).toEqual([])
    }
  })

  it('operator running hostile cwd, env, argv and stdin through a real /bin/sh fake face gets exact values back', async () => {
    // Given eight fixed hostile combinations executed by a real local shell under a temp HOME
    const base = tempDir('dsh-agents-inv-e2e-')
    const home = join(base, 'remote home')
    const remoteHome = fakeRemoteHome(home)
    const sub = "sub'dir 中"
    mkdirSync(join(home, sub), { recursive: true })
    const cases: Array<{ cwd: string | undefined; env: Record<string, string>; extra: string[]; stdin: string | undefined }> = [
      { cwd: sub, env: { MY_KEY: "v'\n$`" }, extra: ['a b', "c'd", '$HOME', '`id`'], stdin: 'prompt\nline2' },
      { cwd: undefined, env: {}, extra: ['', '  '], stdin: '' },
      { cwd: '  ' + sub + '  ', env: { A_1: SMILE + '中' }, extra: ['*', '?', ';', '|'], stdin: 'x'.repeat(5000) },
      { cwd: remoteHome + '/sub', env: { EMPTY: '' }, extra: ['--flag=value with space'], stdin: undefined },
      { cwd: sub, env: { NEWLINE: process.platform === 'win32' ? 'a\nbc' : 'a\nb\rc' }, extra: ['\\', '"double"'], stdin: 'trailing\n' },
      { cwd: undefined, env: { TAB: '\t' }, extra: ['~', '!', '#'], stdin: undefined },
      { cwd: sub, env: {}, extra: ['-n', '-e'], stdin: '  spaced  ' },
      { cwd: 'sub', env: { REL: 'yes' }, extra: ['rel-arg'], stdin: 'rel-stdin' },
    ]
    mkdirSync(join(home, 'sub'), { recursive: true })
    const script = 'const fs=require("node:fs");process.stdout.write(JSON.stringify({argv:process.argv.slice(1),env:process.env,cwd:process.cwd(),stdin:fs.readFileSync(0,"utf8")}))'

    // When each case runs end-to-end through SshHarnessRunner and makeFakeSshFace
    for (const item of cases) {
      const calls: string[] = []
      const baseFace = makeFakeSshFace({ home, hosts: ['dev'], calls })
      const cleanups: Array<Promise<unknown>> = []
      const face: HarnessSshFace = {
        ...baseFace,
        exec: (alias, command, options) => {
          const pending = baseFace.exec(alias, command, options)
          if (command.startsWith('rm -rf ')) cleanups.push(pending)
          return pending
        },
      }
      const runner = new SshHarnessRunner({ ssh: () => face, pollIntervalMs: 1 })
      const adapter = testAdapter({
        invocation: () => ({ argv: [process.execPath, '-e', script, '--', ...item.extra], ...(item.stdin === undefined ? {} : { stdin: item.stdin }) }),
      })
      const profile = sshProfile({ ...(item.cwd === undefined ? {} : { cwd: item.cwd }), env: item.env })
      const handle = await runner.start(profile, adapter, { prompt: 'ignored', cwd: '/' })
      const outcome = await handle.result
      await Promise.all(cleanups)

      // Then the child observes the exact argv, env, cwd and stdin and the remote run directory is removed
      expect(outcome.ok).toBe(true)
      const parsed = JSON.parse(outcome.text) as { argv: string[]; env: Record<string, string>; cwd: string; stdin: string }
      const expectedCwd = normalize(fakeLocalPath(remoteCwdRef(item.cwd, remoteHome)))
      expect(parsed.argv).toEqual(item.extra)
      expect(parsed.cwd).toBe(expectedCwd)
      expect(parsed.stdin).toBe(item.stdin ?? '')
      for (const [key, value] of Object.entries(item.env)) expect(parsed.env[key]).toBe(value)
      const runsDir = join(home, '.dsh', 'dsh-agents', 'harness-runs')
      expect(existsSync(runsDir) ? readdirSync(runsDir) : []).toEqual([])
    }
  }, 20_000)
})

describe('ssh harness status line and poll invariants', () => {
  it('operator polling status lines maps running, exited, lost and failed states through start', async () => {
    // Given a fixed-seed generator over status prefixes, exit code tokens, whitespace and CRLF endings
    const rng = createPrng(0x51a7e5)
    const validCodes = ['0', '1', '7', '143', '-1', ' 42 ', '007', '-0', String(Number.MAX_SAFE_INTEGER)]
    const invalidCodes: Array<string | undefined> = [undefined, '', 'abc', '1.5', '+1', '0x10', '9007199254740992', '9007199254740993', '9'.repeat(400)]
    const runs = 100

    // When each generated status sequence drives start
    for (let run = 0; run < runs; run += 1) {
      const runningCount = rng.int(0, 2)
      const polls: Array<Partial<HarnessSshExecResult>> = []
      for (let index = 0; index < runningCount; index += 1) polls.push({ stdout: rng.pick(['state=running\n', ' state=running \r\n', 'state=running\n99\n']) })
      const kind = rng.pick(['exited-valid', 'exited-invalid', 'lost', 'failed'] as const)
      const stdoutLog = Buffer.from('log out ' + String(run), 'utf8')
      const stderrLog = Buffer.from('log err ' + String(run), 'utf8')
      let expectedExit: number | null = null
      let failedDetail: string | undefined
      if (kind === 'exited-valid') {
        const token = rng.pick(validCodes)
        expectedExit = Number(token.trim())
        polls.push({ stdout: rng.pick(['state=exited\n', ' state=exited \r\n']) + token + '\nextra\n' })
      } else if (kind === 'exited-invalid') {
        const token = rng.pick(invalidCodes)
        polls.push({ stdout: 'state=exited\n' + (token === undefined ? '' : token + '\n') })
      } else if (kind === 'lost') {
        polls.push({ stdout: rng.pick(['state=lost\n', ' state=lost \r\n']) })
      } else {
        const first = rng.pick(['', '  ', 'garbage', 'weird state'])
        const transportError = rng.bool(0.4) ? 'transport detail' : undefined
        polls.push({ stdout: first + '\nsecond line\n', ...(transportError === undefined ? {} : { error: transportError }) })
        failedDetail = transportError ?? (first.trim() === '' ? 'the dsh-ssh status answer was empty' : 'the dsh-ssh status answer was not readable')
      }
      const killSuccess = rng.bool(0.7)
      const scripted = makeScriptedSsh({ polls, killSuccess, logs: { stdout: stdoutLog, stderr: stderrLog } })
      const runner = new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 })
      const seenInputs: HarnessOutputInput[] = []
      const adapter = testAdapter({
        interpret: (input) => {
          seenInputs.push(input)
          return { ok: input.exitCode === 0, text: 'interpreted:' + String(input.exitCode) }
        },
      })
      const handle = await runner.start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })
      const outcome = await handle.result

      // Then running polls continue, exited codes reach interpret, and lost/failed/invalid paths follow finish rules
      if (kind === 'exited-valid') {
        expect(seenInputs).toEqual([{ stdout: stdoutLog.toString('utf8'), stderr: stderrLog.toString('utf8'), exitCode: expectedExit }])
        expect(outcome).toEqual(interpretRef(adapter, seenInputs[0]!))
        expect(scripted.cleanupCommands()).toHaveLength(1)
      } else if (kind === 'exited-invalid') {
        expect(seenInputs).toEqual([])
        expect(outcome).toEqual({ ok: false, text: stdoutLog.toString('utf8'), error: 'the remote harness process disappeared without an exit record' })
        expect(scripted.cleanupCommands()).toHaveLength(1)
      } else if (kind === 'lost') {
        expect(seenInputs).toEqual([])
        expect(outcome).toEqual({ ok: false, text: '', error: 'the remote harness process disappeared without an exit record' })
        expect(scripted.stdoutTails).toEqual([])
        expect(scripted.killCommands()).toEqual([])
        expect(scripted.cleanupCommands()).toHaveLength(1)
      } else {
        expect(seenInputs).toEqual([])
        expect(outcome).toEqual({ ok: false, text: '', error: boundRef(failedDetail ?? '', HARNESS_DIAGNOSTIC_MAX_BYTES) })
        expect(scripted.killCommands().some(command => command.startsWith('kill -TERM '))).toBe(true)
        expect(scripted.cleanupCommands()).toHaveLength(killSuccess ? 1 : 0)
      }
      expect(scripted.statusCalls()).toBe(runningCount + 1)
    }
    expect(runs).toBe(100)
  })

  it('operator reading exit codes at the safe-integer boundary never passes Infinity or rounded integers to interpret', async () => {
    // Given exit lines at and beyond Number.MAX_SAFE_INTEGER plus overflow digits
    const accepted = ['9007199254740991', '-9007199254740991', '-0']
    const rejected = ['9007199254740992', '9007199254740993', '-9007199254740993', '9'.repeat(400), '-9'.repeat(1) + '9'.repeat(399)]

    // When start polls state=exited with each code line
    for (const token of accepted) {
      const scripted = makeScriptedSsh({ polls: [{ stdout: 'state=exited\n' + token + '\n' }] })
      const seen: Array<number | null> = []
      const adapter = testAdapter({ interpret: (input) => { seen.push(input.exitCode); return { ok: true, text: 'ok' } } })
      const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })
      const outcome = await handle.result
      expect(seen).toHaveLength(1)
      expect(seen[0]).toBe(Number(token))
      expect(Number.isSafeInteger(seen[0]!)).toBe(true)
      expect(outcome.ok).toBe(Number(token) === 0)
    }
    for (const token of rejected) {
      const scripted = makeScriptedSsh({ polls: [{ stdout: 'state=exited\n' + token + '\n' }] })
      const seen: Array<number | null> = []
      const adapter = testAdapter({ interpret: (input) => { seen.push(input.exitCode); return { ok: true, text: 'ok' } } })
      const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })
      const outcome = await handle.result
      expect(seen).toEqual([])
      expect(outcome).toEqual({ ok: false, text: '', error: 'the remote harness process disappeared without an exit record' })
    }

    // Then only safe integers reach the adapter and all others report missing exit records
    expect(accepted).toHaveLength(3)
    expect(rejected).toHaveLength(5)
  })

  it('operator seeing fewer than three consecutive poll failures recovers and resets the failure counter', async () => {
    // Given random runs of 0..2 failures separated by successful running polls before a final exit 0
    const rng = createPrng(0x2f91c4)
    const runs = 40

    // When each failure/running sequence drives start
    for (let run = 0; run < runs; run += 1) {
      const firstFailures = rng.int(0, 2)
      const secondFailures = rng.int(0, 2)
      const polls: Array<Partial<HarnessSshExecResult> | Error> = []
      const failureItem = (): Partial<HarnessSshExecResult> | Error => rng.pick([
        new Error('socket hang up'),
        { success: false, exitCode: 255, stderr: 'net down' },
        { success: true, exitCode: 3, stderr: 'odd exit' },
      ] as Array<Partial<HarnessSshExecResult> | Error>)
      for (let index = 0; index < firstFailures; index += 1) polls.push(failureItem())
      polls.push({ stdout: 'state=running\n' })
      for (let index = 0; index < secondFailures; index += 1) polls.push(failureItem())
      polls.push({ stdout: 'state=exited\n0\n' })
      const scripted = makeScriptedSsh({ polls })
      const runner = new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 })
      const handle = await runner.start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' })
      const outcome = await handle.result

      // Then the run succeeds, polls exactly the scripted count and never sends kill
      expect(outcome.ok).toBe(true)
      expect(scripted.statusCalls()).toBe(firstFailures + 1 + secondFailures + 1)
      expect(scripted.killCommands()).toEqual([])
    }
    expect(runs).toBe(40)
  })

  it('operator seeing three consecutive poll failures kills with TERM, bounds the error and cleans up only when killed', async () => {
    // Given three consecutive failures of different kinds and both kill outcomes
    const longStderr = 'x'.repeat(5000)
    const scenarios: Array<{ polls: Array<Partial<HarnessSshExecResult> | Error>; lastDetail: string }> = [
      { polls: [new Error('e1'), new Error('e2'), new Error('last throw')], lastDetail: 'last throw' },
      { polls: [{ success: false, exitCode: 1, stderr: 'a' }, { success: false, exitCode: 1, stderr: 'b' }, { success: false, exitCode: 1, stderr: longStderr }], lastDetail: longStderr },
      { polls: [new Error('e1'), { success: true, exitCode: 2, stderr: 'mid' }, { success: false, exitCode: 255, error: 'transport gone' }], lastDetail: 'transport gone' },
    ]

    // When each scenario runs with killSuccess true and false
    for (const scenario of scenarios) {
      for (const killSuccess of [true, false]) {
        const scripted = makeScriptedSsh({ polls: scenario.polls, killSuccess })
        const runner = new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 })
        const handle = await runner.start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' })
        const outcome = await handle.result

        // Then the loop stops at the third failure, sends TERM and reports the bounded last detail
        expect(scripted.statusCalls()).toBe(3)
        expect(scripted.killCommands().some(command => command.startsWith('kill -TERM '))).toBe(true)
        expect(outcome.ok).toBe(false)
        expect(outcome.text).toBe('')
        expect(outcome.error).toBe(boundRef('the dsh-ssh status poll failed: ' + scenario.lastDetail, HARNESS_DIAGNOSTIC_MAX_BYTES))
        expect(scripted.cleanupCommands()).toHaveLength(killSuccess ? 1 : 0)
      }
    }
  })
})

describe('ssh harness log fetch and lifecycle invariants', () => {
  it('operator fetching logs larger than one chunk reassembles every byte across base64 slices', async () => {
    // Given a 2.1 MB stdout log whose multi-byte characters straddle the 1,000,000-byte slice boundary
    const prefix = Buffer.from('a'.repeat(999_998), 'utf8')
    const middle = Buffer.from('中' + SMILE, 'utf8')
    const suffix = Buffer.from('z'.repeat(1_100_000), 'utf8')
    const stdoutBuf = Buffer.concat([prefix, middle, suffix])
    const stderrBuf = Buffer.from('stderr tail\n', 'utf8')
    const scripted = makeScriptedSsh({ logs: { stdout: stdoutBuf, stderr: stderrBuf } })
    const seen: HarnessOutputInput[] = []
    const adapter = testAdapter({ interpret: (input) => { seen.push(input); return { ok: true, text: 'done' } } })

    // When start finishes and fetches both logs
    const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })
    const outcome = await handle.result

    // Then three stdout slices and one stderr slice are requested at exact offsets and reassembled losslessly
    expect(outcome).toEqual({ ok: true, text: 'done' })
    expect(seen).toEqual([{ stdout: stdoutBuf.toString('utf8'), stderr: stderrBuf.toString('utf8'), exitCode: 0 }])
    expect(scripted.stdoutTails).toHaveLength(3)
    expect(scripted.stderrTails).toHaveLength(1)
    const ranges = scripted.stdoutTails.map(command => /^tail -c \+(\d+) .* \| head -c (\d+) \| base64$/.exec(command)?.slice(1).map(Number))
    expect(ranges).toEqual([[1, 1_000_000], [1_000_001, 1_000_000], [2_000_001, stdoutBuf.length - 2_000_000]])
  })

  it('operator fetching oversized logs reads only the newest maxBytes tail window', async () => {
    // Given a stderr log larger than 256 KiB and a stdout log larger than 16 MiB
    const stderrBuf = Buffer.concat([Buffer.from('H'.repeat(40_000)), Buffer.from('t'.repeat(300_000 - 40_000))])
    const stdoutBuf = Buffer.concat([Buffer.from('D'.repeat(200)), Buffer.from('s'.repeat(HARNESS_STDOUT_MAX_BYTES))])
    const scripted = makeScriptedSsh({ logs: { stdout: stdoutBuf, stderr: stderrBuf } })
    const seen: HarnessOutputInput[] = []
    const adapter = testAdapter({ interpret: (input) => { seen.push(input); return { ok: true, text: 'done' } } })

    // When start finishes and fetches both logs
    const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })
    await handle.result

    // Then only the last HARNESS_STDOUT_MAX_BYTES and HARNESS_STDERR_MAX_BYTES are read
    expect(seen).toHaveLength(1)
    expect(Buffer.byteLength(seen[0]!.stdout, 'utf8')).toBe(HARNESS_STDOUT_MAX_BYTES)
    expect(Buffer.byteLength(seen[0]!.stderr, 'utf8')).toBe(HARNESS_STDERR_MAX_BYTES)
    expect(seen[0]!.stderr).toBe(stderrBuf.subarray(stderrBuf.length - HARNESS_STDERR_MAX_BYTES).toString('utf8'))
    expect(seen[0]!.stdout).toBe(stdoutBuf.subarray(stdoutBuf.length - HARNESS_STDOUT_MAX_BYTES).toString('utf8'))
    expect(scripted.stdoutTails[0]).toContain('tail -c +201 ')
    expect(scripted.stderrTails[0]).toContain('tail -c +' + String(stderrBuf.length - HARNESS_STDERR_MAX_BYTES + 1) + ' ')
  })

  it('operator hitting log read failures gets bounded log diagnostics with stdout error priority', async () => {
    // Given wc failure, invalid wc output, failing second tail chunk and simultaneous stdout/stderr failures
    const bigStdout = Buffer.from('b'.repeat(1_200_000), 'utf8')
    const cases: Array<{ options: ScriptedSshOptions; expectedError: string; expectedText: string }> = [
      { options: { wcStdout: { success: false, exitCode: 1, stderr: 'disk error' } }, expectedError: 'the ssh stdout log could not be read: disk error', expectedText: '' },
      { options: { wcStderr: { stdout: 'not-a-size' } }, expectedError: 'the ssh stderr log could not be read: the remote log size was unreadable', expectedText: 'out' },
      { options: { logs: { stdout: bigStdout }, tailFail: { stream: 'stdout', call: 2, stderr: 'connection reset' } }, expectedError: 'the ssh stdout log could not be read: connection reset', expectedText: 'b'.repeat(1_000_000) },
      { options: { wcStdout: { stdout: 'bad' }, wcStderr: { stdout: 'also bad' } }, expectedError: 'the ssh stdout log could not be read: the remote log size was unreadable', expectedText: '' },
      { options: { tailFail: { stream: 'stdout', call: 1, throwError: 'tail threw' } }, expectedError: 'the ssh stdout log could not be read: tail threw', expectedText: '' },
    ]

    // When start runs with exitCode 0 for each log failure case
    for (const item of cases) {
      const scripted = makeScriptedSsh({ ...item.options, logs: item.options.logs ?? { stdout: Buffer.from('out'), stderr: Buffer.from('err') } })
      const seen: HarnessOutputInput[] = []
      const adapter = testAdapter({ interpret: (input) => { seen.push(input); return { ok: true, text: 'should not run' } } })
      const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })
      const outcome = await handle.result

      // Then log errors override a zero exit code, keep partial stdout and skip interpret
      expect(outcome).toEqual({ ok: false, text: item.expectedText, error: boundRef(item.expectedError, HARNESS_DIAGNOSTIC_MAX_BYTES) })
      expect(seen).toEqual([])
    }
  })

  it('operator reading wc sizes accepts only non-negative decimal safe integers', async () => {
    // Given wc outputs that are empty, hex, exponent, negative, fractional or overflowing
    const invalid = ['', '   \n', '0x10', '1e2', '-1', '+1', '1.5', 'Infinity', 'NaN', '12abc', '9'.repeat(30)]

    // When each invalid wc output is returned for stdout.log
    for (const wcOut of invalid) {
      const scripted = makeScriptedSsh({ wcStdout: { stdout: wcOut }, logs: { stdout: Buffer.from('hello') } })
      const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' })
      const outcome = await handle.result
      expect(outcome).toEqual({ ok: false, text: '', error: 'the ssh stdout log could not be read: the remote log size was unreadable' })
      expect(scripted.stdoutTails).toEqual([])
    }

    // Then none of them read log bytes, while a padded decimal count reads the exact size
    const valid = makeScriptedSsh({ wcStdout: { stdout: '  5  \n' }, logs: { stdout: Buffer.from('hello') } })
    const handle = await new SshHarnessRunner({ ssh: () => valid.face, pollIntervalMs: 1 }).start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' })
    expect(await handle.result).toEqual({ ok: true, text: 'hello' })
    expect(valid.stdoutTails).toHaveLength(1)
  })

  it('operator cancelling via handle or AbortSignal gets an aborted outcome and idempotent settlement', async () => {
    // Given two runs whose remote status stays running until TERM is delivered
    for (const mode of ['handle', 'signal'] as const) {
      let terminated = false
      const scripted = makeScriptedSsh({
        polls: [{ stdout: 'state=running\n' }],
        onKill: (command) => { if (command.startsWith('kill -TERM')) terminated = true },
      })
      const baseExec = scripted.face.exec
      scripted.face.exec = async (alias, command, options) => {
        if (command.includes('state=') && terminated) return execResult({ stdout: 'state=exited\n143\n' })
        return baseExec(alias, command, options)
      }
      const controller = new AbortController()
      const runner = new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 })
      const handle = await runner.start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/', signal: controller.signal })

      // When cancellation is requested once or concurrently
      if (mode === 'handle') await Promise.all([handle.cancel(), handle.cancel()])
      else controller.abort()
      const outcome = await handle.result
      await handle.cancel()

      // Then the outcome is the cancelled shape and stays unchanged after settlement
      expect(outcome).toEqual({ ok: false, aborted: true, text: '', error: 'the harness run was cancelled' })
      expect(await handle.result).toEqual(outcome)
      expect(scripted.killCommands().some(command => command.startsWith('kill -TERM '))).toBe(true)
      expect(scripted.cleanupCommands()).toHaveLength(1)
    }
  })

  it('operator hitting profile timeout gets a timeout outcome and cleanup errors never mask results', async () => {
    // Given a run with timeoutMs 20 whose remote status stays running until TERM, plus a normal run whose cleanup throws
    let terminated = false
    const timed = makeScriptedSsh({
      polls: [{ stdout: 'state=running\n' }],
      onKill: (command) => { if (command.startsWith('kill -TERM')) terminated = true },
    })
    const timedBaseExec = timed.face.exec
    timed.face.exec = async (alias, command, options) => {
      if (command.includes('state=') && terminated) return execResult({ stdout: 'state=exited\n143\n' })
      return timedBaseExec(alias, command, options)
    }
    const normalCleanupThrows = makeScriptedSsh({ cleanupThrows: true, logs: { stdout: Buffer.from('fine') } })

    // When both runs settle
    const timedHandle = await new SshHarnessRunner({ ssh: () => timed.face, pollIntervalMs: 1 }).start(sshProfile({ timeoutMs: 20 }), testAdapter(), { prompt: 'x', cwd: '/' })
    const timedOutcome = await timedHandle.result
    const normalHandle = await new SshHarnessRunner({ ssh: () => normalCleanupThrows.face, pollIntervalMs: 1 }).start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' })
    const normalOutcome = await normalHandle.result

    // Then timeout reports its duration without aborted and cleanup failure leaves the ok outcome intact
    expect(timedOutcome).toEqual({ ok: false, text: '', error: 'the harness run timed out after 20 ms' })
    expect(timed.killCommands().some(command => command.startsWith('kill -TERM'))).toBe(true)
    expect(normalOutcome).toEqual({ ok: true, text: 'fine' })
  })
})

describe('ssh harness security and launch guard invariants', () => {
  it('operator supplying env keys accepts only shell variable names and rejects injection keys before mkdir', async () => {
    // Given valid variable names and hostile keys containing spaces, equals, newlines, metacharacters or NUL
    const validKeys = ['A', '_x', 'a1', '__proto__', 'constructor', '_']
    const invalidKeys = ['1A', 'A B', 'FOO=bar', 'BAD\nKEY', 'BAD\rKEY', 'A;B', 'A$(id)', '', 'A' + NUL + 'B', 'A-B']

    // When start runs with each env key
    for (const key of validKeys) {
      const scripted = makeScriptedSsh()
      const env = { [key]: 'value' }
      const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile({ env }), testAdapter(), { prompt: 'x', cwd: '/' })
      const outcome = await handle.result
      expect(outcome.ok).toBe(true)
      const cmdSh = scripted.uploads.find(item => item.name === 'cmd.sh')?.content ?? ''
      expect(cmdSh).toContain('export ' + key + '=' + harnessShellQuote('value'))
    }
    for (const key of invalidKeys) {
      const scripted = makeScriptedSsh()
      const env = { [key]: 'value' }
      const error = await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile({ env }), testAdapter(), { prompt: 'x', cwd: '/' }))
      expect(error.name).toBe('Error')
      expect(error.message.endsWith('is not a variable name')).toBe(true)
      expect(scripted.commands).toEqual(['printf %s "$HOME"'])
      expect(scripted.uploads).toEqual([])
    }

    // Then valid keys are exported and no invalid key reaches a remote mkdir or upload
    expect(validKeys).toHaveLength(6)
    expect(invalidKeys).toHaveLength(10)
  })

  it('operator supplying an option-like argv[0] is refused before mkdir while path commands are allowed', async () => {
    // Given argv[0] values starting with '-' versus './', '/' or plain names
    const rejected = ['-a', '-l', '--help', '-']
    const allowed = ['./-a', '/bin/echo', 'echo-tool']

    // When start runs with each argv[0]
    for (const command of rejected) {
      const scripted = makeScriptedSsh()
      const adapter = testAdapter({ invocation: () => ({ argv: [command, 'arg'] }) })
      const error = await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' }))
      expect(error).toEqual({ name: 'Error', message: 'the harness adapter returned an option-like command name' })
      expect(scripted.commands).toEqual(['printf %s "$HOME"'])
      expect(scripted.uploads).toEqual([])
    }
    for (const command of allowed) {
      const scripted = makeScriptedSsh()
      const adapter = testAdapter({ invocation: () => ({ argv: [command, 'arg'] }) })
      const handle = await new SshHarnessRunner({ ssh: () => scripted.face, pollIntervalMs: 1 }).start(sshProfile(), adapter, { prompt: 'x', cwd: '/' })
      expect((await handle.result).ok).toBe(true)
    }

    // Then option-like names never reach cmd.sh and path-like names run normally
    expect(rejected).toHaveLength(4)
    expect(allowed).toHaveLength(3)
  })

  it('operator receiving a non-positive or unsafe launch pid refuses to start and never sends kill', async () => {
    // Given launch outputs with pid 0, negative, non-numeric, fractional or overflowing pids
    const badLaunches = ['0\n', '00\n', '-1\n', 'abc\n', '1.5\n', '', '\n', '9007199254740993\n', '9'.repeat(30) + '\n']

    // When start runs against each launch output
    for (const stdout of badLaunches) {
      const scripted = makeScriptedSsh({ launch: { stdout } })
      const error = await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' }))
      expect(error.message.startsWith('the ssh harness could not start: ')).toBe(true)
      expect(scripted.cleanupCommands()).toHaveLength(1)
      expect(scripted.killCommands()).toEqual([])
      expect(scripted.statusCalls()).toBe(0)
    }

    // Then none of them reach the poll loop or emit a kill command, and a multi-line pid uses its last line
    const good = makeScriptedSsh({ launch: { stdout: '111\n222\n' }, polls: [{ stdout: 'state=running\n' }] })
    let terminated = false
    const baseExec = good.face.exec
    good.face.exec = async (alias, command, options) => {
      if (command.includes('state=') && terminated) return execResult({ stdout: 'state=exited\n143\n' })
      return baseExec(alias, command, options)
    }
    const runner = new SshHarnessRunner({ ssh: () => good.face, pollIntervalMs: 1 })
    const handle = await runner.start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' })
    terminated = true
    await handle.cancel()
    expect(good.killCommands()).toContain('kill -TERM -222 2>/dev/null || kill -TERM 222 2>/dev/null || true')
    expect(badLaunches).toHaveLength(9)
  })

  it('operator hitting launch transport throw or non-zero exit cleans the remote directory before rejecting', async () => {
    // Given launch exec throwing an Error, a non-Error, returning non-zero exit or returning a bad pid
    const launches: Array<Partial<HarnessSshExecResult> | Error> = [
      new Error('ssh connection dropped'),
      { success: false, exitCode: 1, stderr: 'fork failed' },
      { success: true, exitCode: 0, stdout: 'not-a-pid\n' },
    ]

    // When start runs against each launch failure
    for (const launch of launches) {
      const scripted = makeScriptedSsh({ launch })
      const error = await captureError(() => new SshHarnessRunner({ ssh: () => scripted.face }).start(sshProfile(), testAdapter(), { prompt: 'x', cwd: '/' }))
      expect(error.name).toBe('Error')
      expect(error.message.startsWith('the ssh harness could not start: ')).toBe(true)
      expect(scripted.cleanupCommands()).toHaveLength(1)
      expect(scripted.uploads.map(item => item.name)).toEqual(['cmd.sh', 'wrapper.sh'])
      expect(scripted.statusCalls()).toBe(0)
    }

    // Then every launch failure removes the prepared remote directory and never enters polling
    expect(launches).toHaveLength(3)
  })
})
