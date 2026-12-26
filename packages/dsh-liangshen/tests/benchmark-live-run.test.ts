/**
 * Variant rewrites must not match YAML comments or block-scalar prose, and
 * unreadable session shapes must stay visibly empty.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import { readCompositionRows } from '../src/composition.ts'

import {
  CANDIDATE_PERSONA,
  LIVE_VARIANTS,
  OFFICIAL_PRESET_ID,
  absolutizeModuleNames,
  assertPriceEntry,
  buildPatch,
  evaluateCheck,
  FIXED_ROUTE,
  hashTree,
  inlineComposition,
  loadTaskFile,
  materializePreset,
  harnessInstallAvailable,
  officialMinimalPresetPatch,
  priceRun,
  resolvePriceTable,
  routePriceKey,
  routePrices,
  runLiveSuite,
  replacePersonaPrefix,
  suitePlan,
  summarizeSession,
  versionLine,
  summarizeUsage,
  taskRevision,
} from '../tools/benchmark-live-run.mjs'

const scratch: string[] = []

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liangshen-bench-test-'))
  scratch.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function composition(variantId: string): string {
  const target = materializePreset(scratchDir(), variantId, LIVE_VARIANTS[variantId as keyof typeof LIVE_VARIANTS])
  return readFileSync(join(target, 'agent.cordis.yml'), 'utf8')
}

function variantPatch(variantId: string): { text: string, presetDir: string } {
  const presetDir = materializePreset(scratchDir(), variantId, LIVE_VARIANTS[variantId as keyof typeof LIVE_VARIANTS])
  const text = buildPatch({
    variantId,
    variant: LIVE_VARIANTS[variantId as keyof typeof LIVE_VARIANTS],
    presetDir,
    runDir: scratchDir(),
    turns: ['say DONE'],
  })
  return { text, presetDir }
}

describe('benchmark variant materialization', () => {
  it('keeps the shipped persona and presentation for the baseline group', () => {
    const text = composition('B')
    expect(text).toMatch(/^\s*presentation: 'ptc'$/m)
    expect(text).toContain('You are a helpful software engineer assistant.')
    expect(text).toContain('Batch independent read-only work')
  })

  it('applies the candidate persona without touching the presentation config', () => {
    const text = composition('P')
    expect(text).toMatch(/^\s*presentation: 'ptc'$/m)
    for (const line of CANDIDATE_PERSONA.split('\n')) {
      if (line === '') continue
      expect(text).toContain(line)
    }
    expect(text).not.toContain('Batch independent read-only work')
  })

  it('switches group N to the native presentation', () => {
    const text = composition('N')
    expect(text).toMatch(/^\s*presentation: 'native'$/m)
  })

  it.runIf(harnessInstallAvailable())('operator evaluates the official Minimal preset for the reference group', () => {
    const patch = officialMinimalPresetPatch()
    expect(patch).toContain(join('presets', 'minimal.patch.yml'))
    const text = readFileSync(patch, 'utf8')
    expect(text).toContain("name: '@deepseek-ai/dsh-agent-preset'")
    expect(text).toContain(`id: ${OFFICIAL_PRESET_ID}`)
    const dir = materializePreset(scratchDir(), 'M', LIVE_VARIANTS.M)
    expect(readFileSync(join(dir, 'minimal.patch.yml'), 'utf8')).toBe(text)
  })

  it('operator gets the variant preset declared and its id selected', () => {
    // Given the evaluated bundle, When the operator builds the variant patch,
    // Given the evaluated bundle, When the operator builds the variant patch,
    // Then it mounts a registry, declares the preset's rows, and points the
    const { text, presetDir } = variantPatch('B')
    expect(text).toContain("name: '@deepseek-ai/dsh-agent-preset-registry'")
    expect(text).toContain('default: "B"')
    expect(text).toContain('modeSelectionEnabled: false')
    expect(text).toContain("name: '@deepseek-ai/dsh-agent-preset'")
    expect(text).toContain('id: "B"')
    expect(text).not.toContain('./minimal-prompt.mjs')
    expect(text).toContain(pathToFileURL(join(presetDir, 'minimal-prompt.mjs')).href)
    expect(text).toContain('preset: "B"')
  })

  it.runIf(harnessInstallAvailable())('operator keeps the reference variant an overlay over the official row', () => {
    const { text } = variantPatch('M')
    expect(text).toContain("name: '@deepseek-ai/dsh-agent-preset-registry'")
    expect(text).toContain(`default: "${OFFICIAL_PRESET_ID}"`)
    expect(text).not.toContain("name: '@deepseek-ai/dsh-agent-preset'")
    expect(text).toContain(`preset: "${OFFICIAL_PRESET_ID}"`)
  })

  it('operator gets every derived composition read by the declaration reader', () => {
    // Given the persona and presentation variants, When the operator reads
    // Given the persona and presentation variants, When the operator reads
    // their compositions, Then each one parses into registry rows.
    for (const variantId of ['P', 'N']) {
      const target = materializePreset(scratchDir(), variantId, LIVE_VARIANTS[variantId as keyof typeof LIVE_VARIANTS])
      const text = readFileSync(join(target, 'agent.cordis.yml'), 'utf8')
      expect(() => readCompositionRows(text, target), variantId).not.toThrow()
    }
  })

  it('operator gets relative module names resolved without prose being rewritten', () => {
    // Given a composition with relative row names and block-scalar prose that
    // looks like one, When the operator absolutizes the names, Then only the
    // looks like one, When the operator absolutizes the names, Then only the
    const text = [
      '- id: persona',
      '  name: ./persona.mjs',
      '  config:',
      '    prefix: |-',
      '      name: ./not-a-module.mjs',
      '    keep: true',
      '- id: bare',
      "  name: '@scope/pkg'",
      '',
    ].join('\n')
    const rewritten = absolutizeModuleNames(text, 'C:/preset dir')
    expect(rewritten).toContain(`name: ${pathToFileURL(join('C:/preset dir', 'persona.mjs')).href}`)
    expect(rewritten).toContain("name: '@scope/pkg'")
    expect(rewritten).toContain('      name: ./not-a-module.mjs')
  })

  it('operator gets an inlined composition indented under the patch key', () => {
    // Given a composition to embed under a `plugins:` key, When the operator
    // Given a composition to embed under a `plugins:` key, When the operator
    // inlines it, Then every content line carries the block's indentation.
    const inlined = inlineComposition('- id: a\n  name: ./a.mjs\n\n- id: b\n  name: ./b.mjs\n', scratchDir(), 10)
    for (const line of inlined.split('\n')) {
      if (line === '') continue
      expect(line.startsWith(' '.repeat(10))).toBe(true)
    }
    expect(inlined).toContain('          - id: a')
  })

  it('copies the whole preset so its plugins travel with it', () => {
    const target = materializePreset(scratchDir(), 'B', LIVE_VARIANTS.B)
    expect(readFileSync(join(target, 'minimal-prompt.mjs'), 'utf8')).toContain('liangshen-minimal-prompt')
    expect(readFileSync(join(target, 'tool-catalog.mjs'), 'utf8')).toContain('liangshen-tool-catalog')
  })

  it('replacePersonaPrefix edits only the block scalar and stops at the next row', () => {
    const text = [
      '  config:',
      '    prefix: |-',
      '      Shipped wording.',
      '',
      '      Second line.',
      '',
      '# A following comment',
      '- id: next',
      '',
    ].join('\n')
    const replaced = replacePersonaPrefix(text, 'Candidate line one.\nCandidate line two.')
    expect(replaced).toContain('    prefix: |-\n      Candidate line one.\n      Candidate line two.\n\n# A following comment')
    expect(replaced).toContain('- id: next')
    expect(replaced).not.toContain('Shipped wording.')
  })

  it('hashes a preset tree by name and content', () => {
    const dir = scratchDir()
    writeFileSync(join(dir, 'a.txt'), 'one', 'utf8')
    writeFileSync(join(dir, 'b.txt'), 'two', 'utf8')
    const before = hashTree(dir)
    writeFileSync(join(dir, 'b.txt'), 'three', 'utf8')
    expect(hashTree(dir)).not.toBe(before)
  })
})

describe('benchmark task corpus and acceptance checks', () => {
  it('loads the shipped seed corpus with unique ids and a check for every task', () => {
    const corpus = loadTaskFile(join(process.cwd(), 'tools', 'tasks', 'liangshen-v41-flash.json'))
    expect(corpus.tasks.length).toBeGreaterThanOrEqual(10)
    const ids = corpus.tasks.map((task: { id: string }) => task.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const task of corpus.tasks) {
      expect(task.turns.length).toBeGreaterThan(0)
      expect(typeof task.check).toBe('string')
    }
    const revision = taskRevision(corpus)!
    expect(revision.tasks).toBe(corpus.tasks.length)
    expect(revision.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('fails every seed task on its initial workspace, so no task passes without work', async () => {
    const corpus = loadTaskFile(join(process.cwd(), 'tools', 'tasks', 'liangshen-v41-flash.json'))
    for (const task of corpus.tasks as { id: string; files?: Record<string, string>, check: string }[]) {
      const dir = scratchDir()
      for (const [name, content] of Object.entries(task.files ?? {})) {
        const target = join(dir, name)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, content, 'utf8')
      }
      const result = await evaluateCheck(dir, task.check, 10_000)
      expect(result.passed, `${task.id} passed on its seeded workspace`).toBe(false)
    }
  }, 200_000)

  it('refuses a budget gate it cannot price instead of never triggering it', async () => {
    const corpus = { id: 'stub', version: 1, tasks: [{ id: 't', turns: ['do it'], files: {}, check: 'true' }] }
    await expect(runLiveSuite({
      tasks: corpus,
      groups: ['B'],
      maxSessions: 1,
      budgetCny: 5,
      outDir: scratchDir(),
    })).rejects.toThrow(/--budget-cny needs a price entry/)
  })

  it('rejects a budget whose price table has no usable rates', async () => {
    const corpus = { id: 'stub', version: 1, tasks: [{ id: 't', turns: ['do it'], files: {}, check: 'true' }] }
    await expect(runLiveSuite({
      tasks: corpus,
      groups: ['B'],
      maxSessions: 1,
      budgetCny: 5,
      prices: { 'deepseek-flash': {} },
      outDir: scratchDir(),
    })).rejects.toThrow(/needs a finite non-negative input rate/)
  })

  it('operator prices the shipped book in CNY and reads a route-keyed table', () => {
    // Given the shipped price book, When a run's usage is priced, Then the cost
    // Given the shipped price book, When a run's usage is priced, Then the cost
    // Given the shipped price book, When a run's usage is priced, Then the cost
    const book = JSON.parse(readFileSync(
      new URL('../tools/prices/deepseek-flash.json', import.meta.url),
      'utf8',
    ))
    expect(book.currency).toBe('CNY')
    const table = resolvePriceTable(book)
    expect(routePrices(table, FIXED_ROUTE)).toEqual({ input: 1, output: 4, cacheRead: 0.02, cacheWrite: 1 })
    const cost = priceRun({ uncachedInputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 }, table, FIXED_ROUTE)
    expect(cost).toBeCloseTo(1, 6)
    expect(routePriceKey(FIXED_ROUTE)).toBe('deepseek-official/deepseek-flash')
  })

  it('interleaves every group inside each task so a limit cannot starve later groups', () => {
    const plan = suitePlan(['B', 'P', 'N', 'M'], [{ id: 't1' }, { id: 't2' }], 2)
    expect(plan).toHaveLength(16)
    expect(plan.slice(0, 4).map((entry: { group: string }) => entry.group)).toEqual(['B', 'P', 'N', 'M'])
    expect(plan.slice(0, 4).every((entry: { task: { id: string } }) => entry.task.id === 't1')).toBe(true)
    expect(plan[4]).toMatchObject({ group: 'B', repetition: 2 })
  })

  it('grades a task by running its Node check in the workspace', async () => {
    const dir = scratchDir()
    writeFileSync(join(dir, 'value.mjs'), 'export const value = 7\n', 'utf8')
    const passed = await evaluateCheck(dir, "const m = await import('./value.mjs'); if (m.value !== 7) throw new Error('wrong')", 10_000)
    expect(passed.passed).toBe(true)
    const failed = await evaluateCheck(dir, "const m = await import('./value.mjs'); if (m.value !== 8) throw new Error('wrong')", 10_000)
    expect(failed.passed).toBe(false)
    expect(failed.exitCode).not.toBe(0)
  }, 30_000)
})

describe('benchmark usage accounting', () => {
  it('sums stream usage without double-counting the same attempt message usage', () => {
    const usage = summarizeUsage([
      {
        type: 'assistant/message',
        data: {
          stream: [{ type: 'usage', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 20, cacheReadTokens: 6 } }],
          message: { usage: { inputTokens: 999, outputTokens: 999 } },
        },
      },
      {
        type: 'assistant/message',
        data: { message: { usage: { inputTokens: 5, outputTokens: 2 } } },
      },
      { type: 'tool/call', data: {} },
    ])
    expect(usage.attempts).toBe(2)
    expect(usage.uncachedInputTokens).toBe(15)
    expect(usage.outputTokens).toBe(6)
    expect(usage.cacheReadTokens).toBe(6)
    expect(usage.totalTokens).toBe(27)
  })

  it('prices usage per million tokens and stays unpriced without a table', () => {
    const usage = { uncachedInputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0 }
    expect(priceRun(usage, null, { provider: 'deepseek-official', model: 'deepseek-flash' })).toBeNull()
    const cost = priceRun(usage, { 'deepseek-official/deepseek-flash': { input: 1, output: 2 } }, { provider: 'deepseek-official', model: 'deepseek-flash' })
    expect(cost).toBeCloseTo(2, 6)
  })

  it('resolves a route price by provider/model or bare model and refuses unusable rates', () => {
    const route = { provider: 'deepseek-official', model: 'deepseek-flash' }
    expect(routePrices({ 'deepseek-flash': { input: 1, output: 2 } }, route)).toEqual({ input: 1, output: 2 })
    expect(routePrices({ 'other/model': { input: 1, output: 2 } }, route)).toBeUndefined()
    expect(() => assertPriceEntry({}, 'deepseek-official/deepseek-flash')).toThrow(/needs a finite non-negative input rate/)
    expect(() => assertPriceEntry({ input: 1, output: -1 }, 'deepseek-official/deepseek-flash')).toThrow(/output rate/)
    expect(() => priceRun({ uncachedInputTokens: 10, outputTokens: 10 }, { 'deepseek-flash': {} }, route))
      .toThrow(/needs a finite non-negative input rate/)
  })
})

describe('benchmark live harness session evidence', () => {
  function log(events: unknown[]): string {
    const path = join(scratchDir(), 'session.v3.jsonl')
    writeFileSync(path, events.map((event) => JSON.stringify(event)).join('\n'), 'utf8')
    return path
  }

  it('reads the wire surface and the real model route from request/header', () => {
    const path = log([
      { type: 'request/header', seq: 12, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }, tools: [{ name: 'bash' }] } } },
      { type: 'request/header', seq: 32, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }, tools: [{ name: 'run_code' }] } } },
    ])
    const evidence = summarizeSession(path)
    expect(evidence.requests.map((request: { tools: string[] }) => request.tools)).toEqual([['bash'], ['run_code']])
    expect(evidence.requests[0]?.provider).toBe('deepseek-official')
    expect(evidence.requests[0]?.reasoningEffort).toBe('max')
  })

  it('reports an unreadable shape as empty instead of looking verified', () => {
    const path = log([{ type: 'request/header', seq: 1, data: {} }])
    const evidence = summarizeSession(path)
    expect(evidence.requests[0]?.tools).toEqual([])
    expect(evidence.requests[0]?.provider).toBeUndefined()
  })

  it('flags which prompt facts each assembled system message carries', () => {
    const path = log([
      { type: 'system/message', seq: 7, data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'You are a helpful software engineer assistant.\n\nYour working directory is /work.\n\nInstructions from: AGENTS.md' }] } } },
      { type: 'system/message', seq: 29, data: { turn: 2, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'You are a helpful software engineer assistant.\ndeclare const tools: ToolArgsMap\nrun_code is the only tool' }] } } },
    ])
    const evidence = summarizeSession(path)
    expect(evidence.prompts[0]).toMatchObject({ turn: 1, carriesPersona: true, carriesWorkspaceLine: true, carriesWorkspaceInstructions: true, carriesSdkSection: false })
    expect(evidence.prompts[1]).toMatchObject({ turn: 2, carriesSdkSection: true, carriesPtcRule: true })
  })

  it('counts tool calls, tool errors, ptc dispatches, and human interventions', () => {
    const path = log([
      { type: 'tool/call', seq: 20, data: { name: 'bash' } },
      { type: 'tool/call', seq: 21, data: { name: 'ask_user_question' } },
      { type: 'tool/result', seq: 22, data: { error: { name: 'ToolCallError', code: 'E_BAD' } } },
      { type: 'tool/ptc-dispatch-start', seq: 33, data: {} },
      { type: 'tool/ptc-dispatch', seq: 34, data: {} },
      { type: 'approval/asked', seq: 35, data: {} },
    ])
    const evidence = summarizeSession(path)
    expect(evidence.toolCalls).toBe(2)
    expect(evidence.toolCallsByName).toEqual({ bash: 1, ask_user_question: 1 })
    expect(evidence.toolErrors).toBe(1)
    expect(evidence.humanInterventions).toBe(1)
    expect(evidence.approvalsAsked).toBe(1)
    expect(evidence.ptcDispatches).toBe(1)
  })

  it('operator separates transport failures from the errors the model caused', () => {
    // Given a session whose workspace could not reach a host, When the run is
    // Given a session whose workspace could not reach a host, When the run is
    // summarized, Then the network failure is not counted as a model mistake,
    const path = log([
      { type: 'tool/result', seq: 20, data: { error: { name: 'WebError', code: 'WEB_BLOCKED_URL' } } },
      { type: 'tool/result', seq: 21, data: { error: { name: 'ToolCallError', code: 'E_BAD' } } },
      { type: 'tool/result', seq: 22, data: { message: { role: 'tool', content: [] } } },
    ])
    const evidence = summarizeSession(path)
    expect(evidence.toolErrors).toBe(2)
    expect(evidence.transportFailures).toBe(1)
    expect(evidence.modelToolErrors).toBe(1)
    expect(evidence.toolFailureCodes).toEqual({ WEB_BLOCKED_URL: 1, E_BAD: 1 })
  })

  it('operator counts research calls and the inspections before the first write', () => {
    // Given a run that inspected twice, searched once, then wrote, When the run
    // Given a run that inspected twice, searched once, then wrote, When the run
    // Given a run that inspected twice, searched once, then wrote, When the run
    const path = log([
      { type: 'tool/call', seq: 20, data: { name: 'read' } },
      { type: 'tool/call', seq: 21, data: { name: 'glob' } },
      { type: 'tool/call', seq: 22, data: { name: 'web_search' } },
      { type: 'tool/call', seq: 23, data: { name: 'edit' } },
      { type: 'tool/call', seq: 24, data: { name: 'read' } },
    ])
    const evidence = summarizeSession(path)
    expect(evidence.inspectionsBeforeFirstWrite).toBe(3)
    expect(evidence.firstWriteIndex).toBe(3)
    expect(evidence.researchCalls).toBe(1)
    expect(evidence.researchCallsByName).toEqual({ web_search: 1, web_fetch: 0 })
  })

  it('operator counts native batches and PTC actions once per model step', () => {
    // Given two tool steps and a final response, when summarized, then dispatches add work within a round.
    const path = log([
      { type: 'step/start' },
      { type: 'tool/call', data: { name: 'read' } },
      { type: 'tool/call', data: { name: 'grep' } },
      { type: 'step/start' },
      { type: 'tool/call', data: { name: 'run_code' } },
      { type: 'tool/ptc-dispatch-start', data: { name: 'web_search' } },
      { type: 'tool/ptc-dispatch', data: { name: 'web_search' } },
      { type: 'tool/ptc-dispatch', data: { name: 'edit' } },
      { type: 'tool/ptc-dispatch', data: { name: 'ask_user_question' } },
      { type: 'step/start' },
    ])
    expect(summarizeSession(path)).toMatchObject({
      toolRounds: 2, toolCalls: 3, ptcDispatches: 3, researchCalls: 1,
      firstWriteIndex: 3, inspectionsBeforeFirstWrite: 3, humanInterventions: 1,
    })
  })

  it('operator counts every call as an inspection when the run never wrote', () => {
    // Given a session that only read, When it is summarized, Then the guardrail
    // Given a session that only read, When it is summarized, Then the guardrail
    // Given a session that only read, When it is summarized, Then the guardrail
    const path = log([
      { type: 'tool/call', seq: 20, data: { name: 'read' } },
      { type: 'tool/call', seq: 21, data: { name: 'grep' } },
    ])
    const evidence = summarizeSession(path)
    expect(evidence.firstWriteIndex).toBe(-1)
    expect(evidence.toolRounds).toBeNull()
    expect(evidence.inspectionsBeforeFirstWrite).toBe(2)
  })

  it('skips unparsable lines rather than failing the whole report', () => {
    const path = join(scratchDir(), 'session.v3.jsonl')
    writeFileSync(path, ['not json', JSON.stringify({ type: 'tool/call', seq: 1, data: {} })].join('\n'), 'utf8')
    expect(summarizeSession(path).toolCalls).toBe(1)
  })
})

describe('benchmark version capture', () => {
  it('operator ignores shell error text and takes the version line', () => {
    // Given a Windows shim whose quoting makes cmd.exe answer with its own error
    // text, When the output is parsed, Then that text is not recorded as the
    // text, When the output is parsed, Then that text is not recorded as the
    const error = '\'"dsh" "--version"\' is not recognized as an internal or external command,'
    expect(versionLine(error)).toBeNull()
    expect(versionLine(error + '\n0.2.0-rc.2')).toBe('0.2.0-rc.2')
    expect(versionLine('   ')).toBeNull()
    expect(versionLine('dsh 0.2.0-rc.2')).toBe('0.2.0-rc.2')
  })
})
