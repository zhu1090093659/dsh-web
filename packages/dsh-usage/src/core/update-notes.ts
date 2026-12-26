import { compareReleaseVersions, isReleaseVersion } from './update.ts'

export type UpdateNoteGroupKey = 'feat' | 'improve' | 'fix' | 'other'

export interface UpdateNoteEntry {
  version: string
  zh: string
  en: string
}

export interface UsageUpdateNoteNotice {
  version: string
  text: string
}

export interface UsageUpdateNoteGroups {
  feat: UpdateNoteEntry[]
  improve: UpdateNoteEntry[]
  fix: UpdateNoteEntry[]
  other: UpdateNoteEntry[]
}

export interface UsageUpdateNotesPayload {
  current: string
  latest: string | null
  groups: UsageUpdateNoteGroups
  notices: UsageUpdateNoteNotice[]
  missing: string[]
  truncated: boolean
}

export type UsageUpdateNotesResult =
  | ({ ok: true } & UsageUpdateNotesPayload)
  | { ok: false; error: string }

export const UPDATE_NOTE_GROUP_KEYS: readonly UpdateNoteGroupKey[] = ['feat', 'improve', 'fix', 'other']

const GROUP_ALIASES: Record<Exclude<UpdateNoteGroupKey, 'other'>, ReadonlySet<string>> = {
  feat: new Set(['新增功能', '新功能', 'new features', 'new feature']),
  improve: new Set(['体验优化', '优化', '改进', 'improvements', 'improvement', 'enhancements']),
  fix: new Set(['问题修复', '修复', 'bug fixes', 'bug fix', 'fixes']),
}

export function mapUpdateGroupHeading(heading: string): UpdateNoteGroupKey {
  const normalized = heading.replace(/#+\s*$/, '').trim().toLowerCase()
  const candidates = [normalized, ...normalized.split(/\s+\/\s+/).map(part => part.trim())]
  for (const key of ['feat', 'improve', 'fix'] as const) {
    if (candidates.some(candidate => GROUP_ALIASES[key].has(candidate))) return key
  }
  return 'other'
}

export function cleanUpdateNoteText(raw: string): string {
  return raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\*\*/g, '')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

interface ParsedSection {
  groups: Record<UpdateNoteGroupKey, string[]>
  notices: string[]
}

function emptyStringGroups(): Record<UpdateNoteGroupKey, string[]> {
  return { feat: [], improve: [], fix: [], other: [] }
}

function isGroupHeading(line: string): RegExpExecArray | null {
  return /^(##|###)[ \t]+(.+)$/.exec(line)
}

function isEndMarker(line: string): boolean {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(line)
    || /^<\/?(?:details|summary)\b/i.test(line)
    || /^generated automatically\b/i.test(line)
}

function isHtmlTagLine(line: string): boolean {
  return /^<\/?[a-zA-Z][^>]*>$/.test(line)
}

function parseSection(lines: readonly string[]): ParsedSection {
  const groups = emptyStringGroups()
  const notices: string[] = []
  let inFence = false
  let seenGroup = false
  let bucket: UpdateNoteGroupKey | null = null
  let itemRaw: string | null = null
  let quoteLines: string[] = []

  const flushItem = (): void => {
    if (itemRaw !== null && bucket !== null) {
      const cleaned = cleanUpdateNoteText(itemRaw)
      if (cleaned !== '') groups[bucket].push(cleaned)
    }
    itemRaw = null
  }
  const flushQuote = (): void => {
    if (quoteLines.length > 0) {
      const cleaned = cleanUpdateNoteText(quoteLines.join(' '))
      if (cleaned !== '') notices.push(cleaned)
    }
    quoteLines = []
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (/^(?:```|~~~)/.test(line)) {
      if (!inFence) {
        flushItem()
        flushQuote()
        inFence = true
      } else {
        inFence = false
      }
      continue
    }
    if (inFence) continue
    const heading = isGroupHeading(line)
    if (heading !== null) {
      flushItem()
      flushQuote()
      seenGroup = true
      bucket = mapUpdateGroupHeading(heading[2]!)
      continue
    }
    if (isEndMarker(line)) {
      flushItem()
      flushQuote()
      bucket = null
      continue
    }
    if (!seenGroup) {
      const quote = /^>[ \t]?(.*)$/.exec(line)
      if (quote !== null) {
        const inner = quote[1]!.trim()
        if (inner === '') flushQuote()
        else quoteLines.push(inner)
      } else {
        flushQuote()
      }
      continue
    }
    if (bucket === null) continue
    const bullet = /^[-*][ \t]+(.*)$/.exec(line)
    if (bullet !== null) {
      flushItem()
      itemRaw = bullet[1]!
      continue
    }
    if (line === '' || isHtmlTagLine(line) || line.startsWith('>')) {
      flushItem()
      continue
    }
    if (itemRaw !== null) itemRaw += ' ' + line
  }
  flushItem()
  flushQuote()
  return { groups, notices }
}

export interface ParsedReleaseNote {
  groups: Record<UpdateNoteGroupKey, Array<{ zh: string; en: string }>>
  notices: string[]
}

export function parseReleaseNoteMarkdown(markdown: string): ParsedReleaseNote {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const summaryIndex = lines.findIndex(line => /^\s*<summary>\s*English\s*<\/summary>\s*$/i.test(line))
  const zhSection = parseSection(summaryIndex >= 0 ? lines.slice(0, summaryIndex) : lines)
  const enSection = summaryIndex >= 0 ? parseSection(lines.slice(summaryIndex + 1)) : { groups: emptyStringGroups(), notices: [] }
  const groups: ParsedReleaseNote['groups'] = { feat: [], improve: [], fix: [], other: [] }
  for (const key of UPDATE_NOTE_GROUP_KEYS) {
    const zhList = zhSection.groups[key]
    const enList = enSection.groups[key]
    const length = Math.max(zhList.length, enList.length)
    for (let index = 0; index < length; index += 1) {
      const zh = zhList[index] ?? enList[index] ?? ''
      const en = enList[index] ?? zhList[index] ?? ''
      if (zh !== '' && en !== '') groups[key].push({ zh, en })
    }
  }
  return {
    groups,
    notices: zhSection.notices.length > 0 ? zhSection.notices : enSection.notices,
  }
}

function emptyNoteGroups(): UsageUpdateNoteGroups {
  return { feat: [], improve: [], fix: [], other: [] }
}

export interface AggregateUpdateNotesInput {
  current: string
  latest: string | null
  notes: ReadonlyArray<{ version: string; markdown: string }>
  expectedVersions?: readonly string[]
  maxVersions?: number
  maxPerBucket?: number
}

export function inReleaseInterval(current: string, latest: string, version: string): boolean {
  if (!isReleaseVersion(version)) return false
  const lower = compareReleaseVersions(current, version)
  const upper = compareReleaseVersions(version, latest)
  return lower !== undefined && upper !== undefined && lower < 0 && upper <= 0
}

export function buildAggregatedUpdateNotes(input: AggregateUpdateNotesInput): UsageUpdateNotesPayload {
  const maxVersions = input.maxVersions ?? 30
  const maxPerBucket = input.maxPerBucket ?? 200
  const groups = emptyNoteGroups()
  if (input.latest === null || compareReleaseVersions(input.current, input.latest) === undefined || compareReleaseVersions(input.current, input.latest)! >= 0) {
    return { current: input.current, latest: input.latest, groups, notices: [], missing: [], truncated: false }
  }
  const latest = input.latest
  const versionSet = new Set<string>()
  for (const version of [...(input.expectedVersions ?? []), ...input.notes.map(note => note.version)]) {
    if (inReleaseInterval(input.current, latest, version)) versionSet.add(version)
  }
  const allVersions = [...versionSet].sort((a, b) => compareReleaseVersions(b, a) ?? 0)
  let truncated = allVersions.length > maxVersions
  const versions = allVersions.slice(0, maxVersions)
  const markdownByVersion = new Map<string, string>()
  for (const note of input.notes) {
    if (!markdownByVersion.has(note.version) && note.markdown.trim() !== '') markdownByVersion.set(note.version, note.markdown)
  }
  const missing: string[] = []
  const notices: UsageUpdateNoteNotice[] = []

  for (const version of versions) {
    const markdown = markdownByVersion.get(version)
    if (markdown === undefined) {
      missing.push(version)
      continue
    }
    const parsed = parseReleaseNoteMarkdown(markdown)
    const itemCount = UPDATE_NOTE_GROUP_KEYS.reduce((sum, key) => sum + parsed.groups[key].length, 0)
    if (itemCount === 0 && parsed.notices.length === 0) {
      missing.push(version)
      continue
    }
    for (const key of UPDATE_NOTE_GROUP_KEYS) {
      for (const entry of parsed.groups[key]) {
        if (groups[key].length < maxPerBucket) groups[key].push({ version, zh: entry.zh, en: entry.en })
        else truncated = true
      }
    }
    for (const text of parsed.notices) {
      if (notices.length < 60) notices.push({ version, text })
      else truncated = true
    }
  }
  return { current: input.current, latest, groups, notices, missing, truncated }
}
