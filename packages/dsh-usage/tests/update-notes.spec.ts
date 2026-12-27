import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { compareReleaseVersions, isDshRangeSatisfied } from '../src/core/update.ts'
import { NOTE_AREA_ORDER, buildAggregatedUpdateNotes, canonicalNoteCategory, cleanUpdateNoteText, inReleaseInterval, noteAreaKey, parseReleaseNoteMarkdown, type UsageUpdateNoteCategory } from '../src/core/update-notes.ts'
import { GITHUB_RELEASES_NOTES_URL, JSDELIVR_RELEASE_NOTE_BASE, NPM_PACKUMENT_URL, NOTES_CACHE_MS, RAW_RELEASE_NOTE_BASE, createUsageReleaseNotesLoader } from '../src/host/update-notes.ts'
import { USAGE_API_PREFIX, makeUsageNotesRoute } from '../src/host/routes.ts'

const HOST_CTX = { get: () => undefined } as never
const catItems = (cats: readonly UsageUpdateNoteCategory[], key: string): UsageUpdateNoteCategory['items'] => cats.find(cat => cat.key === key)?.items ?? []

function jsonResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': contentType } })
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/markdown; charset=utf-8' } })
}

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response

function mockFetch(handler: FetchHandler) {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, ...(init !== undefined ? { init } : {}) })
    return handler(url, init)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

const servers: Server[] = []
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
  }
})

describe('release notes parser and aggregator', () => {
  const catOf = (cats: readonly UsageUpdateNoteCategory[], key: string): UsageUpdateNoteCategory => {
    const found = cats.find(cat => cat.key === key)
    if (found === undefined) throw new Error('missing category ' + key)
    return found
  }
  const itemsOf = (cats: readonly UsageUpdateNoteCategory[], key: string) => catOf(cats, key).items

  it('operator maps canonical aliases to dynamic categories with areas, custom headings and notices', () => {
    // Given modern H2 categories with area subheadings, custom headings and mirrored English headings
    const modern = [
      '# 0.4.41',
      '',
      '> **升级前** 需要 Node 版本',
      '>',
      '> 第二段 **说明**',
      '',
      '## 新增功能', '- 总述新功能', '### 路由', '- 路由新特性甲',
      '## 体验优化', '- 优化甲',
      '## 性能', '- 性能甲',
      '## 问题修复', '- 修复甲',
      '## 安全', '- 安全甲',
      '## 移除', '- 移除甲',
      '## 兼容性补充', '- 自定义组条目保留',
      '## 其他变更', '- 其他甲',
      '---', '<details>', '<summary>English</summary>',
      '## New Features', '- Feature EN', '### Routing', '- Routing EN',
      '## Improvements', '- Improve EN',
      '## Performance', '- Performance EN',
      '## Bug fixes', '- Fix EN',
      '## Security', '- Security EN',
      '## Removed', '- Removal EN',
      '## Compatibility extras', '- Custom EN',
      '## Other changes', '- Other EN',
      '</details>',
    ].join('\n')
    const legacy = [
      '# 0.4.7', '### 新功能', '- 旧新功能', '### 修复', '- 旧修复', '### 其他改动', '- 旧其他',
      '---', '<details>', '<summary>English</summary>',
      '### New Features', '- Legacy feature', '### Bug Fixes', '- Legacy fix', '### Other Changes', '- Legacy other', '</details>',
    ].join('\n')
    // When both documents are parsed
    const a = parseReleaseNoteMarkdown(modern)
    const b = parseReleaseNoteMarkdown(legacy)
    // Then canonical keys group aliases, custom headings stay distinct and bilingual pairing aligns by area
    expect(canonicalNoteCategory('Bug Fix').key).toBe('bug-fixes')
    expect(canonicalNoteCategory('enhancements').key).toBe('improvements')
    expect(noteAreaKey('路由')).toBe('routing')
    expect(noteAreaKey('未知小标题')).toBe('')
    expect(NOTE_AREA_ORDER[NOTE_AREA_ORDER.length - 1]).toBe('other')
    expect(a.categories.map(cat => cat.key)).toEqual([
      'features', 'improvements', 'performance', 'bug-fixes', 'security', 'removed', 'other', 'custom:兼容性补充',
    ])
    expect(itemsOf(a.categories, 'features').map(item => ({ zh: item.zh, en: item.en, area: item.area }))).toEqual([
      { zh: '路由新特性甲', en: 'Routing EN', area: 'routing' },
      { zh: '总述新功能', en: 'Feature EN', area: undefined },
    ])
    expect(catOf(a.categories, 'custom:兼容性补充').zhTitle).toBe('兼容性补充')
    expect(catOf(a.categories, 'custom:兼容性补充').enTitle).toBe('Compatibility extras')
    expect(itemsOf(a.categories, 'custom:兼容性补充').map(item => item.en)).toEqual(['Custom EN'])
    expect(catOf(a.categories, 'performance').zhTitle).toBe('性能')
    expect(a.notices).toEqual(['升级前 需要 Node 版本', '第二段 说明'])
    expect(b.categories.map(cat => cat.key)).toEqual(['features', 'bug-fixes', 'other'])
    expect(itemsOf(b.categories, 'features').map(item => item.en)).toEqual(['Legacy feature'])
    expect(itemsOf(b.categories, 'bug-fixes').map(item => item.en)).toEqual(['Legacy fix'])
  })

  it('operator parses aligned tables attached to lead text or standalone and cleans cells', () => {
    // Given a performance section with a lead-attached table, a bullet and a standalone table
    const markdown = [
      '## 性能',
      '测量方法：在 **M4 Pro** 上运行',
      '',
      '| 指标 | 前值 | 后值 |',
      '| --- | ---: | ---: |',
      '| CPU \\| 核数 | 10 秒 | 3 秒 |',
      '',
      '- 内存占用更低',
      '',
      '| 项 | 耗时 |',
      '|---|---|',
      '| 延迟 | 1 ms |',
      '',
      '<details>',
      '<summary>English</summary>',
      '## Performance',
      'Method: measured on **M4 Pro**',
      '',
      '| Metric | Before | After |',
      '| --- | ---: | ---: |',
      '| CPU \\| cores | 10 s | 3 s |',
      '',
      '- Lower memory usage',
      '',
      '| Item | Duration |',
      '|---|---|',
      '| Latency | 1 ms |',
      '</details>',
    ].join('\n')
    // When parsed
    const parsed = parseReleaseNoteMarkdown(markdown)
    const items = itemsOf(parsed.categories, 'performance')
    // Then lead table carries both languages, alignments and cleaned cells, and standalone table has tableAlone
    expect(items).toHaveLength(3)
    expect(items[0]?.zh).toContain('测量方法')
    expect(items[0]?.en).toContain('Method:')
    expect(items[0]?.table?.align).toEqual(['', 'right', 'right'])
    expect(items[0]?.table?.zh.headers).toEqual(['指标', '前值', '后值'])
    expect(items[0]?.table?.en.headers).toEqual(['Metric', 'Before', 'After'])
    expect(items[0]?.table?.zh.rows).toEqual([['CPU | 核数', '10 秒', '3 秒']])
    expect(items[1]?.zh).toBe('内存占用更低')
    expect(items[1]?.table).toBeUndefined()
    expect(items[2]?.tableAlone).toBe(true)
    expect(items[2]?.table?.en.headers).toEqual(['Item', 'Duration'])
  })

  it('operator cleans markdown syntax, skips fences and footers, and falls back across missing language items', () => {
    // Given markdown with links, images, code, fences and missing en counterpart in some categories
    const tick = String.fromCharCode(96)
    const markdown = [
      '# 0.4.38',
      '## 新增功能',
      '- 支持 [插件市场](https://example.com) 并附 ![截图](https://img.png) 和 **加粗** 与 ' + tick + 'code' + tick + ' 与 <span>标签</span>',
      '  续行内容合并',
      '~~~ts',
      '- 代码块里的伪条目不要',
      '~~~',
      '<div class="note">',
      '## 兼容性补充',
      '- 只有中文的补充',
      '---',
      'Generated automatically by the release pipeline.',
      '- 页脚之后的条目忽略',
      '<details>',
      '<summary>English</summary>',
      '## Bug fixes',
      '- Only English fix',
      '</details>',
    ].join('\n')
    // When parsed
    const parsed = parseReleaseNoteMarkdown(markdown)
    const featItems = itemsOf(parsed.categories, 'features')
    // Then clean text and language fallback hold and fence/footer items never enter
    expect(cleanUpdateNoteText('[A](http://x) **B** ' + tick + 'C' + tick + ' <b>D</b> ![img](u)')).toBe('A B C D')
    expect(featItems).toHaveLength(1)
    expect(featItems[0]?.zh).toBe('支持 插件市场 并附 和 加粗 与 code 与 标签 续行内容合并')
    expect(featItems[0]?.en).toBe(featItems[0]?.zh)
    expect(itemsOf(parsed.categories, 'custom:兼容性补充')[0]?.en).toBe('只有中文的补充')
    expect(itemsOf(parsed.categories, 'bug-fixes')[0]).toMatchObject({ zh: 'Only English fix', en: 'Only English fix' })
    expect(JSON.stringify(parsed)).not.toContain('代码块里的伪条目')
    expect(JSON.stringify(parsed)).not.toContain('页脚之后的条目忽略')
  })

  it('operator filters interval (current, latest] with newest-first merge, dedupe, version range, missing and caps', () => {
    // Given versions below, at, inside, above current and latest with one duplicate text
    const md = (tag: string) => '## 新增功能\n- ' + tag + ' 功能\n## 问题修复\n- ' + tag + ' 修复'
    const notes = [
      { version: '0.4.34', markdown: md('034') },
      { version: '0.4.35', markdown: md('035') },
      { version: '0.4.36', markdown: md('036') },
      { version: '0.4.38', markdown: md('038') },
      { version: '0.4.39', markdown: md('039') },
    ]
    // When aggregated across (0.4.35, 0.4.38]
    const agg = buildAggregatedUpdateNotes({
      current: '0.4.35',
      latest: '0.4.38',
      notes,
      expectedVersions: ['0.4.34', '0.4.35', '0.4.36', '0.4.37', '0.4.38', '0.4.39'],
    })
    const dupAgg = buildAggregatedUpdateNotes({
      current: '0.4.35',
      latest: '0.4.38',
      notes: [
        { version: '0.4.38', markdown: '## 新增功能\n- 同一条说明' },
        { version: '0.4.36', markdown: '## 新增功能\n- 同一条说明' },
      ],
    })
    const cappedVersions = buildAggregatedUpdateNotes({ current: '0.4.35', latest: '0.4.38', notes, expectedVersions: ['0.4.36', '0.4.38'], maxVersions: 1 })
    const cappedBucket = buildAggregatedUpdateNotes({ current: '0.4.35', latest: '0.4.38', notes: [{ version: '0.4.38', markdown: '## 新增功能\n- 一\n- 二' }], maxPerBucket: 1 })
    const noTarget = buildAggregatedUpdateNotes({ current: '0.4.35', latest: null, notes })
    // Then boundaries, newest-first version order, dedupe and caps hold
    expect(itemsOf(agg.categories, 'features').map(item => item.version + ':' + item.zh)).toEqual(['0.4.38:038 功能', '0.4.36:036 功能'])
    expect(itemsOf(agg.categories, 'bug-fixes').map(item => item.zh)).toEqual(['038 修复', '036 修复'])
    expect(agg.missing).toEqual(['0.4.37'])
    expect(agg.truncated).toBe(false)
    expect(agg.versionCount).toBe(3)
    expect(agg.versionFrom).toBe('0.4.36')
    expect(dupAgg.categories.find(cat => cat.key === 'features')?.items.map(item => item.version)).toEqual(['0.4.38'])
    expect(cappedVersions.truncated).toBe(true)
    expect(itemsOf(cappedVersions.categories, 'features').map(item => item.version)).toEqual(['0.4.38'])
    expect(cappedBucket.truncated).toBe(true)
    expect(itemsOf(cappedBucket.categories, 'features')).toHaveLength(1)
    expect(noTarget.categories).toEqual([])
    expect(noTarget.missing).toEqual([])
  })

  it('operator compares strict semver and host DSH ranges and parses every frozen H2 release note', () => {
    // Given semver ranges and the repository frozen release notes directory
    const notesDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'release-notes')
    // When range helpers and all frozen H2 files are evaluated
    const exists = existsSync(notesDir)
    const files = exists ? readdirSync(notesDir).filter(name => /^v\d+\.\d+\.\d+\.md$/.test(name)) : []
    const h2Files = files.filter(name => /^##\s+.+/m.test(readFileSync(resolve(notesDir, name), 'utf8')))
    const counts = h2Files.map(name => {
      const parsed = parseReleaseNoteMarkdown(readFileSync(resolve(notesDir, name), 'utf8'))
      const total = parsed.categories.reduce((sum, cat) => sum + cat.items.length, 0)
      return { name, total, notices: parsed.notices.length }
    })
    // Then strict comparisons and non-empty entries for every frozen H2 file hold
    expect(compareReleaseVersions('0.4.34-rc.1', '0.4.34')).toBeLessThan(0)
    expect(isDshRangeSatisfied('0.4.0-alpha.2', '>=0.4.0-alpha.2')).toBe(true)
    expect(isDshRangeSatisfied('0.3.0-rc.4', '>=0.4.0-alpha.2')).toBe(false)
    expect(isDshRangeSatisfied('0.4.1', '^0.4.0')).toBe(true)
    expect(inReleaseInterval('0.4.35', '0.4.38', '0.4.38')).toBe(true)
    expect(inReleaseInterval('0.4.35', '0.4.38', '0.4.35')).toBe(false)
    expect(exists).toBe(true)
    expect(files.length).toBeGreaterThan(50)
    expect(h2Files.length).toBeGreaterThan(10)
    for (const row of counts) {
      expect(row.total, row.name).toBeGreaterThan(0)
    }
    expect(counts.some(row => row.notices > 0)).toBe(true)
  })
})

describe('usage release notes host loader', () => {
  it('operator prefers GitHub releases with semver and body filters and caches success for 30 minutes', async () => {
    // Given a GitHub releases response with a draft, an empty body and an above-latest tag
    let now = 100_000
    const mdA = '## 新增功能\n- GA 功能\n\n---\n<details>\n<summary>English</summary>\n## New features\n- GA feature\n</details>'
    const { fetchImpl, calls } = mockFetch(async () => jsonResponse([
      { tag_name: 'v0.4.38', draft: false, body: mdA },
      { tag_name: 'v0.4.37', draft: false, body: '' },
      { tag_name: 'v0.4.36', draft: true, body: '## 新增功能\n- DRAFT 不应出现' },
      { tag_name: 'v0.4.39', draft: false, body: '## 新增功能\n- 超范围不应出现' },
    ]))
    const load = createUsageReleaseNotesLoader({ fetchImpl, now: () => now })
    // When loaded repeatedly inside the cache window
    const r1 = await load('0.4.35', '0.4.38')
    const r2 = await load('0.4.35', '0.4.38')
    now += NOTES_CACHE_MS - 1
    const r3 = await load('0.4.35', '0.4.38')
    // Then success is cached, bodies that are empty or draft or out of range never pollute buckets
    expect(r1).toEqual(r2)
    expect(r3).toEqual(r1)
    expect(calls).toHaveLength(1)
    if (!r1.ok) throw new Error('expected notes success')
    expect(catItems(r1.categories, 'features').map(item => item.zh)).toEqual(['GA 功能'])
    expect(r1.missing).toEqual(['0.4.37'])
    expect(JSON.stringify(r1)).not.toContain('DRAFT')
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.get('user-agent')).toBe('dsh-usage')
    expect(headers.get('accept')).toBe('application/vnd.github+json')
  })

  it('operator coalesces overlapping loader calls into a single fetch', async () => {
    // Given a deferred GitHub response and three concurrent readers
    let resolveGithub: ((r: Response) => void) | undefined
    const gate = new Promise<Response>(resolve => { resolveGithub = resolve })
    const { fetchImpl, calls } = mockFetch(async () => await gate)
    const load = createUsageReleaseNotesLoader({ fetchImpl })
    // When three calls overlap and GitHub then responds
    const promises = [load('0.4.35', '0.4.38'), load('0.4.35', '0.4.38'), load('0.4.35', '0.4.38')]
    await Promise.resolve()
    resolveGithub!(jsonResponse([{ tag_name: 'v0.4.38', draft: false, body: '## 修复\n- 单飞修复' }]))
    const results = await Promise.all(promises)
    // Then only one request left the host and all callers got identical notes
    expect(calls).toHaveLength(1)
    expect(results[1]).toEqual(results[0])
    expect(results[2]).toEqual(results[0])
  })

  it('operator falls back to npm packument plus jsdelivr then raw URLs when GitHub fails or has zero in-range matches', async () => {
    // Given GitHub returns 403 rate limit and packument provides three in-interval versions
    const md38 = '## 新增功能\n- v38 功能\n---\n<details>\n<summary>English</summary>\n## New features\n- v38 feature\n</details>'
    const md37 = '## 问题修复\n- v37 修复\n---\n<details>\n<summary>English</summary>\n## Bug fixes\n- v37 fix\n</details>'
    const { fetchImpl, calls } = mockFetch(async (url) => {
      if (url === GITHUB_RELEASES_NOTES_URL) return jsonResponse({ message: 'rate limit' }, 403)
      if (url === NPM_PACKUMENT_URL) return jsonResponse({ versions: { '0.4.35': {}, '0.4.36': {}, '0.4.37': {}, '0.4.38': {}, '0.4.39': {} } }, 200, 'application/vnd.npm.install-v1+json')
      if (url === `${JSDELIVR_RELEASE_NOTE_BASE}v0.4.38.md`) return textResponse(md38)
      if (url === `${JSDELIVR_RELEASE_NOTE_BASE}v0.4.37.md`) return textResponse('err', 500)
      if (url === `${RAW_RELEASE_NOTE_BASE}v0.4.37.md`) return textResponse(md37)
      return textResponse('missing', 404)
    })
    const load = createUsageReleaseNotesLoader({ fetchImpl })
    // When release notes are requested for (0.4.35, 0.4.38]
    const result = await load('0.4.35', '0.4.38')
    // Then CDN serves 0.4.38, raw rescues 0.4.37, 0.4.36 lands in missing and out-of-interval files are never requested
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected notes success')
    expect(catItems(result.categories, 'features').map(item => item.zh)).toEqual(['v38 功能'])
    expect(catItems(result.categories, 'bug-fixes').map(item => item.zh)).toEqual(['v37 修复'])
    expect(result.missing).toEqual(['0.4.36'])
    expect(result.missing).not.toContain('0.4.35')
    expect(calls.some(c => c.url.includes('v0.4.35.md') || c.url.includes('v0.4.39.md'))).toBe(false)
    expect(calls.some(c => c.url === `${RAW_RELEASE_NOTE_BASE}v0.4.37.md`)).toBe(true)
    const packCall = calls.find(c => c.url === NPM_PACKUMENT_URL)
    expect(new Headers(packCall?.init?.headers).get('accept')).toBe('application/vnd.npm.install-v1+json')
    // When GitHub succeeds with zero in-interval matches it also falls back
    const zeroGithub = mockFetch(async url => {
      if (url === GITHUB_RELEASES_NOTES_URL) return jsonResponse([{ tag_name: 'v0.1.0', draft: false, body: '## 新增功能\n- old' }])
      if (url === NPM_PACKUMENT_URL) return jsonResponse({ versions: { '0.4.38': {} } }, 200, 'application/vnd.npm.install-v1+json')
      if (url === `${JSDELIVR_RELEASE_NOTE_BASE}v0.4.38.md`) return textResponse(md38)
      return textResponse('', 404)
    })
    const second = await createUsageReleaseNotesLoader({ fetchImpl: zeroGithub.fetchImpl })('0.4.35', '0.4.38')
    // Then the zero-match GitHub list still produces the CDN note
    expect(second.ok).toBe(true)
    expect(zeroGithub.calls.some(c => c.url === NPM_PACKUMENT_URL)).toBe(true)
  })

  it('operator rejects oversized streams and falls back to raw before declaring a version missing', async () => {
    // Given a jsdelivr body exceeding 256KB streamed in chunks and a small valid raw file
    const oversizedChunk = new TextEncoder().encode('x'.repeat(128 * 1024))
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk)
        controller.enqueue(oversizedChunk)
        controller.enqueue(oversizedChunk)
        controller.close()
      },
    })
    const { fetchImpl, calls } = mockFetch(async (url) => {
      if (url === GITHUB_RELEASES_NOTES_URL) return new Response('too big', { status: 200, headers: { 'content-length': String(9 * 1024 * 1024) } })
      if (url === NPM_PACKUMENT_URL) return jsonResponse({ versions: { '0.4.38': {} } }, 200, 'application/vnd.npm.install-v1+json')
      if (url === `${JSDELIVR_RELEASE_NOTE_BASE}v0.4.38.md`) return new Response(bigStream, { status: 200 })
      if (url === `${RAW_RELEASE_NOTE_BASE}v0.4.38.md`) return textResponse('## 新增功能\n- 小而真实的说明')
      return textResponse('unexpected', 500)
    })
    // When jsdelivr overflows 256KB and GitHub declares oversized content-length
    const result = await createUsageReleaseNotesLoader({ fetchImpl })('0.4.35', '0.4.38')
    // Then raw is still read cleanly and the oversized bodies are rejected
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected notes success')
    expect(catItems(result.categories, 'features')[0]?.zh).toBe('小而真实的说明')
    expect(calls.map(c => c.url)).toEqual([GITHUB_RELEASES_NOTES_URL, NPM_PACKUMENT_URL, `${JSDELIVR_RELEASE_NOTE_BASE}v0.4.38.md`, `${RAW_RELEASE_NOTE_BASE}v0.4.38.md`])
  })

  it('operator never caches total source failures and returns empty groups when latest is null', async () => {
    // Given all sources failing once then recovering, and a null latest
    let online = false
    let fetchCount = 0
    const { fetchImpl } = mockFetch(async url => {
      fetchCount += 1
      if (!online) return new Response('down', { status: 503 })
      if (url === NPM_PACKUMENT_URL) return jsonResponse({ versions: { '0.4.38': {} } }, 200, 'application/vnd.npm.install-v1+json')
      return textResponse('## 修复\n- 恢复后的修复')
    })
    const load = createUsageReleaseNotesLoader({ fetchImpl })
    // When first load fails everywhere and second runs after recovery
    const failed = await load('0.4.35', '0.4.38')
    online = true
    const recovered = await load('0.4.35', '0.4.38')
    const beforeNull = fetchCount
    const nullLatest = await load('0.4.35', null)
    // Then failure is returned uncached, recovery succeeds, and null latest makes zero requests
    expect(failed.ok).toBe(false)
    expect(recovered.ok).toBe(true)
    expect(nullLatest.ok).toBe(true)
    if (!nullLatest.ok) throw new Error('expected ok')
    expect(nullLatest.categories).toEqual([])
    expect(fetchCount).toBe(beforeNull)
  })
})

describe('usage notes route', () => {
  it('operator receives 200 no-store on success, 502 on upstream failure, 403 cross-site and 405 non-GET', async () => {
    // Given a notes route with a controllable loader outcome
    let mode: 'ok' | 'fail' = 'ok'
    const route = makeUsageNotesRoute(HOST_CTX, undefined, async () => mode === 'ok'
      ? { ok: true, ...buildAggregatedUpdateNotes({ current: '0.4.35', latest: null, notes: [] }) }
      : { ok: false, error: 'all notes sources failed' })
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    // When reading with GET, failing loader, cross-site marker and POST
    const okRes = await fetch(`${base}${USAGE_API_PREFIX}/update/notes`)
    mode = 'fail'
    const failRes = await fetch(`${base}${USAGE_API_PREFIX}/update/notes`)
    const crossRes = await fetch(`${base}${USAGE_API_PREFIX}/update/notes`, { headers: { 'sec-fetch-site': 'cross-site' } })
    const postRes = await fetch(`${base}${USAGE_API_PREFIX}/update/notes`, { method: 'POST' })
    // Then statuses and cache headers match the route contract
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('cache-control')).toBe('no-store')
    expect(failRes.status).toBe(502)
    expect(await failRes.json()).toEqual({ ok: false, error: 'all notes sources failed' })
    expect(crossRes.status).toBe(403)
    expect(postRes.status).toBe(405)
  })
})
