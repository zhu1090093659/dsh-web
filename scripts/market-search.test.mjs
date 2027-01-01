/**
 * 市场站插件搜索行为回归。
 *
 * 用最小 DOM 桩执行真实的 market/src/app.js，通过页面输入、标签与筛选交互
 * 观察渲染结果，不复制搜索或筛选逻辑。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const SRC = path.join(fileURLToPath(new URL('..', import.meta.url)), 'market', 'src', 'app.js')
const SAVED_KEY = 'dsh-market-saved'

const PLUGINS = [
  { id: 'dsh-explore', npm: '@beacon-ai-labs/dsh-explore', name: 'DSH Explore', author: 'Beacon AI', description: 'Inspect workspace details', category: 'utility', rank: 3 },
  { id: 'dsh-annotation', npm: '@changfenhuang/dsh-annotation', name: 'DSH Annotation', author: 'Changfen Huang', description: 'Annotate conversations', category: 'chat', rank: 2 },
  { id: 'dsh-artifacts', npm: '@modusensus/dsh-artifacts', name: 'DSH Artifacts', author: 'Modusensus', description: 'Keep generated files', category: 'render', rank: 1 },
  { id: 'standalone-tool', npm: 'dsh-standalone-tool', name: 'Standalone Tool', author: 'Local Maker', description: 'Single package helper', category: 'utility', rank: 4 },
]

function makeClassList() {
  const values = new Set()
  return {
    add(name) { values.add(name) },
    remove(name) { values.delete(name) },
    toggle(name, force) { if (force) values.add(name); else values.delete(name) },
    contains(name) { return values.has(name) },
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase()
    this.id = ''
    this.children = []
    this.parentElement = null
    this._text = ''
    this._attributes = new Map()
    this._listeners = new Map()
    this.dataset = {}
    this.classList = makeClassList()
    this.style = {}
    this.hidden = false
    this.disabled = false
    this.open = false
    this.value = ''
  }

  set className(value) { this._className = String(value) }
  get className() { return this._className || '' }

  set innerHTML(value) {
    this.children = []
    this._text = ''
    if (String(value).includes('<span')) {
      const span = new FakeElement('span')
      this.children.push(span)
      span.parentElement = this
    }
  }
  get innerHTML() { return this._text }

  set textContent(value) {
    this.children = []
    this._text = String(value)
  }
  get textContent() {
    return [this._text, ...this.children.map((child) => child.textContent)].filter(Boolean).join(' ')
  }

  appendChild(child) {
    this.children.push(child)
    child.parentElement = this
    return child
  }

  setAttribute(name, value) {
    const text = String(value)
    this._attributes.set(name, text)
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
      this.dataset[key] = text
    }
  }
  getAttribute(name) { return this._attributes.has(name) ? this._attributes.get(name) : null }
  hasAttribute(name) { return this._attributes.has(name) }

  addEventListener(type, listener) {
    if (!this._listeners.has(type)) this._listeners.set(type, [])
    this._listeners.get(type).push(listener)
  }
  removeEventListener() {}

  dispatch(type) {
    for (const listener of this._listeners.get(type) || []) listener({ target: this })
  }
  click() { this.dispatch('click') }
  close() {
    this.open = false
    this.dispatch('close')
  }
  closest(selector) { return selector === 'button' && this.tagName === 'BUTTON' ? this : null }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  querySelectorAll(selector) {
    if (!/^[a-z][a-z0-9]*$/i.test(selector)) return []
    const tag = selector.toUpperCase()
    const matches = []
    const visit = (node) => {
      for (const child of node.children) {
        if (child.tagName === tag) matches.push(child)
        visit(child)
      }
    }
    visit(this)
    return matches
  }
}

function makePage({ saved = [] } = {}) {
  const store = new Map()
  if (saved.length) store.set(SAVED_KEY, JSON.stringify(saved))
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
  }

  const ids = ['search', 'sort', 'savedFilter', 'motion', 'listTitle', 'count', 'loadMore', 'grid', 'filters', 'showcase', 'detail', 'apiState', 'toast']
  const els = Object.fromEntries(ids.map((id) => {
    const node = new FakeElement(id === 'search' ? 'input' : id === 'sort' ? 'select' : 'div')
    node.id = id
    return [id, node]
  }))
  const pluginTab = new FakeElement('button')
  pluginTab.setAttribute('data-kind', 'plugin')
  const documentListeners = new Map()
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  const document = {
    readyState: 'complete',
    hidden: false,
    getElementById: (id) => (id === 'bgCanvas' ? null : els[id] || null),
    querySelector: (selector) => selector.startsWith('#') ? (els[selector.slice(1)] || null) : null,
    querySelectorAll: (selector) => selector === 'nav [data-kind]' ? [pluginTab] : [],
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => {
      const node = new FakeElement('#text')
      node.textContent = text
      return node
    },
    addEventListener(type, listener) {
      if (!documentListeners.has(type)) documentListeners.set(type, [])
      documentListeners.get(type).push(listener)
    },
    removeEventListener() {},
    dispatch(type, event) {
      for (const listener of documentListeners.get(type) || []) listener(event)
    },
    head,
    body,
  }

  const manifest = {
    'manifest/skins.json': { items: [] },
    'manifest/pets.json': { items: [] },
    'manifest/plugins.json': { items: PLUGINS },
    'manifest/presets.json': { items: [] },
    'manifest/editor-picks.json': { items: [] },
    '/api/stats': { skin: {}, pet: {}, plugin: {}, preset: {}, installs: { skin: {}, pet: {}, plugin: {}, preset: {} } },
    '/api/npm-downloads': { downloads: {} },
  }
  const fetch = (url) => {
    if (!Object.hasOwn(manifest, url)) return Promise.reject(new Error('unexpected fetch: ' + url))
    return Promise.resolve({ ok: true, json: () => Promise.resolve(manifest[url]) })
  }
  const location = { hash: '', pathname: '/', search: '' }
  const history = { replaceState() {} }
  const navigator = { webdriver: true }
  const window = {
    localStorage,
    location,
    history,
    navigator,
    fetch,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    crypto: { randomUUID: () => 'fp-0000000000000000' },
    addEventListener() {},
    removeEventListener() {},
    scrollTo() {},
  }
  window.window = window
  window.document = document
  document.defaultView = window

  const context = vm.createContext({
    window,
    document,
    navigator,
    fetch,
    location,
    history,
    console,
    encodeURIComponent,
    decodeURIComponent,
  })
  return { context, els, pluginTab, document, store }
}

async function bootPage(options) {
  const page = makePage(options)
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), page.context, { filename: 'app.js' })
  await new Promise((resolve) => setImmediate(resolve))
  page.pluginTab.click()
  return page
}

function enterQuery(page, value) {
  page.els.search.value = value
  page.els.search.dispatch('input')
}

function renderedPluginNames(page) {
  return page.els.grid.children
    .filter((node) => node.tagName === 'ARTICLE')
    .map((node) => node.querySelector('h3').textContent)
}

function selectFilter(page, key, value) {
  const chip = page.els.filters.children.find((node) => node.dataset[key] === value)
  assert.ok(chip, '未找到筛选按钮 ' + key + '=' + value)
  page.document.dispatch('click', { target: chip })
}

test('访客在插件标签输入完整 npm 包名或插件 ID 时看到对应插件', async () => {
  // Given 插件清单包含带 scope 的包名、无 scope 包名和各自的插件 ID
  const page = await bootPage()

  // When 访客逐个输入完整标识，包括大写和首尾空白
  const cases = [
    ['@beacon-ai-labs/dsh-explore', 'DSH Explore'],
    ['  @BEACON-AI-LABS/DSH-EXPLORE  ', 'DSH Explore'],
    ['dsh-explore', 'DSH Explore'],
    ['@changfenhuang/dsh-annotation', 'DSH Annotation'],
    ['dsh-annotation', 'DSH Annotation'],
    ['dsh-standalone-tool', 'Standalone Tool'],
    ['standalone-tool', 'Standalone Tool'],
  ]
  for (const [query, name] of cases) {
    enterQuery(page, query)

    // Then 列表只显示对应插件
    assert.equal(page.els.count.textContent, '1 件作品', query)
    assert.deepEqual(renderedPluginNames(page), [name], query)
  }
})

test('访客仍可按名称、简介和作者模糊搜索插件', async () => {
  // Given 插件清单已加载到插件标签
  const page = await bootPage()

  // When 访客输入展示名称片段、简介词和作者名
  for (const query of ['explore', 'workspace', 'beacon']) {
    enterQuery(page, query)

    // Then 原有模糊搜索继续命中同一条目
    assert.equal(page.els.count.textContent, '1 件作品', query)
    assert.deepEqual(renderedPluginNames(page), ['DSH Explore'], query)
  }
})

test('访客用完整标识搜索时沿用收藏和分类过滤', async () => {
  // Given 访客收藏了 DSH Explore，且插件分成不同类别
  const page = await bootPage({ saved: ['plugin:dsh-explore'] })

  // When 访客开启仅看收藏，再分别搜索已收藏和未收藏的完整 npm 包名
  page.els.savedFilter.click()
  enterQuery(page, '@changfenhuang/dsh-annotation')
  const unsavedCount = page.els.count.textContent
  enterQuery(page, '@beacon-ai-labs/dsh-explore')
  const savedCount = page.els.count.textContent

  // Then 收藏过滤仍排除未收藏的精确匹配
  assert.equal(unsavedCount, '0 件作品')
  assert.equal(savedCount, '1 件作品')

  // When 访客关闭收藏过滤，切到 chat 分类，再搜索 utility 分类的完整 npm 包名
  page.els.savedFilter.click()
  selectFilter(page, 'cat', 'chat')
  enterQuery(page, '@beacon-ai-labs/dsh-explore')

  // Then 分类过滤仍排除不在当前分类中的精确匹配
  assert.equal(page.els.count.textContent, '0 件作品')
})

test('访客用模糊查询查看插件时排序选项继续生效', async () => {
  // Given 插件清单中有三条名称包含 dsh 的插件，默认按 rank 排序
  const page = await bootPage()
  enterQuery(page, 'dsh')
  assert.deepEqual(renderedPluginNames(page), ['DSH Artifacts', 'DSH Annotation', 'DSH Explore'])

  // When 访客把排序改为名称升序
  page.els.sort.value = 'name'
  page.els.sort.dispatch('change')

  // Then 当前模糊查询结果按名称重新排序
  assert.deepEqual(renderedPluginNames(page), ['DSH Annotation', 'DSH Artifacts', 'DSH Explore'])
})
