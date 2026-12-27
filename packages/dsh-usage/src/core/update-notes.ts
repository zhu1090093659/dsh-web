import { compareReleaseVersions, isReleaseVersion } from './update.ts'

export interface UsageNoteTableSide {
  headers: string[]
  rows: string[][]
}

export interface UsageNoteTable {
  align: Array<'left' | 'center' | 'right' | ''>
  zh: UsageNoteTableSide
  en: UsageNoteTableSide
}

export interface UpdateNoteEntry {
  version: string
  zh: string
  en: string
  area?: string
  table?: UsageNoteTable
  tableAlone?: boolean
}

export interface UsageUpdateNoteCategory {
  key: string
  zhTitle: string
  enTitle: string
  items: UpdateNoteEntry[]
}

export interface UsageUpdateNoteNotice {
  version: string
  text: string
}

export interface UsageUpdateNotesPayload {
  current: string
  latest: string | null
  categories: UsageUpdateNoteCategory[]
  notices: UsageUpdateNoteNotice[]
  missing: string[]
  truncated: boolean
  versionCount?: number
  versionFrom?: string
}

export type UsageUpdateNotesResult =
  | ({ ok: true } & UsageUpdateNotesPayload)
  | { ok: false; error: string }

interface CategoryDef {
  key: string
  zh: string
  en: string
  aliases: readonly string[]
}

const CATEGORY_DEFS: readonly CategoryDef[] = [
  { key: 'features', zh: '新功能', en: 'New features', aliases: ['features', 'feature', 'new features', 'new feature', '功能', '新功能', '新特性', '特性', '新增功能'] },
  { key: 'improvements', zh: '改进', en: 'Improvements', aliases: ['improvements', 'improvement', 'enhancements', 'enhancement', '改进', '优化', '体验优化', '改進'] },
  { key: 'performance', zh: '性能', en: 'Performance', aliases: ['performance improvements', 'performance', '性能', '性能改进', '性能优化', '效能改進'] },
  { key: 'bug-fixes', zh: '错误修复', en: 'Bug fixes', aliases: ['bug fixes', 'bug fix', 'bugfixes', 'fixes', '错误修复', '缺陷修复', 'bug 修复', 'bug修复', '问题修复', '修复', '錯誤修正', '錯誤修復'] },
  { key: 'security', zh: '安全', en: 'Security', aliases: ['security', '安全', '安全性'] },
  { key: 'removed', zh: '移除', en: 'Removed', aliases: ['removed', 'removals', 'removal', '移除'] },
  { key: 'provider-changes', zh: '供应商变更', en: 'Provider changes', aliases: ['provider changes', '提供商变更', '供应商变更', '供應商變更'] },
  { key: 'changes', zh: '更新', en: 'Changes', aliases: ['changes', '更新', '变更', '變更'] },
  { key: 'documentation', zh: '文档', en: 'Documentation', aliases: ['documentation', 'docs', '文档'] },
  { key: 'other', zh: '其他', en: 'Other', aliases: ['other', 'other changes', '其他', '其他变更', '其他改动', '其它变更'] },
]

const CATEGORY_BY_ALIAS = new Map<string, { def: CategoryDef; rank: number }>()
CATEGORY_DEFS.forEach((def, rank) => {
  for (const alias of def.aliases) CATEGORY_BY_ALIAS.set(alias, { def, rank })
})

interface AreaDef {
  key: string
  aliases: readonly string[]
}

const AREA_DEFS: readonly AreaDef[] = [
  { key: 'routing', aliases: ['routing', 'route', '路由'] },
  { key: 'agents', aliases: ['agents', 'agent', '子 agent', '子代理'] },
  { key: 'providers', aliases: ['providers', 'provider', '供应商', '提供商'] },
  { key: 'plugins', aliases: ['plugins', 'plugin', '插件'] },
  { key: 'usage', aliases: ['usage', '用量'] },
  { key: 'sessions', aliases: ['sessions', 'session', '会话', '會話'] },
  { key: 'library', aliases: ['library', '资源库', '資源庫'] },
  { key: 'masking', aliases: ['masking', '脱敏', '脫敏'] },
  { key: 'artifacts', aliases: ['artifacts', 'artifact'] },
  { key: 'settings', aliases: ['settings', 'setting', '设置', '設置'] },
  { key: 'interface', aliases: ['interface', 'ui', '界面', '介面'] },
  { key: 'other', aliases: ['other', '其他', '其它'] },
]

export const NOTE_AREA_ORDER: readonly string[] = AREA_DEFS.map(def => def.key)

const AREA_KEY_BY_ALIAS = new Map<string, string>()
for (const def of AREA_DEFS) {
  for (const alias of def.aliases) AREA_KEY_BY_ALIAS.set(alias, def.key)
}

function normalizeHeading(raw: string): string {
  return raw.replace(/#+\s*$/, '').replace(/[:：]\s*$/, '').trim().replace(/\s+/g, ' ').toLowerCase()
}

export function canonicalNoteCategory(heading: string, side: 'zh' | 'en' = 'zh'): { key: string; title: string; rank: number } {
  const normalized = normalizeHeading(heading)
  const candidates = [normalized, ...normalized.split(/\s+\/\s+/).map(part => part.trim())]
  for (const candidate of candidates) {
    const hit = CATEGORY_BY_ALIAS.get(candidate)
    if (hit !== undefined) return { key: hit.def.key, title: side === 'zh' ? hit.def.zh : hit.def.en, rank: hit.rank }
  }
  const display = heading.replace(/#+\s*$/, '').replace(/\s+/g, ' ').trim()
  return { key: 'custom:' + normalized, title: display, rank: CATEGORY_DEFS.length }
}

export function noteAreaKey(heading: string): string {
  const normalized = normalizeHeading(heading)
  const candidates = [normalized, ...normalized.split(/\s+\/\s+/).map(part => part.trim())]
  for (const candidate of candidates) {
    const hit = AREA_KEY_BY_ALIAS.get(candidate)
    if (hit !== undefined) return hit
  }
  return ''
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

function tableCells(line: string): string[] {
  const s = line.trim()
  const cells: string[] = []
  let cur = ''
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '\\' && s[k + 1] === '|') cur += s[++k]
    else if (s[k] !== '|') cur += s[k]
    else if (k > 0) { cells.push(cur.trim()); cur = '' }
  }
  if (cur.trim() || !s.endsWith('|') || s.endsWith('\\|')) cells.push(cur.trim())
  return cells
}

interface RawTable {
  align: Array<'left' | 'center' | 'right' | ''>
  headers: string[]
  rows: string[][]
}

interface RawTableMatch {
  table: RawTable
  end: number
}

function tableAt(lines: readonly string[], index: number): RawTableMatch | undefined {
  const head = lines[index]
  const delim = lines[index + 1]
  if (head === undefined || delim === undefined || !head.includes('|') || !delim.includes('|')) return undefined
  const cols = tableCells(head)
  const marks = tableCells(delim)
  if (cols.length === 0 || cols.length !== marks.length || !marks.every(mark => /^:?-+:?$/.test(mark))) return undefined
  const align = marks.map((mark): 'left' | 'center' | 'right' | '' => mark.endsWith(':') ? (mark.startsWith(':') ? 'center' : 'right') : mark.startsWith(':') ? 'left' : '')
  const rows: string[][] = []
  let end = index + 2
  for (; end < lines.length; end++) {
    const line = lines[end]!
    if (!line.trim() || /^\s{0,3}(#{1,6}\s|[-*+]\s|>|`{3}|~~~)/.test(line)) break
    if (!line.includes('|')) break
    const cells = tableCells(line).slice(0, cols.length).map(cell => cleanUpdateNoteText(cell))
    while (cells.length < cols.length) cells.push('')
    rows.push(cells)
  }
  if (rows.length === 0) return undefined
  return { table: { align, headers: cols.map(col => cleanUpdateNoteText(col)), rows }, end }
}

interface RawEntry {
  area?: string
  text: string
  table?: RawTable
  tableAlone?: boolean
}

interface LangCategory {
  key: string
  title: string
  rank: number
  items: RawEntry[]
}

interface LangSectionResult {
  categories: LangCategory[]
  notices: string[]
}

function isEndMarker(line: string): boolean {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(line)
    || /^<\/?(?:details|summary)\b/i.test(line)
    || /^generated automatically\b/i.test(line)
}

function isHtmlTagLine(line: string): boolean {
  return /^<\/?[a-zA-Z][^>]*>$/.test(line)
}

function parseLangSection(lines: readonly string[], side: 'zh' | 'en'): LangSectionResult {
  const byKey = new Map<string, LangCategory>()
  const catOrder: string[] = []
  const notices: string[] = []
  let inFence = false
  let sectionClosed = false
  let current: LangCategory | null = null
  let area: string | undefined
  const cursor: { current: RawEntry | null; lead: RawEntry | null } = { current: null, lead: null }
  let quoteLines: string[] = []

  const openCategory = (headingText: string): void => {
    const cat = canonicalNoteCategory(headingText, side)
    let target = byKey.get(cat.key)
    if (target === undefined) {
      target = { key: cat.key, title: cat.title, rank: cat.rank, items: [] }
      byKey.set(cat.key, target)
      catOrder.push(cat.key)
    }
    current = target
    sectionClosed = false
    area = undefined
    cursor.current = null
    cursor.lead = null
  }
  const pushItem = (entry: RawEntry): void => {
    if (current === null) return
    const cleanedText = cleanUpdateNoteText(entry.text)
    if (cleanedText === '' && entry.table === undefined) return
    if (cleanedText !== '' && current.items.some(item => item.text === cleanedText && item.area === entry.area)) {
      const existing = current.items.find(item => item.text === cleanedText && item.area === entry.area)!
      if (entry.table !== undefined && existing.table === undefined) existing.table = entry.table
      cursor.current = existing
      cursor.lead = entry.table !== undefined ? null : existing
      return
    }
    entry.text = cleanedText
    current.items.push(entry)
    cursor.current = entry
  }
  const flushQuote = (): void => {
    if (quoteLines.length > 0) {
      const cleaned = cleanUpdateNoteText(quoteLines.join(' '))
      if (cleaned !== '') notices.push(cleaned)
    }
    quoteLines = []
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const line = rawLine.trim()
    if (/^(?:`{3}|~~~)/.test(line)) {
      if (!inFence) {
        inFence = true
      } else {
        inFence = false
      }
      cursor.current = null
      cursor.lead = null
      continue
    }
    if (inFence) continue
    const heading = /^(#{1,6})[ \t]+(.+?)\s*#*$/.exec(line)
    if (heading !== null) {
      flushQuote()
      cursor.current = null
      cursor.lead = null
      const level = heading[1]!.length
      const text = heading[2]!
      if (level === 1) continue
      if (level === 2 || current === null) {
        openCategory(text)
        continue
      }
      const areaKey = noteAreaKey(text)
      if (areaKey !== '') {
        area = areaKey === 'other' ? undefined : areaKey
        continue
      }
      openCategory(text)
      continue
    }
    if (isEndMarker(line)) {
      sectionClosed = true
      cursor.current = null
      cursor.lead = null
      continue
    }
    if (sectionClosed) continue
    if (current === null) {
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
    const tb = tableAt(lines, i)
    if (tb !== undefined) {
      const entryArea = area
      if (cursor.lead !== null && cursor.lead.table === undefined && !cursor.lead.tableAlone) {
        cursor.lead.table = tb.table
      } else {
        pushItem({ ...(entryArea !== undefined ? { area: entryArea } : {}), text: '', table: tb.table, tableAlone: true })
      }
      cursor.current = null
      cursor.lead = null
      i = tb.end - 1
      continue
    }
    const bullet = /^[-*+][ \t]+(.*)$/.exec(rawLine.trimStart())
    if (bullet !== null) {
      const entry: RawEntry = { ...(area !== undefined ? { area } : {}), text: bullet[1]! }
      pushItem(entry)
      cursor.lead = null
      continue
    }
    if (line === '' || isHtmlTagLine(line) || line.startsWith('>')) {
      cursor.current = null
      if (line !== '') cursor.lead = null
      continue
    }
    if (cursor.current !== null && /^\s{2,}\S/.test(rawLine) && cursor.current.tableAlone !== true) {
      cursor.current.text = cleanUpdateNoteText(cursor.current.text + ' ' + line)
      cursor.lead = null
      continue
    }
    const entry: RawEntry = { ...(area !== undefined ? { area } : {}), text: line }
    pushItem(entry)
    cursor.lead = cursor.current
  }
  flushQuote()
  return { categories: catOrder.map(key => byKey.get(key)!), notices }
}

export interface ParsedReleaseNote {
  categories: UsageUpdateNoteCategory[]
  notices: string[]
}

interface MergedCategoryBuilder {
  key: string
  zhTitle: string
  enTitle: string
  rank: number
  firstSeen: number
  items: UpdateNoteEntry[]
}

function mergeLangSections(zhSec: LangSectionResult, enSec: LangSectionResult, version: string, acc: Map<string, MergedCategoryBuilder>, orderCounter: { value: number }, seenPerCat: Map<string, Set<string>>): { itemCount: number; notices: string[] } {
  const enKnown = new Map(enSec.categories.filter(cat => !cat.key.startsWith('custom:')).map(cat => [cat.key, cat]))
  const enCustom = enSec.categories.filter(cat => cat.key.startsWith('custom:'))
  const usedEnKnown = new Set<string>()
  const usedEnCustom = new Set<number>()
  const pairs: Array<{ key: string; zc?: LangCategory; ec?: LangCategory }> = []

  let customCursor = 0
  for (const zc of zhSec.categories) {
    if (zc.key.startsWith('custom:')) {
      let idx = enCustom.findIndex((cat, i) => !usedEnCustom.has(i) && cat.key === zc.key)
      if (idx < 0) {
        while (customCursor < enCustom.length && usedEnCustom.has(customCursor)) customCursor++
        idx = customCursor < enCustom.length ? customCursor : -1
      }
      if (idx >= 0) {
        usedEnCustom.add(idx)
        pairs.push({ key: zc.key, zc, ec: enCustom[idx] })
      } else {
        pairs.push({ key: zc.key, zc })
      }
      continue
    }
    const ec = enKnown.get(zc.key)
    if (ec !== undefined) usedEnKnown.add(ec.key)
    pairs.push({ key: zc.key, zc, ...(ec !== undefined ? { ec } : {}) })
  }
  for (const ec of enSec.categories) {
    if (ec.key.startsWith('custom:')) continue
    if (!usedEnKnown.has(ec.key)) pairs.push({ key: ec.key, ec })
  }
  enCustom.forEach((ec, i) => {
    if (!usedEnCustom.has(i)) pairs.push({ key: ec.key, ec })
  })

  let itemCount = 0
  for (const pair of pairs) {
    const { key, zc, ec } = pair
    let builder = acc.get(key)
    if (builder === undefined) {
      builder = {
        key,
        zhTitle: zc?.title ?? ec?.title ?? '',
        enTitle: ec?.title ?? zc?.title ?? '',
        rank: (zc ?? ec!).rank,
        firstSeen: orderCounter.value++,
        items: [],
      }
      acc.set(key, builder)
    } else {
      if (zc !== undefined && builder.zhTitle === '') builder.zhTitle = zc.title
      if (ec !== undefined && builder.enTitle !== '' && builder.enTitle === builder.zhTitle && ec.title !== '') builder.enTitle = ec.title
    }
    let seen = seenPerCat.get(key)
    if (seen === undefined) { seen = new Set(); seenPerCat.set(key, seen) }

    const zAreas = new Map<string, RawEntry[]>()
    const eAreas = new Map<string, RawEntry[]>()
    for (const item of zc?.items ?? []) {
      const ag = item.area ?? 'other'
      if (!zAreas.has(ag)) zAreas.set(ag, [])
      zAreas.get(ag)!.push(item)
    }
    for (const item of ec?.items ?? []) {
      const ag = item.area ?? 'other'
      if (!eAreas.has(ag)) eAreas.set(ag, [])
      eAreas.get(ag)!.push(item)
    }

    for (const areaGroup of NOTE_AREA_ORDER) {
      const zl = zAreas.get(areaGroup) ?? []
      const el = eAreas.get(areaGroup) ?? []
      if (zl.length === 0 && el.length === 0) continue
      const length = Math.max(zl.length, el.length)
      for (let index = 0; index < length; index++) {
        const z = zl[index]
        const e = el[index]
        const zText = z?.text ?? ''
        const eText = e?.text ?? ''
        const zh = zText !== '' ? zText : eText
        const en = eText !== '' ? eText : zText
        const hasTable = z?.table !== undefined || e?.table !== undefined
        if (zh === '' && !hasTable) continue
        const dedupeKey = areaGroup + '|' + (zh !== '' ? zh : 'table:' + (z?.table?.headers.join('|') ?? e?.table?.headers.join('|') ?? String(index)))
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        const zt = z?.table
        const et = e?.table
        const tableSideZh = zt ?? et
        const tableSideEn = et ?? zt
        builder.items.push({
          version,
          zh,
          en,
          ...(areaGroup !== 'other' ? { area: areaGroup } : {}),
          ...(tableSideZh !== undefined && tableSideEn !== undefined
            ? { table: { align: tableSideZh.align, zh: { headers: tableSideZh.headers, rows: tableSideZh.rows }, en: { headers: tableSideEn.headers, rows: tableSideEn.rows } } }
            : {}),
          ...((z?.tableAlone ?? e?.tableAlone) === true ? { tableAlone: true } : {}),
        })
        itemCount++
      }
    }
  }
  const notices = zhSec.notices.length > 0 ? zhSec.notices : enSec.notices
  return { itemCount, notices }
}

function splitReleaseLanguages(markdown: string): { zhLines: string[]; enLines: string[] } {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const summaryIndex = lines.findIndex(line => /^\s*<summary>\s*English\s*<\/summary>\s*$/i.test(line))
  if (summaryIndex >= 0) return { zhLines: lines.slice(0, summaryIndex), enLines: lines.slice(summaryIndex + 1) }
  return { zhLines: lines, enLines: lines }
}

function sortCategories(acc: Map<string, MergedCategoryBuilder>): UsageUpdateNoteCategory[] {
  return [...acc.values()]
    .filter(cat => cat.items.length > 0)
    .sort((a, b) => (a.rank - b.rank) || (a.firstSeen - b.firstSeen))
    .map(cat => ({ key: cat.key, zhTitle: cat.zhTitle, enTitle: cat.enTitle || cat.zhTitle, items: cat.items }))
}

export function parseReleaseNoteMarkdown(markdown: string): ParsedReleaseNote {
  const { zhLines, enLines } = splitReleaseLanguages(markdown)
  const zhSec = parseLangSection(zhLines, 'zh')
  const enSec = parseLangSection(enLines, 'en')
  const acc = new Map<string, MergedCategoryBuilder>()
  const seen = new Map<string, Set<string>>()
  mergeLangSections(zhSec, enSec, '', acc, { value: 0 }, seen)
  return {
    categories: sortCategories(acc).map(cat => ({
      ...cat,
      items: cat.items.map(item => ({ ...item, version: '' })),
    })),
    notices: zhSec.notices.length > 0 ? zhSec.notices : enSec.notices,
  }
}

export function inReleaseInterval(current: string, latest: string, version: string): boolean {
  if (!isReleaseVersion(version)) return false
  const lower = compareReleaseVersions(current, version)
  const upper = compareReleaseVersions(version, latest)
  return lower !== undefined && upper !== undefined && lower < 0 && upper <= 0
}

export interface AggregateUpdateNotesInput {
  current: string
  latest: string | null
  notes: ReadonlyArray<{ version: string; markdown: string }>
  expectedVersions?: readonly string[]
  maxVersions?: number
  maxPerBucket?: number
}

export function buildAggregatedUpdateNotes(input: AggregateUpdateNotesInput): UsageUpdateNotesPayload {
  const maxVersions = input.maxVersions ?? 30
  const maxPerCategory = input.maxPerBucket ?? 200
  if (input.latest === null || compareReleaseVersions(input.current, input.latest) === undefined || compareReleaseVersions(input.current, input.latest)! >= 0) {
    return { current: input.current, latest: input.latest, categories: [], notices: [], missing: [], truncated: false, versionCount: 0, versionFrom: input.current }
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
  const acc = new Map<string, MergedCategoryBuilder>()
  const seen = new Map<string, Set<string>>()
  const counter = { value: 0 }

  for (const version of versions) {
    const markdown = markdownByVersion.get(version)
    if (markdown === undefined) {
      missing.push(version)
      continue
    }
    const { zhLines, enLines } = splitReleaseLanguages(markdown)
    const zhSec = parseLangSection(zhLines, 'zh')
    const enSec = parseLangSection(enLines, 'en')
    const noticeTexts = zhSec.notices.length > 0 ? zhSec.notices : enSec.notices
    const cappedPerCatAcc = new Map<string, MergedCategoryBuilder>()
    const oneSeen = new Map<string, Set<string>>()
    const oneCounter = { value: 0 }
    const one = mergeLangSections(zhSec, enSec, version, cappedPerCatAcc, oneCounter, oneSeen)
    if (one.itemCount === 0 && noticeTexts.length === 0) {
      missing.push(version)
      continue
    }
    for (const [key, cat] of cappedPerCatAcc) {
      let target = acc.get(key)
      if (target === undefined) {
        target = { key, zhTitle: cat.zhTitle, enTitle: cat.enTitle, rank: cat.rank, firstSeen: counter.value++, items: [] }
        acc.set(key, target)
      }
      let seenCat = seen.get(key)
      if (seenCat === undefined) { seenCat = new Set(); seen.set(key, seenCat) }
      for (const item of cat.items) {
        const areaKey = item.area ?? ''
        const dedupe = areaKey + '|' + (item.zh !== '' ? item.zh : 'table:' + (item.table?.zh.headers.join('|') ?? ''))
        if (seenCat.has(dedupe)) continue
        if (target.items.length >= maxPerCategory) { truncated = true; break }
        seenCat.add(dedupe)
        target.items.push(item)
      }
    }
    for (const text of noticeTexts) {
      if (notices.length < 60) notices.push({ version, text })
      else truncated = true
    }
  }

  const categories = sortCategories(acc)
  return {
    current: input.current,
    latest,
    categories,
    notices,
    missing,
    truncated,
    versionCount: allVersions.length,
    versionFrom: versions[versions.length - 1] ?? input.current,
  }
}
