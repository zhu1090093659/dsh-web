/**
 * Minimal importer: expand Include, skip Match, use the first Host pattern,
 * support `~` and segment globs, resolve relative includes against the root
 * config directory, and never read one file twice.
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { ImportSkipBlock } from './protocol.ts'


export interface SshBlock {
  /** Raw Host line value, which may contain several patterns. */
  pattern: string
  /** Lowercased option pairs; the last occurrence of a key wins. */
  props: Record<string, string>
}


export interface SshConfigRead {
  blocks: SshBlock[]
  skipped: ImportSkipBlock[]
}

/** Bound Include recursion so cycles and runaway chains stop. */
const MAX_INCLUDE_DEPTH = 16


const LINE_RE = /^([A-Za-z0-9_-]+)\s+(.+)$/


function expandTilde(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}


function segmentMatcher(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  return new RegExp('^' + escaped.replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
}

/** Match whole path segments and sort results so glob imports stay deterministic. */
function globSegments(prefix: string, segments: string[]): string[] {
  const [head, ...rest] = segments
  if (head === undefined) return [prefix]
  if (!/[*?]/.test(head)) return globSegments(join(prefix, head), rest)
  let names: string[]
  try {
    names = readdirSync(prefix)
  } catch {
    return []
  }
  const matcher = segmentMatcher(head)
  return names.filter(name => matcher.test(name)).sort().flatMap(name => globSegments(join(prefix, name), rest))
}

/** Resolve one Include pathname to the existing regular files it names. */
function resolveInclude(spec: string, baseDir: string): string[] {
  const expanded = expandTilde(spec)
  const full = isAbsolute(expanded) ? expanded : join(baseDir, expanded)
  if (!/[*?]/.test(full)) return existsSync(full) ? [full] : []
  const root = /^([A-Za-z]:[\\/]|[\\/])/.exec(full)?.[1] ?? ''
  const segments = full.slice(root.length).split(/[\\/]+/).filter(part => part !== '')
  const files = globSegments(root === '' ? '.' : root, segments)
  return files.filter(path => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  })
}


function readLines(file: string, baseDir: string, visited: Set<string>, depth: number): string[] {
  if (depth > MAX_INCLUDE_DEPTH) return []
  let key: string
  try {
    key = realpathSync(file)
  } catch {
    return []
  }
  if (visited.has(key)) return []
  visited.add(key)
  let text: string
  try {
    text = readFileSync(key, 'utf8')
  } catch {
    return []
  }
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const match = LINE_RE.exec(raw.trim())
    if (match === null || match[1].toLowerCase() !== 'include') {
      out.push(raw)
      continue
    }
    for (const spec of match[2].trim().split(/\s+/).filter(part => part !== '')) {
      for (const included of resolveInclude(spec, baseDir)) {
        out.push(...readLines(included, baseDir, visited, depth + 1))
      }
    }
  }
  return out
}





export function readSshConfigBlocks(configPath: string): SshConfigRead {
  const blocks: SshBlock[] = []
  const skipped: ImportSkipBlock[] = []
  const lines = readLines(configPath, dirname(configPath), new Set<string>(), 0)
  let current: SshBlock | undefined
  for (const raw of lines) {
    const match = LINE_RE.exec(raw.trim())
    if (match === null) continue
    const key = match[1].toLowerCase()
    const value = match[2].trim()
    if (key === 'host') {
      current = { pattern: value, props: {} }
      blocks.push(current)
      continue
    }
    if (key === 'match') {
      // Match options are conditional and must never merge into the preceding Host block.
      skipped.push({ name: 'Match ' + value, reason: 'match' })
      current = undefined
      continue
    }
    if (current !== undefined) current.props[key] = value
  }
  return { blocks, skipped }
}
