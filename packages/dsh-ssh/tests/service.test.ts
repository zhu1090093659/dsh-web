/** Mount the plugin and a dependent in a real cordis registry to observe the published and withdrawn service. */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { Config, createApply } from '../src/index.ts'
import type { HostPayload } from '../src/protocol.ts'
import { DSH_SSH_API_VERSION, DSH_SSH_SERVICE, type DshSshService } from '../src/service.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault, memorySecretKeyStore } from './helpers/secret-vault.ts'
import { TEST_PASSWORD, TEST_USER, TestSshServer } from './helpers/ssh-server.ts'
import { TestSshd } from './helpers/sshd.ts'

/** Symbol protocol the loader uses to commit volatile values. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')


const PUBLIC_HOST_FIELDS = [
  'alias', 'auth', 'createdAt', 'description', 'environment', 'forwardAgent',
  'host', 'keyReady', 'location', 'port', 'proxyJump', 'tags', 'updatedAt', 'user',
]


const PRIVATE_HOST_FIELDS = ['agentPath', 'keyPath', 'passphrase', 'password', 'proxyCommand']


interface DependentRecord {

  service: DshSshService | undefined

  loads: number

  releases: number
}


interface FakeSurfaces {
  tools: string[]
}


const teardowns: Array<() => unknown> = []

const homes: string[] = []

const originalDshHome = process.env.DSH_HOME
const testSecretVault = createTestSecretVault(memorySecretKeyStore())
const apply = createApply(() => new HostStore(undefined, undefined, testSecretVault))

/** Track cleanup so a failed assertion still releases fibers, servers, and temp directories. */
function track(teardown: () => unknown): void {
  teardowns.push(teardown)
}





function useDshHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ssh-service-'))
  homes.push(home)
  process.env.DSH_HOME = home
  return home
}





function seedHost(payload: HostPayload): void {
  new HostStore(undefined, undefined, testSecretVault).create(payload)
}






function provideHostServices(root: Context, surfaces: FakeSurfaces): void {
  root.provide('webServer', {
    register: () => () => undefined,
    registerUpgrade: () => () => undefined,
  } as never)
  root.provide('tools', {
    register: (tool: { name: string }) => {
      surfaces.tools.push(tool.name)
      return () => {
        const at = surfaces.tools.indexOf(tool.name)
        if (at >= 0) surfaces.tools.splice(at, 1)
      }
    },
  } as never)
  root.provide('systemPrompt', { section: () => () => undefined } as never)
}







async function mountPlugin(root: Context, config: unknown): Promise<{ ctx: Context; dispose: () => Promise<void> }> {
  const fiber = root.plugin(apply, config as never)
  await settle()
  return {
    ctx: fiber.ctx,
    dispose: async () => {
      await fiber.dispose()
      await settle()
    },
  }
}








function mountDependent(root: Context, record: DependentRecord): { dispose: () => Promise<void> } {
  const fiber = root.inject([DSH_SSH_SERVICE], (scoped) => {
    record.service = scoped.dshSsh
    record.loads += 1
    return () => {
      record.service = undefined
      record.releases += 1
    }
  })
  return {
    dispose: async () => {
      await fiber.dispose()
      await settle()
    },
  }
}





function dependentRecord(): DependentRecord {
  return { service: undefined, loads: 0, releases: 0 }
}





async function settle(turns = 16): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
}






function publishedService(record: DependentRecord): DshSshService {
  if (record.service === undefined) throw new Error('the dependent scope never received the dshSsh service')
  return record.service
}







async function mountBoth(root: Context, surfaces: FakeSurfaces, config: unknown = Config({})): Promise<{
  plugin: { ctx: Context; dispose: () => Promise<void> }
  record: DependentRecord
}> {
  const plugin = await mountPlugin(root, config)
  track(() => plugin.dispose())
  const record = dependentRecord()
  const dependent = mountDependent(root, record)
  track(() => dependent.dispose())
  await settle()
  return { plugin, record }
}

describe('dshSsh service', () => {
  it('operator\'s sibling plugin resolves dshSsh through ctx.inject and drives the configured host', async () => {

    // Given a host machine in this machine's store and a host process serving the plugin's surfaces
    useDshHome()
    const root = new Context()
    provideHostServices(root, { tools: [] })
    const server = await TestSshServer.start()
    track(() => server.stop())
    seedHost({
      alias: 'build-box',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: TEST_PASSWORD },
      description: 'nightly builder',
      environment: 'staging',
      tags: ['build'],
      location: 'lab',
    })
    const { record } = await mountBoth(root, { tools: [] })


    // When the dependent reads the inventory and runs a command through the service
    const face = publishedService(record)
    const hosts = face.hosts.list()
    const found = face.hosts.find('build-box')
    const result = await face.exec('build-box', 'echo hello', { timeoutMs: 10_000 })


    // Then it sees the operator's host and the command ran over the shared pool
    expect(hosts.map(host => host.alias)).toEqual(['build-box'])
    expect(found).toEqual(hosts[0])
    expect(result.success).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('hello\n')
    expect(face.apiVersion).toBe(DSH_SSH_API_VERSION)
    expect(Object.keys(face).sort()).toEqual(['apiVersion', 'download', 'exec', 'hosts', 'openChannel', 'upload'])
    expect(typeof face.openChannel).toBe('function')
    expect(face.hosts.find('never-configured')).toBeUndefined()
  })

  it('operator\'s sibling plugin cannot reach a host the operator never configured', async () => {

    // Given an empty store and a running plugin
    useDshHome()
    const root = new Context()
    provideHostServices(root, { tools: [] })
    const { record } = await mountBoth(root, { tools: [] })


    // When the dependent reads the inventory and resolves any alias
    const face = publishedService(record)


    // Then the inventory is empty and no alias resolves
    expect(face.hosts.list()).toEqual([])
    expect(face.hosts.find('build-box')).toBeUndefined()
  })

  it('operator\'s sibling plugin never receives credentials or the ProxyCommand text', async () => {

    // Given hosts using a password, an encrypted key and an agent, one of them behind a ProxyCommand
    useDshHome()
    const root = new Context()
    provideHostServices(root, { tools: [] })
    seedHost({
      alias: 'password-host',
      host: '10.0.0.1',
      port: 22,
      user: 'root',
      auth: { kind: 'password', password: 'hunter2-secret' },
      description: 'password auth',
      environment: 'production',
      tags: ['web'],
      location: 'dc-a',
    })
    seedHost({
      alias: 'key-host',
      host: '10.0.0.2',
      port: 2222,
      user: 'deploy',
      auth: { kind: 'key', keyPath: '/home/operator/.ssh/id_ed25519', passphrase: 'keypassphrase-secret' },
      description: 'key auth',
      environment: 'production',
      tags: ['db'],
      location: 'dc-b',
    })
    seedHost({
      alias: 'proxy-host',
      host: '10.0.0.3',
      port: 22,
      user: 'ops',
      auth: { kind: 'agent', agentPath: 'SSH_AUTH_SOCK' },
      proxyCommand: 'corp-vpn proxy %h %p %r --token bastion-token-secret',
      description: 'through the bastion',
      environment: 'production',
      tags: ['internal'],
      location: 'dc-c',
    })
    // The store projection carries ProxyCommand, so the service face itself must strip it.
    const store = new HostStore(undefined, undefined, testSecretVault)
    const stored = store.list().map(entry => store.summarize(entry))
    expect(stored.some(host => host.proxyCommand?.includes('bastion-token-secret') === true)).toBe(true)
    const { record } = await mountBoth(root, { tools: [] })


    // When the dependent reads the whole inventory
    const face = publishedService(record)
    const hosts = face.hosts.list()
    const serialized = JSON.stringify(hosts)


    // Then every host carries exactly the public field set and no secret value rides along
    expect(hosts.map(host => host.alias)).toEqual(['password-host', 'key-host', 'proxy-host'])
    for (const host of hosts) expect(Object.keys(host).sort()).toEqual(PUBLIC_HOST_FIELDS)
    for (const host of hosts) {
      for (const field of PRIVATE_HOST_FIELDS) expect(Object.hasOwn(host, field)).toBe(false)
    }
    for (const secret of ['hunter2-secret', 'keypassphrase-secret', 'id_ed25519', 'bastion-token-secret', 'corp-vpn']) {
      expect(serialized.includes(secret)).toBe(false)
    }
    expect(hosts[0]?.auth).toBe('password')
    expect(hosts[1]?.auth).toBe('key')
    expect(hosts[1]?.keyReady).toBe(false)
    expect(hosts[2]?.auth).toBe('agent')
  })

  it('operator unloading dsh-ssh withdraws the service and releases the dependent scope', async () => {

    // Given a running plugin whose service a sibling plugin has loaded
    useDshHome()
    const root = new Context()
    const surfaces: FakeSurfaces = { tools: [] }
    provideHostServices(root, surfaces)
    const { plugin, record } = await mountBoth(root, surfaces)
    expect(record.loads).toBe(1)
    expect(record.releases).toBe(0)


    // When dsh-ssh is unloaded
    await plugin.dispose()


    // Then the service left the registry and the dependent scope was released
    expect(record.releases).toBe(1)
    expect(record.service).toBeUndefined()
    expect(root.get(DSH_SSH_SERVICE)).toBeUndefined()
    expect(surfaces.tools).toEqual([])
  })

  it('operator turning the master switch off withdraws the service and turning it back on restores it', async () => {

    // Given a running instance whose service a sibling plugin has loaded
    useDshHome()
    const root = new Context()
    const surfaces: FakeSurfaces = { tools: [] }
    provideHostServices(root, surfaces)
    const config = Config({})
    const { plugin, record } = await mountBoth(root, surfaces, config)
    expect(record.loads).toBe(1)
    const reference = config.enabled as unknown as Record<symbol, (next: boolean) => void>


    // When the operator turns the plugin off and the loader commits that edit
    reference[VOLATILE_WRITE](false)
    plugin.ctx.emit('loader/volatile-update', [['enabled']])
    await settle()


    // Then the service is withdrawn with the rest of the surfaces and the dependent is released
    expect(record.releases).toBe(1)
    expect(record.service).toBeUndefined()
    expect(root.get(DSH_SSH_SERVICE)).toBeUndefined()
    expect(surfaces.tools).toEqual([])


    reference[VOLATILE_WRITE](true)
    plugin.ctx.emit('loader/volatile-update', [['enabled']])
    await settle()


    expect(record.loads).toBe(2)
    expect(publishedService(record).apiVersion).toBe(DSH_SSH_API_VERSION)
    expect(surfaces.tools).toHaveLength(6)
  })
})

describe('dshSsh provision stability', () => {
  it('operator changing an unrelated setting keeps the dependent scope and its face loaded', async () => {

    // Given a running instance whose service a sibling plugin has loaded
    useDshHome()
    const root = new Context()
    provideHostServices(root, { tools: [] })
    const config = Config({})
    const { plugin, record } = await mountBoth(root, { tools: [] }, config)
    const face = publishedService(record)


    // When the operator edits the terminal font, a field the service does not describe
    const font = config.terminalFontFamily as unknown as Record<symbol, (next: string) => void>
    font[VOLATILE_WRITE]('"SauceCodePro Nerd Font", monospace')
    plugin.ctx.emit('loader/volatile-update', [['terminalFontFamily']])
    await settle()


    // Then the same face is still served and the dependent was never unloaded
    expect(record.loads).toBe(1)
    expect(record.releases).toBe(0)
    expect(root.get(DSH_SSH_SERVICE)).toBe(face)
  })
})

describe.skipIf(process.platform === 'win32' || !existsSync('/usr/sbin/sshd'))('dshSsh transfers over a real sshd', () => {
  it('operator\'s sibling plugin uploads a file, reads it remotely, and downloads it back', async () => {

    // Given a real sshd host and a local file to move
    useDshHome()
    const root = new Context()
    provideHostServices(root, { tools: [] })
    const sshd = await TestSshd.start()
    track(() => sshd.stop())
    seedHost({
      alias: 'sshd-box',
      host: '127.0.0.1',
      port: sshd.port,
      user: process.env.USER ?? 'root',
      auth: { kind: 'key', keyPath: sshd.clientKey },
    })
    const localSource = join(sshd.root, 'payload.txt')
    const content = 'dshSsh transfer payload'
    writeFileSync(localSource, content, 'utf8')
    const remotePath = join(sshd.root, 'up', 'payload.txt')
    const localTarget = join(sshd.root, 'payload.back.txt')
    const { record } = await mountBoth(root, { tools: [] })


    // When the dependent uploads it, reads it through the pool, and downloads it back
    const face = publishedService(record)
    const uploaded = await face.upload('sshd-box', localSource, remotePath)
    const remote = await face.exec('sshd-box', 'cat ' + remotePath, { timeoutMs: 20_000 })
    const downloaded = await face.download('sshd-box', remotePath, localTarget)


    // Then both directions moved the whole file and the remote copy matches
    expect(uploaded.bytes).toBe(content.length)
    expect(remote.success).toBe(true)
    expect(remote.stdout).toBe(content)
    expect(downloaded.bytes).toBe(content.length)
    expect(readFileSync(localTarget, 'utf8')).toBe(content)
  })

  it('operator stopping the real sshd harness gets its stderr sink closed and sandbox removed before stop() settles', async () => {

    // Given a started sshd whose stderr is still piped into its diagnostics log
    const sshd = await TestSshd.start()
    track(() => sshd.stop())
    const sandbox = dirname(sshd.root)


    // When the harness is stopped and the teardown is awaited
    await sshd.stop()





    // Then the sandbox is already gone, which only holds when stop() closes the
    expect(existsSync(sandbox)).toBe(false)
  })
})

afterEach(async () => {
  for (const teardown of teardowns.splice(0).reverse()) await teardown()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
})
