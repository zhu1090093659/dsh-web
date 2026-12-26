#!/usr/bin/env node
/**
 * Emoji gate: this repository bans emoji and decorative pictograms in code,
 * comments, documentation, UI copy, scripts and commit messages. This scans
 * hand-written UTF-8 sources for pictographic code points and reports each hit
 * as file:line:column with its U+ code point.
 *
 * Generated and vendored trees are out of scope, matching the rule wording
 * that it governs hand-written sources: dependency and build-output
 * directories, the vendored market try-on shell, the lockfile, binary asset
 * suffixes, and local-only test artifacts. Anything that is not valid UTF-8 is
 * not text and is skipped, so an untracked media render or package tarball in a
 * working tree cannot fail the gate; it therefore behaves the same locally and
 * in a clean CI checkout. Paths git ignores are dropped for the same reason: a
 * local marketing workspace or scratch render is not repository content and is
 * absent from a clean CI checkout.
 *
 * Usage:
 *   node scripts/emoji-audit.mjs         # gate: exit 1 on any pictograph
 *   node scripts/emoji-audit.mjs --list  # print the scanned total as well
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { TextDecoder } from 'node:util'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const ROOT = join(dirname(SCRIPT_PATH), '..')

export const EMOJI_RANGES = [
  [0x1f000, 0x1faff],
  [0x2600, 0x27bf],
  [0x2b00, 0x2bff],
  [0x1f1e6, 0x1f1ff],
]

/** Standalone code points that only appear inside emoji sequences. */
export const EMOJI_SINGLES = new Set([0xfe0f, 0x200d])

/** Directories whose contents are never hand-written repository sources. */
const SKIP_DIRS = new Set([
  // Fetched market content sources (market-inputs.lock.json): not ours to audit.
  '.market-inputs',
  // Submodule checkouts of the satellite repositories: not ours to audit.
  'satellites',
  '.git', 'node_modules', 'lib', 'dist', 'coverage', 'playwright-report',
  'test-results', '.codegraph', '.zcode', '.pnpm-store', '.wrangler',
  'gui-test-screenshots',
])

const SKIP_PREFIXES = ['market/shell/']

/** Generated or third-party file names. */
const SKIP_NAMES = new Set(['pnpm-lock.yaml'])

/** Binary asset suffixes that cannot be read as UTF-8 text anyway. */
export const SKIP_SUFFIXES = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf', '.zip', '.gz',
  '.tgz', '.tar', '.7z', '.rar', '.mp3', '.mp4', '.mov', '.webm', '.wav',
  '.wasm', '.node', '.dmg', '.exe',
])

/**
 * Decode a file as strict UTF-8, or null when it is not text. Binary content
 * decodes to replacement characters silently, which would report pictographs
 * that no author wrote, so invalid bytes take the file out of scope.
 */
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
export const EMOJI_RE = /\u200d|\ufe0f|[\u2600-\u27bf\u2b00-\u2bff\u{1f000}-\u{1faff}]/u
const FAST_EMOJI_RE = EMOJI_RE

export function decodeText(buffer) {
  try {
    return UTF8_DECODER.decode(buffer)
  } catch {
    return null
  }
}

/** True when a code point is banned by the rule. */
export function isEmojiCodePoint(codePoint) {
  return codePoint === 0xfe0f
    || codePoint === 0x200d
    || (codePoint >= 0x1f000 && codePoint <= 0x1faff)
    || (codePoint >= 0x2600 && codePoint <= 0x27bf)
    || (codePoint >= 0x2b00 && codePoint <= 0x2bff)
}

/** True when a repository-relative path is out of scope. */
export function isSkippedPath(relPath) {
  const segments = relPath.split('/')
  if (segments.some((segment) => SKIP_DIRS.has(segment))) return true
  if (SKIP_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return true
  const name = segments[segments.length - 1]
  if (SKIP_NAMES.has(name)) return true
  const dot = name.lastIndexOf('.')
  return dot > 0 && SKIP_SUFFIXES.has(name.slice(dot).toLowerCase())
}

export function scanText(text) {
  if (!FAST_EMOJI_RE.test(text)) return []
  const found = []
  let line = 1
  let column = 1
  for (const char of text) {
    if (char === '\n') {
      line++
      column = 1
      continue
    }
    const codePoint = char.codePointAt(0)
    if (isEmojiCodePoint(codePoint)) found.push({ line, column, codePoint, char })
    column++
  }
  return found
}

function walk(dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const rel = relative(ROOT, full).split(sep).join('/')
    if (isSkippedPath(rel)) continue
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

/**
 * Drop the paths git ignores: they are local workspaces, not repository
 * content, so a clean CI checkout does not have them either. Tracked files are
 * never reported as ignored, so no source that ships is lost; a missing git or
 * a failure other than "nothing ignored" audits everything instead of silently
 * narrowing the gate.
 */
export function dropIgnoredPaths(files) {
  if (files.length === 0) return files
  let ignored
  try {
    ignored = execFileSync('git', ['check-ignore', '--stdin'], { cwd: ROOT, input: files.join('\n'), encoding: 'utf8' })
  } catch {
    return files
  }
  const drop = new Set(ignored.split(/\r?\n/).filter(Boolean))
  return files.filter((file) => !drop.has(file))
}

export function collectFiles() {
  return dropIgnoredPaths(walk(ROOT, []).sort())
}

export function auditTree(files, readSource) {
  const violations = []
  let scanned = 0
  for (const file of files) {
    const source = readSource(file)
    if (source === null) continue
    scanned++
    for (const hit of scanText(source)) violations.push({ file, ...hit })
  }
  return { violations, scanned }
}

function main() {
  const args = new Set(process.argv.slice(2))
  if (args.has('--help') || args.has('-h')) {
    console.log('Usage: node scripts/emoji-audit.mjs [--list]\n\nScans hand-written sources for banned pictographic code points.\nExit 1 when any is found.')
    return 0
  }
  const { violations, scanned } = auditTree(collectFiles(), (file) => {
    try {
      return decodeText(readFileSync(join(ROOT, file)))
    } catch {
      return null
    }
  })
  if (violations.length > 0) {
    console.log('[emoji-audit] FAIL: ' + violations.length + ' banned code point(s):')
    for (const hit of violations) {
      console.log('  ' + hit.file + ':' + hit.line + ':' + hit.column + ' U+' + hit.codePoint.toString(16).toUpperCase().padStart(4, '0'))
    }
    return 1
  }
  console.log('[emoji-audit] OK: ' + scanned + ' hand-written file(s) scanned, no pictographs')
  if (args.has('--list')) console.log('[emoji-audit] skipped directories: ' + [...SKIP_DIRS].sort().join(', '))
  return 0
}

const invokedDirectly = process.argv[1] ? resolve(process.argv[1]) === SCRIPT_PATH : false
if (invokedDirectly) process.exit(main())
