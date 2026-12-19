import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsError } from '../src/core/errors.ts'
import { HarnessLedger, HARNESS_LEDGER_FILE } from '../src/host/harness-ledger.ts'
import { fakeProfile } from './harness-helpers.ts'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-harness-ledger-'))
  dirs.push(dir)
  return dir
}

function codeOf(action: () => unknown): string {
  try {
    action()
  } catch (error) {
    if (error instanceof AgentsError) return error.code
    throw error
  }
  throw new Error('the operation did not refuse')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('harness ledger storage', () => {
  it('operator persists one profile through mutate and reads it back after reopen', () => {
    // Given an open ledger, When a profile is written and the ledger reopened from the same directory, Then the profile survives byte for byte.
    const dir = tempDir()
    const first = HarnessLedger.open({ dir, now: () => 10 })
    const profile = fakeProfile({ model: 'fast' })
    first.mutate((harnesses) => { harnesses.push(profile) })
    expect(first.revision).toBe(1)
    first.dispose()
    const second = HarnessLedger.open({ dir, now: () => 20 })
    expect(second.snapshot()).toEqual([profile])
    second.dispose()
  })

  it('operator refuses a write through a disposed harness ledger so a reloaded owner keeps its edits', () => {
    // Given a harness ledger disposed after another owner took over, When the old handle mutates, Then it is refused and the new owner's document stays on disk.
    const dir = tempDir()
    const first = HarnessLedger.open({ dir, now: () => 10 })
    first.dispose()
    const second = HarnessLedger.open({ dir, now: () => 20 })
    second.mutate((harnesses) => { harnesses.push(fakeProfile({ id: 'second' })) })
    expect(codeOf(() => first.mutate((harnesses) => { harnesses.length = 0 }))).toBe('ledger-owned')
    const onDisk = JSON.parse(readFileSync(join(dir, HARNESS_LEDGER_FILE), 'utf8')) as { harnesses: Array<{ id: string }> }
    expect(onDisk.harnesses.map(entry => entry.id)).toEqual(['second'])
    second.dispose()
  })

  it('user loses nothing when the stored harness file is corrupt: the bytes stay untouched and opening refuses', () => {
    // Given a corrupt harness file, When the ledger opens, Then it refuses as ledger-corrupt and leaves the file bytes identical.
    const dir = tempDir()
    const file = join(dir, HARNESS_LEDGER_FILE)
    writeFileSync(file, '{ not json', 'utf8')
    expect(codeOf(() => HarnessLedger.open({ dir }))).toBe('ledger-corrupt')
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
  })

  it('operator refuses a second live owner lock and reclaims after dispose', () => {
    // Given a live ledger owner, When a second open runs, Then it is refused as owned until the first disposes.
    const dir = tempDir()
    const first = HarnessLedger.open({ dir })
    expect(codeOf(() => HarnessLedger.open({ dir }))).toBe('ledger-owned')
    first.dispose()
    const third = HarnessLedger.open({ dir })
    expect(third.snapshot()).toEqual([])
    third.dispose()
  })

  it('operator refuses a ledger row that breaks the profile schema', () => {
    // Given a stored row with an unknown transport, When the ledger reads it, Then the document is corrupt rather than repaired.
    const dir = tempDir()
    writeFileSync(join(dir, HARNESS_LEDGER_FILE), JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      harnesses: [{ ...fakeProfile(), transport: 'carrier' }],
    }), 'utf8')
    expect(codeOf(() => HarnessLedger.open({ dir }))).toBe('ledger-corrupt')
  })
})
