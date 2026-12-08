import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { removeSessionDir } from '../src/host/session-files.ts'
import { arb, forAll } from '../../../shared/testing/pbt.ts'

describe('session-archive confinement properties (P1 root-delete guard)', () => {
  it('operator cannot delete the sessions root directory itself through removeSessionDir', () => {
    // Given a temporary sessions root and arbitrary equivalent paths resolving to that root
    const base = mkdtempSync(join(tmpdir(), 'dsh-sa-pbt-'))
    const root = join(base, 'sessions')
    const sub = join(root, 'child')
    mkdirSync(sub, { recursive: true })
    try {
      const gen = arb.constantFrom(root, join(root, '.'), join(sub, '..'), join(root, 'child', '..'))

      // When attempting to remove a path that resolves to sessionsRoot itself
      const report = forAll(gen, (candidate) => {
        let refused = false
        try {
          removeSessionDir(candidate, root)
        } catch {
          refused = true
        }
        expect(refused).toBe(true)
        expect(existsSync(root)).toBe(true)
      }, { seed: 8001, runs: 20 })

      // Then every root alias is rejected and the directory survives intact
      expect(report.passed).toBe(20)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
