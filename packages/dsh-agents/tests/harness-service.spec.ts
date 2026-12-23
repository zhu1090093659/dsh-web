import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsError } from '../src/core/errors.ts'
import { HarnessAdapterRegistry } from '../src/host/harness-adapter.ts'
import { HarnessHostService } from '../src/host/harness-service.ts'
import { SshHarnessRunner, type HarnessSshFace } from '../src/host/harness-ssh.ts'
import { fakeProfile, makeFakeSshFace, nodeAdapter, writeFakeCli } from './harness-helpers.ts'

const dirs: string[] = []
const services: HarnessHostService[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-harness-service-'))
  dirs.push(dir)
  return dir
}

function codeOf(action: () => unknown): string {
  try {
    action()
  } catch (error) {
    if (error instanceof AgentsError) return error.code
    throw error
  }
  throw new Error('the operation did not refuse')
}

async function asyncCodeOf(action: () => Promise<unknown>): Promise<string> {
  try {
    await action()
  } catch (error) {
    if (error instanceof AgentsError) return error.code
    throw error
  }
  throw new Error('the operation did not refuse')
}

interface Fixture {
  readonly dir: string
  readonly home: string
  readonly adapters: HarnessAdapterRegistry
  readonly service: HarnessHostService
  readonly ssh: HarnessSshFace
  readonly calls: string[]
}

function fixture(options: { withSsh?: boolean } = {}): Fixture {
  const dir = tempDir()
  const home = join(dir, 'remote-home')
  mkdirSync(home, { recursive: true })
  const script = writeFakeCli(dir)
  const adapters = new HarnessAdapterRegistry()
  adapters.register(nodeAdapter(script))
  const calls: string[] = []
  const ssh = makeFakeSshFace({ home, hosts: ['dev'], calls })
  const withSsh = options.withSsh === true
  const service = new HarnessHostService({
    dir,
    adapters,
    ...(withSsh ? { ssh: () => ssh } : {}),
    remote: new SshHarnessRunner({ ssh: () => withSsh ? ssh : undefined, pollIntervalMs: 5 }),
  })
  services.push(service)
  return { dir, home, adapters, service, ssh, calls }
}

afterEach(() => {
  for (const service of services.splice(0)) service.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('harness profile service', () => {
  it('operator saves a profile with a derived id, updates it in place and deletes it', () => {
    // Given a harness registry with one adapter, When a profile is created, renamed and deleted, Then the id survives the update and deletion answers harness-not-found afterwards.
    const { service } = fixture()
    const saved = service.save({ name: 'Claude Local', adapter: 'fake' })
    expect(saved.id).toBe('claude-local')
    expect(saved.enabled).toBe(true)
    expect(saved.transport).toBe('local')
    const updated = service.save({ id: 'claude-local', name: 'Renamed', adapter: 'fake', model: 'fast' })
    expect(updated.createdAt).toBe(saved.createdAt)
    expect(updated.name).toBe('Renamed')
    expect(service.profiles()).toHaveLength(1)
    service.delete('claude-local')
    expect(service.profiles()).toEqual([])
    expect(codeOf(() => service.delete('claude-local'))).toBe('harness-not-found')
  })

  it('operator creates a profile with an explicit id and keeps updating it afterwards', () => {
    // Given a valid unused profile id, When a draft names it on create, Then the profile keeps that id and a later save updates it.
    const { service } = fixture()
    const created = service.save({ id: 'claude-fast', name: 'Claude Fast', adapter: 'fake' })
    expect(created.id).toBe('claude-fast')
    const updated = service.save({ id: 'claude-fast', name: 'Claude Faster', adapter: 'fake', model: 'fast' })
    expect(updated).toMatchObject({ id: 'claude-fast', name: 'Claude Faster', model: 'fast', createdAt: created.createdAt })
    expect(service.profiles()).toHaveLength(1)
  })

  it('operator refuses an adapter that is not installed and an id that shadows a built-in tool', () => {
    // Given a registry holding only the fake adapter, When a draft names another adapter or the reserved id fork, Then both are refused with named codes.
    const { service } = fixture()
    expect(codeOf(() => service.save({ name: 'Missing', adapter: 'nope' }))).toBe('harness-adapter-unavailable')
    expect(codeOf(() => service.save({ name: 'Fork', adapter: 'fake', id: 'fork' }))).toBe('invalid-request')
  })

  it('operator saves an ssh profile only for a host the dsh-ssh registry knows', () => {
    // Given a served dsh-ssh face with host dev, When an ssh profile names ghost or dev, Then ghost is refused as unknown and dev is saved.
    const { service } = fixture({ withSsh: true })
    expect(codeOf(() => service.save({ name: 'Ghost', adapter: 'fake', transport: 'ssh', sshHost: 'ghost' }))).toBe('harness-ssh-host-unknown')
    const saved = service.save({ name: 'Remote', adapter: 'fake', transport: 'ssh', sshHost: 'dev' })
    expect(saved.sshHost).toBe('dev')
    expect(saved.transport).toBe('ssh')
  })

  it('operator can still edit or disable a profile after its adapter sub-plugin was removed', () => {
    // Given a saved profile whose adapter registration was disposed, When it is disabled in place, Then the edit succeeds and another missing adapter is refused.
    const dir = tempDir()
    const script = writeFakeCli(dir)
    const adapters = new HarnessAdapterRegistry()
    const unregister = adapters.register(nodeAdapter(script))
    const instance = new HarnessHostService({ dir, adapters })
    services.push(instance)
    const saved = instance.save({ name: 'Local', adapter: 'fake' })
    unregister()
    const disabled = instance.save({ id: saved.id, name: saved.name, adapter: 'fake', enabled: false })
    expect(disabled.enabled).toBe(false)
    expect(codeOf(() => instance.save({ id: saved.id, name: saved.name, adapter: 'missing' }))).toBe('harness-adapter-unavailable')
    expect(adapters.list()).toEqual([])
  })

  it('operator allows saving an ssh profile while dsh-ssh is absent and refuses its run later', async () => {
    // Given no dsh-ssh face, When an ssh profile is saved and then started, Then the save works and the start refuses as harness-ssh-unavailable.
    const { service } = fixture()
    const saved = service.save({ name: 'Remote', adapter: 'fake', transport: 'ssh', sshHost: 'dev' })
    expect(await asyncCodeOf(() => service.startRun(saved, { prompt: 'hi', cwd: '/' }))).toBe('harness-ssh-unavailable')
  })

  it('operator probes a local harness version and reports a missing command as harness-probe-failed', async () => {
    // Given a working and a missing local command, When each is probed, Then the version is returned and the missing one fails with the stable code.
    const { dir, service } = fixture()
    const saved = service.save({ name: 'Local', adapter: 'fake' })
    expect(await service.probe(saved.id)).toBe('fake-cli 1.2.3')
    const broken = service.save({ name: 'Broken', adapter: 'fake', command: join(dir, 'no-such-harness') })
    expect(await asyncCodeOf(() => service.probe(broken.id))).toBe('harness-probe-failed')
    expect(await asyncCodeOf(() => service.probe('ghost'))).toBe('harness-not-found')
  })

  it('operator discovers registered local CLIs with versions and unavailable diagnostics without saving profiles', async () => {
    // Given a registered working adapter and one whose default command does not exist, When the host discovers local environments, Then both results carry facts and the ledger stays unchanged.
    const { dir, adapters, service } = fixture()
    adapters.register({ ...nodeAdapter(join(dir, 'unused.mjs'), 'missing'), label: 'Missing CLI', defaultCommand: join(dir, 'no-such-discovery-command') })
    const results = await service.discover()
    expect(results).toEqual([
      { adapter: 'fake', label: 'Fake CLI', command: process.execPath, available: true, version: 'fake-cli 1.2.3' },
      expect.objectContaining({ adapter: 'missing', label: 'Missing CLI', available: false, error: expect.stringContaining('could not start') }),
    ])
    expect(service.profiles()).toEqual([])
  })

  it('operator runs a local harness with the prompt on stdin, the model flag and the profile environment', async () => {
    // Given a local profile with a model and environment, When it runs, Then the CLI echoes the prompt and model it received and sees the environment.
    const { dir, service } = fixture()
    const echo = service.save({ name: 'Echo', adapter: 'fake', model: 'fast' })
    const echoed = await (await service.startRun(echo, { prompt: 'hello', cwd: dir })).result
    expect(echoed).toMatchObject({ ok: true, text: 'echo:hello|model:fast' })
    const env = service.save({ name: 'Env', adapter: 'fake', args: ['--env'], env: { FAKE_HARNESS_ENV: 'yes' } })
    const fromEnv = await (await service.startRun(env, { prompt: 'x', cwd: dir })).result
    expect(fromEnv.text).toBe('yes')
    mkdirSync(join(dir, 'sub'))
    const cwd = service.save({ name: 'Cwd', adapter: 'fake', args: ['--cwd'], cwd: 'sub' })
    const ran = await (await service.startRun(cwd, { prompt: 'x', cwd: dir })).result
    expect(ran.text).toBe(join(dir, 'sub'))
  })

  it('operator sees a nonzero exit and an adapter-reported failure as failed runs', async () => {
    // Given a CLI that exits nonzero and one that reports failure in a zero exit, When run, Then both outcomes carry ok false and their diagnostic.
    const { dir, service } = fixture()
    const exited = service.save({ name: 'Exited', adapter: 'fake', args: ['--fail'] })
    const failed = await (await service.startRun(exited, { prompt: 'x', cwd: dir })).result
    expect(failed).toMatchObject({ ok: false })
    expect(failed.error).toContain('boom from fake')
    const reported = service.save({ name: 'Reported', adapter: 'fake', args: ['--fail-json'] })
    const refused = await (await service.startRun(reported, { prompt: 'x', cwd: dir })).result
    expect(refused).toMatchObject({ ok: false, error: 'reported failure' })
  })

  it('operator cancels a long-running harness and gets an aborted outcome', async () => {
    // Given a CLI that keeps running, When the run is cancelled, Then the handle result settles as aborted.
    const { dir, service } = fixture()
    const hanging = service.save({ name: 'Hang', adapter: 'fake', args: ['--hang'] })
    const handle = await service.startRun(hanging, { prompt: 'x', cwd: dir })
    const cancelling = handle.cancel()
    const outcome = await handle.result
    await cancelling
    expect(outcome).toMatchObject({ ok: false, aborted: true })
  })

  it('operator cancels tracked runs when the harness host disposes', async () => {
    // Given a runner whose handle stays pending until cancelled, When the harness host disposes, Then the handle is cancelled and its result settles aborted.
    const dir = tempDir()
    const adapters = new HarnessAdapterRegistry()
    adapters.register(nodeAdapter('/tmp/fake-cli.mjs'))
    let cancels = 0
    let resolveResult!: (outcome: { ok: boolean; text: string; aborted?: boolean; error?: string }) => void
    const pending = new Promise<{ ok: boolean; text: string; aborted?: boolean; error?: string }>((resolve) => { resolveResult = resolve })
    const runner = {
      start: async () => ({
        result: pending,
        cancel: async () => {
          cancels += 1
          resolveResult({ ok: false, text: '', aborted: true, error: 'cancelled' })
        },
      }),
      probe: async () => ({ ok: true, version: 'v' }),
    }
    const instance = new HarnessHostService({ dir, adapters, local: runner })
    services.push(instance)
    const profile = instance.save({ name: 'Local', adapter: 'fake' })
    const handle = await instance.startRun(profile, { prompt: 'x', cwd: dir })
    instance.dispose()
    const outcome = await handle.result
    expect(cancels).toBe(1)
    expect(outcome.aborted).toBe(true)
  })

  it('operator refuses to start a disabled profile', async () => {
    // Given a profile saved disabled, When it is started, Then the start refuses as harness-disabled.
    const { dir, service } = fixture()
    const saved = service.save({ name: 'Off', adapter: 'fake', enabled: false })
    expect(await asyncCodeOf(() => service.startRun(saved, { prompt: 'x', cwd: dir }))).toBe('harness-disabled')
  })
})

describe('ssh harness runner', () => {
  it('operator runs a harness on the ssh host, honours a remote working directory and reads its result', async () => {
    // Given an ssh profile naming host dev with a relative work directory, When it runs, Then the CLI executes with HOME as the ssh home and the result returns.
    const { home, service } = fixture({ withSsh: true })
    mkdirSync(join(home, 'work'))
    const remote = service.save({ name: 'Remote', adapter: 'fake', transport: 'ssh', sshHost: 'dev', model: 'fast' })
    const handle = await service.startRun(remote, { prompt: 'remote hello', cwd: '/local/path' })
    const outcome = await handle.result
    expect(outcome).toEqual({ ok: true, text: 'echo:remote hello|model:fast' })
    const workdir = service.save({ name: 'RemoteCwd', adapter: 'fake', transport: 'ssh', sshHost: 'dev', args: ['--cwd'], cwd: 'work' })
    const ran = await (await service.startRun(workdir, { prompt: 'x', cwd: '/local/path' })).result
    expect(ran).toEqual({ ok: true, text: join(home, 'work') })
  })

  it.runIf(process.platform !== 'win32')('operator cancels a remote harness run and receives an aborted outcome', async () => {
    // Given a hanging remote CLI, When the handle is cancelled, Then the result settles aborted.
    const { service } = fixture({ withSsh: true })
    const hanging = service.save({ name: 'RemoteHang', adapter: 'fake', transport: 'ssh', sshHost: 'dev', args: ['--hang'] })
    const handle = await service.startRun(hanging, { prompt: 'x', cwd: '/' })
    const cancelling = handle.cancel()
    const outcome = await handle.result
    await cancelling
    expect(outcome).toMatchObject({ ok: false, aborted: true })
  })

  it('operator prepares the remote directory with a private umask and uploads the launcher files', async () => {
    // Given an ssh profile, When it runs, Then the setup command sets umask 077 and the launcher files arrive through upload.
    const { service, calls } = fixture({ withSsh: true })
    const remote = service.save({ name: 'Remote', adapter: 'fake', transport: 'ssh', sshHost: 'dev' })
    const outcome = await (await service.startRun(remote, { prompt: 'hi', cwd: '/' })).result
    expect(outcome.ok).toBe(true)
    expect(calls.some(call => call.includes('umask 077'))).toBe(true)
    expect(calls.some(call => call.includes('upload'))).toBe(true)
  })

  it('operator sends a long quoted prompt through the uploaded prompt file without shell expansion', async () => {
    // Given an ssh profile and a long prompt containing quotes and command substitutions, When it runs, Then the CLI receives the prompt verbatim.
    const { service } = fixture({ withSsh: true })
    const remote = service.save({ name: 'RemoteQuote', adapter: 'fake', transport: 'ssh', sshHost: 'dev' })
    const prompt = "--explain $(touch /tmp/dsh-should-not-exist) 'quote' " + 'y'.repeat(60_000)
    const outcome = await (await service.startRun(remote, { prompt, cwd: '/' })).result
    expect(outcome.ok).toBe(true)
    expect(outcome.text).toBe('echo:' + prompt + '|model:')
  })

  it('operator settles an ssh run when the connection dies during the log fetch', async () => {
    // Given an ssh face whose log fetch throws, When the run exits, Then the result settles with a log diagnostic and cancel resolves.
    const dir = tempDir()
    const home = join(dir, 'remote-home')
    mkdirSync(home, { recursive: true })
    const script = writeFakeCli(dir)
    const adapters = new HarnessAdapterRegistry()
    adapters.register(nodeAdapter(script))
    const base = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })
    const face: HarnessSshFace = {
      ...base,
      exec: async (alias, command, options) => {
        if (command.startsWith('tail -c')) throw new Error('simulated ssh connection lost')
        return await base.exec(alias, command, options)
      },
    }
    const instance = new HarnessHostService({
      dir,
      adapters,
      ssh: () => face,
      remote: new SshHarnessRunner({ ssh: () => face, pollIntervalMs: 5 }),
    })
    services.push(instance)
    const profile = instance.save({ name: 'Remote', adapter: 'fake', transport: 'ssh', sshHost: 'dev' })
    const handle = await instance.startRun(profile, { prompt: 'hi', cwd: '/' })
    const outcome = await handle.result
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('stdout log could not be read')
    await handle.cancel()
  })

  it.runIf(process.platform !== 'win32')('operator times out an ssh harness run when the profile sets a timeout', async () => {
    // Given a hanging remote CLI with a short timeout, When it runs, Then the outcome reports the timeout.
    const { service } = fixture({ withSsh: true })
    const hanging = service.save({ name: 'RemoteTimeout', adapter: 'fake', transport: 'ssh', sshHost: 'dev', args: ['--hang'], timeoutMs: 150 })
    const outcome = await (await service.startRun(hanging, { prompt: 'x', cwd: '/' })).result
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('timed out after 150 ms')
  })

  it('operator reads an ssh stdout log larger than one transport call through base64 slices', async () => {
    // Given a remote CLI that prints a 2.5 MB JSON envelope, When the run exits, Then the whole text arrives through multiple chunks.
    const { service } = fixture({ withSsh: true })
    const big = service.save({ name: 'RemoteBig', adapter: 'fake', transport: 'ssh', sshHost: 'dev', args: ['--big'] })
    const outcome = await (await service.startRun(big, { prompt: 'x', cwd: '/' })).result
    expect(outcome.ok).toBe(true)
    expect(outcome.text.length).toBe(2_500_000)
  })

  it.runIf(process.platform !== 'win32')('operator kills the remote process group when three status polls fail', async () => {
    // Given an ssh face whose status polls keep failing, When the third poll fails, Then the runner sends TERM and reports the poll failure.
    const dir = tempDir()
    const home = join(dir, 'remote-home')
    mkdirSync(home, { recursive: true })
    const script = writeFakeCli(dir)
    const adapters = new HarnessAdapterRegistry()
    adapters.register(nodeAdapter(script))
    const calls: string[] = []
    const base = makeFakeSshFace({ home, hosts: ['dev'], calls })
    const face: HarnessSshFace = {
      ...base,
      exec: async (alias, command, options) => {
        if (command.includes('state=')) return { success: false, exitCode: 1, timedOut: false, stdout: '', stderr: 'connection glitch' }
        return await base.exec(alias, command, options)
      },
    }
    const instance = new HarnessHostService({ dir, adapters, ssh: () => face, remote: new SshHarnessRunner({ ssh: () => face, pollIntervalMs: 5 }) })
    services.push(instance)
    const profile = instance.save({ name: 'Remote', adapter: 'fake', transport: 'ssh', sshHost: 'dev', args: ['--hang'] })
    const outcome = await (await instance.startRun(profile, { prompt: 'x', cwd: '/' })).result
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('status poll failed')
    expect(calls.some(call => call.includes('kill -TERM'))).toBe(true)
  })

  it('operator probes an ssh harness and refuses an unknown host at start', async () => {
    // Given an ssh profile, When it is probed and when a profile names an unknown host, Then the probe returns the remote version and the start refuses.
    const { service } = fixture({ withSsh: true })
    const remote = service.save({ name: 'Remote', adapter: 'fake', transport: 'ssh', sshHost: 'dev', args: ['--fail'] })
    expect(await service.probe(remote.id)).toBe('fake-cli 1.2.3')
    const unknown = fakeProfile({ id: 'ghost', adapter: 'fake', transport: 'ssh', sshHost: 'ghost' })
    expect(await asyncCodeOf(() => service.startRun(unknown, { prompt: 'x', cwd: '/' }))).toBe('harness-ssh-host-unknown')
  })

  it('operator times out a local harness run when the profile sets a timeout', async () => {
    // Given a hanging local CLI with a short timeout, When it runs, Then the outcome reports the timeout instead of hanging.
    const { dir, adapters } = fixture()
    const script = writeFakeCli(dir)
    const profile = fakeProfile({ id: 'timeout', adapter: 'fake', args: ['--hang'], timeoutMs: 80 })
    const { LocalHarnessRunner } = await import('../src/host/harness-local.ts')
    const runner = new LocalHarnessRunner()
    const handle = await runner.start(profile, nodeAdapter(script), { prompt: 'x', cwd: dir })
    const outcome = await handle.result
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toContain('timed out')
    expect(adapters.list()).toHaveLength(1)
  })
})
