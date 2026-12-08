import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { MEDIUM_INTEGRITY_RID, parseIntegritySddl } from '../src/integrity.ts'

const DRIVES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

describe('win-bash SDDL mandatory integrity label parsing properties', () => {
  it('operator inspecting files on any Windows drive including S: detects low and untrusted mandatory labels', () => {
    // Given arbitrary drive letters (especially S:\), paths, DACL entries and mandatory label RIDs
    const arbCase = {
      generate(rng: Prng) {
        const drive = rng.bool(0.4) ? 'S' : DRIVES[rng.int(0, DRIVES.length - 1)]!
        const flags = rng.pick(['', 'AI', 'P', 'PAI'])
        const useNamedLow = rng.bool(0.25)
        const rid = rng.pick([0, 4096, 8191, MEDIUM_INTEGRITY_RID, 8448, 12288, 16384])
        const sid = useNamedLow ? 'LW' : `S-1-16-${rid}`
        const sddl = `${drive}:\\cache\\dsh-win-bash\\bash.exe\r\nD:(A;;FA;;;SY)S:${flags}(ML;;NW;;;${sid})\r\n`
        const expectLow = useNamedLow || rid < MEDIUM_INTEGRITY_RID
        return { sddl, expectLow }
      },
    }
    // When parseIntegritySddl parses the icacls UTF-16LE SDDL output
    const report = forAll(arbCase, ({ sddl, expectLow }) => {
      // Then drive prefix S:\ never shadows the real SACL mandatory label ACE
      expect(parseIntegritySddl(sddl)).toBe(expectLow ? 'low-or-untrusted' : 'medium-or-higher')
    }, { seed: 0x5dd101, runs: 300 })
    expect(report.passed).toBe(300)
  })
})
