import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const BUCKETED_PSEUDO_CLASSES = new Set([
  'focus',
  'focus-visible',
  'link',
  'visited',
  'any-link',
  'root',
  'host',
  'active-view-transition',
])
const BUCKETED_PSEUDO_ELEMENTS = new Set([
  'placeholder',
  'file-selector-button',
  'details-content',
  'part',
  'slotted',
  'cue',
  'custom',
])
const BUCKETED_SCROLLBAR_PARTS = new Set([
  'button',
  'corner',
  'thumb',
  'track',
  'track-piece',
])

const BASELINE_FINDINGS = [
  'packages/dsh-agents/src/client/model-menu.module.css | has-outside-subject | button:has([data-dsh-part]) > span[class]',
].sort()

const FORBIDDEN_REGRESSIONS = [
  '.timelineInner > *',
  '.segmentGroup > *',
  '.card > :not(.cardOpen)',
  '.builtinGroup:has(.builtinBody)',
  '.presetWorkspace:has(.presetLayout)',
]

function walkCss(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist') continue
      walkCss(full, out)
      continue
    }
    if (!entry.name.endsWith('.css')) continue
    const rel = relative(ROOT, full).replaceAll('\\', '/')
    if (rel.startsWith('packages/') && rel.endsWith('/src/client/settings-card.module.css')) continue
    out.push({ full, rel })
  }
  return out
}

function unwrap(selector) {
  const out = []
  for (const component of selector) {
    if (component.type === 'pseudo-class' && (component.kind === 'global' || component.kind === 'local')) {
      out.push(...unwrap(component.selector))
    } else {
      out.push(component)
    }
  }
  return out
}

function compounds(selector) {
  let current = []
  const out = [current]
  for (const component of unwrap(selector)) {
    if (component.type === 'combinator') {
      current = []
      out.push(current)
    } else {
      current.push(component)
    }
  }
  return out
}

function isBucketed(compound) {
  for (const component of compound) {
    if (component.type === 'id' || component.type === 'class' || component.type === 'type' || component.type === 'attribute') {
      return true
    }
    if (component.type === 'pseudo-class') {
      if (BUCKETED_PSEUDO_CLASSES.has(component.kind)) return true
      if ((component.kind === 'is' || component.kind === 'where') && component.selectors?.length === 1) {
        const [only] = component.selectors
        if (only !== undefined && isBucketed(compounds(only).at(-1) ?? [])) return true
      }
    }
    if (component.type === 'pseudo-element') {
      if (BUCKETED_PSEUDO_ELEMENTS.has(component.kind)) return true
      if (component.kind === 'webkit-scrollbar' && BUCKETED_SCROLLBAR_PARTS.has(component.value)) return true
      return false
    }
  }
  return false
}

function hasIdentityKey(compound) {
  return compound.some(component =>
    component.type === 'id'
    || component.type === 'class'
    || component.type === 'attribute'
    || (component.type === 'pseudo-class'
      && (component.kind === 'is' || component.kind === 'where')
      && component.selectors?.every(sel => hasIdentityKey(compounds(sel).at(-1) ?? []))),
  )
}

function hasCostly(compound) {
  return compound.some(component =>
    component.type === 'pseudo-class' && (component.kind === 'not' || component.kind === 'empty' || component.kind === 'has'),
  )
}

function formatSelector(selector) {
  return unwrap(selector).map((component) => {
    if (component.type === 'class') return '.' + component.name
    if (component.type === 'id') return '#' + component.name
    if (component.type === 'type') return component.name
    if (component.type === 'universal') return '*'
    if (component.type === 'attribute') return '[' + component.name + ']'
    if (component.type === 'combinator') {
      const symbol = { descendant: '', child: '>', nextSibling: '+', laterSibling: '~' }[component.value] ?? component.value
      return ' ' + symbol + ' '
    }
    if (component.type === 'pseudo-class') {
      return ':' + component.kind + (component.selectors ? '(' + component.selectors.map(formatSelector).join(',') + ')' : '')
    }
    if (component.type === 'pseudo-element') return '::' + component.kind
    return component.type
  }).join('').replace(/\s+/g, ' ').trim()
}

function scanAuthoritativeCss() {
  const files = [...walkCss(join(ROOT, 'shared')), ...walkCss(join(ROOT, 'packages'))]
    .sort((a, b) => a.rel.localeCompare(b.rel))
  const findings = []
  const regressions = []
  for (const { full, rel } of files) {
    const code = readFileSync(full)
    const text = code.toString('utf8')
    for (const pattern of FORBIDDEN_REGRESSIONS) {
      if (text.includes(pattern)) regressions.push(`${rel} contains removed F.2 selector ${pattern}`)
    }
    transform({
      filename: rel,
      code,
      cssModules: rel.endsWith('.module.css'),
      visitor: {
        Rule: {
          style(rule) {
            for (const selector of rule.value.selectors) {
              const flat = unwrap(selector)
              const parts = compounds(selector)
              const subject = parts.at(-1) ?? []
              if (!isBucketed(subject) && hasCostly(subject)) {
                findings.push(`${rel} | unkeyed-costly-subject | ${formatSelector(selector)}`)
              }
              if (!isBucketed(subject) && !parts.some(hasIdentityKey)) {
                findings.push(`${rel} | global-universal | ${formatSelector(selector)}`)
              }
              if (parts.slice(0, -1).some(part => part.some(item => item.type === 'pseudo-class' && item.kind === 'has'))) {
                findings.push(`${rel} | has-outside-subject | ${formatSelector(selector)}`)
              }
              for (let i = 0; i < flat.length; i += 1) {
                const item = flat[i]
                if (item.type === 'combinator' && (item.value === 'nextSibling' || item.value === 'laterSibling')) {
                  let beforeIdx = 0
                  for (let j = 0; j < i; j += 1) {
                    if (flat[j].type === 'combinator') beforeIdx += 1
                  }
                  if (!hasIdentityKey(parts[beforeIdx] ?? []) && !hasIdentityKey(subject)) {
                    findings.push(`${rel} | unkeyed-sibling | ${formatSelector(selector)}`)
                  }
                }
              }
            }
          },
        },
      },
    })
  }
  return { findings: findings.sort(), regressions }
}

test('authoritative CSS matches the shrink-only Blink selector baseline and blocks F.2 regressions', () => {
  // Given all authoritative stylesheets under shared/ and packages/
  // When Blink selector bucketing rules and removed F.2 patterns are checked
  const { findings, regressions } = scanAuthoritativeCss()
  // Then no removed F.2 pattern returns and findings match the exact shrink-only baseline
  assert.deepEqual(regressions, [])
  assert.deepEqual(
    findings,
    BASELINE_FINDINGS,
    'CSS selector findings changed; fix new violations, or shrink BASELINE_FINDINGS when removing an old one',
  )
})

function scanCornerShapeGaps() {
  const files = [...walkCss(join(ROOT, 'shared')), ...walkCss(join(ROOT, 'packages'))]
    .sort((a, b) => a.rel.localeCompare(b.rel))
  const gaps = []
  for (const { full, rel } of files) {
    const text = readFileSync(full, 'utf8')
    const re = /\{([^{}]+)\}/g
    let match
    while ((match = re.exec(text)) !== null) {
      const body = match[1]
      if (/(?:^|[;\s])border-radius\s*:\s*(?:50%|100%|999px|9999px)(?:\s*!important)?\s*(?:;|$)/m.test(body)
        && !/(?:^|[;\s])corner-shape\s*:\s*round(?:\s*!important)?\s*(?:;|$)/m.test(body)) {
        gaps.push(`${rel} | full-round missing corner-shape: round`)
      }
      if (/(?:^|[;\s])border-radius\s*:\s*inherit(?:\s*!important)?\s*(?:;|$)/m.test(body)
        && !/(?:^|[;\s])corner-shape\s*:\s*inherit(?:\s*!important)?\s*(?:;|$)/m.test(body)) {
        gaps.push(`${rel} | border-radius: inherit missing corner-shape: inherit`)
      }
    }
  }
  return gaps
}

test('authoritative CSS pairs corner-shape with every full-round or inherited border-radius', () => {
  // Given all authoritative stylesheets under shared/ and packages/
  // When checking full-round and inherited border-radius declarations under Chromium superellipse(1.5)
  const gaps = scanCornerShapeGaps()
  // Then zero rules lack the matching corner-shape declaration
  assert.deepEqual(gaps, [])
})
