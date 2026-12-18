import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { shellQuote } from '../src/core/shell.ts'
import type { SshWorkspaceRun } from '../src/core/workspace.ts'
import { admitRuns, normalizePerHostCap, orderQueue, type SshQueueEntry } from '../src/host/queue.ts'
import { assertRefSafeRunId, assertRemoteDirectory, cacheKey, gitWorkspaceLayout, RUN_BRANCH_PREFIX } from '../src/host/workspace/layout.ts'
import { fetchUrlCommand, pushBranchCommand, remoteStartRef } from '../src/host/workspace/remote-git.ts'
import { redactGitUrl } from '../src/host/workspace/remote.ts'

const SAFE_TEXT = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'
const URL_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&()*+,;=%\\\'"` '

function queueEntry(rng: Prng, index: number): SshQueueEntry {
  return {
    taskId: `task-${index}-${rng.int(0, 9)}`,
    runId: `run-${rng.int(0, 6)}`,
    startedAt: rng.int(0, 5),
  }
}

function validRunId(rng: Prng): string {
  return `run${rng.int(0, 99)}${rng.pick(['a', 'b', 'x1', 'work'])}`
}

function stateDirOf(rng: Prng): string {
  const segments = Array.from({ length: rng.int(1, 4) }, () => `seg${rng.int(0, 99)}`)
  return `/${segments.join('/')}${'/'.repeat(rng.int(0, 3))}`
}

function workspaceRun(stateDir: string, runId: string): SshWorkspaceRun {
  return { runId, host: 'devbox', stateDir, ssh: {} as SshWorkspaceRun['ssh'] }
}

describe('task-board ssh per-host queue properties', () => {
  it('operator queuing arbitrary entries gets FIFO by request instant with the run id as a stable tie-break', () => {
    // Given arbitrary queues with tied request instants
    const gen = {
      generate(rng: Prng) {
        const count = rng.int(0, 12)
        const entries: SshQueueEntry[] = []
        for (let i = 0; i < count; i += 1) entries.push(queueEntry(rng, i))
        return {
          entries,
          running: rng.int(-5, 30),
          cap: rng.pick([rng.int(-5, 40), 2, 2.7, 100, Number.NaN, Number.POSITIVE_INFINITY]),
        }
      },
    }
    // When ordering and admitting the entries against the cap
    const report = forAll(gen, ({ entries, running, cap }) => {
      const ordered = orderQueue(entries)
      const expectedOrder = [...entries].sort((left, right) => {
        if (left.startedAt !== right.startedAt) return left.startedAt - right.startedAt
        return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0
      })
      const normalizedCap = typeof cap === 'number' && Number.isFinite(cap)
        ? Math.min(16, Math.max(1, Math.trunc(cap)))
        : 2
      const free = Math.max(0, normalizedCap - Math.max(0, Math.trunc(running)))
      const admission = admitRuns(entries, running, cap)
      // Then ordering is stable and admission is an exact partition of the ordered queue into free slots and waiting
      expect(ordered).toEqual(expectedOrder)
      expect(orderQueue(ordered)).toEqual(ordered)
      expect([...ordered].sort((a, b) => a.taskId.localeCompare(b.taskId)))
        .toEqual([...entries].sort((a, b) => a.taskId.localeCompare(b.taskId)))
      expect(admission.start).toEqual(ordered.slice(0, free))
      expect(admission.waiting).toEqual(ordered.slice(free))
      expect([...admission.start, ...admission.waiting]).toEqual(ordered)
      expect(admission.start.length + admission.waiting.length).toBe(entries.length)
      expect(normalizePerHostCap(cap)).toBe(normalizedCap)
    }, { seed: 0x5c301, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator freeing one host slot on any queue hands it to the card that waited first', () => {
    // Given arbitrary queues and a cap with at most one free slot
    const gen = {
      generate(rng: Prng) {
        const count = rng.int(2, 10)
        const entries: SshQueueEntry[] = []
        for (let i = 0; i < count; i += 1) entries.push(queueEntry(rng, i))
        return { entries, cap: rng.int(2, 16) }
      },
    }
    // When comparing admission before and after one running slot is freed
    const report = forAll(gen, ({ entries, cap }) => {
      const before = admitRuns(entries, cap - 1, cap)
      const after = admitRuns(entries, cap - 2, cap)
      // Then the first waiting card moves into the newly free slot and the rest keep their order
      expect(before.start).toHaveLength(1)
      expect(after.start).toHaveLength(2)
      expect(after.start[1]).toEqual(before.waiting[0])
      expect(after.waiting).toEqual(before.waiting.slice(1))
    }, { seed: 0x5c302, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator storing any per-host cap value observes a clamped integer between one and sixteen', () => {
    // Given arbitrary numbers, strings, booleans and absent values
    const valueArb = {
      generate(rng: Prng): unknown {
        const kind = rng.int(0, 3)
        if (kind === 0) return rng.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2.9, -3.9, 100.9])
        if (kind === 1) return rng.int(-50, 100)
        if (kind === 2) return rng.pick(['3', '', 'two'])
        return rng.pick([null, undefined, true, false, {}, []])
      },
    }
    // When normalizing the value
    const report = forAll(valueArb, (value) => {
      const normalized = normalizePerHostCap(value)
      const expected = typeof value === 'number' && Number.isFinite(value)
        ? Math.min(16, Math.max(1, Math.trunc(value)))
        : 2
      // Then the result is always the documented integer bound
      expect(normalized).toBe(expected)
      expect(Number.isInteger(normalized)).toBe(true)
      expect(normalized).toBeGreaterThanOrEqual(1)
      expect(normalized).toBeLessThanOrEqual(16)
    }, { seed: 0x5c303, runs: 300 })
    expect(report.passed).toBe(300)
  })
})

describe('task-board ssh git workspace boundary properties', () => {
  it('operator naming arbitrary state directories and run ids gets only normalized absolute paths and ref-safe ids', () => {
    // Given arbitrary absolute state directories and candidate run ids
    const gen = {
      generate(rng: Prng) {
        const parts: string[] = []
        const count = rng.int(0, 4)
        for (let i = 0; i < count; i += 1) parts.push(rng.pick(['a', 'b', 'run', '1', '2', '.', '..', 'lock', '.lock', 'file.', '-', '_', '/']))
        return {
          stateDir: stateDirOf(rng),
          relative: `${rng.pick(['seg', 'a/b', './x'])}${rng.int(0, 9)}`,
          rootSlashes: '/'.repeat(rng.int(1, 5)),
          candidateRunId: parts.join(''),
          identity: arbString(rng, SAFE_TEXT, 0, 24),
        }
      },
    }
    // When normalizing directories and validating the run id against git ref rules
    const report = forAll(gen, ({ stateDir, relative, rootSlashes, candidateRunId, identity }) => {
      // Then directories normalize to absolute slash-trimmed paths and unsafe run ids are refused
      const normalized = assertRemoteDirectory(stateDir, 'state')
      expect(normalized).toBe(stateDir.replace(/\/+$/, ''))
      expect(assertRemoteDirectory(normalized, 'state')).toBe(normalized)
      expect(normalized.startsWith('/')).toBe(true)
      expect(normalized.endsWith('/')).toBe(false)
      expect(() => assertRemoteDirectory(relative, 'state')).toThrow(Error)
      expect(() => assertRemoteDirectory(rootSlashes, 'state')).toThrow(Error)

      const expectedSafe = candidateRunId !== '.' && candidateRunId !== '..'
        && /^[A-Za-z0-9._-]{1,128}$/.test(candidateRunId)
        && !/\.\.|\.lock$|^\.|\.$/.test(candidateRunId)
      if (expectedSafe) {
        expect(assertRefSafeRunId(candidateRunId)).toBe(candidateRunId)
      } else {
        expect(() => assertRefSafeRunId(candidateRunId)).toThrow(Error)
      }
      expect(cacheKey(identity)).toMatch(/^[0-9a-f]{16}$/)
      expect(cacheKey(identity)).toBe(cacheKey(identity))
    }, { seed: 0x5c304, runs: 350 })
    expect(report.passed).toBe(350)
  })

  it('operator laying out a git workspace gets deterministic hashed cache names and consistent branch refs', () => {
    // Given arbitrary valid state directories, run ids and source identities
    const gen = {
      generate(rng: Prng) {
        return { stateDir: stateDirOf(rng), runId: validRunId(rng), identity: arbString(rng, SAFE_TEXT, 0, 24) }
      },
    }
    // When deriving the git layout
    const report = forAll(gen, ({ stateDir, runId, identity }) => {
      const layout = gitWorkspaceLayout(workspaceRun(stateDir, runId), identity)
      const normalized = stateDir.replace(/\/+$/, '')
      // Then every path stays under the state directory and the branch always carries the provider prefix
      expect(layout.stateDir).toBe(normalized)
      expect(layout.runId).toBe(runId)
      expect(layout.branch).toBe(`${RUN_BRANCH_PREFIX}${runId}`)
      expect(layout.branch).toBe(`dsh-task/${runId}`)
      expect(layout.branchRef).toBe(`refs/heads/${layout.branch}`)
      expect(layout.baseRef).toBe(`refs/dsh-base/${runId}`)
      expect(layout.reposDir).toBe(`${normalized}/repos`)
      expect(layout.cacheDir).toBe(`${layout.reposDir}/${cacheKey(identity)}`)
      expect(layout.workspacesDir).toBe(`${normalized}/workspaces`)
      expect(layout.worktreeDir).toBe(`${layout.workspacesDir}/${runId}`)
      expect(layout.bundlesDir).toBe(`${normalized}/bundles`)
      for (const path of [layout.cacheDir, layout.worktreeDir, layout.bundlesDir]) {
        expect(path.startsWith(`${normalized}/`)).toBe(true)
      }
    }, { seed: 0x5c305, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator supplying an arbitrary repository address sees fetch and push place it only after the option terminator', () => {
    // Given arbitrary repository-like strings including leading dashes, quotes, spaces and substitutions
    const gen = {
      generate(rng: Prng) {
        const url = arbString(rng, URL_CHARS, 0, 30)
        return { stateDir: stateDirOf(rng), runId: validRunId(rng), identity: arbString(rng, SAFE_TEXT, 0, 16), url, base: `feature/${arbString(rng, SAFE_TEXT, 1, 8)}` }
      },
    }
    // When composing the fetch and push commands
    const report = forAll(gen, ({ stateDir, runId, identity, url, base }) => {
      const layout = gitWorkspaceLayout(workspaceRun(stateDir, runId), identity)
      const quoted = shellQuote(url)
      const fetchCommand = fetchUrlCommand(layout, url)
      const pushCommand = pushBranchCommand(layout, url)
      // Then the quoted address sits immediately after a quoted -- in both commands, even when it starts with a dash
      expect(fetchCommand).toContain(`'--' ${quoted} `)
      expect(pushCommand).toContain(`'--' ${quoted} `)
      expect(fetchCommand.indexOf("'--'")).toBeLessThan(fetchCommand.indexOf(quoted))
      expect(pushCommand.indexOf("'--'")).toBeLessThan(pushCommand.indexOf(quoted))
      expect(remoteStartRef({ kind: 'url', url })).toBe('refs/dsh-remote-head')
      expect(remoteStartRef({ kind: 'url', url, base })).toBe(`refs/dsh-remote/${base}`)
    }, { seed: 0x5c306, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator handing a URL with embedded credentials to an error path gets the credentials redacted', () => {
    // Given arbitrary URLs carrying a username, password and repository path
    const gen = {
      generate(rng: Prng) {
        return {
          user: `usr${rng.int(0, 99999)}x`,
          pass: `pw${rng.int(0, 99999)}zz`,
          repo: `repo${rng.int(0, 99999)}`,
        }
      },
    }
    // When redacting a parseable URL and one whose port forces the textual fallback
    const report = forAll(gen, ({ user, pass, repo }) => {
      // Then both the URL parser and the textual fallback remove the embedded credentials
      const url = `https://${user}:${pass}@example.com/${repo}.git`
      const redacted = redactGitUrl(url)
      const parsed = new URL(redacted)
      expect(parsed.username).toBe('***')
      expect(parsed.password).toBe('')
      expect(parsed.host).toBe('example.com')
      expect(parsed.pathname).toBe(`/${repo}.git`)
      expect(redacted).not.toContain(pass)
      expect(redacted).not.toContain(`${user}:`)
      const fallback = redactGitUrl(`https://${user}:${pass}@example.com:notaport/${repo}.git`)
      expect(fallback).toContain('//***@')
      expect(fallback).not.toContain(pass)
      expect(fallback).not.toContain(`${user}:`)
    }, { seed: 0x5c307, runs: 200 })
    expect(report.passed).toBe(200)
  })
})

function arbString(rng: Prng, alphabet: string, min: number, max: number): string {
  const len = rng.int(min, max)
  let out = ''
  for (let i = 0; i < len; i += 1) out += alphabet[rng.int(0, alphabet.length - 1)]
  return out
}

