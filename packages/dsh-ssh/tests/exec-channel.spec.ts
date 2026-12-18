import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SshEngine } from '../src/engine.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'
import { TEST_PASSWORD, TEST_USER, TestSshServer } from './helpers/ssh-server.ts'

describe('SSH engine persistent exec channel', () => {
  it('operator exchanges lines over one long-lived channel and releases the pooled slot on close', async () => {
    // Given an SSH test server exposing an echo-lines command and a configured host
    const server = await TestSshServer.start()
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-channel-'))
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
      // When opening a channel, writing a line, and reading the echoed bytes
      const channel = await engine.openExecChannel('channel', 'echo-lines')
      let received = ''
      const gotPing = new Promise<void>((resolve) => {
        channel.onData((chunk) => {
          received += chunk.toString('utf8')
          if (received.includes('ping\n')) resolve()
        })
      })
      channel.write('ping\n')
      await gotPing
      // Then the channel is open on the pooled connection and close releases its in-flight slot
      expect(received).toBe('ping\n')
      expect(server.connectCount).toBe(1)
      expect(engine.pool.get('channel')?.inFlight).toBe(1)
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
})
