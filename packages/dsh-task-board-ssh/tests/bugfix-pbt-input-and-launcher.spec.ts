import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { parseSshActionRequest, SSH_ACTION_NAMES } from '../src/core/action.ts'
import { CUSTOM_PLACEHOLDERS, validateCustomTemplate } from '../src/core/adapters/custom.ts'
import { readJsonLines } from '../src/core/adapters/types.ts'
import {
  buildLauncherCommand,
  buildLauncherInstallCommand,
  buildRunFileCommands,
  isRunId,
  launcherScriptHash,
  launcherScriptPath,
  parseLauncherStatus,
  runDirectory,
  stateDirForHome,
} from '../src/core/launcher.ts'
import { shellQuote } from '../src/core/shell.ts'

const SAFE_TEXT = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'
const KNOWN_STATES = ['running', 'exited', 'cancelled', 'lost', 'missing', 'not-running'] as const

function arbString(rng: Prng, alphabet: string, min: number, max: number): string {
  const len = rng.int(min, max)
  let out = ''
  for (let i = 0; i < len; i += 1) out += alphabet[rng.int(0, alphabet.length - 1)]
  return out
}

function randomJson(rng: Prng, depth: number): unknown {
  const kind = rng.int(0, depth <= 0 ? 3 : 5)
  if (kind === 0) return null
  if (kind === 1) return rng.bool()
  if (kind === 2) return rng.int(-50, 50)
  if (kind === 3) return rng.pick(['', 'ssh', 'run', 'task-1', 'refresh', 'set-target'])
  if (kind === 4) {
    const items: unknown[] = []
    const count = rng.int(0, 3)
    for (let i = 0; i < count; i += 1) items.push(randomJson(rng, depth - 1))
    return items
  }
  const record: Record<string, unknown> = {}
  const keys = ['extensionId', 'action', 'taskId', 'payload', 'text', 'target', 'offset', 'extra']
  const count = rng.int(0, 4)
  for (let i = 0; i < count; i += 1) record[rng.pick(keys)] = randomJson(rng, depth - 1)
  return record
}

function validTarget(): Record<string, unknown> {
  return {
    mode: 'direct',
    host: 'devbox',
    agent: { kind: 'dsh' },
    workspace: { kind: 'in-place', path: '/work/project' },
  }
}

function candidateRunId(rng: Prng): string {
  const parts: string[] = []
  const count = rng.int(0, 4)
  for (let i = 0; i < count; i += 1) parts.push(rng.pick(['a', 'b', 'run', '1', '2', '.', '..', 'lock', '.lock', 'file.', '-', '_', '/', ' ', '\\']))
  return parts.join('')
}

describe('task-board ssh action envelope properties', () => {
  it('operator sending arbitrary JSON values to the action parser gets a structured verdict and never an exception', () => {
    // Given arbitrary JSON values including envelopes with random members
    const gen = {
      generate(rng: Prng) {
        const value = randomJson(rng, 2)
        if (typeof value === 'object' && value !== null && !Array.isArray(value) && rng.bool(0.7)) {
          const record = value as Record<string, unknown>
          if (rng.bool(0.8)) record.extensionId = rng.pick(['ssh', 'other'])
          if (rng.bool(0.8)) record.action = rng.pick([...SSH_ACTION_NAMES, 'unknown'])
          if (rng.bool(0.7)) record.taskId = rng.pick(['task-1', '', 'a b', 'x'.repeat(129)])
          if (rng.bool(0.7)) record.payload = { text: rng.pick(['hello', '   ', 'x'.repeat(4001)]), offset: rng.int(-2, 5) }
        }
        return value
      },
    }
    // When parsing each value
    const report = forAll(gen, (value) => {
      const result = parseSshActionRequest(value)
      // Then failures carry path-specific diagnostics and accepted values satisfy the action shape
      expect(typeof result.ok).toBe('boolean')
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0)
        for (const issue of result.errors) {
          expect(typeof issue.path).toBe('string')
          expect(typeof issue.message).toBe('string')
        }
      } else {
        expect(SSH_ACTION_NAMES as readonly string[]).toContain(result.value.action)
        if (result.value.action !== 'refresh') {
          expect(result.value.taskId.length).toBeGreaterThan(0)
          expect(result.value.taskId.length).toBeLessThanOrEqual(128)
          expect(/\s/.test(result.value.taskId)).toBe(false)
        }
        if (result.value.action === 'follow-up') {
          expect(result.value.text.length).toBeGreaterThan(0)
          expect(result.value.text.length).toBeLessThanOrEqual(4000)
        }
        if (result.value.action === 'rework') {
          expect(result.value.instructions.length).toBeGreaterThan(0)
          expect(result.value.instructions.length).toBeLessThanOrEqual(4000)
        }
        if (result.value.action === 'refresh') {
          const offset = result.value.offset
          if (offset !== undefined) {
            expect(Number.isInteger(offset)).toBe(true)
            expect(offset).toBeGreaterThanOrEqual(0)
          }
        }
      }
    }, { seed: 0x5c401, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator mutating a valid action envelope sees only the untouched envelope accepted', () => {
    // Given valid envelopes with one injected defect each
    const gen = {
      generate(rng: Prng) {
        const action = rng.pick(SSH_ACTION_NAMES)
        const envelope: Record<string, unknown> = { extensionId: 'ssh', action, taskId: 'task-1', payload: {} }
        if (action === 'follow-up') envelope.payload = { text: 'hello' }
        else if (action === 'rework') envelope.payload = { instructions: 'redo' }
        else if (action === 'set-target') envelope.payload = { target: validTarget() }
        else if (action === 'refresh') envelope.payload = { offset: 0, runId: 'run-1' }
        const mutation = rng.pick(['none', 'extra-top', 'extra-payload', 'wrong-extension', 'unknown-action', 'whitespace-task', 'long-text', 'negative-offset'] as const)
        if (mutation === 'extra-top') envelope.surprise = true
        else if (mutation === 'extra-payload') envelope.payload = { ...(envelope.payload as Record<string, unknown>), surprise: 1 }
        else if (mutation === 'wrong-extension') envelope.extensionId = 'other'
        else if (mutation === 'unknown-action') envelope.action = 'invented'
        else if (mutation === 'whitespace-task') envelope.taskId = 'task 1'
        else if (mutation === 'long-text') {
          if (action === 'follow-up') envelope.payload = { text: 'x'.repeat(4001) }
          else if (action === 'rework') envelope.payload = { instructions: 'x'.repeat(4001) }
          else if (action === 'refresh') envelope.payload = { offset: 0, extra: true }
          else envelope.payload = { text: 'x' }
        } else if (mutation === 'negative-offset') envelope.payload = { offset: -1 }
        return { envelope, mutation }
      },
    }
    // When parsing the mutated envelope
    const report = forAll(gen, ({ envelope, mutation }) => {
      const result = parseSshActionRequest(envelope)
      // Then only the untouched envelope parses
      expect(result.ok).toBe(mutation === 'none')
      if (!result.ok) expect(result.errors.length).toBeGreaterThan(0)
    }, { seed: 0x5c402, runs: 400 })
    expect(report.passed).toBe(400)
  })
})

describe('task-board ssh custom template and agent output properties', () => {
  it('operator validating arbitrary templates sees a refusal exactly when a placeholder, length or prompt reference is invalid', () => {
    // Given arbitrary compositions of literals, known placeholders and unknown placeholders
    const PIECES = [
      'echo ', ' ', '|', 'cat', 'x', '"', "'", ':', '0', '\\', '-',
      '{prompt_file}', '{cwd}', '{session}', '{foo}', '{bar_baz}', '{x}', '{nope}',
    ]
    const gen = {
      generate(rng: Prng) {
        let template = ''
        const count = rng.int(0, 14)
        for (let i = 0; i < count; i += 1) template += rng.pick(PIECES)
        return template
      },
    }
    // When validating each template
    const report = forAll(gen, (template) => {
      const unknown = [...template.matchAll(/\{([a-z_]+)\}/g)]
        .some(match => !(CUSTOM_PLACEHOLDERS as readonly string[]).includes(match[1]!))
      const expectedValid = template.trim().length > 0 && template.length <= 2048 && !unknown && template.includes('{prompt_file}')
      const problem = validateCustomTemplate(template)
      // Then the verdict matches the documented placeholder grammar
      expect(problem === undefined).toBe(expectedValid)
      if (problem !== undefined) expect(typeof problem).toBe('string')
    }, { seed: 0x5c403, runs: 350 })
    expect(report.passed).toBe(350)
    expect(validateCustomTemplate(`{prompt_file}${'x'.repeat(2048)}`)).toMatch(/2048/)
    expect(validateCustomTemplate('{prompt_file}\u0000')).toMatch(/NUL/)
  })

  it('operator reading arbitrary agent output text gets exactly the JSON object lines and skips progress text', () => {
    // Given arbitrary outputs mixing JSON objects, arrays, progress text and truncated lines
    const gen = {
      generate(rng: Prng) {
        const lines: string[] = []
        const count = rng.int(0, 8)
        for (let i = 0; i < count; i += 1) {
          const kind = rng.int(0, 4)
          if (kind === 0) lines.push(JSON.stringify({ type: rng.pick(['delta', 'done']), value: rng.int(0, 9) }))
          else if (kind === 1) lines.push(rng.pick(['progress...', '', '   ', '{"cut']))
          else if (kind === 2) lines.push('[1,2,3]')
          else if (kind === 3) lines.push(JSON.stringify({ sessionId: `s-${rng.int(0, 9)}`, ok: rng.bool() }))
          else lines.push(arbString(rng, '{}[]":,0123456789abcxyz \t', 0, 18))
        }
        return lines.join('\n')
      },
    }
    // When parsing the NDJSON stream
    const report = forAll(gen, (output) => {
      const expected: Record<string, unknown>[] = []
      for (const line of output.split('\n')) {
        const text = line.trim()
        if (text.length === 0 || !text.startsWith('{')) continue
        try {
          const parsed: unknown = JSON.parse(text)
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) expected.push(parsed as Record<string, unknown>)
        } catch {
          // A truncated or non-JSON line is skipped.
        }
      }
      const events = readJsonLines(output)
      // Then only parseable object lines survive, in order
      expect(events).toEqual(expected)
      for (const event of events) {
        expect(Array.isArray(event)).toBe(false)
        expect(typeof event).toBe('object')
      }
    }, { seed: 0x5c404, runs: 350 })
    expect(report.passed).toBe(350)
  })
})

describe('task-board ssh launcher protocol properties', () => {
  it('operator resolving the remote state directory strips trailing home slashes before appending the suffix', () => {
    // Given arbitrary home paths with trailing slashes
    const gen = { generate: (rng: Prng) => ({ home: `/${arbString(rng, SAFE_TEXT, 1, 10)}${'/'.repeat(rng.int(0, 3))}` }) }
    // When resolving the state directory for each home
    const report = forAll(gen, ({ home }) => {
      // Then the suffix follows exactly one separator
      expect(stateDirForHome(home)).toBe(`${home.replace(/\/+$/, '')}/.dsh/task-board-ssh`)
    }, { seed: 0x5c409, runs: 150 })
    expect(report.passed).toBe(150)
    expect(stateDirForHome('/')).toBe('/.dsh/task-board-ssh')
  })

  it('operator reading arbitrary launcher status text gets a known state or unknown with integral fields', () => {
    // Given arbitrary state lines, unknown states and garbage text
    const gen = {
      generate(rng: Prng) {
        const state = rng.pick([...KNOWN_STATES, 'invented', 'RUNNING', ''])
        const pid = rng.int(-5, 99_999)
        const exit = rng.int(-3, 255)
        const bytes = rng.int(-5, 100_000)
        const started = rng.pick(['0', '1', '2', ''])
        const canonical = `state=${state} pid=${pid} exit=${exit} bytes=${bytes} started=${started}`
        const garbage = arbString(rng, 'abcdefghijklmnopqrstuvwxyz0123456789 =_\n', 0, 40)
        return { canonical, garbage, state, pid, exit, bytes, started }
      },
    }
    // When parsing both the canonical line and arbitrary garbage
    const report = forAll(gen, ({ canonical, garbage, state, pid, exit, bytes, started }) => {
      // Then canonical fields survive intact while arbitrary text yields a known or unknown state
      const status = parseLauncherStatus(canonical)
      const known = (KNOWN_STATES as readonly string[]).includes(state)
      expect(status.state).toBe(known ? state : 'unknown')
      if (known) {
        expect(status.pid).toBe(pid > 0 ? pid : undefined)
        expect(status.exitCode).toBe(exit)
        expect(status.bytes).toBe(bytes)
        expect(status.started).toBe(started === '1' ? true : started === '0' ? false : undefined)
      } else {
        expect(Object.keys(status)).toEqual(['state'])
      }
      const loose = parseLauncherStatus(garbage)
      expect([...KNOWN_STATES, 'unknown']).toContain(loose.state)
      if (loose.state === 'unknown') {
        expect(Object.keys(loose)).toEqual(['state'])
      } else {
        if (loose.pid !== undefined) {
          expect(Number.isInteger(loose.pid)).toBe(true)
          expect(loose.pid).toBeGreaterThan(0)
        }
        if (loose.exitCode !== undefined) expect(Number.isInteger(loose.exitCode)).toBe(true)
        if (loose.bytes !== undefined) expect(Number.isInteger(loose.bytes)).toBe(true)
        if (loose.started !== undefined) expect(typeof loose.started).toBe('boolean')
      }
    }, { seed: 0x5c405, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator installing a launcher through staging replaces the target atomically and never writes through it', () => {
    // Given arbitrary launcher script contents and state directories
    const SCRIPT_CHARS = 'abcXYZ0123 \'"\\$`|;<>(){}\n\t'
    const gen = {
      generate(rng: Prng) {
        const stateDir = `/home/user/${arbString(rng, SAFE_TEXT, 1, 10)}/state${rng.int(0, 99)}`
        return { stateDir, script: arbString(rng, SCRIPT_CHARS, 0, 40) }
      },
    }
    // When computing the hash and composing the install command
    const report = forAll(gen, ({ stateDir, script }) => {
      const hash = launcherScriptHash(script)
      const path = launcherScriptPath(stateDir, hash)
      const staging = shellQuote(`${path}.install.`) + '$$'
      const install = buildLauncherInstallCommand(stateDir, script)
      // Then writes land in a PID-suffixed staging file that is renamed over the final path
      expect(hash).toMatch(/^[0-9a-f]{8}$/)
      expect(launcherScriptHash(script)).toBe(hash)
      expect(path).toBe(`${stateDir}/runner-${hash}.sh`)
      expect(launcherScriptPath(stateDir)).toBe(`${stateDir}/runner-${launcherScriptHash()}.sh`)
      expect(install).toContain(`printf '%s' ${shellQuote(script)} > ${staging}`)
      expect(install).toContain(`chmod 700 ${staging}`)
      expect(install).toContain(`mv -f ${staging} ${shellQuote(path)}`)
      expect(install).not.toContain(`> ${shellQuote(path)}`)
    }, { seed: 0x5c406, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator naming arbitrary run ids gets path-safe directories and quoted launcher commands only for valid ids', () => {
    // Given arbitrary candidate run ids, state directories and valid byte offsets
    const gen = {
      generate(rng: Prng) {
        return {
          stateDir: `/home/user/state${rng.int(0, 99)}`,
          candidate: candidateRunId(rng),
          offset: rng.int(0, 1_000_000),
          prompt: arbString(rng, 'abcXYZ0123 \'"\\$`|;<>(){}\n\t', 0, 30),
        }
      },
    }
    // When validating the id and composing run paths, launcher commands and run files
    const report = forAll(gen, ({ stateDir, candidate, offset, prompt }) => {
      // Then only grammar-valid ids reach a run directory and every interpolated word is shell-quoted
      const valid = candidate !== '.' && candidate !== '..' && /^[A-Za-z0-9._-]{1,128}$/.test(candidate)
      expect(isRunId(candidate)).toBe(valid)
      if (valid) {
        const directory = runDirectory(stateDir, candidate)
        expect(directory).toBe(`${stateDir}/runs/${candidate}`)
        const command = buildLauncherCommand({ stateDir, verb: 'tail', runId: candidate, offset })
        expect(command).toContain(`TASK_BOARD_SSH_STATE=${shellQuote(stateDir)}`)
        expect(command).toContain(shellQuote(`${stateDir}/runner-${launcherScriptHash()}.sh`))
        expect(command).toContain(shellQuote(candidate))
        expect(command).toContain(shellQuote(String(offset)))
        const files = buildRunFileCommands({
          stateDir,
          runId: candidate,
          prompt,
          command: { command: 'claude' },
          cwd: '/work/project',
          spec: { runId: candidate },
        })
        expect(files).toHaveLength(5)
        expect(files[0]).toBe(`mkdir -p ${shellQuote(directory)}`)
        expect(files[1]).toContain(`printf '%s' ${shellQuote(prompt)} > ${shellQuote(`${directory}/prompt.txt`)}`)
        expect(files[4]).toContain(shellQuote(`${directory}/spec.json`))
      } else {
        expect(() => runDirectory(stateDir, candidate)).toThrow(RangeError)
        expect(() => buildLauncherCommand({ stateDir, verb: 'start', runId: candidate })).toThrow(RangeError)
      }
    }, { seed: 0x5c407, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator passing an impossible tail offset or byte limit sees the launcher builder refuse before any command exists', () => {
    // Given valid run ids and invalid offsets and limits
    const stateDir = '/home/user/state'
    // When asking for a tail or stderr command with invalid numeric arguments
    const report = forAll({ generate: (rng: Prng) => ({ offset: rng.pick([-1, -100, 1.5, Number.NaN]), limit: rng.pick([0, -2, 3.5, Number.NaN]) }) }, ({ offset, limit }) => {
      // Then every invalid numeric argument is refused with a RangeError
      expect(() => buildLauncherCommand({ stateDir, verb: 'tail', runId: 'run-1', offset })).toThrow(RangeError)
      expect(() => buildLauncherCommand({ stateDir, verb: 'tail', runId: 'run-1', offset: 0, limit })).toThrow(RangeError)
      expect(() => buildLauncherCommand({ stateDir, verb: 'stderr', runId: 'run-1', limit })).toThrow(RangeError)
    }, { seed: 0x5c408, runs: 80 })
    expect(report.passed).toBe(80)
  })
})