/**
 * Parse only the YAML subset used by the bundled preset. Unsupported
 * constructs fail closed, and relative module names resolve against the
 * preset directory so the registry mounts them from this package.
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'

export class CompositionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CompositionError'
  }
}

export interface JsExpression {
  __jsExpr: string
}

export interface CompositionRow {
  id?: string
  name?: string
  group?: boolean
  disabled?: unknown
  isolate?: unknown
  config?: unknown
}

interface Cursor {
  readonly lines: string[]
  index: number
}

const BLANK_OR_COMMENT_RE = /^[ \t]*(?:#.*)?$/
const INTEGER_RE = /^[+-]?\d+$/
const FLOAT_RE = /^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/

function indentOf(line: string): number {
  const match = /^ */.exec(line)
  return match === null ? 0 : match[0].length
}

/** Tabs are invalid structural indentation; block-scalar content is verbatim. */
function significantIndent(line: string, lineNumber: number): number {
  const leading = /^[ \t]*/.exec(line)?.[0] ?? ''
  if (leading.includes('\t')) {
    throw new CompositionError(`line ${String(lineNumber)}: tabs must not be used for indentation`)
  }
  return leading.length
}

function skipInsignificant(cursor: Cursor): void {
  while (cursor.index < cursor.lines.length && BLANK_OR_COMMENT_RE.test(cursor.lines[cursor.index] ?? '')) {
    cursor.index += 1
  }
}

function isSequenceEntry(line: string, indent: number): boolean {
  if (line[indent] !== '-') return false
  return line.length === indent + 1 || line[indent + 1] === ' '
}

function closingQuote(text: string): number {
  const quote = text[0]
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]
    if (quote === '"' && char === '\\') { index += 1; continue }
    if (quote === "'" && char === "'" && text[index + 1] === "'") { index += 1; continue }
    if (char === quote) return index
  }
  return -1
}

function unquote(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith('"')) {
    const end = closingQuote(trimmed)
    if (end !== trimmed.length - 1) throw new CompositionError(`unterminated double-quoted scalar: ${trimmed}`)
    return trimmed.slice(1, end).replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, escape: string) => {
      switch (escape[0]) {
        case 'n': return '\n'
        case 't': return '\t'
        case 'r': return '\r'
        case '0': return '\0'
        case 'u': case 'x': return String.fromCharCode(Number.parseInt(escape.slice(1), 16))
        default: return escape
      }
    })
  }
  if (trimmed.startsWith("'")) {
    const end = closingQuote(trimmed)
    if (end !== trimmed.length - 1) throw new CompositionError(`unterminated single-quoted scalar: ${trimmed}`)
    return trimmed.slice(1, end).replaceAll("''", "'")
  }
  return trimmed
}

function matchKeyEntry(text: string): { key: string; rest: string } | undefined {
  if (text.startsWith("'") || text.startsWith('"')) {
    const end = closingQuote(text)
    if (end === -1) return undefined
    const after = text.slice(end + 1).trimStart()
    if (!after.startsWith(':')) return undefined
    return { key: unquote(text.slice(0, end + 1)), rest: after.slice(1).trim() }
  }
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '#' && index > 0 && text[index - 1] === ' ') break
    if (char === ':' && (index + 1 === text.length || text[index + 1] === ' ')) {
      return { key: text.slice(0, index), rest: text.slice(index + 1).trim() }
    }
  }
  return undefined
}

function plainScalar(text: string): unknown {
  // A `#` opens a comment only after whitespace; a lone `#` remains scalar content.
  const comment = text.indexOf(' #')
  const value = (comment === -1 ? text : text.slice(0, comment)).trim()
  if (value === '' || value === '~' || value === 'null' || value === 'Null' || value === 'NULL') return null
  if (value === 'true' || value === 'True' || value === 'TRUE') return true
  if (value === 'false' || value === 'False' || value === 'FALSE') return false
  if (INTEGER_RE.test(value)) return Number(value)
  if (FLOAT_RE.test(value)) return Number(value)
  return value
}

/** Nested flow collections are outside the supported subset and fail closed. */
function flowSequence(text: string): unknown[] {
  const end = text.lastIndexOf(']')
  if (end === -1) throw new CompositionError(`unterminated flow sequence: ${text}`)
  const tail = text.slice(end + 1).trim()
  if (tail !== '' && !tail.startsWith('#')) {
    throw new CompositionError(`unexpected content after a flow sequence: ${tail}`)
  }
  const body = text.slice(1, end)
  if (body.trim() === '') return []
  const items: unknown[] = []
  for (const raw of body.split(',')) {
    const item = raw.trim()
    if (item === '') throw new CompositionError(`empty item in a flow sequence: ${text}`)
    if (item.startsWith('[') || item.startsWith('{')) {
      throw new CompositionError(`nested flow collections are not supported: ${item}`)
    }
    items.push(inlineScalar(item))
  }
  return items
}

function inlineScalar(text: string): unknown {
  const value = text.trim()
  if (value.startsWith('!!js')) {
    const expression = value.slice('!!js'.length).trim()
    if (expression === '') throw new CompositionError('!!js requires an expression')
    return { __jsExpr: unquote(expression) } satisfies JsExpression
  }
  if (value.startsWith("'") || value.startsWith('"')) {
    const end = closingQuote(value)
    if (end === -1) throw new CompositionError(`unterminated quoted scalar: ${value}`)
    const tail = value.slice(end + 1).trim()
    if (tail !== '' && !tail.startsWith('#')) {
      throw new CompositionError(`unexpected content after a quoted scalar: ${tail}`)
    }
    return unquote(value.slice(0, end + 1))
  }
  if (value.startsWith('[')) return flowSequence(value)
  if (value.startsWith('{')) throw new CompositionError(`flow mappings are not supported: ${value}`)
  if (value.startsWith('|') || value.startsWith('>')) {
    throw new CompositionError(`block scalars need their own line: ${value}`)
  }
  if (value.startsWith('!') || value.startsWith('&') || value.startsWith('*')) {
    throw new CompositionError(`unsupported YAML node: ${value}`)
  }
  return plainScalar(value)
}

function blockScalar(cursor: Cursor, parentIndent: number, header: string): string {
  const style = header[0]
  const indicators = header.slice(1).split('#')[0]?.trim() ?? ''
  let explicitIndent: number | undefined
  let chomp: 'clip' | 'strip' | 'keep' = 'clip'
  for (const char of indicators) {
    if (char === '-') chomp = 'strip'
    else if (char === '+') chomp = 'keep'
    else if (char >= '1' && char <= '9') explicitIndent = Number(char)
    else throw new CompositionError(`unsupported block scalar header: ${header}`)
  }
  const body: string[] = []
  let blockIndent: number | undefined
  let trailing = 0
  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index] ?? ''
    if (line.trim() === '') {
      body.push('')
      trailing += 1
      cursor.index += 1
      continue
    }
    const indent = indentOf(line)
    if (indent <= parentIndent) break
    if (blockIndent === undefined) blockIndent = explicitIndent === undefined ? indent : parentIndent + explicitIndent
    if (indent < blockIndent) break
    body.push(line.slice(blockIndent))
    trailing = 0
    cursor.index += 1
  }
  const lines = body.slice(0, body.length - trailing)
  if (style === '>') {
    // Folding joins adjacent content lines with spaces and each blank line with a newline.
    let folded = ''
    let blank = 0
    let started = false
    for (const line of lines) {
      if (line === '') { blank += 1; continue }
      if (!started) { folded = line; started = true; blank = 0; continue }
      folded += blank === 0 ? ' ' + line : '\n'.repeat(blank) + line
      blank = 0
    }
    if (chomp === 'strip') return folded
    if (chomp === 'keep') return folded + '\n'.repeat(trailing + 1)
    return folded === '' ? '' : folded + '\n'
  }
  const text = lines.join('\n')
  if (chomp === 'strip') return text
  if (chomp === 'keep') return text + '\n'.repeat(trailing + 1)
  return text === '' ? '' : text + '\n'
}

function parseValue(cursor: Cursor, parentIndent: number, rest: string): unknown {
  if (rest !== '') {
    if (rest.startsWith('|') || rest.startsWith('>')) return blockScalar(cursor, parentIndent, rest)
    return inlineScalar(rest)
  }
  skipInsignificant(cursor)
  const line = cursor.lines[cursor.index]
  if (line === undefined || indentOf(line) <= parentIndent) return null
  return parseNode(cursor, parentIndent + 1)
}

function parseMap(cursor: Cursor, indent: number): Record<string, unknown> {
  const map: Record<string, unknown> = {}
  while (true) {
    skipInsignificant(cursor)
    const line = cursor.lines[cursor.index]
    if (line === undefined) break
    const lineIndent = significantIndent(line, cursor.index + 1)
    if (lineIndent < indent) break
    if (lineIndent > indent) {
      throw new CompositionError(`line ${String(cursor.index + 1)}: unexpected indentation`)
    }
    if (isSequenceEntry(line, indent)) break
    const entry = matchKeyEntry(line.slice(indent))
    if (entry === undefined) {
      throw new CompositionError(`line ${String(cursor.index + 1)}: expected "key: value", got "${line.trim()}"`)
    }
    if (Object.hasOwn(map, entry.key)) {
      throw new CompositionError(`line ${String(cursor.index + 1)}: duplicate key "${entry.key}"`)
    }
    cursor.index += 1
    // Define `__proto__` as data; plain assignment would rewrite the map prototype.
    Object.defineProperty(map, entry.key, {
      value: parseValue(cursor, indent, entry.rest),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return map
}

function parseSequence(cursor: Cursor, indent: number): unknown[] {
  const items: unknown[] = []
  while (true) {
    skipInsignificant(cursor)
    const line = cursor.lines[cursor.index]
    if (line === undefined) break
    if (significantIndent(line, cursor.index + 1) !== indent || !isSequenceEntry(line, indent)) break
    const rest = line.slice(indent + 1)
    const content = rest.trimStart()
    if (content === '') {
      cursor.index += 1
      skipInsignificant(cursor)
      const nested = cursor.lines[cursor.index]
      const nestedIndent = nested === undefined ? -1 : significantIndent(nested, cursor.index + 1)
      items.push(nestedIndent <= indent ? null : parseNode(cursor, indent + 1))
      continue
    }
    const contentIndent = indent + 1 + (rest.length - content.length)
    if (matchKeyEntry(content) !== undefined) {
      cursor.lines[cursor.index] = ' '.repeat(contentIndent) + content
      items.push(parseMap(cursor, contentIndent))
      continue
    }
    cursor.index += 1
    items.push(parseValue(cursor, indent, content))
  }
  return items
}

function parseNode(cursor: Cursor, minIndent: number): unknown {
  skipInsignificant(cursor)
  const line = cursor.lines[cursor.index]
  if (line === undefined) return null
  const indent = significantIndent(line, cursor.index + 1)
  if (indent < minIndent) return null
  return isSequenceEntry(line, indent) ? parseSequence(cursor, indent) : parseMap(cursor, indent)
}

function readYaml(text: string): unknown {
  const cursor: Cursor = { lines: (text.startsWith('\uFEFF') ? text.slice(1) : text).split('\n'), index: 0 }
  const value = parseNode(cursor, 0)
  skipInsignificant(cursor)
  const extra = cursor.lines[cursor.index]
  if (extra !== undefined) {
    throw new CompositionError(`line ${String(cursor.index + 1)}: unexpected content "${extra.trim()}"`)
  }
  return value
}

function asRow(value: unknown, at: string): CompositionRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CompositionError(`${at} is not a plugin row (expected a map with a "name")`)
  }
  const row = value as CompositionRow
  if (typeof row.name !== 'string' || row.name === '') {
    throw new CompositionError(`${at} names no plugin (a "name" string is required)`)
  }
  return row
}

function absolutizeRows(rows: readonly CompositionRow[], baseDir: string, at = 'row'): CompositionRow[] {
  return rows.map((row, index) => {
    const label = `${at} ${String(index + 1)}`
    const checked = asRow(row, label)
    const name = checked.name ?? ''
    const out: CompositionRow = { ...checked }
    if (name.startsWith('./') || name.startsWith('../')) {
      out.name = pathToFileURL(resolve(baseDir, name)).href
    }
    if (checked.group === true) {
      if (!Array.isArray(checked.config)) {
        throw new CompositionError(`group ${label} must hold a list of plugin rows`)
      }
      out.config = absolutizeRows(checked.config as CompositionRow[], baseDir, `${label} group`)
    }
    return out
  })
}

export function readCompositionRows(text: string, baseDir: string): PresetDefinition['plugins'] {
  const value = readYaml(text)
  if (!Array.isArray(value)) {
    throw new CompositionError('agent.cordis.yml must be a top-level list of plugin rows')
  }
  return absolutizeRows(value as CompositionRow[], baseDir) as PresetDefinition['plugins']
}

export interface PresetMetadata {
  name?: string
  description?: string
  order?: number
}

export function readPresetMetadata(text: string): PresetMetadata {
  const value = readYaml(text)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CompositionError('preset.yml must be a mapping')
  }
  const record = value as Record<string, unknown>
  const metadata: PresetMetadata = {}
  for (const key of ['name', 'description'] as const) {
    const field = record[key]
    if (field === undefined || field === null) continue
    if (typeof field !== 'string' || field.includes('\n')) {
      throw new CompositionError(`preset.yml: ${key} must be a single-line string`)
    }
    metadata[key] = field
  }
  const order = record['order']
  if (order !== undefined && order !== null) {
    if (typeof order !== 'number' || !Number.isFinite(order)) {
      throw new CompositionError('preset.yml: order must be a number')
    }
    metadata.order = order
  }
  return metadata
}

export function readPresetDefinition(id: string, dir: string): PresetDefinition {
  const read = (name: string): string => {
    try {
      return readFileSync(join(dir, name), 'utf8')
    } catch (error) {
      throw new CompositionError(`${name} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    id,
    ...readPresetMetadata(read('preset.yml')),
    plugins: readCompositionRows(read('agent.cordis.yml'), dir),
  }
}

const OPTIONAL_ORCHESTRATION_PACKAGES = new Set([
  '@deepseek-ai/dsh-workflow-ptc',
  '@deepseek-ai/dsh-tool-workflow',
  '@deepseek-ai/dsh-tool-ralph',
  '@deepseek-ai/dsh-tool-cua',
])

/** Keep optional orchestration on hosts that provide it and omit it after upstream removal. */
export function omitUnavailablePresetRows(
  rows: PresetDefinition['plugins'],
  available: (specifier: string) => boolean,
): PresetDefinition['plugins'] {
  return rows.flatMap((row) => {
    if (typeof row.name === 'string' && OPTIONAL_ORCHESTRATION_PACKAGES.has(row.name) && !available(row.name)) return []
    if (!Array.isArray(row.config)) return [row]
    return [{ ...row, config: omitUnavailablePresetRows(row.config as PresetDefinition['plugins'], available) }]
  })
}

/** Resolve optional rows from the same config project that mounts the preset. */
export function presetPackageAvailable(baseUrl: string | undefined, specifier: string): boolean {
  if (baseUrl === undefined) return false
  try {
    createRequire(baseUrl).resolve(`${specifier}/package.json`)
    return true
  } catch {
    return false
  }
}

/** Map plugin Config fields onto declared preset rows; absent values write no key. */
export interface PresetOverrides {
  presentation?: string
  dispatcher?: boolean
  pagedToolPatterns?: string
  idleReclaimSteps?: number
  planApprovalGate?: boolean
}

export function parsePagedToolPatterns(text: string | undefined): string[] | undefined {
  if (text === undefined) return undefined
  const entries = text.split(',').map(entry => entry.trim()).filter(entry => entry !== '')
  if (entries.length === 0) return undefined
  const wellFormed = entries.every(entry => /^[^*]+\*$/.test(entry))
  return wellFormed ? entries : undefined
}

type OverrideTarget = readonly [string, Readonly<Record<string, unknown>>]

/**
 * `presentation` also selects the PTC executor row; native mode disables it so
 * the assembled roster remains the only surface.
 */
function overrideTargets(overrides: PresetOverrides): OverrideTarget[] {
  const paged = parsePagedToolPatterns(overrides.pagedToolPatterns)
  // One pattern list must reach catalog, activation, and working-context rows.
  const pagedPatch = () => (paged === undefined ? {} : { pagedToolPatterns: [...paged] })
  // The reclaim threshold is the same three-row invariant as the pattern list.
  const idlePatch = () => (overrides.idleReclaimSteps === undefined ? {} : { idleReclaimSteps: overrides.idleReclaimSteps })
  return [
    ['tool-catalog', {
      ...overrides.presentation === undefined ? {} : { presentation: overrides.presentation },
      ...pagedPatch(),
      ...idlePatch(),
    }],
    ['tool-activate', { ...pagedPatch(), ...idlePatch() }],
    ['working-context', { ...pagedPatch(), ...idlePatch() }],
    ['minimal-prompt', { ...overrides.dispatcher === undefined ? {} : { dispatcher: overrides.dispatcher } }],
    ['dispatch-guard', { ...overrides.planApprovalGate === undefined ? {} : { planApprovalGate: overrides.planApprovalGate } }],
    ['tool-cua', overrides.presentation === undefined ? {} : { exposedTool: overrides.presentation === 'ptc' ? 'cua' : 'cua_run_code' }],
  ]
}

/** Touch only existing rows; unset fields write no key so shipped values survive. */
export function applyPresetOverrides(
  rows: PresetDefinition['plugins'],
  overrides: PresetOverrides,
): PresetDefinition['plugins'] {
  const table = overrideTargets(overrides)
  return rows.map((row) => {
    const id = (row as CompositionRow).id
    if ((id === 'tool-registry-ptc' || id === 'tool-executor-ptc') && overrides.presentation !== undefined) {
      return { ...row, disabled: overrides.presentation !== 'ptc' }
    }
    const target = table.find(([targetId]) => targetId === id)
    if (target === undefined) return row
    const [, patch] = target
    if (Object.keys(patch).length === 0) return row
    const config = (row as CompositionRow).config
    if (config === undefined) return { ...row, config: { ...patch } }
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return row
    return { ...row, config: { ...(config as Record<string, unknown>), ...patch } }
  })
}
