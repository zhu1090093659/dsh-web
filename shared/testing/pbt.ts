/**
 * Deterministic zero-dependency property-based testing micro-kernel with automatic shrinking.
 * Fixed seeds guarantee flake-free execution across repeated CI runs.
 */

export interface Prng {
  nextU32(): number
  nextFloat(): number
  int(min: number, max: number): number
  bool(probability?: number): boolean
  pick<T>(items: readonly T[]): T
}

export function createPrng(seed: number): Prng {
  let state = seed >>> 0
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let z = state
    z = Math.imul(z ^ (z >>> 15), z | 1)
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
    return (z ^ (z >>> 14)) >>> 0
  }
  const nextFloat = (): number => nextU32() / 0x100000000
  const int = (min: number, max: number): number => {
    if (max <= min) return min
    const span = max - min + 1
    return min + Math.floor(nextFloat() * span)
  }
  const bool = (probability = 0.5): boolean => nextFloat() < probability
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!
  return { nextU32, nextFloat, int, bool, pick }
}

export interface Arbitrary<T> {
  generate(rng: Prng, size: number): T
  shrink?(value: T): Iterable<T>
}

export interface ForAllOptions {
  seed?: number
  runs?: number
  maxShrinks?: number
}

export interface PropertyReport {
  readonly passed: number
  readonly seed: number
}

export function forAll<T>(
  arb: Arbitrary<T>,
  predicate: (value: T) => void | boolean,
  options: ForAllOptions = {},
): PropertyReport {
  const seed = options.seed ?? 0x517cc1b7
  const runs = options.runs ?? 200
  const maxShrinks = options.maxShrinks ?? 200
  const rng = createPrng(seed)

  const syncOnlyMessage = 'forAll predicate must be synchronous (returned a thenable); run async code in an explicit awaited loop instead'
  const check = (value: T): Error | undefined => {
    try {
      const result = predicate(value)
      if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as { then?: unknown }).then === 'function') {
        void Promise.resolve(result).catch(() => undefined)
        return new Error(syncOnlyMessage)
      }
      if (result === false) return new Error('predicate returned false')
      return undefined
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err))
    }
  }

  for (let i = 0; i < runs; i += 1) {
    const size = Math.min(100, 1 + Math.floor((i * 100) / Math.max(1, runs)))
    let failing = arb.generate(rng, size)
    let failure = check(failing)
    if (failure !== undefined && failure.message === syncOnlyMessage) throw failure
    if (failure === undefined) continue

    let shrinks = 0
    if (arb.shrink !== undefined) {
      let improved = true
      while (improved && shrinks < maxShrinks) {
        improved = false
        for (const candidate of arb.shrink(failing)) {
          shrinks += 1
          const nextErr = check(candidate)
          if (nextErr !== undefined && nextErr.message === syncOnlyMessage) throw nextErr
          if (nextErr !== undefined) {
            failing = candidate
            failure = nextErr
            improved = true
            break
          }
          if (shrinks >= maxShrinks) break
        }
      }
    }

    const rendered = safeRender(failing)
    const error = new Error(
      `Property failed after ${i + 1} run(s) (seed=${seed}, shrinks=${shrinks})\nCounterexample: ${rendered}\nCause: ${failure.message}`,
    )
    error.cause = failure
    throw error
  }

  return { passed: runs, seed }
}

function safeRender(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v: unknown) => {
      if (typeof v === 'bigint') return `${v}n`
      if (v instanceof Uint8Array) return `Uint8Array(${v.length})[${Array.from(v.subarray(0, 16)).join(',')}]`
      if (typeof v === 'number' && !Number.isFinite(v)) return String(v)
      return v
    })
  } catch {
    return String(value)
  }
}

export const arb = {
  integer(min: number, max: number): Arbitrary<number> {
    return {
      generate: (rng) => rng.int(min, max),
      *shrink(value) {
        if (!Number.isFinite(value)) return
        const target = min <= 0 && max >= 0 ? 0 : min
        if (value === target) return
        yield target
        let step = Math.trunc((value - target) / 2)
        while (step !== 0) {
          yield value - step
          step = Math.trunc(step / 2)
        }
      },
    }
  },

  boolean(): Arbitrary<boolean> {
    return {
      generate: (rng) => rng.bool(),
      *shrink(value) {
        if (value) yield false
      },
    }
  },

  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    return {
      generate: (rng) => rng.pick(values),
      *shrink(value) {
        if (values.length > 0 && value !== values[0]) yield values[0]!
      },
    }
  },

  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    const objectBranches = new WeakMap<object, number>()
    const primitiveBranches = new Map<string, number>()
    const keyOf = (value: T): string => typeof value + ':' + String(value)
    return {
      generate(rng, size) {
        const index = rng.int(0, arbs.length - 1)
        const value = arbs[index]!.generate(rng, size)
        if (value !== null && typeof value === 'object') objectBranches.set(value, index)
        else {
          if (primitiveBranches.size >= 4096) primitiveBranches.clear()
          primitiveBranches.set(keyOf(value), index)
        }
        return value
      },
      *shrink(value) {
        const index = value !== null && typeof value === 'object'
          ? objectBranches.get(value)
          : primitiveBranches.get(keyOf(value))
        if (index === undefined) return
        const branch = arbs[index]
        if (branch?.shrink === undefined) return
        for (const candidate of branch.shrink(value)) {
          if (candidate !== null && typeof candidate === 'object') objectBranches.set(candidate, index)
          else {
            if (primitiveBranches.size >= 4096) primitiveBranches.clear()
            primitiveBranches.set(keyOf(candidate), index)
          }
          yield candidate
        }
      },
    }
  },

  string(alphabet: string, minLen = 0, maxLen = 32): Arbitrary<string> {
    return {
      generate(rng, size) {
        const hi = Math.max(minLen, Math.min(maxLen, minLen + Math.floor((size / 100) * (maxLen - minLen)) + 4))
        const len = rng.int(minLen, hi)
        let out = ''
        for (let i = 0; i < len; i += 1) out += alphabet[rng.int(0, alphabet.length - 1)]!
        return out
      },
      *shrink(value) {
        if (value.length <= minLen) return
        if (minLen === 0) yield ''
        const half = Math.max(minLen, Math.floor(value.length / 2))
        if (half < value.length) {
          yield value.slice(0, half)
          yield value.slice(value.length - half)
        }
        for (let i = 0; i < value.length && i < 16; i += 1) {
          const next = value.slice(0, i) + value.slice(i + 1)
          if (next.length >= minLen) yield next
        }
      },
    }
  },

  bytes(minLen = 0, maxLen = 256): Arbitrary<Uint8Array> {
    return {
      generate(rng, size) {
        const hi = Math.max(minLen, Math.min(maxLen, minLen + Math.floor((size / 100) * (maxLen - minLen)) + 8))
        const len = rng.int(minLen, hi)
        const out = new Uint8Array(len)
        for (let i = 0; i < len; i += 1) out[i] = rng.int(0, 255)
        return out
      },
      *shrink(value) {
        if (value.length <= minLen) return
        const half = Math.max(minLen, Math.floor(value.length / 2))
        if (half < value.length) yield value.subarray(0, half)
      },
    }
  },

  array<T>(item: Arbitrary<T>, minLen = 0, maxLen = 24): Arbitrary<T[]> {
    return {
      generate(rng, size) {
        const hi = Math.max(minLen, Math.min(maxLen, minLen + Math.floor((size / 100) * (maxLen - minLen)) + 3))
        const len = rng.int(minLen, hi)
        const out: T[] = []
        for (let i = 0; i < len; i += 1) out.push(item.generate(rng, size))
        return out
      },
      *shrink(value) {
        if (value.length <= minLen) return
        if (minLen === 0) yield []
        const half = Math.max(minLen, Math.floor(value.length / 2))
        if (half < value.length) yield value.slice(0, half)
        for (let i = 0; i < value.length && i < 12; i += 1) {
          const next = [...value.slice(0, i), ...value.slice(i + 1)]
          if (next.length >= minLen) yield next
        }
      },
    }
  },

  record<S extends Record<string, Arbitrary<unknown>>>(
    shape: S,
  ): Arbitrary<{ [K in keyof S]: S[K] extends Arbitrary<infer V> ? V : never }> {
    const keys = Object.keys(shape) as Array<keyof S>
    return {
      generate(rng, size) {
        const out = {} as { [K in keyof S]: S[K] extends Arbitrary<infer V> ? V : never }
        for (const key of keys) {
          out[key] = shape[key]!.generate(rng, size) as (typeof out)[typeof key]
        }
        return out
      },
      *shrink(value) {
        for (const key of keys) {
          const child = shape[key]!
          if (child.shrink === undefined) continue
          for (const shrunk of child.shrink(value[key])) {
            yield { ...value, [key]: shrunk }
          }
        }
      },
    }
  },

  map<A, B>(base: Arbitrary<A>, fn: (value: A) => B): Arbitrary<B> {
    const recent: Array<{ source: A; mapped: B }> = []
    return {
      generate(rng, size) {
        const source = base.generate(rng, size)
        const mapped = fn(source)
        recent.push({ source, mapped })
        if (recent.length > 512) recent.shift()
        return mapped
      },
      *shrink(value) {
        if (base.shrink === undefined) return
        for (let i = recent.length - 1; i >= 0; i -= 1) {
          const entry = recent[i]!
          if (!Object.is(entry.mapped, value)) continue
          const source = entry.source
          for (const nextSource of base.shrink(source)) {
            let mapped: B
            try { mapped = fn(nextSource) } catch { continue }
            recent.push({ source: nextSource, mapped })
            if (recent.length > 512) recent.shift()
            yield mapped
          }
          return
        }
      },
    }
  },
}
