import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { isCodexCliProfileName, type HarnessProfile } from '../protocol.ts'
import { errorMessage } from './harness-driver.ts'

const MAX_TOML_BYTES = 256 * 1024
const MAX_DEPTH = 48
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function defineValue(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (FORBIDDEN_KEYS.has(key)) throw new Error('TOML key is not allowed: ' + key)
  if (hasOwn(obj, key)) throw new Error('duplicate TOML key: ' + key)
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })
}

function segmentPath(key: string): string {
  if (key === '' || key.includes('.')) throw new Error('Codex profile key segment cannot be empty or contain a dot for thread/start config overrides: ' + key)
  return key
}

/** Flatten a parsed Codex profile TOML tree into dotted key/value overrides accepted by thread/start config. */
export function flattenCodexProfileOverrides(profile: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const visit = (table: Record<string, unknown>, prefix: string): void => {
    for (const [key, value] of Object.entries(table)) {
      const path = prefix === '' ? segmentPath(key) : prefix + '.' + segmentPath(key)
      if (isPlainObject(value) && Object.keys(value).length > 0) visit(value, path)
      else out[path] = value
    }
  }
  const root = { ...profile }
  delete root.profile
  visit(root, '')
  return out
}

class TomlCursor {
  private pos = 0
  constructor(private readonly src: string) {}

  private fail(message: string): never {
    let line = 1
    for (let i = 0; i < this.pos && i < this.src.length; i++) if (this.src[i] === '\n') line++
    throw new Error(message + ' at line ' + String(line))
  }

  private skipSpaces(): void {
    while (this.pos < this.src.length && (this.src[this.pos] === ' ' || this.src[this.pos] === '\t')) this.pos++
  }

  private skipNewlineOrComment(): boolean {
    if (this.src[this.pos] === '#') {
      while (this.pos < this.src.length && this.src[this.pos] !== '\n' && this.src[this.pos] !== '\r') this.pos++
    }
    if (this.src[this.pos] === '\r' && this.src[this.pos + 1] === '\n') { this.pos += 2; return true }
    if (this.src[this.pos] === '\n') { this.pos++; return true }
    return false
  }

  private skipTrivia(): void {
    for (;;) {
      this.skipSpaces()
      if (this.src[this.pos] === '#') { this.skipNewlineOrComment(); continue }
      if (this.src[this.pos] === '\n') { this.pos++; continue }
      if (this.src[this.pos] === '\r' && this.src[this.pos + 1] === '\n') { this.pos += 2; continue }
      break
    }
  }

  private endOfStatement(): void {
    this.skipSpaces()
    if (this.src[this.pos] === '#') { this.skipNewlineOrComment(); return }
    if (this.pos >= this.src.length || this.skipNewlineOrComment()) return
    this.fail('unexpected characters after TOML statement')
  }

  private readHex(count: number): string {
    const hex = this.src.slice(this.pos, this.pos + count)
    if (hex.length !== count || !/^[0-9a-fA-F]+$/.test(hex)) this.fail('invalid unicode escape in TOML string')
    this.pos += count
    try { return String.fromCodePoint(parseInt(hex, 16)) } catch { this.fail('invalid unicode code point') }
  }

  private escapeChar(): string {
    const ch = this.src[this.pos++]
    switch (ch) {
      case 'b': return '\b'
      case 't': return '\t'
      case 'n': return '\n'
      case 'f': return '\f'
      case 'r': return '\r'
      case '"': return '"'
      case '\\': return '\\'
      case 'u': return this.readHex(4)
      case 'U': return this.readHex(8)
      default: return this.fail('invalid TOML string escape \\' + String(ch))
    }
  }

  private parseBasicString(multiline: boolean): string {
    this.pos += multiline ? 3 : 1
    if (multiline) {
      if (this.src[this.pos] === '\r' && this.src[this.pos + 1] === '\n') this.pos += 2
      else if (this.src[this.pos] === '\n') this.pos++
    }
    let out = ''
    while (this.pos < this.src.length) {
      if (multiline && this.src.startsWith('"""', this.pos)) {
        this.pos += 3
        while (this.src[this.pos] === '"') { out += '"'; this.pos++ }
        return out
      }
      if (!multiline && this.src[this.pos] === '"') { this.pos++; return out }
      const ch = this.src[this.pos] as string
      if (!multiline && (ch === '\n' || ch === '\r')) this.fail('newline in single-line TOML string')
      if (ch === '\\') {
        this.pos++
        if (multiline) {
          let probe = this.pos
          while (this.src[probe] === ' ' || this.src[probe] === '\t') probe++
          if (this.src[probe] === '\n' || (this.src[probe] === '\r' && this.src[probe + 1] === '\n')) {
            this.pos = probe
            while (this.src[this.pos] === ' ' || this.src[this.pos] === '\t' || this.src[this.pos] === '\n' || this.src[this.pos] === '\r') this.pos++
            continue
          }
        }
        out += this.escapeChar()
        continue
      }
      if (ch.charCodeAt(0) < 0x20 && ch !== '\t' && !(multiline && (ch === '\n' || ch === '\r'))) this.fail('control character in TOML string')
      if (ch === '\r' && multiline && this.src[this.pos + 1] === '\n') { out += '\n'; this.pos += 2; continue }
      out += ch
      this.pos++
    }
    return this.fail('unterminated TOML basic string')
  }

  private parseLiteralString(multiline: boolean): string {
    this.pos += multiline ? 3 : 1
    if (multiline) {
      if (this.src[this.pos] === '\r' && this.src[this.pos + 1] === '\n') this.pos += 2
      else if (this.src[this.pos] === '\n') this.pos++
    }
    let out = ''
    while (this.pos < this.src.length) {
      if (multiline && this.src.startsWith("'''", this.pos)) {
        this.pos += 3
        while (this.src[this.pos] === "'") { out += "'"; this.pos++ }
        return out
      }
      if (!multiline && this.src[this.pos] === "'") { this.pos++; return out }
      const ch = this.src[this.pos] as string
      if (!multiline && (ch === '\n' || ch === '\r')) this.fail('newline in literal TOML string')
      if (ch === '\r' && multiline && this.src[this.pos + 1] === '\n') { out += '\n'; this.pos += 2; continue }
      out += ch
      this.pos++
    }
    return this.fail('unterminated TOML literal string')
  }

  private parseKeySegment(): string {
    this.skipSpaces()
    if (this.src[this.pos] === '"') { const key = this.parseBasicString(false); if (key === '') this.fail('empty quoted TOML key'); return key }
    if (this.src[this.pos] === "'") { const key = this.parseLiteralString(false); if (key === '') this.fail('empty quoted TOML key'); return key }
    const match = /^[A-Za-z0-9_-]+/.exec(this.src.slice(this.pos))
    if (match === null) this.fail('expected TOML key')
    this.pos += match[0].length
    return match[0]
  }

  private parseKeyPath(): string[] {
    const keys = [this.parseKeySegment()]
    for (;;) {
      this.skipSpaces()
      if (this.src[this.pos] !== '.') break
      this.pos++
      keys.push(this.parseKeySegment())
    }
    return keys
  }

  private assignKey(table: Record<string, unknown>, path: string[], value: unknown): void {
    let current = table
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i] as string
      if (FORBIDDEN_KEYS.has(key)) this.fail('forbidden TOML key ' + key)
      if (!hasOwn(current, key)) Object.defineProperty(current, key, { value: {}, enumerable: true, writable: true, configurable: true })
      const next = current[key]
      if (!isPlainObject(next)) this.fail('TOML dotted key collides with non-table value at ' + key)
      current = next
    }
    const leaf = path[path.length - 1] as string
    if (FORBIDDEN_KEYS.has(leaf)) this.fail('forbidden TOML key ' + leaf)
    try { defineValue(current, leaf, value) } catch (error) { this.fail(error instanceof Error ? error.message : String(error)) }
  }

  private parseBareValue(token: string): unknown {
    if (token === 'true') return true
    if (token === 'false') return false
    const integerRe = /^[+-]?(0|[1-9](?:_?\d)*|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/
    if (integerRe.test(token)) {
      const clean = token.replace(/_/g, '')
      const sign = clean.startsWith('-') ? -1 : 1
      const body = clean.replace(/^[+-]/, '')
      const value = body.startsWith('0x') || body.startsWith('0X') ? sign * parseInt(body.slice(2), 16)
        : body.startsWith('0o') || body.startsWith('0O') ? sign * parseInt(body.slice(2), 8)
          : body.startsWith('0b') || body.startsWith('0B') ? sign * parseInt(body.slice(2), 2)
            : Number(clean)
      if (Number.isSafeInteger(value)) return value
      this.fail('TOML integer out of safe range')
    }
    const floatRe = /^[+-]?(?:\d(?:_?\d)*\.\d(?:_?\d)*|\d(?:_?\d)*(?:\.\d(?:_?\d)*)?[eE][+-]?\d(?:_?\d)*)(?:[fFdD])?$/
    if (floatRe.test(token)) {
      const value = Number(token.replace(/_/g, ''))
      if (Number.isFinite(value)) return value
      this.fail('non-finite TOML float is not supported')
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/.test(token)) return token
    this.fail('unsupported TOML value ' + token.slice(0, 40))
  }

  private parseValue(depth: number): unknown {
    if (depth > MAX_DEPTH) this.fail('TOML value nesting exceeds ' + String(MAX_DEPTH))
    this.skipSpaces()
    if (this.src.startsWith('"""', this.pos)) return this.parseBasicString(true)
    if (this.src[this.pos] === '"') return this.parseBasicString(false)
    if (this.src.startsWith("'''", this.pos)) return this.parseLiteralString(true)
    if (this.src[this.pos] === "'") return this.parseLiteralString(false)
    if (this.src[this.pos] === '[') {
      this.pos++
      const items: unknown[] = []
      for (;;) {
        this.skipTrivia()
        if (this.src[this.pos] === ']') { this.pos++; return items }
        items.push(this.parseValue(depth + 1))
        this.skipTrivia()
        if (this.src[this.pos] === ',') { this.pos++; continue }
        if (this.src[this.pos] === ']') { this.pos++; return items }
        this.fail('expected comma or closing bracket in TOML array')
      }
    }
    if (this.src[this.pos] === '{') {
      this.pos++
      const table: Record<string, unknown> = {}
      this.skipTrivia()
      if (this.src[this.pos] === '}') { this.pos++; return table }
      for (;;) {
        this.skipTrivia()
        const path = this.parseKeyPath()
        this.skipSpaces()
        if (this.src[this.pos] !== '=') this.fail('expected = in inline TOML table')
        this.pos++
        const value = this.parseValue(depth + 1)
        this.assignKey(table, path, value)
        this.skipTrivia()
        if (this.src[this.pos] === ',') { this.pos++; this.skipTrivia(); if (this.src[this.pos] === '}') { this.pos++; return table } continue }
        if (this.src[this.pos] === '}') { this.pos++; return table }
        this.fail('expected comma or closing brace in inline TOML table')
      }
    }
    const start = this.pos
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos] as string
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ',' || ch === ']' || ch === '}' || ch === '#') break
      this.pos++
    }
    if (this.pos === start) this.fail('expected TOML value')
    try { return this.parseBareValue(this.src.slice(start, this.pos)) } catch (error) { if (error instanceof Error && error.message.includes(' at line ')) throw error; return this.fail(error instanceof Error ? error.message : String(error)) }
  }

  parseDocument(): Record<string, unknown> {
    const root: Record<string, unknown> = {}
    let current = root
    const headers = new Set<string>()
    for (;;) {
      this.skipTrivia()
      if (this.pos >= this.src.length) break
      if (this.src.startsWith('[[', this.pos)) {
        this.pos += 2
        const path = this.parseKeyPath()
        if (!this.src.startsWith(']]', this.pos)) this.fail('expected closing ]] for array of tables')
        this.pos += 2
        this.endOfStatement()
        let parent = root
        for (let i = 0; i < path.length - 1; i++) {
          const key = path[i] as string
          if (FORBIDDEN_KEYS.has(key)) this.fail('forbidden TOML key ' + key)
          if (!hasOwn(parent, key)) Object.defineProperty(parent, key, { value: {}, enumerable: true, writable: true, configurable: true })
          const next = parent[key]
          if (Array.isArray(next)) { parent = next[next.length - 1] as Record<string, unknown>; continue }
          if (!isPlainObject(next)) this.fail('array of tables path collision at ' + key)
          parent = next
        }
        const leaf = path[path.length - 1] as string
        if (FORBIDDEN_KEYS.has(leaf)) this.fail('forbidden TOML key ' + leaf)
        if (!hasOwn(parent, leaf)) Object.defineProperty(parent, leaf, { value: [], enumerable: true, writable: true, configurable: true })
        const arr = parent[leaf]
        if (!Array.isArray(arr)) this.fail('array of tables collides with key ' + leaf)
        const table: Record<string, unknown> = {}
        arr.push(table)
        current = table
        continue
      }
      if (this.src[this.pos] === '[') {
        this.pos++
        const path = this.parseKeyPath()
        if (this.src[this.pos] !== ']') this.fail('expected closing ] for table header')
        this.pos++
        this.endOfStatement()
        const headerKey = path.join('.')
        if (headers.has(headerKey)) this.fail('duplicate TOML table [' + headerKey + ']')
        headers.add(headerKey)
        let table = root
        for (let i = 0; i < path.length; i++) {
          const key = path[i] as string
          if (FORBIDDEN_KEYS.has(key)) this.fail('forbidden TOML key ' + key)
          if (!hasOwn(table, key)) Object.defineProperty(table, key, { value: {}, enumerable: true, writable: true, configurable: true })
          let next = table[key]
          if (Array.isArray(next) && i < path.length - 1) next = next[next.length - 1]
          if (!isPlainObject(next)) this.fail('TOML table path collision at ' + key)
          table = next
        }
        current = table
        continue
      }
      const path = this.parseKeyPath()
      this.skipSpaces()
      if (this.src[this.pos] !== '=') this.fail('expected = after TOML key')
      this.pos++
      const value = this.parseValue(0)
      this.assignKey(current, path, value)
      this.endOfStatement()
    }
    return root
  }
}

export function parseCodexProfileToml(text: string): Record<string, unknown> {
  if (new TextEncoder().encode(text).byteLength > MAX_TOML_BYTES) throw new Error('Codex profile TOML exceeds ' + String(MAX_TOML_BYTES) + ' bytes')
  return new TomlCursor(text.replace(/^\uFEFF/, '')).parseDocument()
}

/** Read $CODEX_HOME/<cliProfile>.config.toml into session-scoped thread/start config overrides (never touches global files). */
export function loadCodexProfileOverrides(profile: HarnessProfile, cwd: string): Record<string, unknown> {
  const cliProfile = profile.cliProfile?.trim()
  if (cliProfile === undefined || cliProfile === '') return {}
  if (!isCodexCliProfileName(cliProfile)) throw new Error('invalid Codex CLI profile name "' + cliProfile + '"')
  const envHome = profile.env?.CODEX_HOME
  const homeRaw = (typeof envHome === 'string' && envHome.trim() !== '' ? envHome.trim() : undefined) ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const home = isAbsolute(homeRaw) ? homeRaw : resolve(cwd, homeRaw)
  const filePath = join(home, cliProfile + '.config.toml')
  let text: string
  try { text = readFileSync(filePath, 'utf8') } catch (error) { throw new Error('cannot read Codex CLI profile "' + cliProfile + '" at ' + filePath + ': ' + errorMessage(error), { cause: error }) }
  try { return flattenCodexProfileOverrides(parseCodexProfileToml(text)) } catch (error) { throw new Error('invalid Codex CLI profile file ' + filePath + ': ' + errorMessage(error), { cause: error }) }
}
