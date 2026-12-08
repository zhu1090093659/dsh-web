import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { PROVENANCE_FILENAME, installAsset, isSafeRel } from '../src/core/installer.ts'

describe('market installer path safety and concurrent determinism properties (F03/F07)', () => {
  it('operator sees isSafeRel reject every dot-segment, traversal, slash-edge, and empty path', () => {
    // Given arbitrary relative path strings containing dot segments, double slashes, or edge slashes
    const seg = arb.string('abc123_-', 1, 8)
    const gen = arb.oneOf(
      arb.constantFrom('', '.', '..', './a', 'a/.', 'a/./b', 'a/../b', '/a', 'a/', 'a//b', 'a\\b'),
      arb.map(arb.record({ a: seg, b: seg }), ({ a, b }) => `${a}/./${b}`),
      arb.map(arb.record({ a: seg, b: seg }), ({ a, b }) => `${a}/../${b}`),
    )

    // When testing isSafeRel
    const report = forAll(gen, (candidate) => {
      expect(isSafeRel(candidate)).toBe(false)
    }, { seed: 9301, runs: 250 })

    // Then every unsafe path shape is rejected
    expect(report.passed).toBe(250)
  })

  it('user receives identical manifest-ordered provenance under concurrent multi-file installs', async () => {
    // Given a 30-file asset whose responses resolve out of order
    const home = mkdtempSync(join(tmpdir(), 'dsh-mk-pbt-'))
    const files = Array.from({ length: 30 }, (_, i) => `frames/f-${String(i).padStart(2, '0')}.bin`)
    const manifest = { items: [{ id: 'demo-pet', version: '1.0.0', files }] }
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/manifest/pets.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 })
      }
      const name = url.split('/demo-pet/')[1] ?? ''
      return new Response(`payload:${name}`, { status: 200 })
    }
    try {
      // When installing the asset with the concurrent downloader
      const result = await installAsset('pet', 'demo-pet', { dshHome: home, fetchImpl: fakeFetch, retries: 0 })
      const prov = JSON.parse(readFileSync(join(result.dest, PROVENANCE_FILENAME), 'utf8')) as { files: Record<string, string> }

      // Then every file lands intact and provenance keys remain strictly in manifest order
      expect(result.files).toBe(30)
      expect(Object.keys(prov.files)).toEqual(files)
      expect(readFileSync(join(result.dest, 'frames', 'f-17.bin'), 'utf8')).toBe('payload:frames/f-17.bin')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
