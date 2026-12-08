// AsyncLocalStorage keeps the HMR transaction mark across timers unless work is explicitly detached.
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it } from 'vitest'
import { runDetached } from '../src/host/detached-work.ts'

const transaction = new AsyncLocalStorage<string>()

function tick(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve) })
}

describe('detaching the set-enabled write from the HMR transaction (issue #1816)', () => {
  it('operator sees a plain deferral still carry the transaction mark', async () => {
    // Given a mutation that holds an exclusive transaction
    // When it defers the write with a bare setImmediate
    // Then the deferred work still observes the transaction, which is why
    const observed: Array<string | undefined> = []
    await new Promise<void>((resolve) => {
      transaction.run('mutation', () => {
        setImmediate(() => {
          observed.push(transaction.getStore())
          resolve()
        })
      })
    })
    expect(observed).toEqual(['mutation'])
  })

  it('operator sees the detached scheduler start without the transaction mark', async () => {
    // Given a mutation that holds an exclusive transaction
    // When it schedules the write through runDetached
    // Then the scheduled work observes no transaction at all
    const observed: Array<string | undefined> = []
    await new Promise<void>((resolve) => {
      transaction.run('mutation', () => {
        runDetached(() => setImmediate(() => {
          observed.push(transaction.getStore())
          resolve()
        }))
      })
    })
    expect(observed).toEqual([undefined])
  })

  it('operator sees work deferred from detached work stay detached', async () => {
    // Given detached work that itself defers again
    // When the inner deferral runs
    // Then it inherits the detached context rather than the transaction, so a
    const observed: Array<string | undefined> = []
    await new Promise<void>((resolve) => {
      transaction.run('mutation', () => {
        runDetached(() => setImmediate(() => {
          observed.push(transaction.getStore())
          setImmediate(() => {
            observed.push(transaction.getStore())
            resolve()
          })
        }))
      })
    })
    expect(observed).toEqual([undefined, undefined])
  })

  it('operator keeps the transaction on the caller after scheduling detached work', async () => {
    // Given a mutation holding its transaction
    // When it schedules a detached write
    // Then the caller still sees its own transaction: detaching the write must
    const seen: Array<string | undefined> = []
    await new Promise<void>((resolve) => {
      transaction.run('mutation', () => {
        runDetached(() => setImmediate(() => { resolve() }))
        seen.push(transaction.getStore())
      })
    })
    await tick()
    expect(seen).toEqual(['mutation'])
  })
})
