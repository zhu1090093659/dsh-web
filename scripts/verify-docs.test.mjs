/**
 * Unit tests for the pure helpers in verify-docs.mjs.
 *
 * Importing verify-docs.mjs must not run the gate (guarded by import.meta.main),
 * so these tests only exercise the exported helpers against inline fixtures.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { signature, sigEqual, slugify, isExternal, checkSkillMetadata } from './verify-docs.mjs'

test('signature collects heading levels in order', () => {
  const sig = signature('# H1\n\n## H2\n\n### H3')
  assert.deepEqual(sig.headings, [1, 2, 3])
})

test('signature ignores headings inside fenced code', () => {
  const sig = signature('# H1\n```sh\n# not a heading\n```\n## H2')
  assert.deepEqual(sig.headings, [1, 2])
})

test('signature records fence language markers, not bodies', () => {
  const sig = signature('# H1\n```sh\necho hi\n```')
  assert.deepEqual(sig.fences, ['open:sh', 'close:sh'])
})

test('sigEqual accepts translated code-block comments', () => {
  const en = signature('# H1\n```sh\n# run the build\npnpm build\n```')
  const zh = signature('# H1\n```sh\n# 运行构建\npnpm build\n```')
  assert.equal(sigEqual(en, zh), true)
})

test('signature records table widths and list kinds', () => {
  const sig = signature('| a | b |\n| --- | --- |\n- item\n- item2\n1. ordered')
  assert.deepEqual(sig.tables, [2, 2])
  assert.deepEqual(sig.lists, ['u', 'u', 'o'])
})

test('sigEqual mirrors identical structure with translated headings', () => {
  const en = signature('# Title\n\n## Install\n- item')
  const zh = signature('# 标题\n\n## 安装\n- item')
  assert.equal(sigEqual(en, zh), true)
})

test('sigEqual rejects differing list kinds', () => {
  const en = signature('- item')
  const zh = signature('1. item')
  assert.equal(sigEqual(en, zh), false)
})

test('slugify produces github-style anchors', () => {
  assert.equal(slugify('Known limitations'), 'known-limitations')
  assert.equal(slugify('安装说明'), '安装说明')
  assert.equal(slugify('安全模型 (v2)!'), '安全模型-v2')
})

test('isExternal excludes urls, protocol-relative and root-absolute', () => {
  assert.equal(isExternal('https://example.com'), true)
  assert.equal(isExternal('//example.com'), true)
  assert.equal(isExternal('/docs/plugins.md'), true)
  assert.equal(isExternal('docs/plugins.md'), false)
  assert.equal(isExternal('README.md#install'), false)
  assert.equal(isExternal('mailto:hi@example.com'), true)
})

const VALID_SKILL = [
  '---',
  'name: demo-skill',
  'description: Demo skill for unit tests',
  'user-invocable: true',
  'disable-model-invocation: false',
  '---',
  '',
  '# Demo Skill',
  '',
  'Body.',
].join('\n')

test('checkSkillMetadata accepts official frontmatter fields and directory-matching name', () => {
  assert.deepEqual(checkSkillMetadata(VALID_SKILL, 'demo-skill'), [])
  const withMetadata = VALID_SKILL.replace('user-invocable: true', 'metadata:\n  owner: repo\nuser-invocable: yes')
  assert.deepEqual(checkSkillMetadata(withMetadata, 'demo-skill'), [])
})

test('checkSkillMetadata rejects name mismatch, missing description and non-boolean flags', () => {
  assert.ok(checkSkillMetadata(VALID_SKILL, 'other-dir').some((e) => e.includes('does not match directory')))
  assert.ok(checkSkillMetadata(VALID_SKILL.replace('description: Demo skill for unit tests\n', ''), 'demo-skill').some((e) => e.includes('description is required')))
  assert.ok(checkSkillMetadata(VALID_SKILL.replace('user-invocable: true', 'user-invocable: maybe'), 'demo-skill').some((e) => e.includes('must be a boolean')))
})

test('checkSkillMetadata rejects missing fences, unknown keys and fenced-only H1', () => {
  assert.ok(checkSkillMetadata('# No frontmatter', 'demo-skill')[0].includes('opening YAML'))
  assert.ok(checkSkillMetadata(VALID_SKILL.replace('user-invocable: true', 'userInvocable: true'), 'demo-skill').some((e) => e.includes('unsupported frontmatter key')))
  const fencedOnly = VALID_SKILL.replace('# Demo Skill', '```\n# Not a real heading\n```')
  assert.ok(checkSkillMetadata(fencedOnly, 'demo-skill').some((e) => e.includes('H1 heading outside code fences')))
})
