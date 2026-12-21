import test from 'node:test'
import assert from 'node:assert/strict'
import { arb, createPrng, forAll } from '../shared/testing/pbt.ts'

test('forAll keeps synchronous predicate contract and deterministic seed reports', () => {
  const r1 = forAll(arb.map(arb.integer(0, 50), n => n * 2), n => n >= 0 && n <= 100, { seed: 1234, runs: 100 })
  const r2 = forAll(arb.map(arb.integer(0, 50), n => n * 2), n => n >= 0 && n <= 100, { seed: 1234, runs: 100 })
  assert.deepEqual(r1, r2)
  assert.deepEqual(r1, { passed: 100, seed: 1234 })
})

test('forAll throws synchronously on async predicates returning resolved or rejected promises without unhandled rejections', async () => {
  let unhandled = 0
  const onUnhandled = () => { unhandled += 1 }
  process.on('unhandledRejection', onUnhandled)
  try {
    assert.throws(() => forAll(arb.integer(0, 10), async () => true, { runs: 5 }), /must be synchronous/)
    assert.throws(() => forAll(arb.integer(0, 10), async () => { throw new Error('inner boom') }, { runs: 5 }), /must be synchronous/)
    assert.throws(() => forAll(arb.integer(0, 10), (n) => (n >= 2 ? Promise.resolve(true) : false), { runs: 20 }), /must be synchronous/)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(unhandled, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('map shrink asks source arbitrary for candidates and maps them to minimal counterexample', () => {
  const seenSources = []
  const trackingBase = {
    generate(rng, size) { return arb.integer(0, 100).generate(rng, size) },
    *shrink(value) {
      seenSources.push(value)
      for (const v of arb.integer(0, 100).shrink(value)) yield v
    },
  }
  let counterexample
  try {
    forAll(arb.map(trackingBase, n => ({ value: n * 2 })), obj => obj.value < 20, { seed: 99, runs: 100 })
  } catch (err) {
    const match = /Counterexample: (\{.*\})/.exec(err.message)
    counterexample = match ? JSON.parse(match[1]) : undefined
  }
  assert.ok(counterexample !== undefined)
  assert.deepEqual(counterexample, { value: 20 })
  assert.ok(seenSources.length > 0)
  assert.ok(seenSources.every(n => Number.isInteger(n) && n >= 0 && n <= 100))
})

test('map shrink skips candidates on which mapper throws instead of crashing shrinker', () => {
  const customBase = {
    generate(rng) { return rng.int(5, 50) },
    *shrink(value) {
      yield 0
      yield Math.max(5, Math.floor(value / 2))
      yield 5
    },
  }
  const domainMap = arb.map(
    customBase,
    (n) => {
      if (n < 5) throw new Error('domain violation below 5')
      return n * 3
    },
  )
  let message = ''
  try {
    forAll(domainMap, m => m < 36, { seed: 7, runs: 200 })
  } catch (err) {
    message = err.message
  }
  assert.match(message, /Counterexample:/)
  assert.doesNotMatch(message, /domain violation below 5/)
  assert.match(message, /Counterexample: 36/)
})

test('oneOf shrink stays inside originating branch and reaches branch minimum', () => {
  const branchAForShrink = {
    generate(rng, size) { return { tag: 'num', n: rng.int(0, 100) } },
    *shrink(v) {
      for (const n of arb.integer(0, 100).shrink(v.n)) yield { tag: 'num', n }
    },
  }
  const one = arb.oneOf(
    branchAForShrink,
    arb.map(arb.string('ab', 0, 6), s => ({ tag: 'str', s })),
  )
  const seenTags = new Set()
  for (let seed = 1; seed <= 40; seed += 1) {
    let counterexample
    try {
      forAll(one, () => false, { seed, runs: 3 })
    } catch (err) {
      const match = /Counterexample: (.*)\n/.exec(err.message)
      counterexample = match ? JSON.parse(match[1]) : undefined
    }
    assert.ok(counterexample !== undefined)
    seenTags.add(counterexample.tag)
    if (counterexample.tag === 'num') assert.deepEqual(counterexample, { tag: 'num', n: 0 })
    else assert.deepEqual(counterexample, { tag: 'str', s: '' })
  }
  assert.deepEqual([...seenTags].sort(), ['num', 'str'])
})

test('oneOf handles overlapping primitive values and deterministic generation', () => {
  const nums = arb.oneOf(arb.integer(0, 20), arb.integer(10, 30))
  const r = forAll(nums, n => n >= 0 && n <= 30, { seed: 42, runs: 100 })
  assert.equal(r.passed, 100)
  const rng1 = createPrng(77)
  const rng2 = createPrng(77)
  const a1 = Array.from({ length: 20 }, () => nums.generate(rng1, 50))
  const a2 = Array.from({ length: 20 }, () => nums.generate(rng2, 50))
  assert.deepEqual(a1, a2)
})

test('integer shrink safely ignores non-finite values', () => {
  const shrink = arb.integer(0, 10).shrink
  assert.deepEqual([...shrink(Number.NaN)], [])
  assert.deepEqual([...shrink(Number.POSITIVE_INFINITY)], [])
  assert.deepEqual([...shrink(Number.NEGATIVE_INFINITY)], [])
})

test('forAll determinism holds when map and oneOf are nested together', () => {
  const nested = arb.map(
    arb.oneOf(arb.integer(1, 30), arb.map(arb.integer(0, 10), x => x + 5)),
    n => n * n,
  )
  const messages = []
  for (let k = 0; k < 2; k += 1) {
    try {
      forAll(nested, n => n < 100, { seed: 2026, runs: 200 })
    } catch (err) {
      messages.push(err.message)
    }
  }
  assert.equal(messages.length, 2)
  assert.equal(messages[0], messages[1])
})
