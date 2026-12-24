/**
 * market 产物结构回归：验证 market-build 生成的三类清单可解析、字段契约完整、
 * 所有被引用的资产路径都真实存在于 dist（避免预览图/精灵表 404）。
 * 纯结构断言（不渲染页面），任何环境可跑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveUsagePartnerVisibility } from '../packages/dsh-usage/src/core/partner.ts'

const DIST = fileURLToPath(new URL('../market/dist', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

const SKINS_SOURCE = path.join(REPO_ROOT, '.market-inputs', 'skins')
const SKINS_REPO = 'https://github.com/zhu1090093659/dsh-skins/tree/main/skins'

const HAS_DIST = fs.existsSync(path.join(DIST, 'manifest', 'skins.json'))
const SKIP_DIST = 'market/dist not built; run pnpm market:build first'

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(DIST, rel), 'utf8'))
}
const exists = (rel) => fs.existsSync(path.join(DIST, rel))

const distTest = (name, fn) => test(name, (t) => {
  if (!HAS_DIST) return t.skip(SKIP_DIST)
  return fn(t)
})

distTest('market/dist 核心文件齐全', () => {
  for (const f of ['index.html', 'app.js', 'preview.html', 'styles.js', 'manifest.js', '_headers', 'official-facade.js', 'usage-partner.json']) {
    assert.ok(exists(f), f + ' missing')
  }
  for (const f of ['skins.json', 'pets.json', 'plugins.json', 'presets.json', 'editor-picks.json']) {
    assert.ok(exists('manifest/' + f), 'manifest/' + f + ' missing')
  }
})

distTest('usage-partner.json 与插件解析契约一致', () => {
  const config = readJson('usage-partner.json')
  assert.equal(config.version, 1)
  assert.equal(typeof config.enabled, 'boolean')
  const active = resolveUsagePartnerVisibility({ ...config, enabled: true }, Date.parse(config.startsAt))
  assert.equal(active.show, true)
  const expired = resolveUsagePartnerVisibility({ ...config, enabled: true }, Date.parse(config.endsAt))
  assert.deepEqual(expired, { show: false, remainingMs: 0 })
})

distTest('skins.json 契约与资产存在性', () => {
  const m = readJson('manifest/skins.json')
  assert.ok(Array.isArray(m.items) && m.items.length > 0, 'skins empty')
  const ids = new Set()
  for (const item of m.items) {
    assert.ok(item.id && item.name && item.nameEn && item.author, 'skin fields: ' + item.id)
    assert.equal(typeof item.rank, 'number', 'skin rank: ' + item.id)
    assert.ok(!ids.has(item.id), 'duplicate skin id: ' + item.id)
    ids.add(item.id)
    assert.ok(exists(item.preview.light), 'preview.light missing: ' + item.preview.light)
    assert.ok(exists(item.preview.dark), 'preview.dark missing: ' + item.preview.dark)
    // The catalog source lives in the dsh-skins repository. When that content
    // has been fetched, the manifest must mirror the skin's own declaration.
    const sourceManifest = path.join(SKINS_SOURCE, item.id, 'skin.json')
    if (fs.existsSync(sourceManifest)) {
      const skinJson = JSON.parse(fs.readFileSync(sourceManifest, 'utf8'))
      const expected = skinJson.sourceUrl ?? `${SKINS_REPO}/${item.id}`
      assert.equal(item.repo, expected, 'skin repo must mirror the catalog source: ' + item.id)
      // Only a skin without an upstream sourceUrl of its own points at the
      if (!skinJson.sourceUrl) {
        assert.ok(item.repo.startsWith(SKINS_REPO), 'skin repo must point at the catalog repository: ' + item.id)
      }
    }
    assert.ok(item.repo.startsWith('https://'), 'skin repo must be https: ' + item.id)
    const bg = item.contributes && item.contributes.backgroundMedia
    for (const mode of ['light', 'dark']) {
      const v = bg && bg[mode]
      if (v && v.src) assert.ok(exists(v.src), 'backgroundMedia missing: ' + v.src)
    }
  }
})

distTest('pets.json 契约与资产存在性', () => {
  const m = readJson('manifest/pets.json')
  assert.ok(Array.isArray(m.items), 'pets items array')
  for (const item of m.items) {
    assert.ok(item.id && item.displayName, 'pet fields: ' + item.id)
    assert.equal(typeof item.rank, 'number', 'pet rank: ' + item.id)
    // frames2d pets (directory frame sequences, e.g. miku) ship no
    if (item.renderer === 'frames2d') {
      assert.ok(Array.isArray(item.files) && item.files.length > 0, 'frames2d pet files: ' + item.id)
      assert.ok(Array.isArray(item.previews) && item.previews.length > 0, 'frames2d pet previews: ' + item.id)
    } else {
      assert.ok(exists(item.spritesheet), 'spritesheet missing: ' + item.spritesheet)
    }
    for (const pv of item.previews || []) {
      assert.ok(exists(pv), 'pet preview missing: ' + pv)
    }
  }
  assert.ok(m.items.length > 0, 'pets should not be empty')
})

distTest('plugins.json 契约', () => {
  const m = readJson('manifest/plugins.json')
  assert.ok(Array.isArray(m.items) && m.items.length > 0, 'plugins empty')
  for (const item of m.items) {
    assert.ok(item.id && item.name, 'plugin fields: ' + item.id)
    assert.equal(typeof item.rank, 'number', 'plugin rank: ' + item.id)
    assert.ok(typeof item.category === 'string' && item.category, 'plugin category: ' + item.id)
    if (item.category === 'other') {
      assert.equal(item.subcategory, undefined, 'other plugins have no subcategory: ' + item.id)
    } else {
      assert.ok(typeof item.subcategory === 'string' && item.subcategory, 'plugin subcategory: ' + item.id)
    }
    if (item.repo) assert.ok(item.repo.startsWith('https://'), 'plugin repo must be https: ' + item.id)
  }
})

distTest('presets.json 契约', () => {
  const m = readJson('manifest/presets.json')
  assert.ok(Array.isArray(m.items), 'presets items array')
  const ids = new Set()
  for (const item of m.items) {
    assert.ok(item.id && /^[a-z0-9][a-z0-9-]*$/.test(item.id), 'preset id rule: ' + item.id)
    assert.ok(item.name, 'preset name from preset.yml: ' + item.id)
    assert.equal(typeof item.rank, 'number', 'preset rank: ' + item.id)
    assert.ok(Array.isArray(item.files) && item.files.length > 0, 'preset files: ' + item.id)
    assert.ok(item.files.includes('agent.cordis.yml'), 'preset composition must ship: ' + item.id)
    assert.ok(typeof item.category === 'string' && item.category, 'preset category: ' + item.id)
    assert.ok(!ids.has(item.id), 'duplicate preset id: ' + item.id)
    ids.add(item.id)
    if (item.repo) assert.ok(item.repo.startsWith('https://'), 'preset repo must be https: ' + item.id)
    for (const rel of item.files) assert.ok(exists('assets/presets/' + item.id + '/' + rel), 'preset asset missing: ' + item.id + '/' + rel)
  }
})

distTest('预设分区由市场站渲染', () => {
  const app = fs.readFileSync(path.join(DIST, 'app.js'), 'utf8')
  const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
  assert.ok(html.includes('data-kind="preset"'), 'preset tab missing from the site markup')
  assert.ok(app.includes("preset: '预设'"), 'preset kind label missing')
  assert.ok(app.includes("fetchJson('manifest/presets.json')"), 'preset manifest fetch missing')
  assert.ok(app.includes("roleplay: '角色扮演'"), 'preset category label missing')
})

distTest('编辑推荐分区由市场站渲染固定清单', () => {
  const app = fs.readFileSync(path.join(DIST, 'app.js'), 'utf8')
  const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
  assert.ok(html.includes('data-kind="picks"'), 'editor-picks tab missing from the site markup')
  assert.ok(app.includes("picks: '编辑推荐'"), 'editor-picks kind label missing')
  assert.ok(app.includes("fetchJson('manifest/editor-picks.json')"), 'editor-picks manifest fetch missing')
  assert.ok(app.includes('function pickEntries()'), 'editor-picks resolver missing')
})

distTest('皮肤与插件卡片名称以源码仓库链接渲染', () => {
  const app = fs.readFileSync(path.join(DIST, 'app.js'), 'utf8')
  assert.ok(app.includes("el('a', 'mk-card-name'"), 'card name must be an anchor for repo-backed items')
  assert.ok(app.includes('name.href = item.repo'), 'card name anchor must point at item.repo')
})

distTest('宠物卡片预览完整居中且不裁切', () => {
  const app = fs.readFileSync(path.join(DIST, 'app.js'), 'utf8')
  const html = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
  assert.ok(app.includes("media.classList.add('mk-card-media-pet')"), 'pet media class missing')
  assert.ok(html.includes('max-height: calc(100% - 16px);'), 'pet contain rule missing')
})

distTest('editor-picks.json 固定清单只引用真实存在的皮肤 / 宠物 / 插件', () => {
  const picks = readJson('manifest/editor-picks.json')
  assert.ok(Array.isArray(picks.items) && picks.items.length > 0, 'editor picks empty')
  const catalogs = {
    skin: new Set(readJson('manifest/skins.json').items.map((i) => i.id)),
    pet: new Set(readJson('manifest/pets.json').items.map((i) => i.id)),
    plugin: new Set(readJson('manifest/plugins.json').items.map((i) => i.id)),
  }
  const seen = new Set()
  for (const pick of picks.items) {
    assert.ok(catalogs[pick.kind], 'editor pick kind must be skin / pet / plugin: ' + pick.kind)
    assert.ok(catalogs[pick.kind].has(pick.id), 'editor pick target missing: ' + pick.kind + ':' + pick.id)
    const key = pick.kind + ':' + pick.id
    assert.ok(!seen.has(key), 'duplicate editor pick: ' + key)
    seen.add(key)
  }
})

distTest('editor-picks.json 与手写清单顺序一致', () => {
  const source = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'market', 'editor-picks.json'), 'utf8'))
  const emitted = readJson('manifest/editor-picks.json')
  assert.deepEqual(emitted.items, source.items.map(({ kind, id }) => ({ kind, id })))
})

distTest('styles.js 为全部皮肤生成 SKIN_STYLES', () => {
  const skins = readJson('manifest/skins.json').items
  const text = fs.readFileSync(path.join(DIST, 'styles.js'), 'utf8')
  for (const s of skins) {
    assert.ok(text.includes('"' + s.id + '"'), 'styles.js missing skin: ' + s.id)
  }
})
