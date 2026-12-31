#!/usr/bin/env node
/**
 * verify-docs - documentation consistency gate for dsh-web.
 *
 * Enforces the rules in docs/AGENTS.md as one executable gate:
 *   1. README triplets - every package has README.md + README.zh.md + README.i18n.yaml.
 *   2. i18n pairing - recorded git blob hashes match current content; both sides carry
 *      their language switcher; heading/code/table/list signatures mirror each other.
 *   3. Markdown links - relative link targets exist and #anchors name real headings
 *      (across READMEs, docs/, AGENTS files, CONTRIBUTING and .agents/skills SKILL.md).
 *   4. Heading levels - the first line is H1; no bare H1 sub-sections follow it.
 *   5. No scaffold placeholders in package.json descriptions.
 *   6. Skill frontmatter - .agents/skills/<name>/SKILL.md has valid YAML fields
 *      matching the official dsh-skill-filesystem contract and its directory name.
 *
 * Usage:
 *   node scripts/verify-docs.mjs                    # check everything (CI mode)
 *   node scripts/verify-docs.mjs --list             # report state, never fails
 *   node scripts/verify-docs.mjs --write <name...>  # re-record pairing hashes after
 *                                                    confirming both sides agree
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { walkFamilyPackages } from './lib/family-packages.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const listOnly = args.includes('--list')
const writeMode = args.includes('--write')
const namedPairs = args.filter((a) => !a.startsWith('--'))

const failures = []
const rows = []
function fail(msg) { failures.push(msg) }

const fileBufferCache = new Map()
const fileTextCache = new Map()
const headingSlugsCache = new Map()

function readBufferCached(file) {
  let buf = fileBufferCache.get(file)
  if (buf === undefined) {
    buf = readFileSync(file)
    fileBufferCache.set(file, buf)
  }
  return buf
}

function readTextCached(file) {
  let text = fileTextCache.get(file)
  if (text === undefined) {
    text = readBufferCached(file).toString('utf8')
    fileTextCache.set(file, text)
  }
  return text
}

/** Git blob hash of a working-tree file normalized to LF to match `git hash-object` under `* text=auto eol=lf`. */
function blobHash(file) {
  const text = readTextCached(file).replace(/\r\n/g, '\n')
  const buf = Buffer.from(text, 'utf8')
  return createHash('sha1').update(`blob ${buf.byteLength}\0`).update(buf).digest('hex')
}

/** Parse a pairing record into { README.md: hash, README.zh.md: hash }. */
function readPairing(yamlPath) {
  const out = {}
  for (const line of readFileSync(yamlPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^(README(?:\.zh)?\.md):\s*([0-9a-f]{40})\s*$/)
    if (m) out[m[1]] = m[2]
  }
  return out
}

function writePairing(yamlPath, record) {
  const header = [
    '# Bilingual-pair consistency record (docs/i18n.md): the git blob hash of each'
    , '# side as of the last confirmed-consistent state. Both languages carry equal authority;'
    , '# after editing either side, bring the other along and re-record with:'
    , '#   node scripts/verify-docs.mjs --write <dir>'
  ].join('\n')
  const body = ['README.md: ' + (record['README.md'] || ''), 'README.zh.md: ' + (record['README.zh.md'] || '')].join('\n')
  writeFileSync(yamlPath, header + '\n' + body + '\n')
}

/**
 * Structural signature: heading levels, fence language markers, table widths,
 * list kinds. Headings compare by level only (text is translated); fenced
 * block CONTENT is not compared — translating comments inside code samples is
 * legitimate localization, the mirror rule guards against a missing section,
 * not against translated sample text.
 */
function signature(text) {
  const sig = { headings: [], fences: [], tables: [], lists: [] }
  let inFence = null
  for (const line of text.split(/\r?\n/)) {
    const fm = line.match(/^(```+|~~~+)(\S*)\s*$/)
    if (fm) {
      if (!inFence) { inFence = fm[2] || 'plain'; sig.fences.push('open:' + inFence) }
      else { sig.fences.push('close:' + inFence); inFence = null }
      continue
    }
    if (inFence) continue
    const hm = line.match(/^(#{1,6})\s+(.*)$/)
    if (hm) { sig.headings.push(hm[1].length); continue }
    if (/^\|.*\|\s*$/.test(line)) { sig.tables.push(line.split('|').length - 2); continue }
    const lm = line.match(/^\s*(?:([-*+])\s+|(\d+)[.)]\s+)/)
    if (lm) sig.lists.push(lm[1] ? 'u' : 'o')
  }
  return sig
}

function sigEqual(a, b) {
  return JSON.stringify(a.headings) === JSON.stringify(b.headings)
    && JSON.stringify(a.fences) === JSON.stringify(b.fences)
    && JSON.stringify(a.tables) === JSON.stringify(b.tables)
    && JSON.stringify(a.lists) === JSON.stringify(b.lists)
}

function slugify(heading) {
  return heading.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-')
}

function headingSlugs(file) {
  const cached = headingSlugsCache.get(file)
  if (cached !== undefined) return cached
  const slugs = new Set()
  if (existsSync(file)) {
    for (const line of readTextCached(file).split(/\r?\n/)) {
      const m = line.match(/^#{1,6}\s+(.*)$/)
      if (m) slugs.add(slugify(m[1]))
    }
  }
  headingSlugsCache.set(file, slugs)
  return slugs
}

/** All package directories (packages/* with a package.json). */
function packageDirs() {
  return walkFamilyPackages(root).map(({ dir }) => dir)
}

function isExternal(url) {
  return url.startsWith('//') || url.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)
}

const SKILL_FRONTMATTER_KEYS = new Set([
  'name', 'description', 'whenToUse', 'metadata', 'disable-model-invocation', 'user-invocable',
])
const SKILL_BOOLEAN_RE = /^(?:true|false|yes|no|on|off|[01])$/i

function scalarValue(raw) {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    if ((first === '"' || first === "'") && trimmed[trimmed.length - 1] === first) return trimmed.slice(1, -1)
  }
  return trimmed
}

function checkSkillMetadata(text, expectedName) {
  const errors = []
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  if (lines[0] !== '---') return ['missing opening YAML frontmatter fence (---)']
  const end = lines.indexOf('---', 1)
  if (end === -1) return ['missing closing YAML frontmatter fence (---)']
  const fields = {}
  let lastKey = null
  for (const line of lines.slice(1, end)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (/^\s+/.test(line)) {
      if (lastKey !== 'metadata') errors.push('indented frontmatter line outside metadata block: ' + line.trim())
      continue
    }
    const m = line.match(/^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/)
    if (!m) { errors.push('malformed frontmatter line: ' + line); lastKey = null; continue }
    const key = m[1]
    if (!SKILL_FRONTMATTER_KEYS.has(key)) errors.push('unsupported frontmatter key: ' + key)
    if (Object.hasOwn(fields, key)) errors.push('duplicate frontmatter key: ' + key)
    fields[key] = scalarValue(m[2])
    lastKey = key
  }
  if (!fields.name) errors.push('frontmatter name is required and must be non-empty')
  else if (fields.name !== expectedName) errors.push('frontmatter name `' + fields.name + '` does not match directory `' + expectedName + '`')
  if (!fields.description) errors.push('frontmatter description is required and must be non-empty')
  for (const key of ['user-invocable', 'disable-model-invocation']) {
    if (fields[key] !== undefined && !SKILL_BOOLEAN_RE.test(fields[key])) errors.push(key + ' must be a boolean value')
  }
  const bodyLines = []
  let inFence = false
  for (const line of lines.slice(end + 1)) {
    if (line.startsWith('```') || line.startsWith('~~~')) { inFence = !inFence; continue }
    if (!inFence) bodyLines.push(line)
  }
  if (!bodyLines.some((line) => line.startsWith('# '))) errors.push('skill body must contain an H1 heading outside code fences')
  return errors
}

function skillBundles() {
  const base = resolve(root, '.agents/skills')
  const out = []
  if (!existsSync(base)) return out
  for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const file = resolve(base, entry.name, 'SKILL.md')
    if (existsSync(file)) out.push({ name: entry.name, file, rel: '.agents/skills/' + entry.name + '/SKILL.md' })
  }
  return out
}

export { signature, sigEqual, slugify, isExternal, checkSkillMetadata }
if (import.meta.main) {
  /* ---------- 1 + 2 + 4. README triplets, pairing, heading levels ---------- */
  const pkgDirs = packageDirs()
  const pairs = []
  for (const dir of pkgDirs) {
    const rel = relative(root, dir)
    const en = resolve(dir, 'README.md')
    const zh = resolve(dir, 'README.zh.md')
    const yaml = resolve(dir, 'README.i18n.yaml')
    if (!existsSync(en)) { fail(rel + ': missing README.md (every package needs the bilingual triplet)'); continue }
    if (!existsSync(zh)) { fail(rel + ': missing README.zh.md'); continue }
    if (!existsSync(yaml)) { fail(rel + ': missing README.i18n.yaml'); continue }
    pairs.push({ rel, en, zh, yaml })
  }
  
  for (const p of pairs) {
    const record = readPairing(p.yaml)
    const hEn = blobHash(p.en)
    const hZh = blobHash(p.zh)
    if (writeMode && (!namedPairs.length || namedPairs.some((n) => p.rel.replace(/\\/g, '/').includes(n.replace(/\\/g, '/'))))) {
      writePairing(p.yaml, { 'README.md': hEn, 'README.zh.md': hZh })
      rows.push('re-record ' + p.rel)
      continue
    }
    if (listOnly) {
      const synced = record['README.md'] === hEn && record['README.zh.md'] === hZh
      rows.push((synced ? 'ok   ' : 'sync?') + ' ' + p.rel)
      continue
    }
    const enText = readTextCached(p.en)
    const zhText = readTextCached(p.zh)
    if (record['README.md'] !== hEn) fail(p.rel + ': README.md changed since the pairing record - update the other side, then run `node scripts/verify-docs.mjs --write ' + p.rel + '`')
    if (record['README.zh.md'] !== hZh) fail(p.rel + ': README.zh.md changed since the pairing record - update the other side, then re-record')
    if (!/^English \| \[中文\]\(README\.zh\.md\)/m.test(enText)) fail(p.rel + ': README.md missing `English | [中文](README.zh.md)` switcher after H1')
    if (!/^\[English\]\(README\.md\) \| 中文/m.test(zhText)) fail(p.rel + ': README.zh.md missing `[English](README.md) | 中文` switcher after H1')
    if (!sigEqual(signature(enText), signature(zhText))) fail(p.rel + ': structural signature mismatch between README.md and README.zh.md')
    const enLines = enText.split(/\r?\n/)
    const zhLines = zhText.split(/\r?\n/)
    if (!enLines[0].startsWith('# ')) fail(p.rel + ': README.md must start with an H1 (package name)')
    if (!zhLines[0].startsWith('# ')) fail(p.rel + ': README.zh.md must start with an H1 (package name)')
    for (const { lines: ls, rel2, label } of [{ lines: enLines, rel2: p.rel, label: 'README.md' }, { lines: zhLines, rel2: p.rel, label: 'README.zh.md' }]) {
      let inFence = false
      for (let i = 1; i < ls.length; i++) {
        if (/^```|^~~~/.test(ls[i])) { inFence = !inFence; continue }
        if (inFence) continue
        if (ls[i].startsWith('# ')) { fail(rel2 + ': ' + label + ' line ' + (i + 1) + ' uses H1 under a section - use H3 for install options'); break }
      }
    }
    rows.push('ok    ' + p.rel)
  }
  
  const docFiles = ['AGENTS.md', 'packages/AGENTS.md', 'docs/AGENTS.md', 'CONTRIBUTING.md']
  for (const p of pairs) docFiles.push(relative(root, p.en), relative(root, p.zh))
  for (const name of readdirSync(resolve(root, 'docs'))) {
    if (name.endsWith('.md')) docFiles.push('docs/' + name)
  }
  const skills = skillBundles()
  if (skills.length === 0) fail('.agents/skills: no top-level SKILL.md bundles discovered')
  for (const s of skills) {
    docFiles.push(s.rel)
    for (const msg of checkSkillMetadata(readTextCached(s.file), s.name)) fail(s.rel + ': ' + msg)
  }
  for (const relPath of docFiles) {
    const file = resolve(root, relPath)
    if (!existsSync(file)) { fail(relPath + ': checked file missing'); continue }
    const rawLines = readTextCached(file).split(/\r?\n/)
    const lines = []
    // not treated as real references (e.g. the switcher samples in docs/i18n.md).
    let inFence = false
    for (const line of rawLines) {
      if (/^```|^~~~/.test(line)) { inFence = !inFence; lines.push(''); continue }
      lines.push(inFence ? '' : line.replace(/`[^`]*`/g, (m) => ' '.repeat(m.length)))
    }
    for (let i = 0; i < lines.length; i++) {
      const re = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+[^)]*)?\)/g
      let m
      while ((m = re.exec(lines[i]))) {
        const raw = m[1]
        if (isExternal(raw)) continue
        const idx = raw.indexOf('#')
        const pathPart = idx >= 0 ? raw.slice(0, idx) : raw
        const frag = idx >= 0 ? raw.slice(idx + 1) : ''
        let target = file
        if (pathPart) {
          target = resolve(dirname(file), decodeURIComponent(pathPart))
          if (!existsSync(target)) { fail(relPath + ':' + (i + 1) + ': broken link `' + raw + '`'); continue }
        }
        if (frag) {
          const slugs = headingSlugs(target)
          if (!slugs.has(slugify(decodeURIComponent(frag)))) fail(relPath + ':' + (i + 1) + ': unknown anchor `#' + frag + '` in ' + relative(root, target))
        }
      }
    }
  }
  
  for (const dir of pkgDirs) {
    const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'))
    if (pkg.description && /<edit me/i.test(pkg.description)) fail(relative(root, dir) + ': package.json description still contains a scaffold placeholder')
  }
  
  if (listOnly || writeMode) {
    console.log(rows.join('\n') || '(no rows)')
    process.exit(0)
  }
  if (failures.length) {
    console.error('verify-docs failed:')
    for (const f of failures) console.error('  - ' + f)
    process.exit(1)
  }
  console.log('verify-docs: all documentation gates passed')
}
