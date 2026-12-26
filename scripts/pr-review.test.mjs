import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import {
  parseNumstat, parseNameStatus, addedLinesFromDiff,
  checkSize, checkForbiddenFiles, checkSecrets, checkEmoji,
  checkWorkflowChanges, checkLockfile, checkTemplate, checkCommits,
  finalVerdict, parseArgs, fmtBytes, DEFAULT_MAX_ADDED, BUILD_STEPS,
} from "./pr-review.mjs"
import { isSkippedPath, scanText } from "./emoji-audit.mjs"


// ---------------------------------------------------------------- parseNumstat
test(`parseNumstat 解析常规行与二进制行`, () => {
  const stat = parseNumstat(`10\t20\ta.ts\n-\t-\tb.png\n0\t3\tc.ts`)
  assert.equal(stat.files.length, 3)
  assert.equal(stat.files[0].added, 10)
  assert.equal(stat.files[0].deleted, 20)
  assert.equal(stat.files[0].binary, false)
  assert.equal(stat.files[1].binary, true)
  assert.equal(stat.files[1].added, 0)
  assert.equal(stat.totalAdded, 10)
  assert.equal(stat.totalDeleted, 23)
})

test(`parseNumstat 忽略空行与无效行`, () => {
  const stat = parseNumstat(`\n\t\t\n  garbage`)
  assert.equal(stat.files.length, 0)
})


test(`parseNameStatus 解析 A/M/D`, () => {
  const out = parseNameStatus(`A\tnew.ts\nM\told.ts\nD\tgone.ts`)
  assert.deepEqual(out, [
    { status: `A`, path: `new.ts` },
    { status: `M`, path: `old.ts` },
    { status: `D`, path: `gone.ts` },
  ])
})


test(`规模上限：恰好等于上限通过，超过拒绝`, () => {
  assert.equal(checkSize({ totalAdded: 10000, totalDeleted: 100 }).length, 0)
  assert.equal(checkSize({ totalAdded: 10001, totalDeleted: 100 }).length, 1)
  const f = checkSize({ totalAdded: 10001, totalDeleted: 100 })
  assert.equal(f[0].severity, `reject`)
  assert.equal(f[0].rule, `size`)
})

test(`删除同样受上限约束`, () => {
  const f = checkSize({ totalAdded: 10, totalDeleted: 10001 })
  assert.equal(f.length, 1)
  assert.match(f[0].message, /删除/)
})

test(`自定义上限生效`, () => {
  assert.equal(checkSize({ totalAdded: 50, totalDeleted: 0 }, 100, 100).length, 0)
  assert.equal(checkSize({ totalAdded: 150, totalDeleted: 0 }, 100, 100).length, 1)
})


test(`禁止路径：node_modules 与密钥文件拒绝`, () => {
  const f = checkForbiddenFiles([
    { path: `.pnpm-store/v11/files/01/abc`, binary: false },
    { path: `packages/x/node_modules/pkg/index.js`, binary: false },
    { path: `config/.env`, binary: false },
    { path: `keys/id_rsa`, binary: false },
  ])
  assert.equal(f.length, 4)
  assert.ok(f.every((x) => x.severity === `reject`))
})

test(`非白名单二进制拒绝，白名单二进制放行`, () => {
  const f = checkForbiddenFiles([
    { path: `assets/evil.exe`, binary: true },
    { path: `assets/ok.png`, binary: true },
  ])
  assert.equal(f.length, 1)
  assert.equal(f[0].rule, `binary`)
  assert.match(f[0].message, /evil\.exe/)
})

test(`超大文本文件拒绝，超大媒体文件警告`, () => {
  const f = checkForbiddenFiles([
    { path: `big.ts`, binary: false },
    { path: `big.png`, binary: true },
  ], { "big.ts": 2 * 1024 * 1024, "big.png": 8 * 1024 * 1024 })
  assert.equal(f.length, 2)
  assert.equal(f[0].severity, `reject`)
  assert.equal(f[0].rule, `large-file`)
  assert.equal(f[1].severity, `warn`)
})


test(`diff 新增行提取：文件与行号正确`, () => {
  const diff = [
    `diff --git a/a.ts b/a.ts`,
    `--- a/a.ts`,
    `+++ b/a.ts`,
    `@@ -1,2 +1,3 @@`,
    `+line1`,
    `+line2`,
    `diff --git a/b.ts b/b.ts`,
    `@@ -5 +5,2 @@`,
    `+line5`,
  ].join(`\n`)
  const out = addedLinesFromDiff(diff)
  assert.deepEqual(out, [
    { path: `a.ts`, line: 1, text: `line1` },
    { path: `a.ts`, line: 2, text: `line2` },
    { path: `b.ts`, line: 5, text: `line5` },
  ])
})

test(`diff 新增行提取：忽略 '\\ No newline at end of file' 标记`, () => {
  const diff = [
    `diff --git a/f.txt b/f.txt`,
    `--- a/f.txt`,
    `+++ b/f.txt`,
    `@@ -1 +1 @@`,
    `-old`,
    `\\ No newline at end of file`,
    `+new`,
  ].join(`\n`)
  const out = addedLinesFromDiff(diff)
  assert.deepEqual(out, [{ path: `f.txt`, line: 1, text: `new` }])
})


test(`密钥扫描：命中拒绝，测试目录降级警告`, () => {
  const diff = [
    `diff --git a/src/api.ts b/src/api.ts`,
    `@@ -1 +1 @@`,
    `+token = ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`,
    `diff --git a/tests/fixture.ts b/tests/fixture.ts`,
    `@@ -1 +1 @@`,
    `+const key = AKIAABCDEFGHIJKLMNOP`,
  ].join(`\n`)
  const f = checkSecrets(diff)
  assert.equal(f.length, 2)
  assert.equal(f[0].severity, `reject`)
  assert.equal(f[1].severity, `warn`)
})

test(`私钥块命中`, () => {
  const diff = `diff --git a/k b/k\n@@ -1 +1 @@\n+-----BEGIN RSA PRIVATE KEY-----`
  const f = checkSecrets(diff)
  assert.equal(f.length, 1)
  assert.match(f[0].message, /private key/)
})


test(`emoji 扫描：命中拒绝`, () => {
  const diff = `diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n+hello \u{1F600} world`
  const f = checkEmoji(diff)
  assert.equal(f.length, 1)
  assert.equal(f[0].severity, `reject`)
  assert.match(f[0].message, /U\+1F600/)
})

test(`emoji 扫描：纯文本通过`, () => {
  const diff = `diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n+plain text`
  assert.equal(checkEmoji(diff).length, 0)
})


test(`修改 CI 工作流拒绝`, () => {
  const f = checkWorkflowChanges([
    { status: `M`, path: `.github/workflows/ci.yml` },
    { status: `M`, path: `src/index.ts` },
  ])
  assert.equal(f.length, 1)
  assert.equal(f[0].rule, `ci-files`)
})

test(`lockfile 变更提示`, () => {
  const f = checkLockfile([
    { status: `M`, path: `pnpm-lock.yaml` },
    { status: `M`, path: `README.md` },
  ])
  assert.equal(f.length, 1)
  assert.equal(f[0].severity, `info`)
})


function makeBody(overrides = {}) {
  const parts = [
    `## 摘要（Summary）`,
    `添加测试功能`,
    `## 涉及包（Affected Packages）`,
    `- [x] 任务看板 packages/dsh-task-board`,
    `## PR 类别（PR Category）`,
    `- [x] 插件功能（任务看板 / Git 图谱 / 右侧面板 / 远程 Web UI / SSH / 设置 / 聚合包）`,
    `## PR 类型（PR Type）`,
    `- [x] 面向用户的功能或行为变更`,
    ...(overrides.visual ? [`- [x] 视觉修复（UI / 视觉类问题的修复）`] : []),
    `## 最新代码确认（Latest Codebase Confirmation）`,
    `- [x] 我已基于最新 \`dev\` 分支开发，或在提交前已 rebase / 合并最新 \`dev\`。`,
    `## 测试证据与上游同步（Test Evidence & Upstream Sync）`,
    `- [x] 我提供了自己本地测试的证据（执行的命令 / 测试结果 / 运行截图）。`,
    `- [x] 我已同步上游最新 \`dev\` 分支（\`git fetch origin && git rebase origin/dev\`），并附上同步后重新测试通过的证据（视觉 / 用户可见变更附截图）。`,
    ...(overrides.visual ? [
      `## 视觉修复要求（Visual Fix Requirements）`,
      `- [x] 我提供了修复完成后的截图（完成态或修复前后对比）。`,
      `- [x] 修复使用的 AI 模型支持图像输入（多模态模型）；未使用 AI 编码时此项视为满足。`,
    ] : []),
    `## AI 编码披露（AI Coding Disclosure）`,
    `- [x] 部分 AI 辅助：AI 帮助编写或修改了部分编程改动。`,
    `使用的 AI 模型：DeepSeek`,
    `使用的编码 Agent 工具：DSH`,
    `## 本地验证（Local Validation）`,
    `执行的命令：pnpm build`,
    `结果摘要：通过`,
    `## 用户可见变更证据（Local Feature Evidence）`,
    `证据：`,
    `![screenshot](https://github.com/user-attachments/assets/abc123)`,
  ].join(`\n`)
  return { ...overrides, body: overrides.body ?? parts }
}

test(`完整模板通过`, () => {
  const pr = makeBody({ author: { login: `someone` } })
  assert.equal(checkTemplate(pr, `owner`).length, 0)
})

test(`摘要为空拒绝`, () => {
  const pr = makeBody({ author: { login: `someone` }, body: `` })
  const f = checkTemplate(pr, `owner`)
  assert.ok(f.some((x) => x.message.includes(`摘要`)))
})

test(`PR 类别未勾选拒绝`, () => {
  const body = makeBody({ author: { login: `someone` } }).body
    .replace(/^- \[x\] 插件功能/m, `- [ ] 插件功能`)
  const f = checkTemplate({ body, author: { login: `someone` } }, `owner`)
  assert.ok(f.some((x) => x.message.includes(`PR 类别`)))
})

test(`AI 披露未勾选拒绝`, () => {
  let body = makeBody().body
  body = body.replace(/^- \[x\] 部分 AI 辅助.*$/m, ``)
  body = body.replace(/^使用的 AI 模型：.*$/m, ``)
  const pr = { body, author: { login: `someone` } }
  const f = checkTemplate(pr, `owner`)
  assert.ok(f.some((x) => x.message.includes(`AI 编码披露`)))
})

test(`声明 AI 但模型为空拒绝`, () => {
  const body = makeBody().body.replace(/^使用的 AI 模型：.*$/m, `使用的 AI 模型：`)
  const pr = { body, author: { login: `someone` } }
  const f = checkTemplate(pr, `owner`)
  assert.ok(f.some((x) => x.message.includes(`AI 模型`)))
})

test(`外部贡献者 PR 无测试截图拒绝；仓库所有者豁免`, () => {
  const noEvidence = makeBody({ author: { login: `someone` } }).body
    .replace(/^!\[screenshot\].*$/m, ``)
  const f1 = checkTemplate({ body: noEvidence, author: { login: `someone` } }, `owner`)
  assert.ok(f1.some((x) => x.message.includes(`证据`)))
  const f2 = checkTemplate({ body: noEvidence, author: { login: `owner` } }, `owner`)
  assert.ok(!f2.some((x) => x.message.includes(`证据`)))
})

test(`外部贡献者 PR 未勾选自测证据 / 上游同步项拒绝；所有者豁免`, () => {
  let body = makeBody({ author: { login: `someone` } }).body
  body = body.replace(/^- \[x\] 我提供了自己本地测试的证据.*$/m, ``)
  const f1 = checkTemplate({ body, author: { login: `someone` } }, `owner`)
  assert.ok(f1.some((x) => x.message.includes(`自测证据`)))
  body = body.replace(/^- \[x\] 我已同步上游最新.*$/m, ``)
  const f2 = checkTemplate({ body, author: { login: `someone` } }, `owner`)
  assert.ok(f2.some((x) => x.message.includes(`上游同步`)))
  const f3 = checkTemplate({ body, author: { login: `owner` } }, `owner`)
  assert.ok(!f3.some((x) => x.message.includes(`上游同步`)))
})

test(`视觉修复 PR：未勾选完成截图 / 多模态声明拒绝`, () => {
  let body = makeBody({ author: { login: `someone` }, visual: true }).body
  body = body.replace(/^- \[x\] 我提供了修复完成后的截图.*$/m, ``)
  const f1 = checkTemplate({ body, author: { login: `someone` } }, `owner`)
  assert.ok(f1.some((x) => x.message.includes(`完成截图`)))
  body = body.replace(/^- \[x\] 修复使用的 AI 模型支持图像输入.*$/m, ``)
  const f2 = checkTemplate({ body, author: { login: `someone` } }, `owner`)
  assert.ok(f2.some((x) => x.message.includes(`多模态`)))
})

test(`视觉修复 PR：纯文本模型拒绝，多模态模型通过，所有者豁免`, () => {
  const makeVisual = (model) => makeBody({ author: { login: `someone` }, visual: true }).body
    .replace(/^使用的 AI 模型：.*$/m, `使用的 AI 模型：` + model)
  const f1 = checkTemplate({ body: makeVisual(`deepseek-chat`), author: { login: `someone` } }, `owner`)
  assert.ok(f1.some((x) => x.message.includes(`多模态`)))
  const f2 = checkTemplate({ body: makeVisual(`DeepSeek-VL2`), author: { login: `someone` } }, `owner`)
  assert.ok(!f2.some((x) => x.message.includes(`多模态`)))
  const f3 = checkTemplate({ body: makeVisual(`deepseek-chat`), author: { login: `owner` } }, `owner`)
  assert.ok(!f3.some((x) => x.message.includes(`多模态`)))
})

test(`文本类改动可不附截图`, () => {
  let body = makeBody({ author: { login: `someone` } }).body
  body = body
    .replace(/^- \[x\] 面向用户的功能或行为变更.*$/m, `- [x] 维护 / 重构`)
    .replace(/^!\[screenshot\].*$/m, ``)
  const f = checkTemplate({ body, author: { login: `someone` } }, `owner`)
  assert.ok(!f.some((x) => x.message.includes(`证据`)))
})

test(`本地验证为空拒绝`, () => {
  const body = makeBody().body
    .replace(/^执行的命令：.*$/m, `执行的命令：`)
    .replace(/^结果摘要：.*$/m, `结果摘要：`)
  const pr = { body, author: { login: `someone` } }
  const f = checkTemplate(pr, `owner`)
  assert.ok(f.some((x) => x.message.includes(`本地验证`)))
})

test(`本地验证值支持代码围栏与列表格式（不误判字段边界）`, () => {
  const body = makeBody().body
    .replace(`执行的命令：pnpm build`, `执行的命令：\n\n\u0060\u0060\u0060bash\npnpm install\npnpm --filter @linxin666/dsh-remote-bridge test\n\u0060\u0060\u0060\n`)
    .replace(`结果摘要：通过`, `结果摘要：\n\n- typecheck：通过。\n- test：157/158 通过。`)
  const pr = { body, author: { login: `someone` } }
  const f = checkTemplate(pr, `owner`)
  assert.ok(!f.some((x) => x.message.includes(`本地验证`)))
})

test(`本地验证值不以冒号正文行误判字段边界`, () => {
  const body = makeBody().body
    .replace(`执行的命令：pnpm build`, `执行的命令：\n\n\u0060\u0060\u0060bash\npnpm typecheck\npnpm test:scripts\n\u0060\u0060\u0060\n`)
    .replace(`结果摘要：通过`, `结果摘要：\n\n全部通过：typecheck 全绿；test:scripts 87/87。`)
  const pr = { body, author: { login: `someone` } }
  const f = checkTemplate(pr, `owner`)
  assert.ok(!f.some((x) => x.message.includes(`本地验证`)))
})


test(`提交信息检查`, () => {
  const f = checkCommits([
    { messageHeadline: `feat(ssh): add tunnel support` },
    { messageHeadline: `random commit message` },
  ])
  assert.equal(f.length, 1)
  assert.equal(f[0].severity, `warn`)
  const bad = checkCommits([{ messageHeadline: `feat: ok \u{1F600}` }])
  assert.ok(bad.some((x) => x.severity === `reject` && x.rule === `emoji`))
})


test(`verdict 优先级`, () => {
  assert.equal(finalVerdict([], { failures: [] }), `PASS`)
  assert.equal(finalVerdict([{ severity: `warn` }], { failures: [] }), `WARN`)
  assert.equal(finalVerdict([{ severity: `reject` }], { failures: [] }), `REJECT`)
  assert.equal(finalVerdict([], { failures: [`build`] }), `FAIL`)
  assert.equal(finalVerdict([{ severity: `reject` }], { failures: [`build`] }), `REJECT`)
  assert.equal(finalVerdict([], null), `PASS`)
})


test(`参数解析`, () => {
  const o = parseArgs([`94`, `117`, `--open`, `--skip-build`, `--json`, `--concurrency`, `4`])
  assert.deepEqual(o.prs, [94, 117])
  assert.equal(o.open, true)
  assert.equal(o.skipBuild, true)
  assert.equal(o.json, true)
  assert.equal(o.concurrency, 4)
  assert.equal(o.maxAdded, DEFAULT_MAX_ADDED)
  const c = parseArgs([`--cleanup`, `--workdir`, `/tmp/x`])
  assert.equal(c.cleanup, true)
  assert.equal(c.worktreeRoot, `/tmp/x`)
  const h = parseArgs([`--help`])
  assert.equal(h.help, true)
  assert.throws(() => parseArgs([`--bogus`]))
})

test('fmtBytes', () => {
  assert.equal(fmtBytes(0), '0 B')
  assert.equal(fmtBytes(1024), '1.0 KB')
  assert.match(fmtBytes(1024 * 1024), /MB/)
})

test('emoji 扫描跳过规则与 emoji-audit.mjs isSkippedPath 一致', () => {
  const warning = String.fromCodePoint(0x26a0)
  const pictograph = String.fromCodePoint(0x1f600)
  const lines = [
    { path: 'fixtures/demo.mp4', line: 1, text: '+binary ' + pictograph },
    { path: 'fixtures/plugin.wasm', line: 1, text: '+wasm ' + warning },
    { path: 'fixtures/sound.mp3', line: 1, text: '+mp3 ' + pictograph },
  ]
  assert.equal(checkEmoji('', lines).length, 0)
  assert.equal(isSkippedPath('fixtures/demo.mp4'), true)
  assert.equal(isSkippedPath('fixtures/plugin.wasm'), true)
  assert.equal(isSkippedPath('fixtures/sound.mp3'), true)

  const svgLine = [{ path: 'assets/icon.svg', line: 2, text: '<text>' + pictograph + '</text>' }]
  assert.equal(isSkippedPath('assets/icon.svg'), false)
  assert.equal(scanText(svgLine[0].text).length, 1)
  const svgFindings = checkEmoji('', svgLine)
  assert.equal(svgFindings.length, 1)
  assert.equal(svgFindings[0].severity, 'reject')

  const svgDiff = 'diff --git a/assets/icon.svg b/assets/icon.svg\n@@ -1 +1 @@\n+<text>' + warning + '</text>'
  assert.equal(checkEmoji(svgDiff).length, 1)

  const forbidden = checkForbiddenFiles([{ path: 'bin/tool.exe', binary: true }, { path: 'node_modules/x/index.js', binary: false }])
  assert.equal(forbidden.length, 2)
  assert.ok(forbidden.every((f) => f.severity === 'reject'))
})

test('BUILD_STEPS mirrors the local Node CI gate set without dead or unbounded steps', () => {
  const labels = BUILD_STEPS.map((step) => step[0])
  assert.equal(labels.includes('libs:check'), false)
  assert.equal(BUILD_STEPS.some(([, , args]) => args.includes('libs:check') || args.includes('sync-shared:check')), false)
  assert.equal(labels.includes('lint'), true)

  const buildIdx = labels.indexOf('build')
  assert.ok(buildIdx > 0)
  assert.ok(buildIdx < labels.indexOf('runtime-deps:check'))
  assert.ok(labels.indexOf('typecheck') < buildIdx)
  for (const gate of ['emoji:check', 'test:standards', 'i18n:check', 'lint']) {
    assert.ok(labels.indexOf(gate) > 0 && labels.indexOf(gate) < buildIdx, gate + ' must run before build')
  }

  assert.equal(BUILD_STEPS.some(([, cmd, args]) => cmd === 'pnpm' && args[0] === 'test'), false)
  const shards = BUILD_STEPS.filter(([, , args]) => args[0] === 'scripts/test-shard.mjs')
  assert.deepEqual(shards.map(([, , args]) => args[1]), ['1', '2', '3', '4'])
  for (const [name, cmd, args, timeoutMs] of BUILD_STEPS) {
    assert.ok(timeoutMs > 0 && Number.isFinite(timeoutMs), name + ' has a bounded timeout')
    if (args[0] === 'scripts/test-shard.mjs') {
      assert.ok(cmd === process.execPath || cmd === 'node')
      assert.deepEqual(args.slice(2), ['4', '--concurrency', '2', '--timeout', '300'])
    }
  }

  const inventoryStep = BUILD_STEPS.find(([, , args]) => args[0] === 'scripts/coverage-gate.mjs')
  assert.ok(inventoryStep)
  assert.deepEqual(inventoryStep[2], ['scripts/coverage-gate.mjs', '--check-inventory'])
})

function loadCiTemplateHelpers() {
  const lines = readFileSync(new URL('../.github/workflows/pr-contribution-rules.yml', import.meta.url), 'utf8').split('\n')
  const sliceBlock = (startPrefix) => {
    const start = lines.findIndex((line) => line.trim().startsWith(startPrefix))
    const end = lines.findIndex((line, index) => index > start && (line.trim() === '};' || line.trim() === '}'))
    assert.ok(start >= 0 && end > start, 'CI block found: ' + startPrefix)
    return lines.slice(start, end + 1).map((line) => line.trim())
  }
  const escapeLine = lines.find((line) => line.trim().startsWith('const escapeRegExp ='))
  assert.ok(escapeLine)
  const code = [
    escapeLine.trim(),
    ...sliceBlock('const readSection ='),
    ...sliceBlock('const hasCheckedLine ='),
    'this.readSection = readSection; this.hasCheckedLine = hasCheckedLine;',
  ].join('\n')
  const sandbox = { body: '' }
  vm.runInNewContext('(function() { ' + code + ' }).call(this)', sandbox)
  return {
    ciReadSection: (body, label) => {
      sandbox.body = body
      return sandbox.readSection(label)
    },
    ciHasCheckedLine: sandbox.hasCheckedLine,
  }
}

test('CI-checked checkbox lines accept and reject identically in pr-review and pr-contribution-rules.yml', () => {
  const { ciReadSection, ciHasCheckedLine } = loadCiTemplateHelpers()
  const cases = [
    {
      section: '最新代码确认（Latest Codebase Confirmation）',
      label: '我已基于最新 \u0060dev\u0060 分支开发，或在提交前已 rebase / 合并最新 \u0060dev\u0060。',
      visual: false,
      needle: '最新代码确认',
    },
    {
      section: '测试证据与上游同步（Test Evidence & Upstream Sync）',
      label: '我提供了自己本地测试的证据（执行的命令 / 测试结果 / 运行截图）。',
      visual: false,
      needle: '自测证据',
    },
    {
      section: '测试证据与上游同步（Test Evidence & Upstream Sync）',
      label: '我已同步上游最新 \u0060dev\u0060 分支（\u0060git fetch origin && git rebase origin/dev\u0060），并附上同步后重新测试通过的证据（视觉 / 用户可见变更附截图）。',
      visual: false,
      needle: '上游同步',
    },
    {
      section: '视觉修复要求（Visual Fix Requirements）',
      label: '我提供了修复完成后的截图（完成态或修复前后对比）。',
      visual: true,
      needle: '完成截图',
    },
    {
      section: '视觉修复要求（Visual Fix Requirements）',
      label: '修复使用的 AI 模型支持图像输入（多模态模型）；未使用 AI 编码时此项视为满足。',
      visual: true,
      needle: '「视觉修复要求」节勾选并填写模型名',
    },
  ]

  for (const item of cases) {
    const baseBody = makeBody({ author: { login: 'someone' }, visual: item.visual }).body
    const canonicalLine = '- [x] ' + item.label
    assert.ok(baseBody.includes(canonicalLine), 'template fixture contains ' + item.label)
    const prefixLabel = item.label.slice(0, 6)
    const variants = [
      canonicalLine,
      '- [X] ' + item.label,
      '- [ ] ' + item.label,
      canonicalLine + ' 追加未说明文字',
      '- [x] ' + prefixLabel,
      '  ' + canonicalLine,
      canonicalLine + '   ',
    ]
    for (const variant of variants) {
      const body = baseBody.replace(canonicalLine, variant)
      const ciAccepts = ciHasCheckedLine(ciReadSection(body, item.section), item.label)
      const localFindings = checkTemplate({ body, author: { login: 'someone' } }, 'owner')
      const localRejects = localFindings.some((f) => f.severity === 'reject' && f.message.includes(item.needle))
      assert.equal(ciAccepts, !localRejects, item.label + ' variant mismatch: ' + JSON.stringify(variant))
    }
  }

  const baseUserBody = makeBody({ author: { login: 'someone' } }).body.replace(/^!\[screenshot\].*$/m, '')
  const userLabel = '面向用户的功能或行为变更'
  for (const variant of ['- [x] ' + userLabel, '- [ ] ' + userLabel, '- [x] ' + userLabel + '（带附加说明）']) {
    const body = baseUserBody.replace('- [x] ' + userLabel, variant)
    const ciRequiresEvidence = ciHasCheckedLine(ciReadSection(body, 'PR 类型（PR Type）'), userLabel)
    const localFindings = checkTemplate({ body, author: { login: 'someone' } }, 'owner')
    const localRequiresEvidence = localFindings.some((f) => f.severity === 'reject' && f.message.includes('必须附带截图或视频证据'))
    assert.equal(ciRequiresEvidence, localRequiresEvidence, 'userFacing variant mismatch: ' + variant)
  }
})
