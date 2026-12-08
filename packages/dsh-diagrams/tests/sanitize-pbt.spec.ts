// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { sanitizeSvg } from '../src/client/sanitize.ts'

function obfuscateScheme(scheme: string, mask: number, padCount: number, padChar: string): string {
  let out = padChar.repeat(padCount)
  for (let i = 0; i < scheme.length; i += 1) {
    const ch = scheme[i]!
    out += ((mask >> i) & 1) === 1 ? ch.toUpperCase() : ch
    if (((mask >> (i + 8)) & 1) === 1 && i + 1 < scheme.length) out += '\t'
  }
  return out
}

describe('diagram SVG sanitization properties (fix c9315d653)', () => {
  it('user never receives executable javascript, vbscript, or data links in sanitized SVG', () => {
    // Given arbitrary mixed-case and whitespace/control obfuscated executable schemes
    const gen = arb.record({
      scheme: arb.constantFrom('javascript:', 'vbscript:', 'data:'),
      mask: arb.integer(0, 0xfffff),
      padCount: arb.integer(0, 4),
      padChar: arb.constantFrom(' ', '\t', '\n', '\r', '\u0001'),
      attr: arb.constantFrom('href', 'xlink:href'),
      payload: arb.string('alert(1)htmltext/', 1, 16),
    })

    // When sanitizing an SVG anchor carrying the obfuscated URL
    const report = forAll(gen, ({ scheme, mask, padCount, padChar, attr, payload }) => {
      const url = `${obfuscateScheme(scheme, mask, padCount, padChar)}${payload}`
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><a ${attr}="${url}"><text>ok</text></a></svg>`
      let cleaned: string
      try {
        cleaned = sanitizeSvg(svg)
      } catch {
        return
      }
      const holder = document.createElement('template')
      holder.innerHTML = cleaned
      const anchor = holder.content.querySelector('a')
      expect(anchor?.getAttribute(attr)).toBeNull()
    }, { seed: 3001, runs: 250 })

    // Then every obfuscated executable URL is stripped or rejected
    expect(report.passed).toBe(250)
  })
})
