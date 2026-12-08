/**
 * Skill import: batch-create SKILL.md files from a local directory or a .zip
 * archive.
 *
 * Import is a *creation* surface, not a write-to-a-path one. The existing
 * write routes stay exactly as they were — every one of them still only
 * mutates a path a fresh scan resolved for the name the panel displayed — so
 * the security model they implement is unchanged. This module's own boundary
 * is narrower than it first looks:
 *
 * - the only files it ever reads are `<dir>/<name>/SKILL.md`,
 *   `<dir>/<name>.md` (one level, the same convention the panel's scan uses)
 *   or the archive the browser posted;
 * - the only files it ever writes are `<skill root>/<name>/SKILL.md` under the
 *   documented user/project root, and only when that file does not exist yet;
 * - symbolic links in the source are skipped rather than followed, so an
 *   import cannot be pointed at content through a planted link;
 * - a candidate the official provider would not load (no name/description
 *   frontmatter, a name outside the official grammar) is skipped, so the
 *   panel never creates a skill the model cannot receive.
 *
 * Collisions resolve by the official source rank (the same table the list
 * route uses): importing into a root that is *weaker* than an existing
 * same-name skill would produce a file the model never receives, so that
 * candidate is reported as shadowed instead of written.
 */

import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { isSkillName, rankOf, type SkillEntry } from './collect.ts'
import { parseFrontmatter } from './frontmatter.ts'

export const IMPORT_LIMITS = {
  archiveBytes: 4 * 1024 * 1024,
  entries: 512,
  skillBytes: 64 * 1024,
  totalBytes: 4 * 1024 * 1024,
} as const

export class ImportRequestError extends Error {}

export interface RawCandidate {
  origin: string
  content: string
}

export type ImportSkipReason =
  | 'invalid-frontmatter'
  | 'invalid-name'
  | 'too-large'
  | 'duplicate'
  | 'exists'
  | 'shadowed'

export interface ImportOutcome {
  name: string
  origin: string
  status: 'imported' | 'skipped'
  reason?: ImportSkipReason
  path?: string
}

export interface ImportCandidate {
  name: string
  content: string
  origin: string
}

export interface ImportPlanItem {
  candidate: ImportCandidate
  decision: 'import' | 'skip'
  reason?: ImportSkipReason
}

export interface ImportReport {
  level: string
  outcomes: ImportOutcome[]
  imported: number
  skipped: number
}

export type ImportSource =
  | { kind: 'directory'; path: string }
  | { kind: 'archive'; data: Buffer }

export interface ArchiveEntry {
  path: string
  data: Buffer
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
/** The zip64 escape value in a 32-bit size/offset field. */
const ZIP64_MARKER = 0xffffffff
const EOCD_SIZE = 22
const MAX_COMMENT = 0xffff

const SKILL_FILE = 'skill.md'

function findEndOfCentralDirectory(archive: Buffer): number {
  const last = archive.length - EOCD_SIZE
  if (last < 0) return -1
  const first = Math.max(0, last - MAX_COMMENT)
  for (let offset = last; offset >= first; offset -= 1) {
    if (archive.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/**
 * Normalize one archive entry path and reject anything that could escape a
 * directory: absolute paths, drive letters and `..` segments. The import never
 * joins an entry path onto a filesystem path, but a reported origin must not
 * read like a path outside the archive either.
 */
function safeEntryPath(name: string): string | undefined {
  const normalized = name.replace(/\\/gu, '/')
  if (normalized === '' || normalized.startsWith('/')) return undefined
  if (/^[A-Za-z]:/u.test(normalized)) return undefined
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..')) return undefined
  return normalized
}

export function readZipEntries(archive: Buffer): ArchiveEntry[] {
  if (archive.length < EOCD_SIZE) throw new ImportRequestError('not a zip archive: too short')
  const eocd = findEndOfCentralDirectory(archive)
  if (eocd < 0) throw new ImportRequestError('not a zip archive: no end-of-central-directory record')
  const total = archive.readUInt16LE(eocd + 10)
  const directorySize = archive.readUInt32LE(eocd + 12)
  const directoryOffset = archive.readUInt32LE(eocd + 16)
  if (total === 0xffff || directoryOffset === ZIP64_MARKER || directorySize === ZIP64_MARKER) {
    throw new ImportRequestError('unsupported zip archive: zip64 is not supported')
  }
  if (total > IMPORT_LIMITS.entries) {
    throw new ImportRequestError(`archive has more than ${IMPORT_LIMITS.entries} entries`)
  }
  const directoryEnd = directoryOffset + directorySize
  if (directoryOffset > archive.length || directoryEnd > archive.length) {
    throw new ImportRequestError('corrupt zip archive: central directory is out of range')
  }
  const entries: ArchiveEntry[] = []
  let totalBytes = 0
  let cursor = directoryOffset
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > directoryEnd || archive.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ImportRequestError('corrupt zip archive: bad central directory entry')
    }
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > directoryEnd) throw new ImportRequestError('corrupt zip archive: truncated entry name')
    const rawName = archive.toString('utf8', nameStart, nameEnd)
    cursor = nameEnd + extraLength + commentLength
    if (compressedSize === ZIP64_MARKER || uncompressedSize === ZIP64_MARKER || localOffset === ZIP64_MARKER) {
      throw new ImportRequestError('unsupported zip archive: zip64 is not supported')
    }
    if (rawName.endsWith('/')) continue
    if ((flags & 0x1) !== 0) throw new ImportRequestError(`unsupported zip entry (encrypted): ${rawName}`)
    if (method !== 0 && method !== 8) {
      throw new ImportRequestError(`unsupported zip entry (compression method ${method}): ${rawName}`)
    }
    if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new ImportRequestError(`corrupt zip archive: bad local header for ${rawName}`)
    }
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > archive.length) {
      throw new ImportRequestError(`corrupt zip archive: truncated data for ${rawName}`)
    }
    const remainingBudget = IMPORT_LIMITS.totalBytes - totalBytes
    if (uncompressedSize > remainingBudget) {
      throw new ImportRequestError(`archive expands past the ${IMPORT_LIMITS.totalBytes} byte import limit`)
    }
    const compressed = archive.subarray(dataStart, dataEnd)
    let data: Buffer
    if (method === 0) {
      if (compressed.length > remainingBudget) {
        throw new ImportRequestError(`archive expands past the ${IMPORT_LIMITS.totalBytes} byte import limit`)
      }
      data = Buffer.from(compressed)
    } else {
      const cap = Math.min(uncompressedSize, remainingBudget)
      try {
        // zlib requires maxOutputLength >= 1; 0-byte deflate entries are checked against uncompressedSize and remainingBudget below.
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, cap) })
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ImportRequestError(
            uncompressedSize < remainingBudget
              ? `corrupt zip archive: ${rawName} inflates past its declared size`
              : `archive expands past the ${IMPORT_LIMITS.totalBytes} byte import limit`,
          )
        }
        throw new ImportRequestError(`corrupt zip archive: cannot inflate ${rawName}`)
      }
    }
    if (data.length > uncompressedSize) {
      throw new ImportRequestError(`corrupt zip archive: ${rawName} inflates past its declared size`)
    }
    totalBytes += data.length
    if (totalBytes > IMPORT_LIMITS.totalBytes) {
      throw new ImportRequestError(`archive expands past the ${IMPORT_LIMITS.totalBytes} byte import limit`)
    }
    const safe = safeEntryPath(rawName)
    if (safe === undefined) continue
    entries.push({ path: safe, data })
  }
  return entries
}

export function candidatesFromArchive(entries: readonly ArchiveEntry[]): RawCandidate[] {
  const candidates: RawCandidate[] = []
  for (const entry of entries) {
    if (basename(entry.path).toLowerCase() !== SKILL_FILE) continue
    candidates.push({ origin: entry.path, content: entry.data.toString('utf8') })
  }
  return candidates
}

/**
 * Read the candidates of one host directory, one level deep: a skill
 * directory (`<name>/SKILL.md`) or a flattened `<name>.md`, the same two
 * shapes the panel's own scan accepts. Dot entries and symbolic links are
 * skipped — a link would let an import copy content the user did not point at,
 * and the panel's linked-skill rules have no meaning for a copy.
 * @param dir - absolute source directory.
 * @returns the candidates found, in directory order.
 * @throws when the path is not a readable directory.
 */
export async function candidatesFromDirectory(dir: string): Promise<RawCandidate[]> {
  let info
  try {
    info = await lstat(dir)
  } catch {
    throw new ImportRequestError(`import source is not a readable directory: ${dir}`)
  }
  if (!info.isDirectory()) throw new ImportRequestError(`import source is not a directory: ${dir}`)
  const entries = await readdir(dir, { withFileTypes: true })
  const candidates: RawCandidate[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      const file = join(dir, entry.name, 'SKILL.md')
      let fileInfo
      try {
        fileInfo = await lstat(file)
      } catch {
        continue
      }
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) continue
      candidates.push({ origin: file, content: await readFile(file, 'utf8') })
      continue
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    const file = join(dir, entry.name)
    candidates.push({ origin: file, content: await readFile(file, 'utf8') })
  }
  return candidates
}

export function parseCandidate(raw: RawCandidate): { candidate?: ImportCandidate; name: string; reason?: ImportSkipReason } {
  if (Buffer.byteLength(raw.content, 'utf8') > IMPORT_LIMITS.skillBytes) {
    return { name: basename(dirname(raw.origin)), reason: 'too-large' }
  }
  const frontmatter = parseFrontmatter(raw.content)
  const declared = frontmatter.name ?? ''
  const name = declared === '' ? basename(dirname(raw.origin)) : declared
  if (declared === '' || frontmatter.description === undefined || frontmatter.description === '') {
    return { name, reason: 'invalid-frontmatter' }
  }
  if (!isSkillName(declared)) return { name, reason: 'invalid-name' }
  return { name: declared, candidate: { name: declared, content: raw.content, origin: raw.origin } }
}

export function planImport(
  candidates: readonly ImportCandidate[],
  existing: readonly SkillEntry[],
  targetLevel: string,
): ImportPlanItem[] {
  const targetRank = rankOf(targetLevel)
  const byName = new Map(existing.map(skill => [skill.name, skill]))
  const seen = new Set<string>()
  const plan: ImportPlanItem[] = []
  for (const candidate of candidates) {
    if (seen.has(candidate.name)) {
      plan.push({ candidate, decision: 'skip', reason: 'duplicate' })
      continue
    }
    seen.add(candidate.name)
    const current = byName.get(candidate.name)
    if (current !== undefined) {
      const currentRank = rankOf(current.level)
      if (currentRank < targetRank) {
        plan.push({ candidate, decision: 'skip', reason: 'shadowed' })
        continue
      }
      if (currentRank === targetRank) {
        plan.push({ candidate, decision: 'skip', reason: 'exists' })
        continue
      }
    }
    plan.push({ candidate, decision: 'import' })
  }
  return plan
}

export async function executeImport(plan: readonly ImportPlanItem[], baseDir: string): Promise<ImportOutcome[]> {
  const outcomes: ImportOutcome[] = []
  for (const item of plan) {
    const { candidate } = item
    if (item.decision === 'skip') {
      outcomes.push({ name: candidate.name, origin: candidate.origin, status: 'skipped', reason: item.reason })
      continue
    }
    const targetDir = join(baseDir, candidate.name)
    const target = join(targetDir, 'SKILL.md')
    if (existsSync(target)) {
      outcomes.push({ name: candidate.name, origin: candidate.origin, status: 'skipped', reason: 'exists' })
      continue
    }
    // uses O_EXCL ('wx'), so two concurrent imports of the same name cannot
    await mkdir(targetDir, { recursive: true })
    await writeFile(target, candidate.content, { encoding: 'utf8', flag: 'wx' })
    outcomes.push({ name: candidate.name, origin: candidate.origin, status: 'imported', path: target })
  }
  return outcomes
}

export interface ImportRequest {
  baseDir: string
  targetLevel: string
  source: ImportSource
  existing: readonly SkillEntry[]
}

export async function importSkills(request: ImportRequest): Promise<ImportReport> {
  const raw = request.source.kind === 'archive'
    ? candidatesFromArchive(readZipEntries(request.source.data))
    : await candidatesFromDirectory(request.source.path)
  const parsed = raw.map(item => ({ item, result: parseCandidate(item) }))
  const valid = parsed.flatMap(entry => entry.result.candidate === undefined ? [] : [entry.result.candidate])
  const plan = planImport(valid, request.existing, request.targetLevel)
  const executed = await executeImport(plan, request.baseDir)
  const outcomes: ImportOutcome[] = []
  let cursor = 0
  for (const entry of parsed) {
    if (entry.result.candidate === undefined) {
      outcomes.push({ name: entry.result.name, origin: entry.item.origin, status: 'skipped', reason: entry.result.reason })
      continue
    }
    const outcome = executed[cursor]
    cursor += 1
    if (outcome !== undefined) outcomes.push(outcome)
  }
  return {
    level: request.targetLevel,
    outcomes,
    imported: outcomes.filter(outcome => outcome.status === 'imported').length,
    skipped: outcomes.filter(outcome => outcome.status === 'skipped').length,
  }
}
