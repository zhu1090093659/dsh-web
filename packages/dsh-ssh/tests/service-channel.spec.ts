import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SshEngine } from '../src/engine.ts'
import { createService } from '../src/index.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'
import { TEST_PASSWORD, TEST_USER, TestSshServer } from './helpers/ssh-server.ts'

describe('dshSsh openChannel', () => {
  it('operator\'s sibling plugin exchanges lines on one long-lived channel and releases its pool slot on close', async () => {
    // Given a test SSH server exposing echo-lines and a dshSsh face over a real engine
    const server = await TestSshServer.start()
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-service-channel-'))
    const store = new HostStore(join(dir, 'store.json'), join(dir, 'ssh-config'), createTestSecretVault())
    store.create({
      alias: 'channel',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: TEST_PASSWORD },
    })
    const engine = new SshEngine(store)
    try {
      const face = createService(engine)

      // When the dependent opens a channel, writes two lines and reads the echoes
      const channel = await face.openChannel('channel', 'echo-lines')
      let received = ''
      let notify: (() => void) | undefined
      channel.onData((chunk) => {
        received += chunk.toString('utf8')
        notify?.()
      })
      const waitFor = (expected: string): Promise<void> => {
        if (received.includes(expected)) return Promise.resolve()
        return new Promise((resolve) => {
          notify = () => {
            if (!received.includes(expected)) return
            notify = undefined
            resolve()
          }
        })
      }
      channel.write('ping\n')
      await waitFor('ping\n')
      channel.write('pong\n')
      await waitFor('ping\npong\n')

      // Then the one channel echoed both lines on the pooled connection while holding one slot
      expect(received).toBe('ping\npong\n')
      expect(server.connectCount).toBe(1)
      expect(engine.pool.get('channel')?.inFlight).toBe(1)

      // When the channel closes, it reports closed and releases the pool slot
      const closed = new Promise<void>((resolve) => { channel.onClose(() => resolve()) })
      channel.close()
      await closed
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(channel.closed).toBe(true)
      expect(engine.pool.get('channel')?.inFlight).toBe(0)
    } finally {
      engine.dispose()
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('operator\'s sibling plugin sees an aborted openChannel signal refuse to open a channel', async () => {
    // Given a dshSsh face over a real engine and a signal that is already aborted
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-service-channel-abort-'))
    const store = new HostStore(join(dir, 'store.json'), join(dir, 'ssh-config'), createTestSecretVault())
    store.create({
      alias: 'channel',
      host: '127.0.0.1',
      port: 1,
      user: TEST_USER,
      auth: { kind: 'password', password: TEST_PASSWORD },
    })
    const engine = new SshEngine(store)
    const abort = new AbortController()
    abort.abort()
    try {
      const face = createService(engine)

      // When the dependent asks for a channel with that signal
      const opening = face.openChannel('channel', 'echo-lines', { signal: abort.signal })

      // Then the signal reached the engine before any connection was made
      await expect(opening).rejects.toThrow('command cancelled by the caller')
      expect(engine.pool.size).toBe(0)
    } finally {
      engine.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
