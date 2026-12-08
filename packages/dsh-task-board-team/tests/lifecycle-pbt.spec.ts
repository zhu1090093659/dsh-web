import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { resolveProviderSettings, type Config } from '../src/index.ts'
import { resolveDshHome } from '../src/host/bindings.ts'
import { mountOnce } from '../src/mount-once.ts'

const IDENT = 'abcdefghijklmnopqrstuvwxyz0123456789_-'

function genName(rng: Prng, min = 1, max = 12): string {
  const len = rng.int(min, max)
  let out = ''
  for (let i = 0; i < len; i += 1) out += IDENT[rng.int(0, IDENT.length - 1)]!
  return out
}

describe('dsh-task-board-team lifecycle, home expansion and config normalization properties', () => {
  it('operator disabling and re-enabling the plugin can mount cleanly across arbitrary reload cycles', () => {
    // Given an arbitrary sequence of mount/dispose cycles sharing one package name
    const cyclesArb = { generate: (rng: Prng) => rng.int(2, 8) }
    let seq = 0
    const report = forAll(cyclesArb, (cycles) => {
      seq += 1
      const pkgName = `@test/team-reload-${String(cycles)}-${String(seq)}`
      let active = 0
      let mountedTotal = 0
      const apply = mountOnce(pkgName, (ctx: { effect: (fn: () => () => void) => void }) => {
        active += 1
        mountedTotal += 1
        ctx.effect(() => () => { active -= 1 })
      })
      // When mounted, blocked on duplicate concurrent call, disposed and remounted repeatedly
      for (let i = 0; i < cycles; i += 1) {
        const cleanups: Array<() => void> = []
        const ctx = {
          effect: (fn: () => () => void) => {
            const dispose = fn()
            if (typeof dispose === 'function') cleanups.push(dispose)
          },
        }
        apply(ctx)
        expect(active).toBe(1)
        const dupCleanups: Array<() => void> = []
        const dupCtx = {
          effect: (fn: () => () => void) => {
            const dispose = fn()
            if (typeof dispose === 'function') dupCleanups.push(dispose)
          },
        }
        apply(dupCtx)
        expect(active).toBe(1)
        // Dispose the waiting duplicate before releasing the holder so it never replays into a dead fiber.
        for (const fn of dupCleanups.splice(0)) fn()
        for (const fn of cleanups.splice(0)) fn()
        expect(active).toBe(0)
      }
      // Then every reload cycle mounted exactly once and released cleanly
      expect(mountedTotal).toBe(cycles)
      expect(active).toBe(0)
    }, { seed: 0x7ea301, runs: 80 })
    expect(report.passed).toBe(80)
  })

  it('operator setting DSH_HOME with tilde expands only bare tilde or home subpath, never ~otheruser', () => {
    // Given arbitrary home directories, relative subpaths and foreign usernames
    const caseArb = {
      generate(rng: Prng) {
        return {
          home: join('/home', genName(rng, 2, 10)),
          sub: genName(rng, 1, 10),
          otherUser: genName(rng, 1, 10),
          sep: rng.bool(0.5) ? '/' : '\\',
        }
      },
    }
    // When resolveDshHome handles ~, ~/sub, ~\sub and ~otheruser
    const report = forAll(caseArb, ({ home, sub, otherUser, sep }) => {
      const bare = resolveDshHome({ DSH_HOME: '~' }, home)
      const nested = resolveDshHome({ DSH_HOME: `~${sep}${sub}` }, home)
      const foreign = resolveDshHome({ DSH_HOME: `~${otherUser}` }, home)
      // Then bare and nested expand under home while ~otheruser is never joined into home
      expect(bare).toBe(join(home, ''))
      expect(nested).toBe(join(home, `${sep}${sub}`))
      expect(foreign).toBe(join(process.cwd(), `~${otherUser}`))
    }, { seed: 0x7ea302, runs: 200 })
    expect(report.passed).toBe(200)
  })

  it('operator configuring arbitrary questionWaitMinutes always gets a finite non-negative integer', () => {
    // Given arbitrary finite, negative, fractional, NaN and infinite values
    const numArb = {
      generate(rng: Prng) {
        const pick = rng.int(0, 5)
        if (pick === 0) return Number.NaN
        if (pick === 1) return Number.POSITIVE_INFINITY
        if (pick === 2) return Number.NEGATIVE_INFINITY
        if (pick === 3) return -rng.int(1, 10_000) - rng.int(0, 999) / 1000
        if (pick === 4) return rng.int(0, 10_000) + rng.int(0, 999) / 1000
        return 0
      },
    }
    // When resolveProviderSettings normalizes the config
    const report = forAll(numArb, (raw) => {
      const resolved = resolveProviderSettings({ questionWaitMinutes: raw } as unknown as Config)
      // Then result is always a safe non-negative integer matching trunc(raw) for positive finite inputs
      expect(Number.isFinite(resolved.questionWaitMinutes)).toBe(true)
      expect(Number.isInteger(resolved.questionWaitMinutes)).toBe(true)
      expect(resolved.questionWaitMinutes).toBeGreaterThanOrEqual(0)
      if (Number.isFinite(raw) && raw > 0) {
        expect(resolved.questionWaitMinutes).toBe(Math.trunc(raw))
      } else {
        expect(resolved.questionWaitMinutes).toBe(0)
      }
    }, { seed: 0x7ea303, runs: 250 })
    expect(report.passed).toBe(250)
  })
})
