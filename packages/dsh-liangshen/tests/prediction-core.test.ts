import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  PREDICTION_BODY_LIMIT_BYTES,
  PREDICTION_CONTEXT_MAX_CHARS,
  PREDICTION_CONTEXT_MAX_MESSAGES,
  PREDICTION_DEFAULT_CANDIDATES,
  PREDICTION_MAX_ITEM_CHARS,
  PREDICTION_MAX_OUTPUT_TOKENS,
  PREDICTION_TIMEOUT_MS,
  PREDICTION_CLIENT_TIMEOUT_MS,
  PREDICTION_MODEL_CATALOG_CLIENT_TIMEOUT_MS,
  PREDICTION_MODEL_CATALOG_TIMEOUT_MS,
  PREDICTION_MODEL_ID_MAX_CHARS,
  PREDICTION_MODEL_MAX_LENGTH,
  PREDICTION_MODEL_PROVIDER_MAX_CHARS,
  PREDICTION_ROUTE_PATH,
  PREDICTION_HISTORY_QUERY_MAX_CHARS,
  buildPredictionContext,
  buildPredictionPrompt,
  buildPredictionQuery,
  clampCandidateCount,
  hasAssistantReplyText,
  hasClosingAssistantText,
  isCompletedTurnEndReason,
  normalizeCandidates,
  normalizePredictionConfig,
  normalizePredictionModelOptions,
  parsePredictionModelCatalogBody,
  parsePredictionFeedback,
  parsePredictionModelRoute,
  parsePredictionRequestBody,
  parsePredictionResponse,
  readTurnEndReason,
} from '../src/core/prediction.ts'
import { en, zh } from '../src/client/locales.ts'

const HAS_EMOJI = new RegExp('(\\u200d|\\ufe0f|[\\u2600-\\u27bf\\u2b00-\\u2bff])', 'u')

describe('core prediction protocol and parsing', () => {
  it('user defaults to disabled prediction with three candidates and clamps requested limits', () => {
    // Given: raw settings payloads including missing, volatile and out-of-range values
    const fallback = normalizePredictionConfig(undefined)
    const outOfRangeHigh = normalizePredictionConfig({ promptPrediction: true, predictionCandidates: 99 })
    const outOfRangeLow = normalizePredictionConfig({ promptPrediction: true, predictionCandidates: 0 })
    const fractional = normalizePredictionConfig({ promptPrediction: true, predictionCandidates: 2.8 })
    const volatile = normalizePredictionConfig({
      promptPrediction: { get: () => true },
      predictionCandidates: { get: () => 2 },
    })
    // When: limits are normalized independently
    const clampedValues = [-5, 0, 1, 2, 3, 4, Number.NaN, '3', undefined].map(clampCandidateCount)
    // Then: defaults and bounds follow the frozen 1..3 contract with default 3
    expect(fallback).toEqual({ promptPrediction: false, predictionCandidates: PREDICTION_DEFAULT_CANDIDATES, predictionModel: '', predictionHistoryReference: false, predictionTiming: 'turn' })
    expect(outOfRangeHigh).toEqual({ promptPrediction: true, predictionCandidates: 3, predictionModel: '', predictionHistoryReference: false, predictionTiming: 'turn' })
    expect(outOfRangeLow).toEqual({ promptPrediction: true, predictionCandidates: 1, predictionModel: '', predictionHistoryReference: false, predictionTiming: 'turn' })
    expect(fractional).toEqual({ promptPrediction: true, predictionCandidates: 2, predictionModel: '', predictionHistoryReference: false, predictionTiming: 'turn' })
    expect(volatile).toEqual({ promptPrediction: true, predictionCandidates: 2, predictionModel: '', predictionHistoryReference: false, predictionTiming: 'turn' })
    expect(clampedValues).toEqual([1, 1, 1, 2, 3, 3, 3, 3, 3])
  })

  it('user validates prediction request bodies without accepting traversal or malformed revisions', () => {
    // Given: valid and invalid wire payloads
    const valid = parsePredictionRequestBody({ sessionId: 'sess-1', draftRev: 0, expectedSeq: 12, limit: 2 })
    // When: bodies are parsed against the protocol schema
    const invalid = [
      parsePredictionRequestBody(null),
      parsePredictionRequestBody([]),
      parsePredictionRequestBody({ sessionId: '', draftRev: 1 }),
      parsePredictionRequestBody({ sessionId: '   ', draftRev: 1 }),
      parsePredictionRequestBody({ sessionId: '../etc', draftRev: 1 }),
      parsePredictionRequestBody({ sessionId: 'a\\b', draftRev: 1 }),
      parsePredictionRequestBody({ sessionId: 'ok', draftRev: -1 }),
      parsePredictionRequestBody({ sessionId: 'ok', draftRev: 1.5 }),
      parsePredictionRequestBody({ sessionId: 'ok', draftRev: 1, expectedSeq: -1 }),
      parsePredictionRequestBody({ sessionId: 'ok', draftRev: 1, limit: 0 }),
      parsePredictionRequestBody({ sessionId: 'ok', draftRev: 1, limit: 101 }),
    ]
    // Then: only the well-formed bounded payload survives
    expect(valid).toEqual({ sessionId: 'sess-1', draftRev: 0, expectedSeq: 12, limit: 2 })
    expect(invalid.every(item => item === undefined)).toBe(true)
    expect(PREDICTION_BODY_LIMIT_BYTES).toBeLessThanOrEqual(32 * 1024)
  })

  it('user parses JSON and fenced model output into complete deduplicated candidates capped at three', () => {
    // Given: fenced JSON output containing six items, duplicates, a blank and an unfinished fragment
    const fence = String.fromCharCode(96, 96, 96)
    const raw = fence + 'json\n' + JSON.stringify({
      candidates: [
        '  "请运行单元测试"  ',
        '修复失败的类型检查',
        '请运行单元测试',
        '接下来我们需要，',
        '总结本次改动',
        '补充回归测试',
      ],
    }) + '\n' + fence
    // When: candidates are extracted with default and custom limits
    const capped = parsePredictionResponse(raw)
    const two = parsePredictionResponse(raw, 2)
    const bareArray = parsePredictionResponse('["先跑 lint", "再跑 typecheck"]')
    const numbered = parsePredictionResponse('1. 先跑 lint\n2. 再跑 typecheck\n')
    // Then: only complete, clean instructions remain within the cap
    expect(capped).toEqual(['请运行单元测试', '修复失败的类型检查', '总结本次改动'])
    expect(two).toEqual(['请运行单元测试', '修复失败的类型检查'])
    expect(bareArray).toEqual(['先跑 lint', '再跑 typecheck'])
    expect(numbered).toEqual(['先跑 lint', '再跑 typecheck'])
  })

  it('user rejects half-truncated long strings and incomplete trailing connectors', () => {
    // Given: an overlong instruction and several unfinished endings
    const longInstruction = 'x'.repeat(PREDICTION_MAX_ITEM_CHARS + 1)
    const candidates = normalizeCandidates([
      longInstruction,
      'a',
      '修复 bug and',
      '修复 bug，',
      '把文件改名为',
      '  ',
    ])
    // When: candidate hygiene filters are applied
    const exactLength = normalizeCandidates(['x'.repeat(PREDICTION_MAX_ITEM_CHARS), '运行测试。'])
    // Then: nothing is silently sliced into a half-sentence and invalid tails are dropped
    expect(candidates).toEqual([])
    expect(exactLength).toEqual(['x'.repeat(PREDICTION_MAX_ITEM_CHARS), '运行测试。'])
  })

  it('user degrades empty, oversized or non-JSON model output to no candidates', () => {
    // Given: unusable model payloads
    const empty = parsePredictionResponse('   ')
    const proseOnly = parsePredictionResponse('I cannot suggest anything right now, sorry for the trouble')
    // When: parsing completes
    const malformed = parsePredictionResponse('{"candidates": [')
    // Then: no garbage is surfaced as a next instruction
    expect(empty).toEqual([])
    expect(proseOnly).toEqual([])
    expect(malformed).toEqual([])
  })

  it('user builds a bounded recent text transcript without reasoning or tool payloads', () => {
    // Given: a long mixed history containing non-text blocks, NUL bytes and old turns
    const history: unknown[] = [
      { role: 'user', content: [{ type: 'text', text: 'ANCIENT_FIRST_MESSAGE' }] },
      { role: 'system', content: [{ type: 'text', text: 'SYSTEM_SHOULD_SKIP' }] },
    ]
    for (let i = 0; i < 20; i += 1) {
      history.push({
        role: i % 2 === 0 ? 'assistant' : 'user',
        content: [
          { type: 'reasoning', text: 'SECRET_REASONING_' + String(i) },
          { type: 'text', text: 'z'.repeat(300) + '-turn-' + String(i) },
          { type: 'tool-call', name: 'bash', arguments: '{}' },
        ],
      })
    }
    // When: context and prompt are built with small bounds
    const items = buildPredictionContext(history, { maxMessages: 4, maxMessageChars: 120, maxTotalChars: 400 })
    const prompt = buildPredictionPrompt(items, 3)
    // Then: only the newest bounded text blocks appear in chronological order
    expect(items).toHaveLength(3)
    expect(items.map(item => item.role)).toEqual(['user', 'assistant', 'user'])
    expect(prompt.userText).toContain('-turn-19')
    expect(prompt.userText).not.toContain('ANCIENT_FIRST_MESSAGE')
    expect(prompt.userText).not.toContain('SYSTEM_SHOULD_SKIP')
    expect(prompt.userText).not.toContain('SECRET_REASONING_')
    expect(items.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThanOrEqual(400)
    expect(prompt.userText.length).toBeLessThan(500)
    expect(prompt.system).toContain('"candidates"')
    expect(prompt.system).toContain('3')
    expect(prompt.system).toContain('Never continue or complete a half-written sentence')
  })

  it('user keeps the default context bounds below fixed ceilings and exports emoji-free paired locales', () => {
    // Given: the shipped locale tables and default context bound constants
    const zhKeys = Object.keys(zh).filter(key => key.startsWith('prediction.')).sort()
    const enKeys = Object.keys(en).filter(key => key.startsWith('prediction.')).sort()
    const allCopy = [
      ...zhKeys.map(key => zh[key as keyof typeof zh]),
      ...enKeys.map(key => en[key as keyof typeof en]),
    ].join('\n')
    // When: locale lookup and emoji scan run
    // Then: keys and placeholders pair up and no emoji appear
    expect(zhKeys).toEqual(enKeys)
    expect(zh['prediction.optionLabel']).toContain('{index}')
    expect(en['prediction.optionLabel']).toContain('{index}')
    expect(HAS_EMOJI.test(allCopy)).toBe(false)
    expect(PREDICTION_CONTEXT_MAX_MESSAGES).toBeLessThanOrEqual(12)
    expect(PREDICTION_CONTEXT_MAX_CHARS).toBeLessThanOrEqual(16_000)
    expect(PREDICTION_ROUTE_PATH).toBe('/liangshen/prediction')
  })

  it('user normalizes predictionModel strings without turning invalid non-strings or blanks into routes', () => {
    // Given: plain, volatile, blank, and non-string predictionModel inputs
    const inputs = [
      undefined,
      { predictionModel: '' },
      { predictionModel: '   ' },
      { predictionModel: '  openrouter/anthropic/claude-3.5  ' },
      { predictionModel: { get: () => 'kimi/k3' } },
      { predictionModel: 42 },
      { predictionModel: null },
    ]
    // When: each configuration is normalized
    const normalized = inputs.map(input => normalizePredictionConfig(input).predictionModel)
    // Then: blanks and non-strings become empty follow-session values while strings trim without dropping inner slashes
    expect(normalized).toEqual(['', '', '', 'openrouter/anthropic/claude-3.5', 'kimi/k3', '', ''])
  })

  it('user parses provider and model on the first slash only and rejects malformed overrides', () => {
    // Given: override strings with nested model slashes, surrounding spaces, or broken structure
    const values = [
      'openrouter/anthropic/claude-3.5',
      ' provider/model/sub/id ',
      '',
      'no-slash',
      '/model-only',
      'provider-only/',
      'bad provider/model',
      'provider/bad model',
      'provider/model\\id',
      'a'.repeat(400) + '/m',
      undefined,
      123,
    ]
    // When: parsePredictionModelRoute parses every value
    const parsed = values.map(value => parsePredictionModelRoute(value))
    // Then: only well-formed provider/model pairs survive and model keeps later slashes
    expect(parsed).toEqual([
      { provider: 'openrouter', model: 'anthropic/claude-3.5' },
      { provider: 'provider', model: 'model/sub/id' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })

  it('user projects catalog entries to bounded unique provider model label records only', () => {
    // Given: raw catalog entries carrying duplicate routes, invalid ids, and credential-like extra fields
    const raw = [
      { provider: 'deepseek', model: 'deepseek-chat', label: '  DeepSeek   Chat ', apiKey: 'sk-secret-1', baseURL: 'https://secret.local' },
      { provider: 'deepseek', model: 'deepseek-chat', label: 'Duplicate' },
      { provider: 'openrouter', model: 'anthropic/claude-3.5', label: '' },
      { provider: 'bad/provider', model: 'm', label: 'Invalid provider' },
      { provider: 'ok', model: '', label: 'Empty model' },
      'not-an-object',
    ]
    // When: options are normalized and a catalog body is parsed
    const options = normalizePredictionModelOptions(raw)
    const capped = normalizePredictionModelOptions(raw, 1)
    const parsedBody = parsePredictionModelCatalogBody({ ok: true, models: raw, partial: true })
    const rejectedBody = [
      parsePredictionModelCatalogBody(null),
      parsePredictionModelCatalogBody({ ok: false, error: 'internal_error', models: [] }),
      parsePredictionModelCatalogBody({ ok: true, models: 'not-array' }),
    ]
    // Then: duplicates and invalid entries drop, extra keys are stripped, labels fall back cleanly, and caps hold
    expect(options).toEqual([
      { provider: 'deepseek', model: 'deepseek-chat', label: 'DeepSeek Chat' },
      { provider: 'openrouter', model: 'anthropic/claude-3.5', label: 'anthropic/claude-3.5' },
    ])
    expect(capped).toEqual([options[0]])
    expect(parsedBody).toEqual({ models: options, partial: true })
    expect(rejectedBody).toEqual([undefined, undefined, undefined])
    expect(options.every(item => Object.keys(item).sort().join(',') === 'label,model,provider')).toBe(true)
    expect(JSON.stringify(options).includes('sk-secret-1')).toBe(false)
  })

  it('user overlay styles clamp candidates to two lines and switch enhancement comparison responsively with scrollable text', () => {
    // Given: the shipped CSS module sources for prediction and enhancement overlays
    const predictionCss = readFileSync('src/client/prediction.module.css', 'utf8')
    const enhancementCss = readFileSync('src/client/enhancement.module.css', 'utf8')
    // When: layout blocks are inspected
    const predictionTextBlock = /\.text\s*\{[^}]*\}/.exec(predictionCss)?.[0] ?? ''
    // Then: candidate text clamps at two lines without single-line nowrap truncation, enhancement uses 1->2 column grid and scrolls text
    expect(predictionTextBlock).toContain('-webkit-line-clamp: 2')
    expect(predictionTextBlock).toContain('white-space: normal')
    expect(predictionTextBlock).not.toContain('white-space: nowrap')
    expect(enhancementCss).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    expect(enhancementCss).toMatch(/@media \(min-width:\s*640px\)[\s\S]*?repeat\(2,\s*minmax\(0,\s*1fr\)\)/)
    expect(enhancementCss).toMatch(/\.text\s*\{[^}]*max-height:\s*200px[^}]*overflow:\s*auto[^}]*\}/)
  })

  it('user prediction CSS removes panel chrome numbers kbd and blue bars while keeping 44px targets two-line wrap and 390px layout', () => {
    // Given: the shipped prediction CSS module source
    const cssText = readFileSync('src/client/prediction.module.css', 'utf8')
    const rootBlock = /\.root\s*\{[^}]*\}/.exec(cssText)?.[0] ?? ''
    const itemBlock = /\.item,\s*\.itemActive\s*\{[^}]*\}/.exec(cssText)?.[0] ?? ''
    const activeBlock = /\.itemActive\s*\{\s*background:[^}]*\}/.exec(cssText)?.[0] ?? ''
    // When: chrome, item target, active state, clamp, focus and narrow viewport rules are checked
    // Then: root has no border/menu background/shadow, items are borderless >=44px rounded targets, no blue bar shadow, focus-visible and 390px media query exist
    expect(rootBlock).toContain('border: 0')
    expect(rootBlock).toContain('background: transparent')
    expect(rootBlock).not.toContain('box-shadow')
    expect(itemBlock).toContain('min-height: 44px')
    expect(itemBlock).toContain('border: 0')
    expect(itemBlock).toContain('border-radius: var(--dsw-radius-md)')
    expect(activeBlock).toContain('background: var(--dsw-alias-interactive-bg-hover)')
    expect(activeBlock).not.toContain('box-shadow')
    expect(cssText).toContain('.item:focus-visible')
    expect(cssText).toContain('.dismiss:focus-visible')
    expect(cssText).not.toContain('.index')
    expect(cssText).not.toContain('.kbd')
    expect(cssText).not.toContain('.escKbd')
    expect(cssText).not.toContain('inset 2px')
    expect(cssText).toContain('-webkit-line-clamp: 2')
    expect(cssText).toContain('overflow-wrap: anywhere')
    const mobileBlock = /@media \(max-width:\s*480px\)[\s\S]*$/.exec(cssText)?.[0] ?? ''
    expect(mobileBlock).toContain('min-height: 44px')
  })

  it('user derives model route max length from provider plus slash plus model caps for 320 and 321 boundaries', () => {
    // Given: maximum-length provider and model ids and component overflows
    const providerMax = 'p'.repeat(PREDICTION_MODEL_PROVIDER_MAX_CHARS)
    const modelMax = 'm'.repeat(PREDICTION_MODEL_ID_MAX_CHARS)
    const exact321 = providerMax + '/' + modelMax
    const exact320 = providerMax.slice(0, providerMax.length - 1) + '/' + modelMax
    const provider121 = 'p'.repeat(PREDICTION_MODEL_PROVIDER_MAX_CHARS + 1) + '/m'
    const model201 = 'p/' + 'm'.repeat(PREDICTION_MODEL_ID_MAX_CHARS + 1)
    // When: lengths and route parser run on each value
    const results = [exact321, exact320, provider121, model201].map(value => ({ len: value.length, route: parsePredictionModelRoute(value) }))
    // Then: derived cap is 321, 320 and 321 pass, and either component exceeding its own cap fails even under 321 total
    expect(PREDICTION_MODEL_MAX_LENGTH).toBe(PREDICTION_MODEL_PROVIDER_MAX_CHARS + 1 + PREDICTION_MODEL_ID_MAX_CHARS)
    expect(PREDICTION_MODEL_MAX_LENGTH).toBe(321)
    expect(results[0]?.len).toBe(321)
    expect(results[0]?.route).toEqual({ provider: providerMax, model: modelMax })
    expect(results[1]?.len).toBe(320)
    expect(results[1]?.route).toEqual({ provider: providerMax.slice(0, providerMax.length - 1), model: modelMax })
    expect(results[2]?.route).toBeUndefined()
    expect(results[3]?.len).toBeLessThan(321)
    expect(results[3]?.route).toBeUndefined()
    expect(PREDICTION_MODEL_CATALOG_TIMEOUT_MS).toBeGreaterThan(0)
    expect(PREDICTION_MODEL_CATALOG_CLIENT_TIMEOUT_MS).toBeGreaterThan(PREDICTION_MODEL_CATALOG_TIMEOUT_MS)
    expect(PREDICTION_MAX_OUTPUT_TOKENS).toBe(4_096)
    expect(PREDICTION_TIMEOUT_MS).toBe(60_000)
    expect(PREDICTION_CLIENT_TIMEOUT_MS).toBe(66_000)
  })

  it('user classifies completed turn end reasons, closing assistant text and reply context strictly', () => {
    // Given: every TurnEndReasonMap kind plus malformed shapes and closing payloads
    const kinds = ['completed', 'aborted', 'error', 'blocked', 'interrupted', 'max-tokens']
    // When: end reason readers and closing/context predicates run
    const endReasons = kinds.map(kind => readTurnEndReason({ type: 'turn/end', data: { turn: 1, reason: { kind } } }))
    const settledFlags = kinds.map(kind => isCompletedTurnEndReason(readTurnEndReason({ type: 'turn/end', data: { reason: { kind } } })))
    const closingChecks = [
      hasClosingAssistantText(null),
      hasClosingAssistantText({}),
      hasClosingAssistantText({ blocks: [] }),
      hasClosingAssistantText({ blocks: [{ kind: 'text', text: '   ' }] }),
      hasClosingAssistantText({ blocks: [{ kind: 'tool-call', text: 'hidden' }] }),
      hasClosingAssistantText({ blocks: [{ kind: 'text', text: '最终回复' }] }),
      hasClosingAssistantText({ text: '文本回复' }),
    ]
    const contextChecks = [
      hasAssistantReplyText([]),
      hasAssistantReplyText([{ role: 'user', text: 'u' }]),
      hasAssistantReplyText([{ role: 'assistant', text: 'old' }, { role: 'user', text: 'u2' }]),
      hasAssistantReplyText([{ role: 'user', text: 'u' }, { role: 'assistant', text: 'answer' }]),
      hasAssistantReplyText([{ role: 'assistant', text: 'only assistant' }]),
    ]
    // Then: only completed end reason and non-empty text closing and post-user assistant text qualify
    expect(endReasons).toEqual(kinds)
    expect(settledFlags).toEqual([true, false, false, false, false, false])
    expect(readTurnEndReason({ reason: { kind: 'completed' } })).toBeUndefined()
    expect(readTurnEndReason(undefined)).toBeUndefined()
    expect(closingChecks).toEqual([false, false, false, false, false, true, true])
    expect(contextChecks).toEqual([false, false, false, true, true])
  })
})

describe('prediction history reference and local feedback core contract', () => {
  it('user normalizes predictionHistoryReference default false independently of promptPrediction', () => {
    // Given: missing, volatile true, promptPrediction off, and non-boolean history reference inputs
    const omitted = normalizePredictionConfig({ promptPrediction: true, predictionCandidates: 3 })
    const independent = normalizePredictionConfig({ promptPrediction: false, predictionHistoryReference: { get: () => true } })
    const nonBoolean = normalizePredictionConfig({ promptPrediction: true, predictionHistoryReference: 'true' })
    // When: defaults and normalization values are read
    // Then: missing or non-boolean defaults to false and volatile true stays independent of promptPrediction false
    expect(omitted.predictionHistoryReference).toBe(false)
    expect(independent).toEqual({ promptPrediction: false, predictionCandidates: 3, predictionModel: '', predictionHistoryReference: true, predictionTiming: 'turn' })
    expect(nonBoolean.predictionHistoryReference).toBe(false)
  })

  it('user prediction timing defaults to turn and accepts only supported volatile choices', () => {
    // Given: missing, invalid, and volatile timing settings
    const fallback = normalizePredictionConfig({ predictionTiming: 'later' as never })
    const agents = normalizePredictionConfig({ predictionTiming: { get: () => 'agents' } })
    const agentsJobs = normalizePredictionConfig({ predictionTiming: 'agentsJobs' })
    const manual = normalizePredictionConfig({ predictionTiming: 'manual' })
    // When: settings are normalized
    // Then: legacy configs keep every-turn behavior and invalid values cannot create a new mode
    expect(fallback.predictionTiming).toBe('turn')
    expect(agents.predictionTiming).toBe('agents')
    expect(agentsJobs.predictionTiming).toBe('agentsJobs')
    expect(manual.predictionTiming).toBe('manual')
  })

  it('user filters non-human user injections out of context and query while keeping source.kind user and legacy plain text', () => {
    // Given: a transcript mixing real UI user messages, legacy human text, assistant text, and injected context blocks
    const messages: unknown[] = [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我重构登录模块接口' }] },
      { role: 'system', content: [{ type: 'text', text: 'SYSTEM_ROLE_SHOULD_DROP' }] },
      { role: 'user', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'SYSTEM_PROMPT_INJECT' }] },
      { role: 'user', source: { kind: 'tool-registry', form: 'catalog' }, content: [{ type: 'text', text: 'TOOL_CATALOG_INJECT' }] },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>LEGACY_REMINDER_BODY</system-reminder>' }] },
      { role: 'user', content: [{ type: 'text', text: '<agent-instructions>AGENT_MD_BODY</agent-instructions>' }] },
      { role: 'user', content: [{ type: 'text', text: 'Tool catalog\nTOOL_LIST_LEGACY_BODY' }] },
      { role: 'user', content: [{ type: 'text', text: '<available_skills>SKILL_CATALOG_BODY</available_skills>' }] },
      { role: 'user', content: [{ type: 'text', text: 'Generate a concise session title for this conversation SESSION_TITLE_BODY' }] },
      { role: 'user', source: { kind: 'skill-invocation', form: 'instructions' }, content: [{ type: 'text', text: 'SKILL_INSTRUCTIONS_BODY' }] },
      { role: 'user', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'QUESTION_REPLY_BODY' }] },
      { role: 'user', content: [{ type: 'text', text: '旧版普通用户追问：把超时改为 30 秒' }] },
      { role: 'assistant', content: [{ type: 'text', text: '已完成登录模块接口梳理' }] },
    ]
    // When: context and history query are built
    const items = buildPredictionContext(messages)
    const query = buildPredictionQuery(items)
    const queryWithSystemOnly = buildPredictionQuery(buildPredictionContext([
      { role: 'user', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'ONLY_INJECTED_SYSTEM' }] },
    ]))
    // Then: only genuine human user texts and assistant text remain and query carries no injected content within 600 chars
    const texts = items.map(item => item.text)
    expect(texts).toEqual(['请帮我重构登录模块接口', '旧版普通用户追问：把超时改为 30 秒', '已完成登录模块接口梳理'])
    expect(query).toContain('请帮我重构登录模块接口')
    expect(query).toContain('30 秒')
    for (const marker of ['SYSTEM', 'TOOL_', 'REMINDER', 'AGENT_MD', 'SKILL_', 'session title', 'QUESTION_REPLY']) {
      expect(query).not.toContain(marker)
    }
    expect(query.length).toBeLessThanOrEqual(PREDICTION_HISTORY_QUERY_MAX_CHARS)
    expect(queryWithSystemOnly).toBe('')
    expect(buildPredictionQuery([{ role: 'user', text: 'q'.repeat(800) }]).length).toBeLessThanOrEqual(PREDICTION_HISTORY_QUERY_MAX_CHARS)
  })

  it('user prompt suppresses generic padding and puts current transcript above soft history and feedback weights', () => {
    // Given: a focused coding transcript plus bounded history snippets and local feedback signals
    const items = [
      { role: 'user' as const, text: '给订单导出加上按月份筛选' },
      { role: 'assistant' as const, text: '月份筛选参数已接入导出接口' },
    ]
    const plain = buildPredictionPrompt(items, 3)
    const enriched = buildPredictionPrompt(items, 3, {
      historySnippets: ['过去用户喜欢简体中文回答', ...Array.from({ length: 5 }, (_, i) => 'EXTRA_' + String(i) + 'z'.repeat(500))],
      feedback: { adopted: ['把筛选条件加到导出弹窗'], dismissed: ['运行测试'] },
    })
    // When: inspecting system and user prompt text
    const historyLines = enriched.userText.split('\n').filter(line => line.startsWith('[HISTORY '))
    // Then: baseline forbids generic padding and repetition, references are bounded, soft, and ranked below current transcript
    expect(plain.system).toContain('Never pad to reach 3 items')
    expect(plain.system).toContain('generic filler')
    expect(plain.system).toContain('never repeat tasks already completed')
    expect(plain.system).toContain('fewer items or {"candidates":[]}')
    expect(plain.system).toContain('current session transcript is authoritative and takes priority')
    expect(plain.userText).not.toContain('[HISTORY ')
    expect(plain.userText).not.toContain('adopted examples')
    expect(enriched.system).toContain('weak references for task context and user preferences only')
    expect(enriched.system).toContain('never copy stale details')
    expect(enriched.system).toContain('soft weight only')
    expect(enriched.system).toContain('never copy feedback verbatim')
    expect(enriched.userText).toContain('过去用户喜欢简体中文回答')
    expect(enriched.userText).toContain('把筛选条件加到导出弹窗')
    expect(enriched.userText).toContain('运行测试')
    expect(historyLines).toHaveLength(3)
    for (const line of historyLines) expect(line.replace(/^\[HISTORY \d+\] /, '').length).toBeLessThanOrEqual(400)
    const historyChars = historyLines.reduce((sum, line) => sum + line.replace(/^\[HISTORY \d+\] /, '').length, 0)
    expect(historyChars).toBeLessThanOrEqual(1_200)
    expect(enriched.userText.indexOf('给订单导出加上按月份筛选')).toBeLessThan(enriched.userText.indexOf('[HISTORY 1]'))
  })

  it('user strictly validates optional feedback request fields and rejects oversized or malformed payloads', () => {
    // Given: valid optional/absent feedback and a matrix of boundary violations
    const absent = parsePredictionRequestBody({ sessionId: 's1', draftRev: 0 })
    const valid = parsePredictionRequestBody({ sessionId: 's1', draftRev: 0, feedback: { adopted: ['好'.repeat(200)], dismissed: ['跳过这条'] } })
    const badBodies: unknown[] = [
      { sessionId: 's1', draftRev: 0, feedback: { adopted: ['1', '2', '3', '4', '5'], dismissed: [] } },
      { sessionId: 's1', draftRev: 0, feedback: { adopted: [], dismissed: ['1', '2', '3', '4', '5'] } },
      { sessionId: 's1', draftRev: 0, feedback: { adopted: ['x'.repeat(201)], dismissed: [] } },
      { sessionId: 's1', draftRev: 0, feedback: { adopted: ['   '], dismissed: [] } },
      { sessionId: 's1', draftRev: 0, feedback: { adopted: ['bad\nline'], dismissed: [] } },
      { sessionId: 's1', draftRev: 0, feedback: { adopted: 'not-array', dismissed: [] } },
      { sessionId: 's1', draftRev: 0, feedback: { adopted: [] } },
      { sessionId: 's1', draftRev: 0, feedback: { adopted: [], dismissed: [], extra: true } },
      { sessionId: 's1', draftRev: 0, feedback: null },
      { sessionId: 's1', draftRev: 0, feedback: [] },
    ]
    // When: every candidate body passes through strict parser and feedback parser
    const results = badBodies.map(body => parsePredictionRequestBody(body))
    // Then: absent stays optional, valid round-trips detached, and every invalid variant is rejected
    expect(absent).toEqual({ sessionId: 's1', draftRev: 0 })
    expect(valid?.feedback).toEqual({ adopted: ['好'.repeat(200)], dismissed: ['跳过这条'] })
    expect(parsePredictionFeedback({ adopted: [], dismissed: [] })).toEqual({ adopted: [], dismissed: [] })
    expect(results).toEqual(badBodies.map(() => undefined))
  })
})
