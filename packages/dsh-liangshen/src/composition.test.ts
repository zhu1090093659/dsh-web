
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { describe, expect, it } from 'vitest'

import {
  CompositionError,
  applyPresetOverrides,
  omitUnavailablePresetRows,
  parsePagedToolPatterns,
  presetPackageAvailable,
  readCompositionRows,
  readPresetDefinition,
  readPresetMetadata,
  type CompositionRow,
} from './composition.ts'

const presetDir = join(process.cwd(), 'presets', 'liangshen')
const shipped = readFileSync(join(presetDir, 'agent.cordis.yml'), 'utf8')

function rows(): PresetDefinition['plugins'] {
  return readCompositionRows(shipped, presetDir)
}

function loose(list: PresetDefinition['plugins']): readonly CompositionRow[] {
  return list as readonly CompositionRow[]
}

function rowOf(list: PresetDefinition['plugins'], id: string): CompositionRow {
  const found = loose(list).find(row => row.id === id)
  if (found === undefined) throw new Error(`the composition carries no row ${id}`)
  return found
}

function configOf(row: CompositionRow): Record<string, unknown> {
  expect(typeof row.config).toBe('object')
  return row.config as Record<string, unknown>
}

const PAGING_ROWS = ['tool-catalog', 'tool-activate', 'working-context']

describe('readCompositionRows', () => {
  it('operator reads every row of the shipped composition once', () => {
    // Given the shipped composition, When the operator reads it for the preset
    // Given the shipped composition, When the operator reads it for the preset
    // directory, Then every row arrives with a unique id and a module name.
    const parsed = rows()
    const ids = loose(parsed).map(row => row.id)
    expect(ids.length).toBeGreaterThan(20)
    expect(new Set(ids).size).toBe(ids.length)
    for (const row of parsed) expect(typeof row.name).toBe('string')
  })

  it('operator resolves relative module names against the preset directory', () => {
    // Given a declaration mounted under the registry's own loader base, When
    // Given a declaration mounted under the registry's own loader base, When
    // the operator reads a relative row name, Then it is an absolute file URL
    expect(rowOf(rows(), 'minimal-prompt').name).toBe(pathToFileURL(join(presetDir, 'minimal-prompt.mjs')).href)
    expect(rowOf(rows(), 'tool-catalog').name).toBe(pathToFileURL(join(presetDir, 'tool-catalog.mjs')).href)
    expect(rowOf(rows(), 'persona').name).toBe('@deepseek-ai/dsh-persona')
    expect(rowOf(rows(), 'tool-bash').name).toBe('@deepseek-ai/dsh-tool-bash')
  })

  it('operator keeps the row configuration the plugins mount with', () => {
    // Given the tool-catalog row, When the operator reads its config, Then the
    // Given the tool-catalog row, When the operator reads its config, Then the
    // Given the tool-catalog row, When the operator reads its config, Then the
    const catalog = configOf(rowOf(rows(), 'tool-catalog'))
    expect(catalog['presentation']).toBe('ptc')
    expect(catalog['descriptionMaxLength']).toBe(200)
    expect(catalog['maxResidentTokens']).toBe(8000)
    expect(catalog['pagedToolPatterns']).toEqual(['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*'])
  })

  it('operator reads the shipped dispatcher switch ON on the minimal-prompt row', () => {
    // Given the factory composition, When the operator reads the minimal-prompt
    // Given the factory composition, When the operator reads the minimal-prompt
    // row, Then it declares `dispatcher: true`: the shipped default appends the
    expect(configOf(rowOf(rows(), 'minimal-prompt'))['dispatcher']).toBe(true)
  })

  it('operator reads an empty third-party section allowlist by default', () => {
    // Given the factory composition
    // When the operator reads the minimal-prompt row
    // Then the opt-in extension point is present but changes no default selection
    expect(configOf(rowOf(rows(), 'minimal-prompt'))['keepSections']).toEqual([])
  })

  it('operator keeps a literal block scalar verbatim', () => {
    // Given the persona row's `prefix: |-` scalar, When the operator reads it,
    // Given the persona row's `prefix: |-` scalar, When the operator reads it,
    // Then the prose is content and the next composition row ends it.
    const persona = configOf(rowOf(rows(), 'persona'))
    const prefix = persona['prefix']
    expect(typeof prefix).toBe('string')
    expect(prefix as string).toContain('You are a helpful software engineer assistant.')
    expect(prefix as string).toContain('Batch independent read-only work')
    expect(prefix as string).not.toContain('- id: minimal-prompt')
  })

  it('operator keeps a loader expression as data instead of executing it', () => {
    // Given the platform-conditional shell rows, When the operator reads them,
    // Given the platform-conditional shell rows, When the operator reads them,
    // Then each `!!js` expression arrives as data for the Loader to evaluate.
    expect(rowOf(rows(), 'tool-bash').disabled).toEqual({ __jsExpr: "process.platform === 'win32'" })
    expect(rowOf(rows(), 'tool-pwsh').disabled).toEqual({ __jsExpr: "process.platform !== 'win32'" })
  })

  it('operator reads the nested entry list of a group row', () => {
    // Given the planning and compaction group rows, When the operator reads
    // Given the planning and compaction group rows, When the operator reads
    // them, Then the realm keys survive and their child rows are read too.
    const planning = rowOf(rows(), 'planning')
    expect(planning.group).toBe(true)
    expect(planning.isolate).toEqual({ planMode: true })
    const nested = planning.config as readonly CompositionRow[]
    expect(Array.isArray(nested)).toBe(true)
    expect(nested.map(row => row.id)).toEqual(['plan-mode'])
    expect(rowOf(rows(), 'compaction').group).toBe(true)
    expect((rowOf(rows(), 'compaction').config as readonly CompositionRow[]).map(row => row.id))
      .toEqual(['compaction-basic', 'command-compact', 'tool-result-pruner'])
  })

  it('operator is refused a document the registry could never mount', () => {
    // Given row lists that name no plugin, When the operator reads them, Then
    // Given row lists that name no plugin, When the operator reads them, Then
    // Given row lists that name no plugin, When the operator reads them, Then
    expect(() => readCompositionRows('name: nope\n', presetDir)).toThrow(CompositionError)
    expect(() => readCompositionRows('- id: a\n', presetDir)).toThrow(/names no plugin/)
    expect(() => readCompositionRows('- name: ./x.mjs\n  group: true\n  config: nope\n', presetDir)).toThrow(/must hold a list/)
    expect(() => readCompositionRows('- name: cordis:group\n  group: true\n  config:\n    - nope\n', presetDir))
      .toThrow(/not a plugin row/)
  })

  it('operator is refused YAML outside the supported subset', () => {
    // Given constructs the subset does not cover, When the operator reads them,
    // Given constructs the subset does not cover, When the operator reads them,
    // Then every one raises instead of being guessed at.
    const cases: readonly [string, RegExp][] = [
      ['- name: &a ./x.mjs\n', /unsupported YAML node/],
      ['- name: *a\n', /unsupported YAML node/],
      ['- name: !tag ./x.mjs\n', /unsupported YAML node/],
      ['- name: ./x.mjs\n  config: {a: 1}\n', /flow mappings are not supported/],
      ['- name: ./x.mjs\n  config: [[1]]\n', /nested flow collections are not supported/],
      ['- name: ./x.mjs\n  config: [1,]\n', /empty item in a flow sequence/],
      ['- name: ./x.mjs\n  config: [1\n', /unterminated flow sequence/],
      ['- name: ./x.mjs\n  config: [1] trailing\n', /unexpected content after a flow sequence/],
      ['- name: ./x.mjs\n\tconfig: 1\n', /tabs must not be used for indentation/],
      ['- name: ./x.mjs\n  config: |\n    a\n   b\n', /unexpected/],
      ['- name: "unterminated\n', /unterminated/],
      ['- name: ./x.mjs\n  config: !!js\n', /!!js requires an expression/],
      ['- name: ./x.mjs\n  config:\n    a: 1\n    a: 2\n', /duplicate key/],
      ['- name: ./x.mjs\nname: ./y.mjs\n', /unexpected indentation|unexpected content/],
      ['- name: ./x.mjs\n   stray: 1\n', /unexpected indentation|not a plugin row/],
      ['', /not a plugin row|must be a top-level list/],
    ]
    for (const [text, expected] of cases) {
      expect(() => readCompositionRows(text, presetDir), text).toThrow(expected)
    }
  })

  it('operator reads scalars the way YAML does', () => {
    // Given a config map of every scalar shape the composition uses, When the
    // Given a config map of every scalar shape the composition uses, When the
    // operator reads it, Then each value resolves as YAML resolves it.
    const parsed = readCompositionRows([
      '- name: ./x.mjs',
      '  config:',
      '    truth: true',
      '    lie: false',
      '    empty: ~',
      '    count: 42',
      '    ratio: 0.5',
      "    quoted: 'it''s here'",
      '    double: "a\\nb"',
      '    plain: a value',
      '    hashed: a # comment',
      '    url: http://example.test/x#frag',
      '',
    ].join('\n'), presetDir)
    expect(configOf(loose(parsed)[0]!)).toEqual({
      truth: true,
      lie: false,
      empty: null,
      count: 42,
      ratio: 0.5,
      quoted: "it's here",
      double: 'a\nb',
      plain: 'a value',
      hashed: 'a',
      url: 'http://example.test/x#frag',
    })
  })

  it('operator reads a __proto__ key as own data without reaching the prototype chain', () => {
    // Given a config map whose first key is __proto__, When the operator
    // Given a config map whose first key is __proto__, When the operator
    // reads it, Then the entry is an own enumerable property of that map: a
    const parsed = readCompositionRows([
      '- name: ./x.mjs',
      '  config:',
      '    __proto__:',
      '      polluted: true',
      '    plain: kept',
      '',
    ].join('\n'), presetDir)
    const config = configOf(loose(parsed)[0]!)
    const descriptor = Object.getOwnPropertyDescriptor(config, '__proto__')
    expect(descriptor?.enumerable).toBe(true)
    expect(descriptor?.value).toEqual({ polluted: true })
    expect(Object.keys(config)).toEqual(['__proto__', 'plain'])
    expect(Object.getPrototypeOf(config)).toBe(Object.prototype)
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false)
    expect(config['plain']).toBe('kept')
  })

  it('operator reads an absolute name as written and nested sequences of maps', () => {
    // Given a group row whose child rows carry a nested list and an absolute
    // module path, When the operator reads it, Then neither is rewritten.
    // module path, When the operator reads it, Then neither is rewritten.
    const parsed = readCompositionRows([
      '- id: top',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      '    - id: inner',
      "      name: '@scope/pkg'",
      '      config:',
      '        list:',
      '          - one',
      '          - two',
      '    - name: /absolute/plugin.mjs',
      '',
    ].join('\n'), presetDir)
    const nested = rowOf(parsed, 'top').config as readonly CompositionRow[]
    expect(nested.map(row => row.id)).toEqual(['inner', undefined])
    expect(configOf(nested[0]!)['list']).toEqual(['one', 'two'])
    expect(nested[1]!.name).toBe('/absolute/plugin.mjs')
  })
})

describe('readPresetMetadata', () => {
  it('operator reads the shipped display map', () => {
    // Given the shipped preset.yml, When the operator reads it, Then the
    // Given the shipped preset.yml, When the operator reads it, Then the
    // Given the shipped preset.yml, When the operator reads it, Then the
    const metadata = readPresetMetadata(readFileSync(join(presetDir, 'preset.yml'), 'utf8'))
    expect(metadata.name).toBe('梁神模式')
    expect(metadata.order).toBe(4)
    expect(metadata.description?.length).toBeGreaterThan(0)
  })

  it('operator reads a display map with no optional field', () => {
    // Given a preset.yml carrying only a name, When the operator reads it,
    // Given a preset.yml carrying only a name, When the operator reads it,
    // Then the absent fields are simply not supplied.
    expect(readPresetMetadata('name: only\n')).toEqual({ name: 'only' })
  })

  it('operator is refused a display map the roster cannot render', () => {
    // Given a list, a multi-line name and a non-numeric order, When the
    // Given a list, a multi-line name and a non-numeric order, When the
    // operator reads them, Then each is refused rather than coerced.
    expect(() => readPresetMetadata('- a\n')).toThrow(/must be a mapping/)
    expect(() => readPresetMetadata('# nothing but a comment\n')).toThrow(/must be a mapping/)
    expect(() => readPresetMetadata('name: |\n  two\n  lines\n')).toThrow(/single-line string/)
    expect(() => readPresetMetadata('order: soon\n')).toThrow(/order must be a number/)
  })
})

describe('applyPresetOverrides', () => {
  it('operator keeps the composition unchanged when no setting is overridden', () => {
    // Given the shipped rows and empty settings, When the operator applies the
    // Given the shipped rows and empty settings, When the operator applies the
    // overlay, Then the declaration is exactly what the composition declares.
    const parsed = rows()
    expect(applyPresetOverrides(parsed, {})).toEqual(parsed)
  })

  it('operator leaves the dispatcher key out of the row while the setting is unset', () => {
    // Given the shipped rows and no dispatcher choice, When the operator
    // Given the shipped rows and no dispatcher choice, When the operator
    // applies the overlay, Then the minimal-prompt row keeps exactly the keys
    const applied = applyPresetOverrides(rows(), { presentation: 'native' })
    expect(rowOf(applied, 'minimal-prompt')).toEqual(rowOf(rows(), 'minimal-prompt'))
    expect(configOf(rowOf(applied, 'minimal-prompt'))['dispatcher']).toBe(true)
  })

  it('operator writes the dispatcher switch into the minimal-prompt row', () => {
    // Given a committed dispatcher choice, When the operator applies the
    // Given a committed dispatcher choice, When the operator applies the
    // overlay, Then the minimal-prompt row carries it and the presentation key
    const applied = applyPresetOverrides(rows(), { presentation: 'native', dispatcher: true })
    const prompt = configOf(rowOf(applied, 'minimal-prompt'))
    expect(prompt['dispatcher']).toBe(true)
    expect(prompt['keepPlanPolicy']).toBe(true)
    expect(prompt['instructionSource']).toBe('host')
    expect(configOf(rowOf(applied, 'tool-catalog'))['presentation']).toBe('native')
    expect(rowOf(applied, 'working-context')).toEqual(rowOf(rows(), 'working-context'))
  })

  it('operator turns the dispatcher switch back off through the same key', () => {
    // Given a committed `false` for the dispatcher switch, When the operator
    // Given a committed `false` for the dispatcher switch, When the operator
    // applies the overlay, Then the row carries that value: the key is written
    const applied = applyPresetOverrides(rows(), { dispatcher: false })
    expect(configOf(rowOf(applied, 'minimal-prompt'))['dispatcher']).toBe(false)
  })

  it('operator gets matching wire and executor rows from the presentation setting', () => {
    // Given the split presentation/executor contract, When the operator commits
    // Given the split presentation/executor contract, When the operator commits
    // a presentation, Then the catalog and the executor select the same mode.
    const ptc = applyPresetOverrides(rows(), { presentation: 'ptc' })
    expect(configOf(rowOf(ptc, 'tool-catalog'))['presentation']).toBe('ptc')
    expect(rowOf(ptc, 'tool-registry-ptc').disabled).toBe(false)
    const native = applyPresetOverrides(rows(), { presentation: 'native' })
    expect(configOf(rowOf(native, 'tool-catalog'))['presentation']).toBe('native')
    expect(rowOf(native, 'tool-registry-ptc').disabled).toBe(true)
    expect(rowOf(native, 'tool-catalog').disabled).toBeUndefined()
  })

  it('operator keeps the shipped ptc wire when no presentation is committed', () => {
    // Given no committed presentation, When the overlay is applied, Then the
    // Given no committed presentation, When the overlay is applied, Then the
    // Given no committed presentation, When the overlay is applied, Then the
    const applied = applyPresetOverrides(rows(), {})
    expect(configOf(rowOf(applied, 'tool-catalog'))['presentation']).toBe('ptc')
  })

  it('operator is never given a row the composition does not carry', () => {
    // Given a composition with no tool-catalog row, When the operator applies
    // Given a composition with no tool-catalog row, When the operator applies
    // a presentation choice, Then no row is invented for it.
    const parsed = readCompositionRows('- id: other\n  name: ./other.mjs\n  config:\n    presentation: native\n', presetDir)
    const applied = applyPresetOverrides(parsed, { presentation: 'ptc' })
    expect(applied).toEqual(parsed)
  })

  it('operator writes planApprovalGate into the dispatch-guard row even without base config', () => {
    // Given the shipped dispatch-guard row which declares no config block, When the
    // operator applies planApprovalGate, Then only that row gains the boolean key.
    const parsed = rows()
    expect(rowOf(parsed, 'dispatch-guard').config).toBeUndefined()
    const off = applyPresetOverrides(parsed, { planApprovalGate: false })
    expect(configOf(rowOf(off, 'dispatch-guard'))).toEqual({ planApprovalGate: false })
    expect(rowOf(off, 'minimal-prompt')).toEqual(rowOf(parsed, 'minimal-prompt'))
    expect(rowOf(off, 'fact-ledger')).toEqual(rowOf(parsed, 'fact-ledger'))
    const on = applyPresetOverrides(parsed, { planApprovalGate: true })
    expect(configOf(rowOf(on, 'dispatch-guard'))).toEqual({ planApprovalGate: true })
  })

  it('operator merges planApprovalGate with existing guard config and leaves it out when unset', () => {
    // Given a dispatch-guard row with existing config, When planApprovalGate is set or
    // omitted alongside other settings, Then sibling keys survive and unset writes nothing.
    const custom = readCompositionRows('- id: dispatch-guard\n  name: ./dispatch-guard.mjs\n  config:\n    enabled: true\n', presetDir)
    const merged = applyPresetOverrides(custom, { planApprovalGate: false })
    expect(configOf(rowOf(merged, 'dispatch-guard'))).toEqual({ enabled: true, planApprovalGate: false })
    const unset = applyPresetOverrides(custom, { presentation: 'native', dispatcher: false })
    expect(rowOf(unset, 'dispatch-guard')).toEqual(rowOf(custom, 'dispatch-guard'))
  })
})

describe('pagedToolPatterns override', () => {
  it('operator writes the parsed family text as an array into every row that pages from it', () => {
    // Given the shipped composition and a settings text naming two families
    // When the overlay is applied
    // Then all three paging rows carry the same parsed array, so the catalog,
    const applied = applyPresetOverrides(rows(), { pagedToolPatterns: ' mcp__* , ssh_*,, ' })
    for (const id of PAGING_ROWS) {
      expect(configOf(rowOf(applied, id))['pagedToolPatterns'], id).toEqual(['mcp__*', 'ssh_*'])
    }
    const lists = PAGING_ROWS.map(id => configOf(rowOf(applied, id))['pagedToolPatterns'])
    expect(new Set(lists).size, 'one array per row').toBe(PAGING_ROWS.length)
    expect(configOf(rowOf(applied, 'tool-catalog'))['presentation']).toBe('ptc')
  })

  it('operator inherits the shipped list for blank text', () => {
    // Given a settings text of whitespace alone
    // When the overlay is applied
    // Then no paging row moves: each keeps exactly the shipped configuration
    const applied = applyPresetOverrides(rows(), { pagedToolPatterns: '  ' })
    for (const id of PAGING_ROWS) {
      expect(rowOf(applied, id), id).toEqual(rowOf(rows(), id))
    }
  })

  it('operator inherits the shipped list when any entry is malformed', () => {
    // Given a settings text carrying one malformed entry
    // When the overlay is applied
    // Then nothing is parsed and every paging row keeps the shipped list, so a
    for (const text of ['mcp__', 'a*b*', 'mcp**', 'good*, bad', '*', 'mcp__*, *']) {
      expect(parsePagedToolPatterns(text), text).toBeUndefined()
      const applied = applyPresetOverrides(rows(), { pagedToolPatterns: text })
      for (const id of PAGING_ROWS) {
        expect(rowOf(applied, id), `${id}: ${text}`).toEqual(rowOf(rows(), id))
      }
    }
  })
})

describe('readPresetDefinition', () => {
  it('operator builds the declaration from the shipped preset directory', () => {
    // Given the bundled preset directory, When the operator reads its
    // Given the bundled preset directory, When the operator reads its
    // declaration, Then it carries the display text and mountable module rows.
    const definition = readPresetDefinition('liangshen', presetDir)
    expect(definition.id).toBe('liangshen')
    expect(definition.name).toBe('梁神模式')
    expect(definition.order).toBe(4)
    expect(definition.plugins.length).toBe(loose(rows()).length)
    for (const plugin of definition.plugins) {
      expect(plugin.name, JSON.stringify(plugin)).toMatch(/^(file:|@|\.\/|cordis:)/)
    }
    const local = definition.plugins.filter(plugin => (plugin.name ?? '').startsWith('file:'))
    expect(local.length).toBeGreaterThan(4)
    for (const plugin of local) {
      expect(fileURLToPath(plugin.name!)).toContain('presets')
    }
  })

  it('operator is refused a directory that is not a preset', () => {
    // Given a path holding no preset files, When the operator reads a
    // Given a path holding no preset files, When the operator reads a
    // declaration from it, Then the failure names the unreadable file.
    expect(() => readPresetDefinition('nope', join(process.cwd(), 'presets', 'nope'))).toThrow(/unreadable/)
  })
})

describe('optional orchestration rows', () => {
  it('operator keeps workflow and ralph on hosts that still provide them', () => {
    // Given a host with every optional package, When rows are reconciled,
    // Then the complete composition survives.
    expect(omitUnavailablePresetRows(rows(), () => true)).toEqual(rows())
  })

  it('operator omits workflow and ralph recursively after the host removes them', () => {
    // Given a host without the optional orchestration packages, When rows are
    // reconciled, Then their nested rows disappear without touching delegation.
    const pruned = omitUnavailablePresetRows(rows(), () => false)
    const serialized = JSON.stringify(pruned)
    expect(serialized).not.toContain('@deepseek-ai/dsh-workflow-ptc')
    expect(serialized).not.toContain('@deepseek-ai/dsh-tool-workflow')
    expect(serialized).not.toContain('@deepseek-ai/dsh-tool-ralph')
    expect(serialized).toContain('@deepseek-ai/dsh-tool-subagent')
  })

  it('operator omits tool-cua on rc.2 hosts lacking it and switches exposedTool by presentation on 0.4.1-alpha.1', () => {
    // Given a preset containing tool-cua configured for ptc mode
    const cuaRows = [{ id: 'tool-cua', name: '@deepseek-ai/dsh-tool-cua', config: { exposedTool: 'cua' } }]
    // When omitted on a host without tool-cua
    // Then tool-cua is removed only when unavailable and exposedTool tracks presentation
    expect(omitUnavailablePresetRows(cuaRows, spec => spec !== '@deepseek-ai/dsh-tool-cua')).toEqual([])
    expect(omitUnavailablePresetRows(cuaRows, () => true)).toEqual(cuaRows)
    expect(applyPresetOverrides(cuaRows, { presentation: 'native' })).toEqual([
      { id: 'tool-cua', name: '@deepseek-ai/dsh-tool-cua', config: { exposedTool: 'cua_run_code' } },
    ])
    expect(applyPresetOverrides(cuaRows, { presentation: 'ptc' })).toEqual([
      { id: 'tool-cua', name: '@deepseek-ai/dsh-tool-cua', config: { exposedTool: 'cua' } },
    ])
  })

  it('operator ignores optional packages available only from the host CLI tree', () => {
    // Given a preset config project without tool-cua, while the CLI process can resolve it,
    const root = mkdtempSync(join(tmpdir(), 'liangshen-package-probe-'))
    const presetDir = join(root, 'preset')
    const cliDir = join(root, 'cli')
    const cuaDir = join(cliDir, 'node_modules', '@deepseek-ai', 'dsh-tool-cua')
    mkdirSync(presetDir)
    mkdirSync(cuaDir, { recursive: true })
    writeFileSync(join(presetDir, 'package.json'), '{"name":"preset-fixture"}')
    writeFileSync(join(cliDir, 'package.json'), '{"name":"cli-fixture"}')
    writeFileSync(join(cuaDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-tool-cua',
      exports: { './package.json': './package.json' },
    }))
    const originalArgv = process.argv[1]
    process.argv[1] = join(cliDir, 'bin.js')
    try {
      // When availability is probed from the preset and host CLI config projects,
      const presetBase = pathToFileURL(join(presetDir, 'cordis.patch.yml')).href
      const cliBase = pathToFileURL(join(cliDir, 'cordis.patch.yml')).href
      // Then only the project containing the optional package reports it available.
      expect(presetPackageAvailable(presetBase, '@deepseek-ai/dsh-tool-cua')).toBe(false)
      expect(presetPackageAvailable(cliBase, '@deepseek-ai/dsh-tool-cua')).toBe(true)
    } finally {
      process.argv[1] = originalArgv
      unlinkSync(join(cuaDir, 'package.json'))
      rmdirSync(cuaDir)
      rmdirSync(join(cliDir, 'node_modules', '@deepseek-ai'))
      rmdirSync(join(cliDir, 'node_modules'))
      unlinkSync(join(cliDir, 'package.json'))
      rmdirSync(cliDir)
      unlinkSync(join(presetDir, 'package.json'))
      rmdirSync(presetDir)
      rmdirSync(root)
    }
  })
})
