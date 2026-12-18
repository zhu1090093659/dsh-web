import { describe, expect, it } from 'vitest'
import { mountOnce } from '../src/mount-once.ts'

interface FakeContext {
  effect: (callback: () => unknown) => void
  dispose?: () => void
}

function createContext(): FakeContext {
  const context: FakeContext = {
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') context.dispose = disposer as () => void
    },
  }
  return context
}

describe('ssh mount-once replay properties', () => {
  it('operator mounting the same package twice while the holder lives sees one run and a replay after release', async () => {
    // Given a package guard and two contexts where the first mount stays alive
    const packageName = 'pbt-mount-replay-1'
    const calls: string[] = []
    const mounted = mountOnce(packageName, (context: FakeContext, tag: string) => {
      void context
      calls.push(tag)
      return tag
    })
    const first = createContext()
    const second = createContext()
    // When the second mount is refused while the first holder lives and the holder then releases
    mounted(first, 'first')
    mounted(second, 'second')
    expect(calls).toEqual(['first'])
    first.dispose?.()
    await Promise.resolve()
    // Then the refused mount replays once the name is free and releases cleanly afterwards
    expect(calls).toEqual(['first', 'second'])
    second.dispose?.()
    const third = createContext()
    mounted(third, 'third')
    expect(calls).toEqual(['first', 'second', 'third'])
    third.dispose?.()
  })

  it('operator disposing a waiting mount before the holder releases sees no replay into the dead context', async () => {
    // Given a holder and a refused waiter whose own fiber disposes first
    const packageName = 'pbt-mount-dead-waiter-1'
    const calls: string[] = []
    const mounted = mountOnce(packageName, (context: FakeContext, tag: string) => {
      void context
      calls.push(tag)
      return tag
    })
    const first = createContext()
    const second = createContext()
    mounted(first, 'first')
    mounted(second, 'second')
    // When the waiting fiber disposes and only then the holder releases
    second.dispose?.()
    first.dispose?.()
    await Promise.resolve()
    // Then the dead waiter never runs and a later mount takes the free name
    expect(calls).toEqual(['first'])
    const third = createContext()
    mounted(third, 'third')
    expect(calls).toEqual(['first', 'third'])
    third.dispose?.()
  })

  it('operator whose mount body throws has the name released so the next mount still runs', () => {
    // Given a first mount whose body throws
    const packageName = 'pbt-mount-throw-1'
    const mounted = mountOnce(packageName, (context: FakeContext, shouldThrow: boolean) => {
      void context
      if (shouldThrow) throw new Error('mount body failed')
      return true
    })
    const first = createContext()
    // When the throwing mount finishes and another mount follows
    expect(() => mounted(first, true)).toThrow('mount body failed')
    const calls: boolean[] = []
    const second = mountOnce(packageName, (context: FakeContext, value: boolean) => {
      void context
      calls.push(value)
      return value
    })
    // Then the failed holder released the name and the next mount runs normally
    second(createContext(), false)
    expect(calls).toEqual([false])
  })
})