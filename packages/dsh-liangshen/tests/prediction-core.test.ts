import { describe, expect, it } from 'vitest'
import {
  PREDICTION_BODY_LIMIT_BYTES,
  PREDICTION_CONTEXT_MAX_CHARS,
  PREDICTION_CONTEXT_MAX_MESSAGES,
  PREDICTION_DEFAULT_CANDIDATES,
  PREDICTION_MAX_ITEM_CHARS,
  PREDICTION_ROUTE_PATH,
  buildPredictionContext,
  buildPredictionPrompt,
  clampCandidateCount,
  normalizeCandidates,
  normalizePredictionConfig,
  parsePredictionRequestBody,
  parsePredictionResponse,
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
    expect(fallback).toEqual({ promptPrediction: false, predictionCandidates: PREDICTION_DEFAULT_CANDIDATES })
    expect(outOfRangeHigh).toEqual({ promptPrediction: true, predictionCandidates: 3 })
    expect(outOfRangeLow).toEqual({ promptPrediction: true, predictionCandidates: 1 })
    expect(fractional).toEqual({ promptPrediction: true, predictionCandidates: 2 })
    expect(volatile).toEqual({ promptPrediction: true, predictionCandidates: 2 })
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
})
