import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import {
  createSessionJsonlProjector,
  parseSessionJsonl,
} from '../../packages/dsh-ssh/src/remote-projects/session-parser.ts'

const WARMUP_ROUNDS = 3
const MEASURED_ROUNDS = 20
const turnsArg = process.argv.find(a => a.startsWith('--turns='))
const TURNS_PER_APPEND = turnsArg ? Math.max(1, Number(turnsArg.slice(8)) || 1) : 1
const STEPS_PER_TURN = 24
const BASE_TURNS = 1000

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
}

function createTurnAppender() {
  let seq = 1
  let turn = 0
  const lines = []
  const appendTurns = (count) => {
    lines.length = 0
    for (let t = 0; t < count; t += 1) {
      turn += 1
      const baseTime = 1700000000000 + turn * 100000
      lines.push(JSON.stringify({ type: 'turn/start', seq: seq++, time: baseTime, data: { turn } }))
      for (let s = 0; s < STEPS_PER_TURN; s += 1) {
        const stepTime = baseTime + s * 180
        lines.push(JSON.stringify({
          type: 'user/message', seq: seq++, time: stepTime,
          data: { content: [{ type: 'text', text: 'inspect batch ' + turn + '-' + s }] },
        }))
        lines.push(JSON.stringify({
          type: 'assistant/message', seq: seq++, time: stepTime + 40,
          data: {
            turn, step: s + 1,
            message: {
              model: 'deepseek-chat',
              content: [
                { type: 'reasoning', text: 'plan ' + turn + '-' + s },
                { type: 'text', text: 'check artifacts for batch ' + turn + '-' + s },
              ],
            },
            usage: { inputTokens: 1800 + s, outputTokens: 64, cacheReadTokens: 1200 },
          },
        }))
        lines.push(JSON.stringify({
          type: 'tool/call', seq: seq++, time: stepTime + 60,
          data: { callId: 'call-' + turn + '-' + s, name: 'bash', arguments: { command: 'ls dist' }, turn },
        }))
        lines.push(JSON.stringify({
          type: 'tool/result', seq: seq++, time: stepTime + 150,
          data: { callId: 'call-' + turn + '-' + s, content: [{ type: 'text', text: 'ok ' + s + ' verified' }] },
        }))
      }
      lines.push(JSON.stringify({ type: 'turn/end', seq: seq++, time: baseTime + 9500, data: { turn, reason: 'stop' } }))
    }
    return lines.join('\n') + '\n'
  }
  const header = JSON.stringify({ type: 'session', id: 'perf-session-16mb', cwd: '/srv/projects/dsh-web' }) + '\n'
  return { header, appendTurns }
}

const tScriptStart = performance.now()
const gen = createTurnAppender()
// Pre-materialize flat strings (as fs.readFileSync utf8 returns) so neither side pays rope flattening inside timing
const texts = [(gen.header + gen.appendTurns(BASE_TURNS))]
texts[0] = Buffer.from(texts[0], 'utf8').toString('utf8')
for (let r = 0; r < WARMUP_ROUNDS + MEASURED_ROUNDS; r += 1) {
  texts.push(Buffer.from(texts[texts.length - 1] + gen.appendTurns(TURNS_PER_APPEND), 'utf8').toString('utf8'))
}

const warmFull = parseSessionJsonl(texts[0])
const projector = createSessionJsonlProjector()
projector.parse(texts[0])
for (let r = 1; r <= WARMUP_ROUNDS; r += 1) {
  const full = parseSessionJsonl(texts[r])
  const inc = projector.parse(texts[r])
  assert.deepStrictEqual(inc, full)
}

const beforeMs = []
const afterMs = []
let verifyMs = 0
for (let r = 1; r <= MEASURED_ROUNDS; r += 1) {
  const text = texts[WARMUP_ROUNDS + r]
  const b0 = performance.now()
  const full = parseSessionJsonl(text)
  const b1 = performance.now()

  const a0 = performance.now()
  const inc = projector.parse(text)
  const a1 = performance.now()

  const v0 = performance.now()
  assert.deepStrictEqual(inc, full)
  verifyMs += performance.now() - v0

  beforeMs.push(b1 - b0)
  afterMs.push(a1 - a0)
}

const beforeMedian = median(beforeMs)
const afterMedian = median(afterMs)
const linesPerTurn = gen.appendTurns(1).split('\n').length - 1
const summary = {
  scenario: 'tail-append-' + TURNS_PER_APPEND + '-turns',
  baseBytesMB: Number((Buffer.byteLength(texts[0]) / 1048576).toFixed(2)),
  baseItems: warmFull.items.length,
  baseTurns: BASE_TURNS,
  appendedLinesPerRound: TURNS_PER_APPEND * linesPerTurn,
  warmupRounds: WARMUP_ROUNDS,
  measuredRounds: MEASURED_ROUNDS,
  medianBeforeMs: Number(beforeMedian.toFixed(3)),
  medianAfterMs: Number(afterMedian.toFixed(3)),
  p90AfterMs: Number(quantile(afterMs, 0.9).toFixed(3)),
  speedupMedian: Number((beforeMedian / afterMedian).toFixed(2)),
  totalDeepStrictEqualVerifyMs: Number(verifyMs.toFixed(2)),
  totalScriptMs: Number((performance.now() - tScriptStart).toFixed(2)),
  metricNote: 'medianBeforeMs/medianAfterMs measure pure parse + snapshot build only; assert.deepStrictEqual runs outside timing on every round',
}

console.log('Session tail projection benchmark (' + summary.scenario + ')')
console.log('base: ' + summary.baseBytesMB + ' MB, ' + summary.baseItems + ' items, ' + summary.baseTurns + ' turns, +' + summary.appendedLinesPerRound + ' lines/round')
console.log('full re-parse median : ' + summary.medianBeforeMs.toFixed(2) + ' ms')
console.log('incremental median   : ' + summary.medianAfterMs.toFixed(3) + ' ms (p90 ' + summary.p90AfterMs.toFixed(3) + ' ms)')
console.log('speedup (median)     : ' + summary.speedupMedian + 'x')
console.log('equivalence          : all ' + MEASURED_ROUNDS + ' rounds deepStrictEqual OK (' + summary.totalDeepStrictEqualVerifyMs + ' ms verify outside timing)')
console.log('total script time    : ' + summary.totalScriptMs + ' ms')
console.log('JSON: ' + JSON.stringify(summary))
