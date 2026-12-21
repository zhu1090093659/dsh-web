#!/usr/bin/env node
import fs from 'node:fs'

import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createPrng } from '../../shared/testing/pbt.ts'

const require = createRequire(import.meta.url)
const { transform } = require('lightningcss')
const ts = createRequire(new URL('../../packages/dsh-ssh/package.json', import.meta.url))('typescript')
const scriptDir = path.dirname(new URL(import.meta.url).pathname)
const rootDir = path.resolve(scriptDir, '..', '..')
const cssPath = path.join(rootDir, 'packages/dsh-ssh/src/client/remote-projects/remote-projects.module.css')
const deviceSelectorPath = path.join(rootDir, 'packages/dsh-ssh/src/client/remote-projects/DeviceSelector.tsx')
const args = process.argv.slice(2)
const runsArg = args.find(a => a.startsWith('--runs='))
const runs = runsArg ? Number(runsArg.slice('--runs='.length)) : 48
const shotArg = args.find(a => a.startsWith('--screenshot='))
const screenshotPath = shotArg ? shotArg.slice('--screenshot='.length) : ''
if (!Number.isInteger(runs) || runs < 12) throw new Error('--runs must be >= 12')

function installScenes() {
  const S = document.getElementById('stage')
  function mk(tag, cls, text, parent) { const el = document.createElement(tag); if (cls) el.className = cls; if (text !== undefined) el.textContent = text; if (parent) parent.appendChild(el); return el }
  function rowNodes(rowW, titleText, withActions, withMeta, device) {
    const k = window.__cls
    const w = mk('div', '', '', S); w.style.width = rowW + 'px'; w.style.position = 'relative'
    const row = mk('div', k.sessionRow, '', w); row.style.width = rowW + 'px'
    mk('span', k.sessionSlot, '', row)
    const title = mk('span', k.sessionTitle, titleText, row)
    if (withMeta) { const m = mk('span', k.sessionMetaLine, '', row); mk('span', k.sessionMetaItem, device || 'dev', m) }
    const rest = mk('span', k.sessionResting, '', row); const time = mk('span', k.sessionTime, '12:00', rest)
    let act = null
    if (withActions) { act = mk('span', k.sessionActions, '', row); mk('button', k.sessionIconBtn, 'B', act) }
    return { w, row, title, rest, time, act }
  }
  window.scene1 = function(cases) {
    const sampleColors = {}
    for (let ci = 0; ci < cases.length; ci++) {
      S.innerHTML = ''
      const holder = mk('div', '', '', S); holder.style.width = cases[ci].rowW + 'px'
      const kinds = ['meta', 'hunk', 'add', 'del', 'ctx']
      const colors = {}, classes = {}
      for (const idx of cases[ci].order) {
        const kind = kinds[idx]
        const dynamicCls = window.__cls['diff_' + kind]
        if (typeof dynamicCls !== 'string' || dynamicCls.length === 0) throw new Error('empty css entry diff_' + kind)
        const span = mk('span', dynamicCls, kind, holder)
        colors[kind] = getComputedStyle(span).color
        classes[kind] = dynamicCls
      }
      if (new Set(Object.values(classes)).size !== 5) throw new Error('expected 5 distinct diff classes')
      const four = [colors.add, colors.del, colors.hunk, colors.meta]
      for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) if (four[i] === four[j]) throw new Error('diff colors collide: ' + JSON.stringify(colors))
      if (colors.ctx === colors.add || colors.ctx === colors.del) throw new Error('ctx collides with add/del: ' + JSON.stringify(colors))
      if (ci === 0) Object.assign(sampleColors, colors)
    }
    return { ok: true, runs: cases.length, sampleColors }
  }
  window.scene2 = function(cases) {
    let minRightMargin = 1e9, maxWDelta = 0, maxLDelta = 0
    for (const c of cases) {
      const f = window.__sutFrame({ rowLeft: c.rowLeft, rowWidth: c.rowWidth, sidebarLeft: c.sidebarLeft, sidebarRight: c.sidebarRight, viewportWidth: c.vw })
      const top = Math.max(12, Math.ceil(c.rowBottom) + 4)
      const maxHeight = Math.max(96, Math.floor(c.vh - top - 12))
      document.body.style.setProperty('--ssh-sidebar-menu-left', f.left + 'px')
      document.body.style.setProperty('--ssh-sidebar-menu-width', f.width + 'px')
      document.body.style.setProperty('--ssh-sidebar-menu-top', top + 'px')
      document.body.style.setProperty('--ssh-sidebar-menu-max-height', maxHeight + 'px')
      S.innerHTML = ''
      const el = mk('div', window.__cls.sidebarMenuCard, '', S)
      el.style.position = 'fixed'; el.style.margin = '0'
      for (let i = 0; i < 25; i++) { const it = mk('div', window.__cls.menuItem, 'item ' + i, el); it.style.height = '28px' }
      const r = el.getBoundingClientRect()
      const expW = Math.min(f.width, c.vw - 16), expL = Math.max(8, f.left)
      if (r.left < 0 || r.right > c.vw + 0.5) throw new Error('menu escapes viewport horizontally: l=' + r.left + ' r=' + r.right + ' vw=' + c.vw)
      if (Math.abs(r.width - expW) > 1 || Math.abs(r.left - expL) > 1) throw new Error('frame var mismatch: w=' + r.width + ' expW=' + expW + ' l=' + r.left + ' expL=' + expL)
      if (r.height > maxHeight + 1.5) throw new Error('menu exceeds maxHeight: ' + r.height + ' > ' + maxHeight)
      minRightMargin = Math.min(minRightMargin, c.vw - r.right); maxWDelta = Math.max(maxWDelta, Math.abs(r.width - expW)); maxLDelta = Math.max(maxLDelta, Math.abs(r.left - expL))
    }
    return { ok: true, runs: cases.length, minRightMarginPx: Number(minRightMargin.toFixed(2)), maxWidthDeltaPx: Number(maxWDelta.toFixed(3)), maxLeftDeltaPx: Number(maxLDelta.toFixed(3)) }
  }
  window.scene3 = function(cases) {
    let maxRowH = 0, minRowH = 999, maxTitleH = 0, maxOver = 0
    for (const c of cases) {
      S.innerHTML = ''
      const d = rowNodes(c.rowW, c.titleText, true, true, c.device)
      const r = d.row.getBoundingClientRect(), tr = d.title.getBoundingClientRect(), wr = d.w.getBoundingClientRect()
      if (Math.abs(r.height - 28) > 0.5) throw new Error('sessionRow height != 28: ' + r.height + ' rowW=' + c.rowW)
      if (tr.height > 21) throw new Error('sessionTitle wrapped multiline: ' + tr.height)
      if (r.width > c.rowW + 0.5 || r.right > wr.right + 0.5) throw new Error('row wider than container: ' + r.width + ' > ' + c.rowW)
      if (d.row.scrollHeight > d.row.clientHeight + 1) throw new Error('row vertical overflow: ' + d.row.scrollHeight + ' > ' + d.row.clientHeight)
      maxRowH = Math.max(maxRowH, r.height); minRowH = Math.min(minRowH, r.height); maxTitleH = Math.max(maxTitleH, tr.height); maxOver = Math.max(maxOver, Math.max(0, r.right - wr.right))
    }
    return { ok: true, runs: cases.length, rowHeightRange: [minRowH, maxRowH], maxTitleHeightPx: maxTitleH, maxRightOverflowPx: Number(maxOver.toFixed(3)) }
  }
  window.scene4 = function(cases) {
    const k = window.__cls; let maxRem = 0, maxLoc = 0
    for (const c of cases) {
      S.innerHTML = ''
      const w = mk('div', '', '', S); w.style.width = c.rowW + 'px'
      const row = mk('div', k.sessionRow, '', w); row.style.width = c.rowW + 'px'
      mk('span', k.sessionTitle, c.titleText, row)
      const m = mk('span', k.sessionMetaLine + (c.variant === 'local' ? ' ' + k.sessionMetaLocal : ''), '', row)
      mk('span', k.sessionMetaItem, c.metaText, m)
      mk('span', k.sessionResting, '12:00', row)
      const r = m.getBoundingClientRect(), rr = row.getBoundingClientRect()
      const ratio = r.width / rr.width, cap = c.variant === 'local' ? 0.38 : 0.40
      if (ratio > cap + 0.012) throw new Error('meta exceeds max-width cap: ratio=' + ratio.toFixed(4) + ' cap=' + cap + ' rowW=' + rr.width)
      if (getComputedStyle(m).position !== 'static') throw new Error('meta not static in-flow')
      if (r.height > 18) throw new Error('meta wrapped multiline: ' + r.height)
      if (c.variant === 'local') maxLoc = Math.max(maxLoc, ratio); else maxRem = Math.max(maxRem, ratio)
    }
    return { ok: true, runs: cases.length, maxRemoteMetaRatio: Number(maxRem.toFixed(4)), maxLocalMetaRatio: Number(maxLoc.toFixed(4)) }
  }
  window.scene5Setup = function() {
    S.innerHTML = ''
    const box = mk('div', '', '', S); box.style.width = '380px'
    for (const id of ['r-rest', 'r-hov']) {
      const row = mk('div', window.__cls.sessionRow, '', box); row.id = id; row.style.width = '320px'
      mk('span', window.__cls.sessionTitle, 'Row title sample', row)
      const rest = mk('span', window.__cls.sessionResting, '', row); mk('span', window.__cls.sessionTime, '12:00', rest)
      const act = mk('span', window.__cls.sessionActions, '', row); mk('button', window.__cls.sessionIconBtn, 'B', act)
    }
    return true
  }
  window.scene5 = function(cases, mediaHover) {
    const k = window.__cls
    const restRow = document.getElementById('r-rest'), hovRow = document.getElementById('r-hov')
    const selA = '.' + CSS.escape(k.sessionActions), selR = '.' + CSS.escape(k.sessionResting), selT = '.' + CSS.escape(k.sessionTime), selTitle = '.' + CSS.escape(k.sessionTitle)
    for (const c of cases) {
      document.documentElement.setAttribute('data-input-modality', c.modality)
      for (const row of [restRow, hovRow]) { row.style.width = c.rowW + 'px'; row.querySelector(selTitle).textContent = c.titleText }
      const restA = restRow.querySelector(selA), hovA = hovRow.querySelector(selA)
      if (mediaHover === 'none') {
        if (restA.getBoundingClientRect().width <= 0 || getComputedStyle(restA).display === 'none') throw new Error('hover:none sessionActions not visible: ' + getComputedStyle(restA).display)
        if (getComputedStyle(restRow.querySelector(selT)).display !== 'none') throw new Error('hover:none sessionTime expected none got ' + getComputedStyle(restRow.querySelector(selT)).display)
      } else {
        if (getComputedStyle(restA).display !== 'none') throw new Error('desktop non-hover sessionActions expected none got ' + getComputedStyle(restA).display)
        if (getComputedStyle(hovA).display === 'none') throw new Error('desktop forced hover sessionActions still none')
        if (getComputedStyle(hovRow.querySelector(selR)).display !== 'none') throw new Error('desktop forced hover sessionResting expected none got ' + getComputedStyle(hovRow.querySelector(selR)).display)
        const ar = hovA.getBoundingClientRect(), tr = hovRow.querySelector(selTitle).getBoundingClientRect()
        if (ar.width <= 0 || ar.left < tr.right - 1) throw new Error('hover actions overlap title or zero width')
      }
    }
    return { ok: true, runs: cases.length, mediaHover }
  }
  window.scene6 = function(cases) {
    const k = window.__cls; let minContrast = 1e9
    const lum = rgb => { const m = rgb.match(/[\d.]+/g).map(Number); const f = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4) }; return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]) }
    for (const c of cases) {
      S.innerHTML = ''
      const b1 = mk('button', k.btnPrimary, c.label, S); b1.style.height = c.h + 'px'; b1.style.padding = '0 12px'
      const b2 = mk('button', k.composerPrimaryBtn, '+', S); b2.style.width = c.w + 'px'; b2.style.height = c.w + 'px'
      for (const el of [b1, b2]) {
        const cs = getComputedStyle(el), r = el.getBoundingClientRect(), bg = cs.backgroundColor, fg = cs.color
        if (bg === 'rgb(17, 17, 17)') throw new Error('brand-primary sentinel used as button fill!')
        if (bg !== 'rgb(36, 86, 214)') throw new Error('button fill != info-fill token: ' + bg)
        const cr = (Math.max(lum(bg), lum(fg)) + 0.05) / (Math.min(lum(bg), lum(fg)) + 0.05)
        if (cr < 4.5) throw new Error('contrast < 4.5: ' + cr.toFixed(2))
        if (r.width <= 0 || r.height <= 0) throw new Error('zero button geometry')
        minContrast = Math.min(minContrast, cr)
      }
    }
    return { ok: true, runs: cases.length, minContrastRatio: Number(minContrast.toFixed(2)) }
  }
  window.scene7 = function(cases) {
    const k = window.__cls; let maxH = 0
    for (const c of cases) {
      S.innerHTML = ''
      const mp = mk('div', k.menuPortal, '', S); mp.style.top = c.topOffset + 'px'; mp.style.left = c.leftOffset + 'px'
      for (let i = 0; i < c.itemCount; i++) mk('div', k.menuItem, 'option ' + i, mp)
      const r = mp.getBoundingClientRect()
      if (r.height > 441 || r.height > c.vh - 23) throw new Error('menuPortal exceeds max-height cap: h=' + r.height + ' vh=' + c.vh)
      if (c.itemCount >= 30 && mp.scrollHeight <= mp.clientHeight) throw new Error('long menu has no internal scroll')
      mp.scrollTop = mp.scrollHeight
      const last = mp.lastElementChild, lr = last.getBoundingClientRect()
      if (lr.bottom > r.bottom + 1 || lr.top < r.top - 1) throw new Error('last item not fully visible after scroll')
      const hit = document.elementFromPoint(lr.left + Math.min(20, lr.width / 2), lr.top + lr.height / 2)
      if (!hit || !last.contains(hit)) throw new Error('elementFromPoint missed last menu item')
      maxH = Math.max(maxH, r.height)
    }
    return { ok: true, runs: cases.length, maxPortalHeightPx: maxH }
  }
  window.scene8Setup = function() {
    S.innerHTML = ''
    const w = mk('div', '', '', S); w.id = 'nw'; w.style.width = '200px'; w.style.position = 'relative'; w.style.overflow = 'hidden'
    const row = mk('div', window.__cls.sessionRow, '', w); row.id = 'nr'; row.style.width = '100%'
    mk('span', window.__cls.sessionTitle, 'narrow', row); mk('span', window.__cls.sessionResting, '', row); mk('span', window.__cls.sessionActions, '', row)
    return true
  }
  window.scene8 = function(cases) {
    const k = window.__cls, wEl = document.getElementById('nw'), row = document.getElementById('nr')
    const act = row.querySelector('.' + CSS.escape(k.sessionActions)), title = row.querySelector('.' + CSS.escape(k.sessionTitle))
    let maxRowExcess = 0
    for (const c of cases) {
      wEl.style.width = c.rowW + 'px'; title.textContent = c.titleText
      const r = row.getBoundingClientRect(), wr = wEl.getBoundingClientRect(), ar = act.getBoundingClientRect()
      if (r.width > c.rowW + 0.5 || r.right > wr.right + 0.5) throw new Error('narrow row exceeds container')
      if (ar.width > 0 && ar.right > r.right + 5.5) throw new Error('actions pushed beyond narrow row: excess=' + (ar.right - r.right).toFixed(2))
      maxRowExcess = Math.max(maxRowExcess, Math.max(0, r.right - wr.right))
    }
    return { ok: true, runs: cases.length, maxRowExcessPx: Number(maxRowExcess.toFixed(3)) }
  }
  window.evidenceView = function() {
    S.innerHTML = ''
    const b1 = mk('div', '', '', S); b1.style.cssText = 'display:flex;gap:20px;padding:16px'
    const left = mk('div', '', '', b1); left.style.width = '310px'
    for (const t of ['Fix SSH reconnect latency', '中文长标题测试会话名称超长自动省略']) {
      const r = mk('div', window.__cls.sessionRow, '', left); r.style.width = '300px'
      mk('span', window.__cls.sessionTitle, t, r)
      const m = mk('span', window.__cls.sessionMetaLine, 'macbook · main-branch', r)
      m.style.fontSize = '11px'
    }
    const mid = mk('div', '', '', b1); mid.style.width = '320px'
    for (const kind of ['meta', 'hunk', 'add', 'del', 'ctx']) {
      const d = mk('div', '', '', mid); d.style.fontFamily = 'monospace'; d.style.padding = '4px'
      mk('span', window.__cls['diff_' + kind], kind + ' sample diff line', d)
    }
    const right = mk('div', '', '', b1)
    const btn = mk('button', window.__cls.btnPrimary, 'Connect', right); btn.style.padding = '6px 14px'; btn.style.borderRadius = '6px'
    return true
  }
}

function randText(rng, maxLen) {
  const pool = ['a', 'b', 'W', '中', '文', ' ', '-', 'x']
  const n = rng.int(0, maxLen)
  let s = ''
  for (let i = 0; i < n; i++) s += pool[rng.int(0, pool.length - 1)]
  if (rng.bool(0.25)) return '标题-' + s + '-长无空格token超长挤压测试'
  return s
}
function makeCases(id) {
  const rng = createPrng(0x5eed0000 + Number(id.slice(5)) * 7919)
  const out = []
  for (let i = 0; i < runs; i++) {
    if (id === 'scene1') out.push({ rowW: rng.int(180, 420), order: [0, 1, 2, 3, 4].sort(() => rng.nextFloat() - 0.5) })
    else if (id === 'scene2') {
      const vw = rng.pick([240, 280, 320, 360, 390, 768, 1024, 1280, 1920])
      const sbL = rng.bool(0.7) ? rng.int(0, Math.max(0, Math.floor(vw * 0.2))) : undefined
      const sbR = sbL !== undefined && rng.bool(0.8) ? Math.min(vw, sbL + rng.int(80, Math.max(90, Math.floor(vw * 0.5)))) : undefined
      const rowLeft = sbL !== undefined ? rng.int(Math.max(-20, sbL - 20), sbL + 160) : rng.int(-20, Math.max(10, vw - 40))
      out.push({ vw, vh: rng.pick([480, 640, 860, 1080]), rowLeft, rowWidth: rng.int(40, 360), sidebarLeft: sbL, sidebarRight: sbR, rowBottom: rng.int(20, 420) })
    } else if (id === 'scene3') out.push({ rowW: rng.int(160, 420), titleText: randText(rng, 90), device: randText(rng, 30) })
    else if (id === 'scene4') out.push({ rowW: rng.int(180, 460), variant: rng.bool(0.45) ? 'local' : 'remote', titleText: randText(rng, 30) || 'T', metaText: randText(rng, 120) || 'dev' })
    else if (id === 'scene5') out.push({ rowW: rng.int(220, 400), titleText: randText(rng, 40) || 't', modality: rng.bool(0.5) ? 'keyboard' : 'mouse' })
    else if (id === 'scene6') out.push({ h: rng.int(24, 40), w: rng.int(28, 40), label: randText(rng, 18) || 'Go' })
    else if (id === 'scene7') out.push({ vw: rng.pick([320, 768, 1280]), vh: rng.pick([520, 720, 900]), itemCount: rng.int(5, 110), topOffset: rng.int(8, 48), leftOffset: rng.int(8, 24) })
    else if (id === 'scene8') out.push({ rowW: rng.pick([140, 160, 180, 200, 240]), titleText: randText(rng, 70) })
  }
  return out
}
function bucketCases(sceneId, cases) {
  const buckets = new Map()
  for (let idx = 0; idx < cases.length; idx++) {
    const c = cases[idx]
    let key = 'b' + (idx % 2), features = [{ name: 'prefers-reduced-motion', value: 'no-preference' }], width = 1280, height = 900
    if (sceneId === 'scene2') {
      key = 'vw=' + c.vw + ':vh=' + c.vh; width = Math.max(400, c.vw + 60); height = Math.max(600, c.vh + 200)
      features.push({ name: 'hover', value: 'hover' })
    } else if (sceneId === 'scene7') {
      key = 'vw=' + c.vw + ':vh=' + c.vh; width = c.vw; height = c.vh
      features.push({ name: 'hover', value: 'hover' })
    } else if (sceneId === 'scene3' || sceneId === 'scene4' || sceneId === 'scene8') {
      key = 'vw-b' + (idx % 3); width = idx % 3 === 0 ? 390 : (idx % 3 === 1 ? 768 : 1440); height = 900
      features.push({ name: 'hover', value: 'hover' })
    } else if (sceneId === 'scene5') {
      const mh = c.mh; key = 'hover=' + mh; width = 1280; height = 860
      features.push({ name: 'hover', value: mh })
    } else {
      key = 'vw-' + (idx % 2); width = idx % 2 === 0 ? 1280 : 390; height = 860
      features.push({ name: 'hover', value: idx % 2 === 0 ? 'hover' : 'none' })
    }
    if (!buckets.has(key)) buckets.set(key, { key, width, height, mobile: width < 500 && sceneId !== 'scene2', features, items: [] })
    buckets.get(key).items.push(c)
  }
  return [...buckets.values()]
}

const rawCss = fs.readFileSync(cssPath, 'utf8')
const compiled = transform({ filename: 'remote-projects.module.css', code: Buffer.from(rawCss), cssModules: { pattern: '[hash]_[local]' }, minify: true })
const classMap = {}
for (const key of Object.keys(compiled.exports).sort()) classMap[key] = compiled.exports[key].name
const deviceSrc = fs.readFileSync(deviceSelectorPath, 'utf8')
const sf = ts.createSourceFile('DeviceSelector.tsx', deviceSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let frameFnText = ''
for (const node of sf.statements) { if (ts.isFunctionDeclaration(node) && node.name && node.name.text === 'computeSidebarMenuFrame') frameFnText = node.getText(sf) }
if (!frameFnText) throw new Error('computeSidebarMenuFrame not found')
const frameJs = ts.transpileModule(frameFnText, { compilerOptions: { target: ts.ScriptTarget.ES2018 } }).outputText.replace(/^export\s+/gm, '')
const NL = String.fromCharCode(10)
const baseCssText = compiled.code.toString()
const hoverDesktopCss = baseCssText.replace(/@media \(hover: ?hover\)/g, "@media all").replace(/@media \(hover: ?none\)/g, "@media not all")
const hoverTouchCss = baseCssText.replace(/@media \(hover: ?none\)/g, "@media all").replace(/@media \(hover: ?hover\)/g, "@media not all")
const pageHtml = '<!doctype html><html><head><meta charset=utf-8><style id=st>' + compiled.code.toString() + '</style><style id=hovercss></style><style>body{margin:0;padding:0;background:#fff;font-family:system-ui,sans-serif}</style></head><body><div id=stage></div><script>try {' + frameJs + NL + 'window.__sutFrame = computeSidebarMenuFrame;' + NL + '(' + installScenes.toString() + ')();} catch (e) { window.__bootError = (e && e.stack) ? e.stack : String(e) }</script></body></html>'
const htmlBuf = Buffer.from(pageHtml, 'utf8')
const pageFile = path.join(os.tmpdir(), 'dsh-css-pbt-page-' + process.pid + '.html'); fs.writeFileSync(pageFile, htmlBuf)

const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-css-pbt-prof-'))
let chrome = null
let ws = null
try {
  chrome = spawn('/usr/bin/google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--remote-debugging-port=0', '--user-data-dir=' + userDir, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  let wsUrl = ''
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('chrome DevTools timeout')), 20000)
    chrome.stderr.on('data', c => { const m = /DevTools listening on (ws:\/\/\S+)/.exec(c.toString('utf8')); if (m && !wsUrl) { wsUrl = m[1]; clearTimeout(t); resolve() } })
  })
  const cdpPort = Number(new URL(wsUrl).port)
  const targets = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/list')).json()
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
  await new Promise(r => { ws.onopen = r })
  let msgId = 0
  const pending = new Map()
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) { p.rej(new Error(JSON.stringify(m.error))) } else { p.res(m.result) } } }
  const send = (method, params = {}) => Promise.race([new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })) }), new Promise((_, rej) => setTimeout(() => rej(new Error('SEND_TIMEOUT ' + method)), 6000))])
  const evaluate = async expr => { const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout: ' + expr.slice(0, 100))), 10000))]); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 800)); return r.result.value }
  await send('Page.enable'); await send('Runtime.enable'); await send('DOM.enable'); await send('CSS.enable')
  await send('Page.navigate', { url: 'file://' + pageFile })
  for (let i = 0; i < 100; i++) { if ((await evaluate('document.readyState')) === 'complete') break; await new Promise(r => setTimeout(r, 30)) }
  const bootErr = await evaluate('window.__bootError || null'); if (bootErr) throw new Error('page boot error: ' + bootErr)
  const setVar = (k, v) => 'document.body.style.setProperty(' + JSON.stringify(k) + ',' + JSON.stringify(v) + ')'
  await evaluate('window.__cls = ' + JSON.stringify(classMap) + ';' + [setVar('--dsw-alias-brand-primary', '#111111'), setVar('--dsw-alias-button-info-fill', '#2456d6'), setVar('--dsw-alias-label-primary-foreground', '#ffffff'), setVar('--dsw-alias-label-on-color', '#ffffff')].join(';') + ';true')
  await evaluate('window.__hoverCssMap = ' + JSON.stringify({ base: baseCssText, desktop: hoverDesktopCss, touch: hoverTouchCss }) + ';true')
  const t0 = Date.now()
  const summary = []
  let totalRuns = 0
  for (let n = 1; n <= 8; n++) {
    const sceneId = 'scene' + n
    const cases = makeCases(sceneId)
    if (sceneId === 'scene5') for (let i = 0; i < cases.length; i++) cases[i].mh = i % 2 === 0 ? 'hover' : 'none'
    const buckets = bucketCases(sceneId, cases)
    let sceneRuns = 0, agg = {}
    for (const b of buckets) {
      await send('Emulation.setDeviceMetricsOverride', { width: b.width, height: b.height, deviceScaleFactor: 1, mobile: b.mobile })
      await send('Emulation.setEmulatedMedia', { media: 'screen', features: b.features })
      const cssMode = sceneId === 'scene5' ? (b.key === 'hover=hover' ? 'desktop' : 'touch') : (sceneId === 'scene8' ? 'desktop' : 'base')
      await evaluate('document.getElementById(' + JSON.stringify('hovercss') + ').textContent = window.__hoverCssMap[' + JSON.stringify(cssMode) + ']; true')
      if (sceneId === 'scene5') {
        await evaluate('window.scene5Setup()')
        const doc = await send('DOM.getDocument')
        const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#r-hov' })
        await send('CSS.forcePseudoState', { nodeId: q.nodeId, forcedPseudoClasses: b.key === 'hover=hover' ? ['hover'] : [] })
      }
      if (sceneId === 'scene8') {
        await evaluate('window.scene8Setup()')
        const doc = await send('DOM.getDocument')
        const q = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#nr' })
        await send('CSS.forcePseudoState', { nodeId: q.nodeId, forcedPseudoClasses: ['hover'] })
      }
      const expr = 'window.' + sceneId + '(' + JSON.stringify(b.items) + (sceneId === 'scene5' ? ', ' + JSON.stringify(b.key.split('=')[1]) : '') + ')'
      const res = await evaluate(expr)
      sceneRuns += res.runs; agg = { ...res }; delete agg.ok; delete agg.runs
    }
    totalRuns += sceneRuns
    summary.push({ scene: sceneId, runs: sceneRuns, ...agg })
    process.stdout.write('PASS ' + sceneId + ' runs=' + sceneRuns + ' ' + JSON.stringify(agg) + NL)
  }
  if (screenshotPath) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false })
    await send('Emulation.setEmulatedMedia', { media: 'screen', features: [{ name: 'hover', value: 'hover' }, { name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await evaluate('window.evidenceView()')
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'))
  }
  const elapsedMs = Date.now() - t0
  process.stdout.write('RESULT_JSON ' + JSON.stringify({ ok: true, scenes: summary.length, totalRuns, elapsedMs, chromeCdpPort: cdpPort }) + NL)
} finally {
  try { if (ws) ws.close() } catch {}
  if (chrome) { try { process.kill(-chrome.pid, 'SIGKILL') } catch { try { chrome.kill('SIGKILL') } catch {} } }
  fs.rmSync(pageFile, { force: true })
  fs.rmSync(userDir, { recursive: true, force: true })
}
