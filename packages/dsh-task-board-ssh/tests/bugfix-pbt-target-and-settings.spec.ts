import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { parseAgentRowsText, readAgentRows, withAgentCommand } from '../src/client/ssh/settings-section.tsx'
import {
  HOST_ALIAS_RE,
  isTerminalRunPhase,
  parseSshRunRecord,
  parseSshTarget,
  SSH_AGENT_KINDS,
  SSH_TERMINAL_RUN_PHASES,
  type SshRunPhase,
} from '../src/core/target.ts'

const RUN_PHASES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'lost'] as const
const OVERRIDE_KINDS = ['dsh', 'claude', 'codex'] as const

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
  if (kind === 2) return rng.int(-20, 20)
  if (kind === 3) return rng.pick(['', 'direct', 'proxy', 'devbox', 'dsh', 'git', 'in-place', 'url'])
  if (kind === 4) {
    const items: unknown[] = []
    const count = rng.int(0, 2)
    for (let i = 0; i < count; i += 1) items.push(randomJson(rng, depth - 1))
    return items
  }
  const record: Record<string, unknown> = {}
  const keys = ['mode', 'host', 'agent', 'workspace', 'kind', 'command', 'resumeCommand', 'source', 'url', 'base', 'path', 'workspaceId', 'extra']
  const count = rng.int(0, 5)
  for (let i = 0; i < count; i += 1) record[rng.pick(keys)] = randomJson(rng, depth - 1)
  return record
}

function validTarget(rng: Prng): Record<string, unknown> {
  const agent = rng.bool()
    ? { kind: rng.pick(['dsh', 'claude', 'codex'] as const) }
    : { kind: 'custom', command: 'cat {prompt_file}', resumeCommand: 'cat {session} {prompt_file}' }
  const workspace = rng.bool()
    ? { kind: 'in-place', path: `/work/${rng.int(0, 99)}` }
    : { kind: 'git', source: { kind: 'url', url: 'https://example.com/repo.git', base: `feature${rng.int(0, 9)}` } }
  return { mode: rng.pick(['direct', 'proxy'] as const), host: `host${rng.int(0, 99)}`, agent, workspace }
}

function validRun(rng: Prng): Record<string, unknown> {
  const run: Record<string, unknown> = {
    runId: `run-${rng.int(1, 99)}`,
    phase: rng.pick(RUN_PHASES),
    startedAt: rng.int(0, 2_000_000_000),
  }
  if (rng.bool(0.5)) run.finishedAt = rng.int(0, 2_000_000_000)
  if (rng.bool(0.5)) run.exitCode = rng.int(-1, 255)
  if (rng.bool(0.5)) run.sessionId = `session-${rng.int(0, 99)}`
  if (rng.bool(0.4)) run.bytes = rng.int(0, 1_000_000)
  if (rng.bool(0.4)) run.branch = `dsh-task/run-${rng.int(1, 99)}`
  if (rng.bool(0.4)) run.summary = `done ${rng.int(0, 9)}`
  if (rng.bool(0.3)) run.error = `failed ${rng.int(0, 9)}`
  if (rng.bool(0.3)) run.followUps = rng.int(0, 4)
  if (rng.bool(0.3)) run.executionId = `exec-${rng.int(0, 99)}`
  if (rng.bool(0.3)) run.lastActivityAt = rng.int(0, 2_000_000_000)
  if (rng.bool(0.3)) run.errorCode = `E${rng.int(0, 9)}`
  return run
}

function isSafeGitRefSegment(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return false
  }
  if (/[~^:?*[\\]/.test(value)) return false
  return !(value.includes('..') || value.includes('@{') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock') || value.includes('//'))
}

describe('task-board ssh target and run record validation properties', () => {
  it('operator parsing arbitrary JSON values gets a structured verdict, never an exception and an idempotent accepted value', () => {
    // Given arbitrary JSON values for both target and run record parsers
    const gen = { generate: (rng: Prng) => randomJson(rng, 2) }
    // When parsing each value as a target and as a run record
    const report = forAll(gen, (value) => {
      const target = parseSshTarget(value)
      const run = parseSshRunRecord(value)
      expect(typeof target.ok).toBe('boolean')
      expect(typeof run.ok).toBe('boolean')
      // Then accepted targets satisfy the alias and kind grammar and re-parse to themselves
      if (!target.ok) {
        expect(target.errors.length).toBeGreaterThan(0)
      } else {
        expect(HOST_ALIAS_RE.test(target.value.host)).toBe(true)
        expect(['direct', 'proxy']).toContain(target.value.mode)
        expect(SSH_AGENT_KINDS as readonly string[]).toContain(target.value.agent.kind)
        expect(['in-place', 'git']).toContain(target.value.workspace.kind)
        const again = parseSshTarget(target.value)
        expect(again.ok).toBe(true)
        if (again.ok) expect(again.value).toEqual(target.value)
      }
      // Then accepted run records carry a safe id, allowed phase and finite timestamps
      if (!run.ok) {
        expect(run.errors.length).toBeGreaterThan(0)
      } else {
        expect(/^[A-Za-z0-9._-]{1,128}$/.test(run.value.runId)).toBe(true)
        expect(run.value.runId === '.' || run.value.runId === '..').toBe(false)
        expect(RUN_PHASES as readonly string[]).toContain(run.value.phase)
        expect(Number.isFinite(run.value.startedAt)).toBe(true)
        const again = parseSshRunRecord(run.value)
        expect(again.ok).toBe(true)
        if (again.ok) expect(again.value).toEqual(run.value)
      }
      for (const issue of [...target.ok ? [] : target.errors, ...run.ok ? [] : run.errors]) {
        expect(typeof issue.path).toBe('string')
        expect(typeof issue.message).toBe('string')
      }
    }, { seed: 0x5c501, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator pinning an arbitrary repository URL or base ref gets it accepted exactly when it cannot become a git option', () => {
    // Given arbitrary URL text including leading dashes, whitespace, NUL bytes and control characters
    const URL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&()*+,;=% \\t\\n\u0000'
    const BASE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-._/~^:?*[\\@{} '
    const gen = {
      generate(rng: Prng) {
        return {
          url: arbString(rng, URL_ALPHABET, 0, 18),
          base: arbString(rng, BASE_ALPHABET, 1, 12),
          useBase: rng.bool(),
          mode: rng.pick(['direct', 'proxy'] as const),
        }
      },
    }
    // When validating a git target whose source carries the generated URL and base
    const report = forAll(gen, ({ url, base, useBase, mode }) => {
      const source = useBase ? { kind: 'url', url, base } : { kind: 'url', url }
      const parsed = parseSshTarget({
        mode,
        host: `host${'1'.repeat(1)}`,
        agent: { kind: 'dsh' },
        workspace: { kind: 'git', source },
      })
      const urlOk = url.length > 0 && url.length <= 2048 && !url.startsWith('-') && !url.includes('\u0000') && !/\s/.test(url)
      const baseOk = !useBase
        || (!base.startsWith('-') && base.length > 0 && base.length <= 2048 && isSafeGitRefSegment(base))
      // Then the parser accepts exactly the safe pair and rejects option-shaped values
      expect(parsed.ok).toBe(urlOk && baseOk)
      if (parsed.ok) {
        expect(parsed.value.workspace.kind).toBe('git')
        if (parsed.value.workspace.kind === 'git' && parsed.value.workspace.source.kind === 'url') {
          expect(parsed.value.workspace.source.url).toBe(url)
          if (useBase) expect(parsed.value.workspace.source.base).toBe(base)
        }
      }
    }, { seed: 0x5c502, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator adding an unknown member to any target or run record nesting sees it refused rather than dropped', () => {
    // Given valid targets and run records with one unknown member injected at a random level
    const gen = {
      generate(rng: Prng) {
        const target = validTarget(rng)
        const mutation = rng.pick(['none', 'target', 'agent', 'workspace', 'run'] as const)
        if (mutation === 'target') target.unexpected = rng.int(0, 9)
        else if (mutation === 'agent') (target.agent as Record<string, unknown>).unexpected = rng.int(0, 9)
        else if (mutation === 'workspace') (target.workspace as Record<string, unknown>).unexpected = rng.int(0, 9)
        const run = validRun(rng)
        if (mutation === 'run') run.unexpected = rng.int(0, 9)
        return { target, run, mutation }
      },
    }
    // When parsing the target and run record
    const report = forAll(gen, ({ target, run, mutation }) => {
      const parsedTarget = parseSshTarget(target)
      const parsedRun = parseSshRunRecord(run)
      // Then the injected unknown member is reported as a refusal on that parser
      expect(parsedTarget.ok).toBe(mutation !== 'target' && mutation !== 'agent' && mutation !== 'workspace')
      expect(parsedRun.ok).toBe(mutation !== 'run')
      if (!parsedTarget.ok) {
        expect(parsedTarget.errors.some(issue => issue.message.includes('unknown field'))).toBe(true)
      }
      if (!parsedRun.ok) {
        expect(parsedRun.errors.some(issue => issue.message.includes('unknown field'))).toBe(true)
      }
    }, { seed: 0x5c503, runs: 350 })
    expect(report.passed).toBe(350)
  })

  it('operator asking whether any run phase is terminal gets the four settled phases only', () => {
    // Given every declared run phase
    const gen = { generate: (rng: Prng) => rng.pick(RUN_PHASES) }
    // When asking isTerminalRunPhase
    const report = forAll(gen, (phase) => {
      // Then only succeeded, failed, cancelled and lost are terminal
      expect(isTerminalRunPhase(phase as SshRunPhase)).toBe((SSH_TERMINAL_RUN_PHASES as readonly string[]).includes(phase))
    }, { seed: 0x5c504, runs: 120 })
    expect(report.passed).toBe(120)
  })
})

describe('task-board ssh settings agent row properties', () => {
  it('operator editing one agent row preserves other rows, resume templates and ordering then clears cleanly', () => {
    // Given arbitrary stored agent row JSON, an edited kind and a command draft
    const gen = {
      generate(rng: Prng) {
        const textMode = rng.int(0, 3)
        let text: string
        if (textMode === 0) {
          text = arbString(rng, '{}[]":,abc0123 ', 0, 24)
        } else {
          const rows: Array<Record<string, unknown>> = []
          for (const kind of SSH_AGENT_KINDS) {
            if (!rng.bool(0.6)) continue
            const row: Record<string, unknown> = { kind, command: `echo {prompt_file} ${rng.int(0, 9)}` }
            if (rng.bool(0.5)) row.resumeCommand = `echo {session} {prompt_file}`
            rows.push(row)
          }
          text = rows.length === 0 ? '' : JSON.stringify(rows)
        }
        const command = rng.pick(['', '   ', 'cat {prompt_file}', 'echo "x" {cwd}'])
        return { text, kind: rng.pick(SSH_AGENT_KINDS), command }
      },
    }
    // When writing the row and reading the result back
    const report = forAll(gen, ({ text, kind, command }) => {
      const before = parseAgentRowsText(text)
      const previous = before.find(row => row.kind === kind)
      const updated = withAgentCommand(text, kind, command)
      const after = parseAgentRowsText(updated)
      const edited = after.find(row => row.kind === kind)
      // Then the edited row reflects the draft or clears, while every other row survives unchanged
      if (command.trim() === '') {
        expect(edited).toBeUndefined()
      } else {
        expect(edited?.command).toBe(command)
        if (previous?.resumeCommand !== undefined) expect(edited?.resumeCommand).toBe(previous.resumeCommand)
      }
      for (const row of before) {
        if (row.kind === kind) continue
        expect(after.find(candidate => candidate.kind === row.kind)).toEqual(row)
      }
      const overrideSeen = after.filter(row => (OVERRIDE_KINDS as readonly string[]).includes(row.kind)).map(row => row.kind)
      const expectedOverride = OVERRIDE_KINDS.filter(candidate => after.some(row => row.kind === candidate))
      expect(overrideSeen).toEqual(expectedOverride)
      const firstExtra = after.findIndex(row => !(OVERRIDE_KINDS as readonly string[]).includes(row.kind))
      if (firstExtra >= 0) {
        for (let i = firstExtra; i < after.length; i += 1) {
          expect(OVERRIDE_KINDS as readonly string[]).not.toContain(after[i]!.kind)
        }
      }
      expect(withAgentCommand(updated, kind, command)).toBe(updated)
    }, { seed: 0x5c505, runs: 350 })
    expect(report.passed).toBe(350)
  })

  it('operator reading arbitrary settings values sees malformed rows dropped and never an exception', () => {
    // Given arbitrary JSON-ish text and arbitrary array values
    const gen = {
      generate(rng: Prng) {
        return {
          text: arbString(rng, '{}[]":,abcxyz0123 \n\t', 0, 30),
          value: randomJson(rng, 2),
        }
      },
    }
    // When parsing the text and reading the array value
    const report = forAll(gen, ({ text, value }) => {
      const rows = parseAgentRowsText(text)
      const read = readAgentRows(value)
      // Then only rows with a known kind and a non-blank command survive
      expect(Array.isArray(rows)).toBe(true)
      expect(Array.isArray(read)).toBe(true)
      if (text.trim() === '') expect(rows).toEqual([])
      for (const row of [...rows, ...read]) {
        expect(SSH_AGENT_KINDS as readonly string[]).toContain(row.kind)
        expect(row.command.trim().length).toBeGreaterThan(0)
        if (row.resumeCommand !== undefined) expect(row.resumeCommand.trim().length).toBeGreaterThan(0)
      }
    }, { seed: 0x5c506, runs: 350 })
    expect(report.passed).toBe(350)
  })
})