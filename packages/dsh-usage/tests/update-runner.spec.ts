import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { USAGE_UPDATE_NEGATIVE_CACHE_MS, UsagePrefetcher, UsageUpdateCoordinator, resolvePnpmInvocation, type CommandRunner, type NativePluginManagerLike } from '../src/host/update-service.ts'
import { UsageUpdateRunner, type UsageApplyJob } from '../src/host/update-runner.ts'
import { USAGE_API_PREFIX, makeUsageApplyRoute, makeUsageUpdateRoute } from '../src/host/routes.ts'
import { isLoopbackRequest } from '../src/host/loopback.ts'

const TARGET = '@linxin666/dsh-web-all'
const OTHER_PKG = '@linxin666/dsh-usage'
const HOST_CTX = { get: () => undefined } as never

const tempDirs: string[] = []
const servers: Server[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function flushMicrotasks(rounds = 40): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve()
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

function makeProfileDir(): string {
  const dir = join(makeTempDir('dsh-usage-prof-'), 'profile')
  mkdirSync(dir, { recursive: true })
  writeJsonFile(join(dir, 'package.json'), {
    name: 'dsh-profile-web',
    private: true,
    dependencies: { [TARGET]: '0.4.36' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', TARGET, '@linxin666/dsh-other'] } },
  })
  writeJsonFile(join(dir, 'node_modules', ...TARGET.split('/'), 'package.json'), { name: TARGET, version: '0.4.36' })
  return dir
}

function setDiskInstalledVersion(profileDir: string, target: string, version: string): void {
  writeJsonFile(join(profileDir, 'node_modules', ...target.split('/'), 'package.json'), { name: target, version })
  const manifestPath = join(profileDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
  manifest.dependencies[target] = version
  writeJsonFile(manifestPath, manifest)
}

function readBundles(profileDir: string): string[] {
  const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }
  return manifest.dsh.profile.bundles
}

interface RecordedCommand {
  command: string
  args: string[]
  cwd: string
  timeoutMs: number
  maxOutputBytes: number
}

type FakeAddResult = { code: number | null; stdout: string; stderr: string; aborted?: boolean }

function makeFakePrefetchRunner(options: {
  storeDir: string
  onAdd?: (args: string[]) => Promise<FakeAddResult> | FakeAddResult
}) {
  const commands: RecordedCommand[] = []
  const runCommand: CommandRunner = async (command, args, runOptions) => {
    commands.push({
      command,
      args: [...args],
      cwd: runOptions.cwd,
      timeoutMs: runOptions.timeoutMs,
      maxOutputBytes: runOptions.maxOutputBytes,
    })
    if (args.includes('path') && args.includes('store')) {
      return { code: 0, stdout: options.storeDir + '\n', stderr: '' }
    }
    if (options.onAdd !== undefined) {
      const res = await options.onAdd([...args])
      return { code: res.code, stdout: res.stdout, stderr: res.stderr, ...(res.aborted ? { aborted: true } : {}) }
    }
    return { code: 0, stdout: 'added', stderr: '' }
  }
  const resolveInvocation = () => ({ command: '/fake/pnpm', argsPrefix: [] as string[], env: {} })
  return { runCommand, resolveInvocation, commands }
}

describe('UsageUpdateCoordinator DSH compatibility matching and prefetch', () => {
  it('operator picks the compatible target version below an incompatible npm latest and prefetches only that exact version', async () => {
    // Given npm latest 0.4.38 requiring DSH >=0.5.0 while current DSH is 0.4.0-alpha.2 and 0.4.37 is compatible
    const profileDir = makeProfileDir()
    const storeDir = join(profileDir, 'store-test')
    mkdirSync(storeDir, { recursive: true })
    const listVersionsArgs: unknown[][] = []
    const manager: NativePluginManagerLike = {
      listBundles: async () => [
        { name: TARGET, installed: true, update: 'registry' },
        { name: OTHER_PKG, installed: true, update: 'registry' },
      ],
      listVersions: async (name) => {
        listVersionsArgs.push([name])
        return {
          status: 'listed',
          installed: '0.4.36',
          registry: 'https://registry.npmjs.org',
          omitted: 0,
          versions: [
            { version: '0.4.38', tags: ['latest'], prerelease: false, bundle: true, incompatible: { runtimeVersion: '0.4.0-alpha.2', requirements: { 'engines.dsh': '>=0.5.0' } } },
            { version: '0.4.37', tags: [], prerelease: false, bundle: true },
          ],
        }
      },
    }
    const fakePnpm = makeFakePrefetchRunner({ storeDir })
    const prefetcher = new UsagePrefetcher({ runCommand: fakePnpm.runCommand, resolveInvocation: fakePnpm.resolveInvocation })
    const coordinator = new UsageUpdateCoordinator({ getManager: () => manager, prefetcher, profileDir, current: '0.4.36', hostVersion: '0.4.0-alpha.2' })
    // When the update view loads and background prefetch settles
    const view = await coordinator.getView()
    await flushMicrotasks()
    const afterDone = await coordinator.getView()
    // Then latest is the compatible 0.4.37, npmLatest/requiresDsh explain 0.4.38, and prefetch only adds @0.4.37
    expect(view.latest).toBe('0.4.37')
    expect(view.targetVersion).toBe('0.4.37')
    expect(view.target).toBe(TARGET)
    expect(view.npmLatest).toBe('0.4.38')
    expect(view.requiresDsh).toBe('>=0.5.0')
    expect(view.hostVersion).toBe('0.4.0-alpha.2')
    expect(afterDone.prefetch).toBe('ready')
    expect(listVersionsArgs).toEqual([[TARGET]])
    const addCalls = fakePnpm.commands.filter(entry => entry.args.includes('add'))
    expect(addCalls).toHaveLength(1)
    expect(addCalls[0]?.args).toEqual(['store', 'add', '--store-dir', storeDir, '--config.ignore-scripts=true', `${TARGET}@0.4.37`])
    expect(addCalls[0]?.timeoutMs).toBe(180_000)
    expect(addCalls[0]?.maxOutputBytes).toBe(64 * 1024)
    expect(JSON.stringify(fakePnpm.commands)).not.toContain(`${TARGET}@0.4.38`)
    coordinator.dispose()
  })

  it('operator skips prerelease and non-bundle entries for stable current but allows prerelease when current is prerelease', async () => {
    // Given prerelease, non-bundle and stable candidates
    const profileDir = makeProfileDir()
    const makeManager = (versions: unknown[]) => ({
      listBundles: async () => [{ name: TARGET, installed: true, update: 'registry' }],
      listVersions: async () => ({ status: 'listed', installed: '0.4.36', registry: null, omitted: 0, versions }),
    })
    const fakePnpm = makeFakePrefetchRunner({ storeDir: profileDir })
    // When current is stable and when current carries a prerelease suffix
    const stable = new UsageUpdateCoordinator({
      getManager: () => makeManager([
        { version: '0.4.39-rc.1', prerelease: true, bundle: true },
        { version: '0.4.38', prerelease: false, bundle: false },
        { version: '0.4.37', prerelease: false, bundle: true, tags: ['latest'] },
      ]) as NativePluginManagerLike,
      prefetcher: new UsagePrefetcher({ runCommand: fakePnpm.runCommand, resolveInvocation: fakePnpm.resolveInvocation }),
      profileDir, current: '0.4.36', hostVersion: '0.4.0-alpha.2',
    })
    const pre = new UsageUpdateCoordinator({
      getManager: () => makeManager([
        { version: '0.4.38-rc.2', prerelease: true, bundle: true },
        { version: '0.4.37', prerelease: false, bundle: true, tags: ['latest'] },
      ]) as NativePluginManagerLike,
      prefetcher: new UsagePrefetcher({ runCommand: fakePnpm.runCommand, resolveInvocation: fakePnpm.resolveInvocation }),
      profileDir, current: '0.4.37-rc.1', hostVersion: '0.4.0-alpha.2',
    })
    const stableView = await stable.getView()
    const preView = await pre.getView()
    // Then stable picks 0.4.37 and prerelease current picks 0.4.38-rc.2
    expect(stableView.latest).toBe('0.4.37')
    expect(preView.latest).toBe('0.4.38-rc.2')
    stable.dispose()
    pre.dispose()
  })

  it('operator resolves carrier priority web-all before dsh-usage and marks link or not-updatable targets as null without prefetch', async () => {
    // Given link-installed web-all and registry dsh-usage, plus a profile where both are link:
    const profileDir = makeProfileDir()
    writeJsonFile(join(profileDir, 'package.json'), {
      name: 'p', private: true,
      dependencies: { [TARGET]: 'link:/tmp/web-all', [OTHER_PKG]: 'file:/tmp/usage' },
      dsh: { profile: { bundles: [TARGET] } },
    })
    const noListBundlesManager: NativePluginManagerLike = {
      listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'link', versions: [] }),
    }
    const fakePnpm = makeFakePrefetchRunner({ storeDir: profileDir })
    const linkCoord = new UsageUpdateCoordinator({
      getManager: () => noListBundlesManager, profileDir, current: '0.4.36', hostVersion: '0.4.0-alpha.2',
      prefetcher: new UsagePrefetcher({ runCommand: fakePnpm.runCommand, resolveInvocation: fakePnpm.resolveInvocation }),
    })
    // When listBundles is unavailable so profile dependencies decide, link:/file: specs are refused
    const linkView = await linkCoord.getView()
    // Then target is null and no prefetch command ran
    expect(linkView.target).toBeNull()
    expect(linkView.latest).toBeNull()
    expect(linkView.prefetch).toBe('idle')
    expect(fakePnpm.commands).toHaveLength(0)

    // When web-all is registry and dsh-usage is also registry, priority picks web-all
    writeJsonFile(join(profileDir, 'package.json'), { name: 'p', dependencies: { [OTHER_PKG]: '^0.4.0', [TARGET]: '^0.4.0' } })
    const priorityManager: NativePluginManagerLike = {
      listVersions: async (name) => ({ status: 'listed', registry: null, omitted: 0, versions: [{ version: '0.4.38', bundle: true, prerelease: false, tags: ['latest'] }] , ...(name ? {} : {}) }),
    }
    const priorityView = await new UsageUpdateCoordinator({ getManager: () => priorityManager, profileDir, current: '0.4.36', hostVersion: '0.4.0-alpha.2', prefetcher: new UsagePrefetcher({ runCommand: fakePnpm.runCommand, resolveInvocation: fakePnpm.resolveInvocation }) }).getView()
    expect(priorityView.target).toBe(TARGET)
    expect(priorityView.latest).toBe('0.4.38')
  })

  it('operator returns target null when listVersions refuses not-updatable or latest null when all versions incompatible', async () => {
    // Given listVersions refused not-updatable and another listed with all incompatible
    const profileDir = makeProfileDir()
    const fakePnpm = makeFakePrefetchRunner({ storeDir: profileDir })
    const mkManager = (listing: unknown): NativePluginManagerLike => ({
      listBundles: async () => [{ name: TARGET, installed: true, update: 'registry' }],
      listVersions: async () => listing,
    })
    const refused = new UsageUpdateCoordinator({
      getManager: () => mkManager({ status: 'refused', problem: 'not-updatable', reason: 'override' }),
      profileDir, current: '0.4.36', hostVersion: '0.4.0-alpha.2',
      prefetcher: new UsagePrefetcher({ runCommand: fakePnpm.runCommand, resolveInvocation: fakePnpm.resolveInvocation }),
    })
    const incompatible = new UsageUpdateCoordinator({
      getManager: () => mkManager({ status: 'listed', registry: null, omitted: 0, versions: [
        { version: '0.4.39', prerelease: false, bundle: true, tags: ['latest'], incompatible: { requirements: { 'engines.dsh': '>=0.5.0' } } },
        { version: '0.4.38', prerelease: false, bundle: true, incompatible: { requirements: { 'engines.dsh': '>=0.5.0' } } },
      ] }),
      profileDir, current: '0.4.36', hostVersion: '0.4.0-alpha.2',
      prefetcher: new UsagePrefetcher({ runCommand: fakePnpm.runCommand, resolveInvocation: fakePnpm.resolveInvocation }),
    })
    // When both views resolve
    const v1 = await refused.getView()
    const v2 = await incompatible.getView()
    // Then neither exposes an installable target or runs prefetch
    expect(v1.target).toBeNull()
    expect(v1.latest).toBeNull()
    expect(v2.target).toBe(TARGET)
    expect(v2.latest).toBeNull()
    expect(v2.npmLatest).toBe('0.4.39')
    expect(v2.requiresDsh).toBe('>=0.5.0')
    expect(v2.prefetch).toBe('idle')
    expect(fakePnpm.commands).toHaveLength(0)
  })

  it('operator fails closed without caching on listVersions network errors and recovers on the next poll', async () => {
    // Given listVersions failing with network problem once then listing a version
    const profileDir = makeProfileDir()
    let calls = 0
    const manager: NativePluginManagerLike = {
      listBundles: async () => [{ name: TARGET, installed: true, update: 'registry' }],
      listVersions: async () => {
        calls += 1
        if (calls === 1) return { status: 'refused', problem: 'network', reason: 'ETIMEDOUT' }
        return { status: 'listed', registry: 'https://registry.npmjs.org', omitted: 0, versions: [{ version: '0.4.38', prerelease: false, bundle: true, tags: ['latest'] }] }
      },
    }
    const coordinator = new UsageUpdateCoordinator({
      getManager: () => manager, profileDir, current: '0.4.36', hostVersion: '0.4.0-alpha.2',
      prefetcher: new UsagePrefetcher({ runCommand: async () => ({ code: 0, stdout: profileDir + '\n', stderr: '' }) }),
    })
    // When two sequential views are requested
    const first = await coordinator.getView()
    const second = await coordinator.getView()
    // Then first is fail-closed latest null and uncached so second retries and succeeds
    expect(first.latest).toBeNull()
    expect(second.latest).toBe('0.4.38')
    expect(calls).toBe(2)
  })

  it('operator expires negative no-update plans sooner than positive plans so new releases are found promptly', async () => {
    // Given a listed registry initially offering no version newer than the running module
    const profileDir = makeProfileDir()
    let now = 1_000_000
    let available = false
    let calls = 0
    const manager: NativePluginManagerLike = {
      listBundles: async () => [{ name: TARGET, installed: true, update: 'registry' }],
      listVersions: async () => {
        calls += 1
        return {
          status: 'listed', registry: 'https://registry.npmjs.org', omitted: 0,
          versions: available ? [{ version: '0.4.39', prerelease: false, bundle: true, tags: ['latest'] }] : [],
        }
      },
    }
    const coordinator = new UsageUpdateCoordinator({
      getManager: () => manager, profileDir, current: '0.4.38', hostVersion: '0.4.0-rc.1',
      now: () => now,
      prefetcher: new UsagePrefetcher({ runCommand: async () => ({ code: 0, stdout: profileDir + '\n', stderr: '' }) }),
    })
    // When a release appears after the negative check and reads cross the negative TTL only
    const first = await coordinator.getView()
    available = true
    now += USAGE_UPDATE_NEGATIVE_CACHE_MS - 1
    const withinNegativeTtl = await coordinator.getView()
    now += 1
    const afterNegativeTtl = await coordinator.getView()
    now += USAGE_UPDATE_NEGATIVE_CACHE_MS + 1
    const positiveStillCached = await coordinator.getView()
    // Then negative plans expire after two minutes while positive plans keep the longer TTL
    expect(USAGE_UPDATE_NEGATIVE_CACHE_MS).toBe(2 * 60 * 1000)
    expect(first.latest).toBeNull()
    expect(withinNegativeTtl.latest).toBeNull()
    expect(afterNegativeTtl.latest).toBe('0.4.39')
    expect(positiveStillCached.latest).toBe('0.4.39')
    expect(calls).toBe(2)
  })

  it('operator falls back to npm latest plus engines check only when listVersions method is missing', async () => {
    // Given a legacy manager exposing listBundles without listVersions
    const profileDir = makeProfileDir()
    const manager: NativePluginManagerLike = {
      listBundles: async () => [{ name: TARGET, installed: true, update: 'registry' }],
    }
    const coordinator = new UsageUpdateCoordinator({
      getManager: () => manager, profileDir, current: '0.4.36', hostVersion: '0.3.0-rc.4',
      fetchLatest: async () => ({ version: '0.4.38', requiresDsh: '>=0.4.0-alpha.2' }),
      prefetcher: new UsagePrefetcher({ runCommand: async () => ({ code: 1, stdout: '', stderr: '' }) }),
    })
    // When legacy fallback evaluates npm latest requiring a newer DSH
    const view = await coordinator.getView()
    // Then latest is null with npmLatest and requiresDsh set instead of offering an incompatible install
    expect(view.latest).toBeNull()
    expect(view.npmLatest).toBe('0.4.38')
    expect(view.requiresDsh).toBe('>=0.4.0-alpha.2')
    expect(view.prefetch).toBe('idle')
  })
})

describe('UsagePrefetcher lifecycle', () => {
  it('operator deduplicates concurrent prefetches for one target version and reuses ready cache without rerunning pnpm', async () => {
    // Given a deferred store add command
    const profileDir = makeProfileDir()
    let resolveAdd: ((value: { code: number | null; stdout: string; stderr: string }) => void) | undefined
    const gate = new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => { resolveAdd = resolve })
    const fake = makeFakePrefetchRunner({ storeDir: profileDir, onAdd: () => gate })
    let clock = 10_000
    const prefetcher = new UsagePrefetcher({ runCommand: fake.runCommand, resolveInvocation: fake.resolveInvocation, now: () => clock })
    // When ensure is called repeatedly while downloading and after ready and far into the future
    const first = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    const second = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    expect(first.prefetch).toBe('downloading')
    expect(second.prefetch).toBe('downloading')
    await flushMicrotasks(5)
    resolveAdd!({ code: 0, stdout: 'ok', stderr: '' })
    await flushMicrotasks()
    clock += 60 * 60 * 1000
    const after = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    // Then only one store add ran and ready state persists in memory
    expect(after.prefetch).toBe('ready')
    expect(fake.commands.filter(c => c.args.includes('add'))).toHaveLength(1)
  })

  it('operator cools down failed prefetch for ten minutes then retries and succeeds', async () => {
    // Given a store add that fails once then succeeds
    const profileDir = makeProfileDir()
    let attempts = 0
    const fake = makeFakePrefetchRunner({
      storeDir: profileDir,
      onAdd: () => {
        attempts += 1
        return attempts === 1 ? { code: 1, stdout: '', stderr: 'network unreachable' } : { code: 0, stdout: 'ok', stderr: '' }
      },
    })
    let clock = 1_000_000
    const prefetcher = new UsagePrefetcher({ runCommand: fake.runCommand, resolveInvocation: fake.resolveInvocation, now: () => clock })
    // When failure occurs, ensure runs inside cooldown and again after ten minutes
    prefetcher.ensure(TARGET, '0.4.37', profileDir)
    await flushMicrotasks()
    const cooling = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    clock += 9 * 60 * 1000
    const stillCooling = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    clock += 60 * 1000 + 1
    const retrying = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    await flushMicrotasks()
    const afterRetry = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    // Then cooldown blocks extra runs for ten minutes, retry succeeds, and error detail was retained
    expect(cooling.prefetch).toBe('failed')
    expect(cooling.prefetchError).toContain('network unreachable')
    expect(stillCooling.prefetch).toBe('failed')
    expect(retrying.prefetch).toBe('downloading')
    expect(afterRetry.prefetch).toBe('ready')
    expect(attempts).toBe(2)
  })

  it('operator aborts running prefetch children on dispose and never prefetches with an invalid profile directory', async () => {
    // Given a hanging prefetch whose runner records abort signals
    const profileDir = makeProfileDir()
    let observedAbort = false
    const runCommand: CommandRunner = (_cmd, args, options) => {
      if (args.includes('path')) return Promise.resolve({ code: 0, stdout: profileDir + '\n', stderr: '' })
      return new Promise(resolve => {
        options.signal?.addEventListener('abort', () => {
          observedAbort = true
          resolve({ code: null, stdout: '', stderr: 'killed', aborted: true })
        }, { once: true })
        if (options.signal?.aborted) {
          observedAbort = true
          resolve({ code: null, stdout: '', stderr: 'killed', aborted: true })
        }
      })
    }
    const prefetcher = new UsagePrefetcher({ runCommand, resolveInvocation: () => ({ command: 'pnpm', argsPrefix: [], env: {} }) })
    prefetcher.ensure(TARGET, '0.4.37', profileDir)
    await flushMicrotasks(5)
    // When dispose is called mid-download
    prefetcher.dispose()
    await flushMicrotasks()
    const afterDispose = prefetcher.ensure(TARGET, '0.4.37', profileDir)
    // And an unresolved profile directory never spawns pnpm on a fresh prefetcher
    const freshFake = makeFakePrefetchRunner({ storeDir: profileDir })
    const fresh = new UsagePrefetcher({ runCommand: freshFake.runCommand, resolveInvocation: freshFake.resolveInvocation })
    const noDir = fresh.ensure(TARGET, '0.4.37', undefined)
    // Then the child was aborted, post-dispose ensure is idle and invalid profile dir never spawned pnpm
    expect(observedAbort).toBe(true)
    expect(afterDispose.prefetch).toBe('idle')
    expect(noDir.prefetch).toBe('idle')
    expect(freshFake.commands).toHaveLength(0)
    fresh.dispose()
  })
})

interface HarnessOptions {
  manager: NativePluginManagerLike
  updateBundleImpl?: (name: string, version: string, options?: { registry?: string | null; requestId?: string }) => Promise<unknown>
  readInstalledVersion?: (target: string, profileDir?: string) => string | undefined
  readFamilyVersion?: () => string
  fetchImpl?: typeof fetch
  fetchLatestVersion?: (target: string) => Promise<string | undefined>
}

function makeRunnerHarness(profileDir: string, opts: HarnessOptions) {
  let clock = 100_000
  const calls: Array<{ url: string; method: string; body?: string; headers?: Record<string, string> }> = []
  const updateBundleCalls: Array<{ name: string; version: string; options?: { registry?: string | null; requestId?: string } }> = []
  const manager: NativePluginManagerLike = {
    ...opts.manager,
  }
  if (opts.updateBundleImpl !== undefined) {
    manager.updateBundle = async (name, version, options) => {
      updateBundleCalls.push({ name, version, ...(options !== undefined ? { options } : {}) })
      return opts.updateBundleImpl!(name, version, options)
    }
  }
  const fetchImpl = opts.fetchImpl ?? (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({
      url,
      method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      ...(init?.headers !== undefined ? { headers: init.headers as Record<string, string> } : {}),
    })
    return jsonResponse({ error: 'unexpected gateway call' }, 500)
  }) as unknown as typeof fetch
  const runner = new UsageUpdateRunner({
    getManager: () => manager,
    profileDir,
    stateFile: join(profileDir, '.dsh-usage-state', 'update-job.json'),
    fetchImpl,
    ...(opts.readInstalledVersion !== undefined ? { readInstalledVersion: opts.readInstalledVersion } : {}),
    ...(opts.readFamilyVersion !== undefined ? { readFamilyVersion: opts.readFamilyVersion } : {}),
    ...(opts.fetchLatestVersion !== undefined ? { fetchLatestVersion: opts.fetchLatestVersion } : {}),
    now: () => clock,
    sleep: async (ms) => { clock += ms },
    pollIntervalMs: 1000,
    idFactory: (() => { let seq = 0; return () => `job-test-${++seq}` })(),
  })
  return { runner, updateBundleCalls, calls, advance: (ms: number) => { clock += ms } }
}

describe('UsageUpdateRunner native updateBundle path', () => {
  it('operator updates to the exact compatible version with the listVersions registry and restores bundle index without touching gateway update', async () => {
    // Given a native manager that lands the target and appends it to the end of bundles like official remove+install
    const profileDir = makeProfileDir()
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      readFamilyVersion: () => '0.4.37',
      updateBundleImpl: async (name, version, options) => {
        void options
        setDiskInstalledVersion(profileDir, name, version)
        writeJsonFile(join(profileDir, 'package.json'), {
          ...JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')),
          dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@linxin666/dsh-other', TARGET] } },
        })
        return { from: '0.4.36', to: version, step: 'install', result: { application: 'applied', changed: true } }
      },
    })
    // When runner starts for compatible 0.4.37 below npm latest
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37', registry: 'https://registry.npmjs.org' })
    await flushMicrotasks()
    const result = await harness.runner.get(started.job!.id)
    // Then job is done at 0.4.37, bundle order is restored, and gateway /update was never called
    expect(result.job?.phase).toBe('done')
    expect(result.job?.landed).toBe('0.4.37')
    expect(result.job?.restartRequired).toBe(false)
    expect(harness.updateBundleCalls).toHaveLength(1)
    expect(harness.updateBundleCalls[0]?.name).toBe(TARGET)
    expect(harness.updateBundleCalls[0]?.version).toBe('0.4.37')
    expect(harness.updateBundleCalls[0]?.options?.registry).toBe('https://registry.npmjs.org')
    expect(readBundles(profileDir)).toEqual(['@deepseek-ai/dsh-base', TARGET, '@linxin666/dsh-other'])
    expect(harness.calls.some(c => c.url.includes('/api/plugin-manager/update'))).toBe(false)
    // And persisted job file exists on disk under profile state dir
    const persisted = JSON.parse(readFileSync(join(profileDir, '.dsh-usage-state', 'update-job.json'), 'utf8')) as { phase: string }
    expect(persisted.phase).toBe('done')
  })

  it('operator retries bundle-in-use exactly once and never a third time', async () => {
    // Given first two attempts refusing with bundle-in-use
    const profileDir = makeProfileDir()
    let mode: 'once' | 'twice' = 'once'
    const harness = makeRunnerHarness(profileDir, {
      manager: { setBundleEnabled: async () => ({}) },
      updateBundleImpl: async (name, version) => {
        const refuse = mode === 'twice' || harness.updateBundleCalls.length === 1
        if (refuse) return { from: '0.4.36', to: version, step: 'check', result: { application: 'failed', error: { code: 'bundle-in-use' } } }
        setDiskInstalledVersion(profileDir, name, version)
        return { from: '0.4.36', to: version, step: 'install', result: { application: 'applied', changed: true } }
      },
    })
    // When bundle-in-use refuses once, retry succeeds
    const first = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    const firstResult = await harness.runner.get(first.job!.id)
    expect(firstResult.job?.phase).toBe('done')
    expect(harness.updateBundleCalls).toHaveLength(2)

    // When bundle-in-use refuses twice on a fresh target version
    // Then it stops after two calls with explicit error
    mode = 'twice'
    const second = await harness.runner.start({ target: TARGET, targetVersion: '0.4.38' })
    await flushMicrotasks()
    const secondResult = await harness.runner.get(second.job!.id)
    expect(secondResult.job?.phase).toBe('error')
    expect(secondResult.job?.error).toContain('bundle-in-use')
    expect(harness.updateBundleCalls).toHaveLength(4)
  })

  it('operator surfaces failed diagnostic and restore failure note, restart-required, and unlanded resolve as error', async () => {
    // Given three native outcomes: failed+restore failed, restart-required, applied but not landed on disk
    const profileDir = makeProfileDir()
    let scenario = 0
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      updateBundleImpl: async (_name, version) => {
        scenario += 1
        if (scenario === 1) {
          return {
            from: '0.4.36', to: version, step: 'install',
            result: { application: 'failed', error: { code: 'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION', diagnostic: 'pnpm minimumReleaseAge refused 0.4.37' } },
            restore: { application: 'failed', error: { code: 'restore-failed', diagnostic: 'restore offline' } },
          }
        }
        if (scenario === 2) {
          setDiskInstalledVersion(profileDir, TARGET, version)
          return { from: '0.4.36', to: version, step: 'install', result: { application: 'restart-required', restartReason: 'patch layer changed' } }
        }
        return { from: '0.4.36', to: version, step: 'install', result: { application: 'applied' } }
      },
    })
    // When each outcome runs through runner
    const r1 = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    const j1 = (await harness.runner.get(r1.job!.id)).job
    const r2 = await harness.runner.start({ target: TARGET, targetVersion: '0.4.38' })
    await flushMicrotasks()
    const j2 = (await harness.runner.get(r2.job!.id)).job
    const r3 = await harness.runner.start({ target: TARGET, targetVersion: '0.4.39' })
    await flushMicrotasks()
    const j3 = (await harness.runner.get(r3.job!.id)).job
    // Then failed carries diagnostic + restore note, restart-required marks restartRequired, unlanded reports mismatch
    expect(j1?.phase).toBe('error')
    expect(j1?.error).toContain('pnpm minimumReleaseAge refused 0.4.37')
    expect(j1?.error).toContain('回滚')
    expect(j2?.phase).toBe('done')
    expect(j2?.restartRequired).toBe(true)
    expect(j3?.phase).toBe('error')
    expect(j3?.error).toContain('0.4.39')
  })

  it('operator never converges a running job from disk alone while its loop is alive and bounds timeouts', async () => {
    // Given an in-flight native update whose disk version becomes target while old promise is still pending
    const profileDir = makeProfileDir()
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>(resolve => { releaseGate = resolve })
    let updateBundleCalls = 0
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      updateBundleImpl: async (_name, _version) => {
        updateBundleCalls += 1
        await gate
        return { step: 'install', result: { application: 'applied' } }
      },
    })
    // When job starts and a new runner instance observes disk already at targetVersion
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' })
    const secondRunner = new UsageUpdateRunner({
      getManager: () => ({ updateBundle: async () => { updateBundleCalls += 1; return {} } }),
      profileDir,
      stateFile: join(profileDir, '.dsh-usage-state', 'update-job.json'),
      now: () => 100_000,
    })
    setDiskInstalledVersion(profileDir, TARGET, '0.4.37')
    const recovered = await secondRunner.get(started.job!.id)
    // Then disk landing alone does not mark the job done while its loop is still pending and never starts a second writer
    expect(recovered.job?.phase).toBe('running')
    expect(updateBundleCalls).toBe(1)
    releaseGate!()
    await flushMicrotasks()
    const settled = await secondRunner.get(started.job!.id)
    expect(settled.job?.phase).toBe('done')
    expect(updateBundleCalls).toBe(1)

    // And a live loop never times out into a retryable error while its updateBundle promise is still pending
    let clockNow = 5_000_000
    let releaseLive: (() => void) | undefined
    const liveGate = new Promise<void>(resolve => { releaseLive = resolve })
    let liveCalls = 0
    const liveProfile = makeProfileDir()
    const timeoutRunner = new UsageUpdateRunner({
      getManager: () => ({ updateBundle: async () => { liveCalls += 1; await liveGate; return { step: 'install', result: { application: 'failed', error: { code: 'TEST_STOP', diagnostic: 'stopped' } } } } }),
      profileDir: liveProfile,
      stateFile: join(liveProfile, '.dsh-usage-state', 'live-timeout-job.json'),
      now: () => clockNow,
      sleep: async () => {},
      timeoutMs: 480_000,
      readFamilyVersion: () => '0.4.36',
      idFactory: () => 'job-live-timeout',
    })
    const tJob = await timeoutRunner.start({ target: TARGET, targetVersion: '0.4.37' })
    clockNow += 480_001
    const stillLive = await timeoutRunner.get(tJob.job!.id)
    const repeatSame = await timeoutRunner.start({ target: TARGET, targetVersion: '0.4.37' })
    const conflict = await timeoutRunner.start({ target: TARGET, targetVersion: '0.4.38' })
    expect(stillLive.job?.phase).toBe('running')
    expect(repeatSame.job?.id).toBe(tJob.job?.id)
    expect(conflict.status).toBe(409)
    expect(liveCalls).toBe(1)
    releaseLive!()
    await flushMicrotasks()
    expect((await timeoutRunner.get(tJob.job!.id)).job?.phase).toBe('error')

    // And an orphaned running record without a live loop in this process still times out with explicit error
    const orphanDir = makeProfileDir()
    const orphanState = join(orphanDir, '.dsh-usage-state', 'stale-timeout.json')
    writeJsonFile(orphanState, { id: 'job-stale-timeout', phase: 'running', target: TARGET, targetVersion: '0.4.37', startedAt: clockNow - 500_000, updatedAt: clockNow - 500_000, ownerPid: process.pid, profileDir: orphanDir })
    const orphanRunner = new UsageUpdateRunner({
      getManager: () => ({ updateBundle: async () => ({}) }),
      profileDir: orphanDir,
      stateFile: orphanState,
      now: () => clockNow,
      timeoutMs: 480_000,
      readFamilyVersion: () => '0.4.36',
    })
    const orphanTimedOut = await orphanRunner.get('job-stale-timeout')
    expect(orphanTimedOut.job?.phase).toBe('error')
    expect(orphanTimedOut.job?.error).toContain('超时')
  })

  it('operator keeps job running when readInstalledVersion already returns target while updateBundle later resolves restart-required', async () => {
    // Given updateBundle blocked on a deferred promise while disk already reports the target version
    const profileDir = makeProfileDir()
    let resolveUpdate: ((value: unknown) => void) | undefined
    const gate = new Promise<unknown>(resolve => { resolveUpdate = resolve })
    let diskVersion = '0.4.36'
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      readInstalledVersion: () => diskVersion,
      readFamilyVersion: () => '0.4.36',
      updateBundleImpl: async () => gate,
    })
    // When job starts and get is polled before updateBundle resolves
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    diskVersion = '0.4.37'
    const during = await harness.runner.get(started.job!.id)
    const summaryDuring = await harness.runner.getActiveSummary()
    // Then job stays running and active summary exposes it as running rather than done
    expect(during.job?.phase).toBe('running')
    expect(summaryDuring?.id).toBe(started.job!.id)
    expect(summaryDuring?.phase).toBe('running')

    // When updateBundle then resolves restart-required
    resolveUpdate!({ from: '0.4.36', to: '0.4.37', step: 'install', result: { application: 'restart-required' } })
    await flushMicrotasks()
    const after = await harness.runner.get(started.job!.id)
    // Then job becomes done with restartRequired true and summary keeps surfacing it until running version catches up
    expect(after.job?.phase).toBe('done')
    expect(after.job?.restartRequired).toBe(true)
    expect(after.job?.landed).toBe('0.4.37')
    const summaryAfter = await harness.runner.getActiveSummary()
    expect(summaryAfter?.phase).toBe('done')
    expect(summaryAfter?.restartRequired).toBe(true)
  })

  it('operator reports error rather than done when updateBundle resolves failed even if disk already shows target version', async () => {
    // Given disk already at target version while updateBundle is about to fail and roll back
    const profileDir = makeProfileDir()
    let diskVersion = '0.4.36'
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      readInstalledVersion: () => diskVersion,
      readFamilyVersion: () => '0.4.36',
      updateBundleImpl: async () => {
        diskVersion = '0.4.37'
        return {
          from: '0.4.36', to: '0.4.37', step: 'install',
          result: { application: 'failed', error: { code: 'ERR_PNPM_INSTALL', diagnostic: 'install failed after unpack' } },
          restore: { application: 'applied' },
        }
      },
    })
    // When the failed update runs to completion
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    const result = await harness.runner.get(started.job!.id)
    const summary = await harness.runner.getActiveSummary()
    // Then terminal state is error carrying diagnostic and never done despite disk showing target version
    expect(result.job?.phase).toBe('error')
    expect(result.job?.error).toContain('install failed after unpack')
    expect(summary).toBeNull()
  })

  it('operator marks applied completion restartRequired while running version lags disk and stops exposing it once running catches up', async () => {
    // Given an applied outcome whose module in this process has not been hot-swapped yet
    let runningVersion = '0.4.36'
    const profileDir = makeProfileDir()
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      readFamilyVersion: () => runningVersion,
      updateBundleImpl: async (name, version) => {
        setDiskInstalledVersion(profileDir, name, version)
        return { from: '0.4.36', to: version, step: 'install', result: { application: 'applied' } }
      },
    })
    // When update completes with running module still on 0.4.36
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    const beforeRestart = await harness.runner.get(started.job!.id)
    const summaryBefore = await harness.runner.getActiveSummary()
    // Then restartRequired is true and active summary keeps the pending job
    expect(beforeRestart.job?.phase).toBe('done')
    expect(beforeRestart.job?.restartRequired).toBe(true)
    expect(summaryBefore?.id).toBe(started.job!.id)
    expect(summaryBefore?.targetVersion).toBe('0.4.37')

    // When the running module version advances to 0.4.37 after a real restart
    runningVersion = '0.4.37'
    const summaryAfter = await harness.runner.getActiveSummary()
    // Then the historical done job is no longer reported as a pending restart
    expect(summaryAfter).toBeNull()
  })

  it('operator converges an orphaned running record from disk when no loop is alive in this process', async () => {
    // Given a persisted running job with this pid as owner but no running loop in shared state
    const profileDir = makeProfileDir()
    setDiskInstalledVersion(profileDir, TARGET, '0.4.37')
    const stateFile = join(profileDir, '.dsh-usage-state', 'orphan-job.json')
    writeJsonFile(stateFile, {
      id: 'job-orphan',
      phase: 'running',
      target: TARGET,
      targetVersion: '0.4.37',
      startedAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      ownerPid: process.pid,
      profileDir,
    })
    let updateBundleCalls = 0
    const runner = new UsageUpdateRunner({
      getManager: () => ({ updateBundle: async () => { updateBundleCalls += 1; return {} } }),
      profileDir,
      stateFile,
      readFamilyVersion: () => '0.4.36',
    })
    // When get reconciles the orphaned job
    const result = await runner.get('job-orphan')
    // Then loopRunning false permits disk convergence to done with restartRequired true because running module is old
    expect(result.job?.phase).toBe('done')
    expect(result.job?.restartRequired).toBe(true)
    expect(updateBundleCalls).toBe(0)
  })
})

describe('UsageUpdateRunner gateway fallback and routes', () => {
  it('operator falls back to gateway only when updateBundle is absent and tolerates status 404 when disk already landed', async () => {
    // Given a manager without updateBundle and a gateway that loses job status to HMR 404 while pnpm lands the version
    const profileDir = makeProfileDir()
    const seen: Array<{ url: string; method: string; body?: string }> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      seen.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (url.endsWith('/api/plugin-manager/mode')) return jsonResponse({ official: false })
      if (url.endsWith('/api/plugin-manager/update') && method === 'POST') return jsonResponse({ jobId: 'gw-1' })
      if (url.includes('/api/plugin-manager/status')) {
        if (seen.filter(s => s.url.includes('/status')).length <= 1) return jsonResponse({ job: { phase: 'running' } })
        return jsonResponse({ error: 'plugin-manager: unknown job' }, 404)
      }
      return jsonResponse({}, 200)
    }) as unknown as typeof fetch
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      fetchImpl,
      fetchLatestVersion: async () => '0.4.37',
    })
    // When gateway fallback runs with a compatible target lower than npm latest simulation (fetchLatest matches target)
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' }, { headers: { host: 'localhost:4321' } } as never)
    await flushMicrotasks(5)
    setDiskInstalledVersion(profileDir, TARGET, '0.4.37')
    for (let round = 0; round < 8; round += 1) {
      harness.advance(1000)
      await flushMicrotasks(30)
    }
    const job = await harness.runner.get(started.job!.id, { headers: { host: 'localhost:4321' } } as never)
    // Then POST /update used id only and disk landing converged done despite 404 status polls
    expect(job.job?.phase).toBe('done')
    expect(seen.some(s => s.method === 'POST' && s.url.endsWith('/api/plugin-manager/update'))).toBe(true)
    const postBody = seen.find(s => s.method === 'POST' && s.url.endsWith('/api/plugin-manager/update'))?.body
    expect(JSON.parse(postBody ?? '{}')).toEqual({ id: TARGET })
  })

  it('operator passes gateway 409 and 412 outcomes truthfully and never calls gateway when npm latest differs from targetVersion', async () => {
    // Given gateway replies 412, 409 already at with matching disk, and npm latest mismatch
    let mode: '412' | '409-missing' | '409-landed' | 'mismatch' = '412'
    const postUrls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') postUrls.push(url)
      if (url.endsWith('/mode')) return jsonResponse({ official: false })
      if (url.endsWith('/update')) {
        if (mode === '412') return jsonResponse({ error: 'plugin-manager: target requires DSH >=0.5.0 (current DSH 0.4.0-alpha.2)' }, 412)
        return jsonResponse({ error: `plugin-manager: ${TARGET} is already at 0.4.37` }, 409)
      }
      return jsonResponse({}, 200)
    }) as unknown as typeof fetch
    const runCase = async (nextMode: typeof mode, npmVersion: string, landFirst: boolean) => {
      mode = nextMode
      const dir = makeProfileDir()
      if (landFirst) setDiskInstalledVersion(dir, TARGET, '0.4.37')
      const h = makeRunnerHarness(dir, {
        manager: {}, fetchImpl,
        fetchLatestVersion: async () => npmVersion,
      })
      const started = await h.runner.start({ target: TARGET, targetVersion: '0.4.37' }, { headers: { host: '127.0.0.1:4321' } } as never)
      await flushMicrotasks(20)
      return (await h.runner.get(started.job!.id)).job
    }
    // When each case executes
    const j412 = await runCase('412', '0.4.37', false)
    const j409Missing = await runCase('409-missing', '0.4.37', false)
    const j409Landed = await runCase('409-landed', '0.4.37', true)
    const postCountBeforeMismatch = postUrls.length
    const jMismatch = await runCase('mismatch', '0.4.38', false)
    // Then 412 text passes through, 409 converges by disk, and version mismatch refuses before POST /update
    expect(j412?.phase).toBe('error')
    expect(j412?.error).toContain('requires DSH >=0.5.0')
    expect(j409Missing?.phase).toBe('error')
    expect(j409Landed?.phase).toBe('done')
    expect(jMismatch?.phase).toBe('error')
    expect(jMismatch?.error).toContain('不一致')
    expect(postUrls.length).toBe(postCountBeforeMismatch)
  })

  it('operator refuses non-loopback, proxied, cross-site and non-GET/POST requests on the apply route before any runner write', async () => {
    // Given an apply route backed by a recording runner stub and a loopback HTTP server
    const writes: string[] = []
    const stubRunner = {
      start: async (params: { target: string; targetVersion: string }) => {
        writes.push(params.targetVersion)
        return { status: 200, job: { id: 'stub-1', phase: 'running', target: params.target, targetVersion: params.targetVersion } satisfies UsageApplyJob }
      },
      get: async (id: string | undefined) => id === 'missing'
        ? { status: 404, job: null }
        : { status: 200, job: null },
    } as unknown as UsageUpdateRunner
    const route = makeUsageApplyRoute(HOST_CTX, undefined, stubRunner, async () => ({ target: TARGET, targetVersion: '0.4.37', registry: null }))
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const applyUrl = `${base}${USAGE_API_PREFIX}/update/apply`
    // When requests arrive with loopback, desktop-proxy-shaped POST, forwarded header, cross-site header, spoofed host and wrong methods
    const ok = await fetch(applyUrl, { method: 'POST' })
    const desktopProxied = await fetch(applyUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-mode': 'cors' }, body: '{}' })
    const directDesktopOrigin = await fetch(applyUrl, { method: 'POST', headers: { origin: 'dsh-app://app' } })
    const spoofedDesktopHost = await fetch(applyUrl, { method: 'POST', headers: { origin: 'dsh-app://app', host: 'app' } })
    const proxied = await fetch(applyUrl, { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.10' } })
    const cross = await fetch(applyUrl, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })
    const badOrigin = await fetch(applyUrl, { method: 'POST', headers: { origin: 'http://evil.example' } })
    const fakeNonLoopbackReq = { method: 'POST', headers: { host: 'attacker.example' }, socket: { remoteAddress: '203.0.113.50' } } as never
    expect(isLoopbackRequest(fakeNonLoopbackReq)).toBe(false)
    const put = await fetch(applyUrl, { method: 'PUT' })
    const del = await fetch(applyUrl, { method: 'DELETE' })
    const missing = await fetch(`${applyUrl}?id=missing`)
    // Then only loopback POSTs without a foreign Host/Origin (as the desktop main-process proxy forwards) reach the runner
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect((await ok.json()).job.id).toBe('stub-1')
    expect(desktopProxied.status).toBe(200)
    expect(directDesktopOrigin.status).toBe(403)
    expect(spoofedDesktopHost.status).toBe(403)
    expect(proxied.status).toBe(403)
    expect(cross.status).toBe(403)
    expect(badOrigin.status).toBe(403)
    expect(put.status).toBe(405)
    expect(del.status).toBe(405)
    expect(missing.status).toBe(404)
    expect(writes).toEqual(['0.4.37', '0.4.37'])
  })
})

describe('UsageUpdateRunner disk settle window', () => {
  it('operator waits for post-install disk settle before judging a non-failed updateBundle outcome', async () => {
    // Given updateBundle resolves applied while package.json appears during the second settle check
    const profileDir = makeProfileDir()
    let sleeps = 0
    const runner = new UsageUpdateRunner({
      getManager: () => ({ updateBundle: async () => ({ from: '0.4.36', to: '0.4.37', step: 'install', result: { application: 'applied' } }) }),
      profileDir,
      stateFile: join(profileDir, '.settle-state', 'job.json'),
      sleep: async () => {
        sleeps += 1
        if (sleeps >= 2) setDiskInstalledVersion(profileDir, TARGET, '0.4.37')
      },
      idFactory: () => 'job-settle',
    })
    // When the update runs and settles
    const started = await runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    const result = await runner.get(started.job!.id)
    // Then disk settle produced done instead of a premature unlanded error
    expect(result.job?.phase).toBe('done')
    expect(result.job?.landed).toBe('0.4.37')
    expect(sleeps).toBeGreaterThanOrEqual(2)
  })

  it('operator resolves default profileDir from profileContext service so native landing checks real disk versions', async () => {
    // Given a runner constructed with ctx profileContext only and no explicit profileDir option
    const profileDir = makeProfileDir()
    const ctx = {
      get: (name: string) => name === 'profileContext' ? { dir: profileDir, name: 'web' } : undefined,
    } as never
    const runner = new UsageUpdateRunner({
      ctx,
      getManager: () => ({
        updateBundle: async (name: string, version: string) => {
          setDiskInstalledVersion(profileDir, name, version)
          return { from: '0.4.36', to: version, step: 'install', result: { application: 'applied' } }
        },
      }),
      stateFile: join(profileDir, '.ctx-state', 'job.json'),
      readFamilyVersion: () => '0.4.37',
      idFactory: () => 'job-ctx-profile',
    })
    // When update runs without profileDir option
    const started = await runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    const result = await runner.get(started.job!.id)
    // Then landing is verified against real profile disk version and resolves done with no false unknown error
    expect(result.job?.phase).toBe('done')
    expect(result.job?.landed).toBe('0.4.37')
    expect(result.job?.error).toBeUndefined()
  })
})

describe('UsageUpdateRunner release hardening contracts', () => {
  it('operator retires pending restart on unparameterized recovery once running version catches up and starts next version cleanly', async () => {
    // Given a completed restart-required job whose running module still lags on 0.4.36
    const profileDir = makeProfileDir()
    let runningVersion = '0.4.36'
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      readFamilyVersion: () => runningVersion,
      updateBundleImpl: async (name, version) => {
        setDiskInstalledVersion(profileDir, name, version)
        return { from: '0.4.36', to: version, step: 'install', result: { application: 'applied' } }
      },
    })
    // When recovering before restart, after restart and through a subsequent update to 0.4.39
    const first = await harness.runner.start({ target: TARGET, targetVersion: '0.4.38' })
    await flushMicrotasks()
    const during = await harness.runner.get(undefined)
    runningVersion = '0.4.38'
    const afterRestart = await harness.runner.get(undefined)
    const summaryAfterRestart = await harness.runner.getActiveSummary()
    const explicit = await harness.runner.get(first.job!.id)
    const second = await harness.runner.start({ target: TARGET, targetVersion: '0.4.39' })
    await flushMicrotasks()
    const secondDone = await harness.runner.get(second.job!.id)
    // Then pre-restart recovery shows restart, post-restart hides it without rewriting history and next update completes
    expect(during.job?.id).toBe(first.job?.id)
    expect(during.job?.restartRequired).toBe(true)
    expect(afterRestart).toEqual({ status: 200, job: null })
    expect(summaryAfterRestart).toBeNull()
    expect(explicit.job?.phase).toBe('done')
    expect(explicit.job?.restartRequired).toBe(true)
    expect(second.job?.id).not.toBe(first.job?.id)
    expect(secondDone.job?.phase).toBe('done')
  })

  it('operator never inserts a dependency-less target into bundles when install and restore both fail and prints an official recovery command', async () => {
    // Given an updateBundle that removes dependency, bundle selection and node_modules then fails both install and restore
    const profileDir = makeProfileDir()
    const pkgFile = join(profileDir, 'package.json')
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      updateBundleImpl: async (_name, version) => {
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
        delete pkg.dependencies[TARGET]
        pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b: string) => b !== TARGET)
        writeJsonFile(pkgFile, pkg)
        rmSync(join(profileDir, 'node_modules', ...TARGET.split('/')), { recursive: true, force: true })
        return {
          from: '0.4.36', to: version, step: 'install',
          result: { application: 'failed', error: { code: 'ERR_PNPM_FETCH', diagnostic: 'offline install' } },
          restore: { application: 'failed', error: { code: 'ERR_PNPM_FETCH', diagnostic: 'offline restore' } },
        }
      },
    })
    // When the failed job finishes
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.38' })
    await flushMicrotasks()
    const result = (await harness.runner.get(started.job!.id)).job
    // Then bundles never regains an uninstalled target and error carries an executable official CLI recovery command
    const after = JSON.parse(readFileSync(pkgFile, 'utf8'))
    expect(result?.phase).toBe('error')
    expect(after.dependencies[TARGET]).toBeUndefined()
    expect(after.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@linxin666/dsh-other'])
    expect(result?.error).toContain(`dsh plugin --profile profile add ${TARGET}@0.4.36 --registry=https://registry.npmjs.org`)
    expect(readdirSync(profileDir).filter(n => n.includes('.usage-update-') && n.endsWith('.tmp'))).toEqual([])
  })

  it('operator preserves BOM-free parsing, original file mode and backup when restoring a shuffled bundle index', async () => {
    // Given a profile package.json with UTF-8 BOM and mode 0644 that still carries BOM after a foreign writer lands bundles
    const profileDir = makeProfileDir()
    const pkgFile = join(profileDir, 'package.json')
    const original = JSON.parse(readFileSync(pkgFile, 'utf8'))
    writeFileSync(pkgFile, '\uFEFF' + JSON.stringify(original, null, 2) + '\n', { mode: 0o644 })
    chmodSync(pkgFile, 0o644)
    const harness = makeRunnerHarness(profileDir, {
      manager: {},
      readFamilyVersion: () => '0.4.36',
      updateBundleImpl: async (name, version) => {
        writeJsonFile(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), { name, version })
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8').replace(/^\uFEFF/, ''))
        pkg.dependencies[name] = version
        pkg.dsh.profile.bundles = ['@deepseek-ai/dsh-base', '@linxin666/dsh-other', TARGET]
        writeFileSync(pkgFile, '\uFEFF' + JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        return { from: '0.4.36', to: version, step: 'install', result: { application: 'applied' } }
      },
    })
    // When update lands and runner restores original bundle position from BOM manifest
    const started = await harness.runner.start({ target: TARGET, targetVersion: '0.4.37' })
    await flushMicrotasks()
    const result = (await harness.runner.get(started.job!.id)).job
    const after = JSON.parse(readFileSync(pkgFile, 'utf8'))
    // Then restored order matches original list, backup exists and original file mode survives
    expect(result?.phase).toBe('done')
    expect(after.dsh.profile.bundles).toEqual(original.dsh.profile.bundles)
    expect(existsSync(`${pkgFile}.bak-usage-update`)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(pkgFile).mode & 0o777).toBe(0o644)
  })

  it('operator waits before retrying a real remove-time bundle-in-use refusal and restores selection or reports warning', async () => {
    // Given two bundle-in-use refusals that each deselect the bundle after keeping its dependency
    const profileDir = makeProfileDir()
    const pkgFile = join(profileDir, 'package.json')
    const sleeps: number[] = []
    const enabledCalls: Array<Array<[string, boolean]>> = []
    let callsToLastRun: Array<[string, boolean]> = []
    const makeManager = (sink: Array<[string, boolean]>, failSet: boolean): NativePluginManagerLike => ({
      updateBundle: async (_name: string, version: string) => {
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
        pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b: string) => b !== TARGET)
        writeJsonFile(pkgFile, pkg)
        return { from: '0.4.36', to: version, step: 'remove', result: { application: 'failed', error: { code: 'bundle-in-use' } } }
      },
      setBundleEnabled: async (name: string, enabled: boolean) => {
        sink.push([name, enabled])
        if (failSet) throw new Error('set-enabled boom')
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
        if (!pkg.dsh.profile.bundles.includes(name)) pkg.dsh.profile.bundles.push(name)
        writeJsonFile(pkgFile, pkg)
        return {}
      },
    })
    const runOne = async (failRestore: boolean, tag: string) => {
      const sink: Array<[string, boolean]> = []
      enabledCalls.push(sink)
      callsToLastRun = sink
      const runner = new UsageUpdateRunner({
        getManager: () => makeManager(sink, failRestore),
        profileDir,
        stateFile: join(profileDir, `.inuse-${tag}`, 'state.json'),
        readFamilyVersion: () => '0.4.36',
        sleep: async (ms: number) => { sleeps.push(ms) },
        idFactory: () => `inuse-${tag}`,
      })
      const s = await runner.start({ target: TARGET, targetVersion: '0.4.37' })
      await flushMicrotasks()
      return (await runner.get(s.job!.id)).job
    }
    // When first run succeeds restoring selection and second fails setBundleEnabled
    const okJob = await runOne(false, 'ok')
    const okCalls = callsToLastRun
    const pkgAfterOk = JSON.parse(readFileSync(pkgFile, 'utf8'))
    const warnJob = await runOne(true, 'warn')
    // Then retry waited before second invoke, selection restored once, original index preserved, and errors never silently swallowed
    expect(sleeps).toContain(1_000)
    expect(okJob?.phase).toBe('error')
    expect(okJob?.error).toContain('bundle-in-use')
    expect(okCalls).toEqual([[TARGET, true]])
    expect(pkgAfterOk.dsh.profile.bundles.filter((b: string) => b === TARGET)).toHaveLength(1)
    expect(pkgAfterOk.dsh.profile.bundles.indexOf(TARGET)).toBe(1)
    expect(warnJob?.warning).toContain('未能恢复 bundle 勾选')
    void enabledCalls
  })

  it('operator serializes concurrent starts to one native writer, passes registry null through and isolates route concurrency', async () => {
    // Given a deferred native updateBundle and explicit registry null
    const profileDir = makeProfileDir()
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const seenOptions: Array<{ registry?: string | null; requestId?: string } | undefined> = []
    let calls = 0
    const runner = new UsageUpdateRunner({
      getManager: () => ({
        updateBundle: async (_n: string, _v: string, options?: { registry?: string | null; requestId?: string }) => {
          calls += 1
          seenOptions.push(options)
          await gate
          setDiskInstalledVersion(profileDir, TARGET, '0.4.37')
          return { step: 'install', result: { application: 'applied' } }
        },
      }),
      profileDir,
      stateFile: join(profileDir, '.concurrent-state', 'state.json'),
      readFamilyVersion: () => '0.4.36',
      sleep: async () => {},
      idFactory: () => 'job-concurrent-one',
    })
    // When concurrent starts and concurrent loopback POST requests race on the same runner
    const [a, b] = await Promise.all([
      runner.start({ target: TARGET, targetVersion: '0.4.37', registry: null }),
      runner.start({ target: TARGET, targetVersion: '0.4.37', registry: null }),
    ])
    const other = await runner.start({ target: TARGET, targetVersion: '0.4.38', registry: null })
    const route = makeUsageApplyRoute(HOST_CTX, undefined, runner, async () => ({ target: TARGET, targetVersion: '0.4.37', registry: null }))
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${USAGE_API_PREFIX}/update/apply`
    const [r1, r2] = await Promise.all([fetch(url, { method: 'POST' }), fetch(url, { method: 'POST' })])
    const j1 = await r1.json()
    const j2 = await r2.json()
    const callsBeforeRelease = calls
    release!()
    await flushMicrotasks()
    // Then one native writer runs, conflicting version gets 409, registry null is preserved and route reuses job id
    expect(a.status).toBe(200)
    expect(b.job?.id).toBe(a.job?.id)
    expect(other.status).toBe(409)
    expect(callsBeforeRelease).toBe(1)
    expect(seenOptions[0]).toHaveProperty('registry', null)
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(j1.job.id).toBe('job-concurrent-one')
    expect(j2.job.id).toBe('job-concurrent-one')
  })

  it('operator returns 405 with allow GET on non-GET update route and never calls loader', async () => {
    // Given a usage update route
    let loads = 0
    const route = makeUsageUpdateRoute(HOST_CTX, undefined, async () => {
      loads += 1
      return { current: '0.4.36', latest: null } as never
    })
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${USAGE_API_PREFIX}/update`
    // When POST and GET arrive
    const post = await fetch(url, { method: 'POST' })
    const get = await fetch(url)
    // Then POST is rejected before loader and GET succeeds
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET')
    expect(get.status).toBe(200)
    expect(loads).toBe(1)
  })

  it('operator fails closed without hostVersion in legacy fallback and prefers profileContext runtimeVersion', async () => {
    // Given a manager without listVersions and npm latest requiring newer DSH
    const profileDir = makeProfileDir()
    const manager: NativePluginManagerLike = { listBundles: async () => [{ name: TARGET, installed: true, update: 'registry' }] }
    const prefetcher = new UsagePrefetcher({ runCommand: async () => ({ code: 1, stdout: '', stderr: '' }), resolveInvocation: () => ({ command: 'pnpm', argsPrefix: [], env: {} }) })
    const blind = new UsageUpdateCoordinator({
      getManager: () => manager, profileDir, current: '0.4.36', hostVersion: () => undefined,
      fetchLatest: async () => ({ version: '0.4.38', requiresDsh: '>=0.4.0-alpha.2' }),
      prefetcher,
    })
    // When host version cannot be determined
    const blindView = await blind.getView()
    // Then fallback fails closed instead of offering an uninstallable target
    expect(blindView.latest).toBeNull()
    expect(blindView.npmLatest).toBe('0.4.38')
    blind.dispose()
    // And when profileContext publishes runtimeVersion it is used ahead of disk package probing
    const ctx = { get: (name: string) => name === 'profileContext' ? { runtimeVersion: '0.4.0-rc.1' } : undefined } as never
    const contextual = new UsageUpdateCoordinator({
      ctx, getManager: () => manager, profileDir, current: '0.4.36',
      fetchLatest: async () => ({ version: '0.4.38', requiresDsh: '>=0.4.0-rc.1' }),
      prefetcher: new UsagePrefetcher({ runCommand: async () => ({ code: 1, stdout: '', stderr: '' }), resolveInvocation: () => ({ command: 'pnpm', argsPrefix: [], env: {} }) }),
    })
    const ctxView = await contextual.getView()
    expect(ctxView.hostVersion).toBe('0.4.0-rc.1')
    expect(ctxView.latest).toBe('0.4.38')
    contextual.dispose()
  })

  it('operator resolves Windows .cmd pnpm hints and spaced Program Files paths to node script invocation', () => {
    // Given an npm global-prefix style pnpm.cmd beside node_modules/pnpm/bin/pnpm.cjs under a path with spaces
    const prefix = makeTempDir('Program Files pnpm-')
    const cmdPath = join(prefix, 'pnpm.cmd')
    const cjsPath = join(prefix, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    mkdirSync(dirname(cjsPath), { recursive: true })
    writeFileSync(cmdPath, '@echo off\r\n', { mode: 0o755 })
    writeFileSync(cjsPath, 'process.exit(0)\n', { mode: 0o755 })
    // When resolved via packageManager hint object and via direct hint path
    const fromManager = resolvePnpmInvocation({ command: cmdPath, args: ['--store-dir', 'D:\\store path'] }, { ...process.env, PATH: prefix })
    const fromPath = resolvePnpmInvocation(cmdPath, { ...process.env, PATH: prefix })
    // Then both run node on pnpm.cjs rather than spawning .cmd directly, keeping extra args
    expect(fromManager.command).toBe(process.execPath)
    expect(fromManager.argsPrefix).toEqual([cjsPath, '--store-dir', 'D:\\store path'])
    expect(fromPath.command).toBe(process.execPath)
    expect(fromPath.argsPrefix).toEqual([cjsPath])
  })
})
