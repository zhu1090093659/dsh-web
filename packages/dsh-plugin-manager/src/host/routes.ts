import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { readJsonBody, withIdentityEncoding, writeJson } from './http.ts'
import { isLoopbackRequest } from './loopback.ts'
import { detectOfficialChannels, findDshBinary, spawnDsh, unsafeSpecReason, type CliGateway, type GatewayUpdateEntry } from './gateway.ts'
import { dshRequirementOf, parseDshVersion } from '../core/version.ts'
import { evaluateDshCompatibility } from './dsh-compat.ts'
import { readManifestVersion, readPatchText, readProfileManifest, type ProfileFacts } from './profile.ts'
import { legacyMigrationFor, targetSpecForLegacy } from './legacy-migration.ts'
import { setRowEnabled, writePatchAtomic } from './rows.ts'
import { runDetached } from './detached-work.ts'
import { buildPluginRow, claimedEntryRowsOf, findRowOwner, LOCKED_ENTRY_IDS, snapshotGateway } from './state.ts'
import { performRestart, planRestart, readSystemdFacts, type RestartFacts, type RestartRuntime } from './restart.ts'
import { createOutputCapture, type OutputCapture } from './console-output.ts'

export const GATEWAY_PREFIX = '/api/plugin-manager'

const REGISTRY_TIMEOUT_MS = 30_000

const VERSION_TIMEOUT_MS = 10_000

const VERSION_MAX_OUTPUT_BYTES = 4_096

const MAX_BATCH_UPDATES = 50

const VERSION_ESCALATION_TIMEOUT_MS = 5_000

const VERSION_PROBE_TTL_MS = 5 * 60_000

const VERSION_PROBE_COOLDOWN_MS = 60_000



export interface GatewayRouteDeps {
  facts: ProfileFacts
  gateway: CliGateway
  // Application-owned profiles use the official manager, so their routes must not require a CLI.
  cliAvailable: () => boolean
  fetchManifest?: (name: string) => Promise<RegistryVersionManifest | undefined>
  dshVersion?: () => Promise<string | undefined>
  // The install anchor is the primary host-version source because it belongs to the booted runtime.
  installAnchor?: string
  officialChannels?: () => Promise<boolean>
  restartFacts?: () => RestartFacts
  restartRuntime?: RestartRuntime
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface RegistryVersionManifest {
  version: string
  // Registry manifest fields are untrusted until parsed.
  dsh?: unknown
  engines?: unknown
}

function captureProbe(chunk: Buffer, buffer: OutputCapture): void {
  buffer.push(chunk)
}

const REGISTRY_FETCH_CONCURRENCY = 6

export function isValidNpmPackageName(name: string): boolean {
  if (name.length === 0 || name.length > 214) return false
  if (name.startsWith('.') || name.startsWith('_') || name.startsWith('-')) return false
  if (name.includes('..') || name.includes('\\')) return false
  return /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i.test(name)
}

async function prefetchManifests(
  names: readonly string[],
  fetchManifest: (name: string) => Promise<RegistryVersionManifest | undefined>,
): Promise<Map<string, RegistryVersionManifest | undefined>> {
  const unique = [...new Set(names.filter(isValidNpmPackageName))]
  const results = new Map<string, RegistryVersionManifest | undefined>()
  let cursor = 0
  const workers = Array.from({ length: Math.min(REGISTRY_FETCH_CONCURRENCY, unique.length) }, async () => {
    while (cursor < unique.length) {
      const current = unique[cursor]
      cursor += 1
      if (current === undefined) break
      const manifest = await fetchManifest(current).catch(() => undefined)
      results.set(current, manifest)
    }
  })
  await Promise.all(workers)
  return results
}

// /<name>/latest carries version and compatibility metadata in one request.
async function fetchRegistryManifest(name: string): Promise<RegistryVersionManifest | undefined> {
  if (!isValidNpmPackageName(name)) return undefined
  const slash = name.indexOf('/')
  const encoded = name.startsWith('@') && slash > 1
    ? `@${encodeURIComponent(name.slice(1, slash))}%2F${encodeURIComponent(name.slice(slash + 1))}`
    : encodeURIComponent(name)
  const response = await fetch(`https://registry.npmjs.org/${encoded}/latest`, withIdentityEncoding({
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  }))
  if (!response.ok) return undefined
  const body = await response.json() as { version?: unknown; dsh?: unknown; engines?: unknown }
  if (typeof body.version !== 'string') return undefined
  return { version: body.version, dsh: body.dsh, engines: body.engines }
}

function readInstalledDshVersion(installAnchor: string | undefined): string | undefined {
  if (installAnchor === undefined) return undefined
  return readManifestVersion(installAnchor)
}

// The CLI probe is a fallback because packaged Desktop may expose no reachable dsh binary.
async function probeDshVersion(cliAvailable: () => boolean): Promise<string | undefined> {
  if (!cliAvailable()) return undefined
  const binary = findDshBinary()
  if (binary === null) return undefined
  const output = createOutputCapture(VERSION_MAX_OUTPUT_BYTES)
  const child = spawnDsh(binary, ['--version'], process.env)
  child.stdout?.on('data', (chunk: Buffer) => { captureProbe(chunk, output) })
  child.stderr?.on('data', (chunk: Buffer) => { captureProbe(chunk, output) })
  // Escalate a stuck probe once and settle on spawn failure so endpoints cannot hang forever.
  let escalated: ReturnType<typeof setTimeout> | undefined
  const timer = setTimeout(() => {
    child.kill()
    escalated = setTimeout(() => { child.kill('SIGKILL') }, VERSION_ESCALATION_TIMEOUT_MS)
  }, VERSION_TIMEOUT_MS)
  const code = await new Promise<number | null>(resolve => {
    let settled = false
    const finish = (value: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (escalated !== undefined) clearTimeout(escalated)
      resolve(value)
    }
    child.once('error', () => finish(null))
    child.once('close', finish)
  })
  if (code !== 0) return undefined
  const version = output.read().trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return parseDshVersion(version) === undefined ? undefined : version
}

function isDirectRegistrySpec(spec: string): boolean {
  return !/^(?:link:|file:|git:|github:|git\+|https?:\/\/|npm:|workspace:|catalog:)/.test(spec)
}

// A scoped package's first @ belongs to the scope; only a later @ separates a version.
function barePackageName(spec: string): string | undefined {
  if (spec === '') return undefined
  const separator = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@')
  return separator < 0 ? spec : undefined
}

export function makeGatewayRoutes(deps: GatewayRouteDeps): WebRoute[] {
  const { facts, gateway } = deps
  const fetchManifest = deps.fetchManifest ?? fetchRegistryManifest
  // Cache only CLI probe results; the installation manifest is cheap and authoritative, so read it each time.
  let dshVersion: string | undefined
  let dshVersionAt = 0
  let dshVersionPending: Promise<string | undefined> | undefined
  const resolveDshVersion = (): Promise<string | undefined> => {
    if (deps.dshVersion !== undefined) return deps.dshVersion()
    const installed = readInstalledDshVersion(deps.installAnchor)
    if (installed !== undefined) return Promise.resolve(installed)
    const now = Date.now()
    if (dshVersion !== undefined && now - dshVersionAt < VERSION_PROBE_TTL_MS) return Promise.resolve(dshVersion)
    if (dshVersionPending !== undefined) return dshVersionPending
    if (dshVersionAt !== 0 && now - dshVersionAt < VERSION_PROBE_COOLDOWN_MS) return Promise.resolve(undefined)
    dshVersionAt = now
    dshVersionPending = probeDshVersion(deps.cliAvailable)
      .catch(() => undefined)
      .then(version => {
        dshVersionPending = undefined
        if (version !== undefined) {
          dshVersion = version
          dshVersionAt = now
        }
        return version
      })
    return dshVersionPending
  }

  // Fail closed on unverifiable compatibility, but report hostVersion only after a real failed comparison.
  const compatibleVerdict = async (requiresDsh: string): Promise<{ hostVersion?: string; compatible: boolean }> => {
    const hostVersion = await resolveDshVersion()
    if (hostVersion === undefined) return { compatible: false }
    const compatibility = evaluateDshCompatibility(hostVersion, requiresDsh)
    if (compatibility.verdict === 'unverifiable') return { compatible: false }
    return { hostVersion, compatible: compatibility.verdict === 'satisfied' }
  }

  // The loopback fence is the security boundary for every route.
  const guard = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isLoopbackRequest(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      try {
        await handler(req, res)
      } catch (error) {
        writeJson(res, 500, { error: messageOf(error) })
      }
    }

  const listHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const patchText = await readPatchText(facts.patchPath)
    const snapshot = await snapshotGateway(facts, patchText)
    writeJson(res, 200, { plugins: snapshot.plugins })
  }

  const installHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJsonBody(req, { maxBytes: 64 * 1024, objectOnly: true }) ?? {}) as Record<string, unknown>
    const spec = body['spec']
    if (typeof spec !== 'string' || spec.trim() === '') {
      writeJson(res, 400, { error: 'plugin-manager: install needs a spec' })
      return
    }
    const unsafeSpec = unsafeSpecReason(spec.trim())
    if (unsafeSpec !== undefined) {
      writeJson(res, 400, { error: unsafeSpec })
      return
    }
    if (!deps.cliAvailable() && !gateway.usesNativeWriter()) {
      writeJson(res, 500, { error: 'plugin-manager: dsh CLI not found on PATH' })
      return
    }
    // Pin bare registry names because pnpm's minimumReleaseAge can silently resolve an older release.
    let installSpec = spec.trim()
    const name = barePackageName(installSpec)
    if (name !== undefined && isDirectRegistrySpec(installSpec) && isValidNpmPackageName(name)) {
      const manifest = await fetchManifest(name).catch(() => undefined)
      if (manifest?.version !== undefined && manifest.version !== '') {
        const pinned = `${name}@${manifest.version}`
        const unsafePinned = unsafeSpecReason(pinned)
        if (unsafePinned !== undefined) {
          writeJson(res, 400, { error: unsafePinned })
          return
        }
        installSpec = pinned
      }
    }
    writeJson(res, 200, gateway.install(installSpec))
  }

  // Single and batch updates share this resolver so each row gets identical refusal rules.
  const planUpdate = async (
    target: string,
    cached?: {
      snapshot: Awaited<ReturnType<typeof snapshotGateway>>
      manifests: ReadonlyMap<string, RegistryVersionManifest | undefined>
    },
  ): Promise<
    | { status: number, error: string }
    | { status: 200, kind: 'update', version: string }
    | { status: 200, kind: 'migrate', targetId: string, targetVersion: string, targetSpec: string }
  > => {
    const readManifest = async (name: string): Promise<RegistryVersionManifest | undefined> => {
      if (!isValidNpmPackageName(name)) return undefined
      if (cached?.manifests.has(name)) return cached.manifests.get(name)
      return await fetchManifest(name).catch(() => undefined)
    }
    const snapshot = cached?.snapshot ?? await snapshotGateway(facts, await readPatchText(facts.patchPath))
    const row = snapshot.plugins.find(plugin => plugin.id === target)
    if (row === undefined) return { status: 404, error: `plugin-manager: plugin ${target} is not installed` }
    const migration = legacyMigrationFor(target)
    if (migration !== undefined) {
      const targetManifest = await readManifest(migration.to)
      if (targetManifest === undefined || targetManifest.version === '') {
        return { status: 502, error: `plugin-manager: cannot resolve the migration target ${migration.to}` }
      }
      const targetSpec = targetSpecForLegacy(row.source.spec, targetManifest.version)
      if (targetSpec === undefined) {
        return { status: 400, error: `plugin-manager: cannot derive the migration target spec for ${target}` }
      }
      const unsafeTarget = unsafeSpecReason(targetSpec)
      if (unsafeTarget !== undefined) return { status: 400, error: unsafeTarget }
      const requiresDsh = dshRequirementOf(targetManifest)
      if (requiresDsh !== undefined) {
        const { hostVersion, compatible } = await compatibleVerdict(requiresDsh)
        if (!compatible) {
          return {
            status: 412,
            error: hostVersion === undefined
              ? `plugin-manager: cannot verify the running DSH version for ${migration.to} against the declared requirement ${requiresDsh}; check the declaration and the DSH runtime before migrating`
              : `plugin-manager: ${migration.to} requires DSH ${requiresDsh} (current DSH ${hostVersion}); upgrade DSH before migrating`,
          }
        }
      }
      return { status: 200, kind: 'migrate', targetId: migration.to, targetVersion: targetManifest.version, targetSpec }
    }
    if (row.source.kind !== 'npm' || !isDirectRegistrySpec(row.source.spec)) {
      return { status: 400, error: `plugin-manager: ${target} is not a direct npm registry plugin` }
    }
    const manifest = await readManifest(target)
    if (manifest === undefined) return { status: 502, error: `plugin-manager: cannot resolve the latest version for ${target}` }
    const latest = manifest.version
    if (latest === '') return { status: 502, error: `plugin-manager: cannot resolve the latest version for ${target}` }
    const unsafeLatest = unsafeSpecReason(`${target}@${latest}`)
    if (unsafeLatest !== undefined) return { status: 502, error: unsafeLatest }
    // A newest update that wrote the target then failed preflight must remain retryable.
    if (row.version === latest && !gateway.lastUpdateFailed(target, latest)) {
      return { status: 409, error: `plugin-manager: ${target} is already at ${latest}` }
    }
    const requiresDsh = dshRequirementOf(manifest)
    if (requiresDsh !== undefined) {
      const { hostVersion, compatible } = await compatibleVerdict(requiresDsh)
      if (!compatible) {
        return {
          status: 412,
          error: hostVersion === undefined
            ? `plugin-manager: cannot verify the running DSH version for ${target} against the declared requirement ${requiresDsh}; check the declaration and the DSH runtime before updating`
            : `plugin-manager: ${target} requires DSH ${requiresDsh} (current DSH ${hostVersion}); upgrade DSH before updating`,
        }
      }
    }
    return { status: 200, kind: 'update', version: latest }
  }

  const updateHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJsonBody(req, { maxBytes: 64 * 1024, objectOnly: true }) ?? {}) as Record<string, unknown>
    const id = body['id']
    if (typeof id !== 'string' || id.trim() === '') {
      writeJson(res, 400, { error: 'plugin-manager: update needs an id' })
      return
    }
    const target = id.trim()
    const unsafe = unsafeSpecReason(target)
    if (unsafe !== undefined) {
      writeJson(res, 400, { error: unsafe })
      return
    }
    if (!deps.cliAvailable() && !gateway.usesNativeWriter()) {
      writeJson(res, 500, { error: 'plugin-manager: dsh CLI not found on PATH' })
      return
    }
    const outcome = await gateway.withMutationLock(async () => {
      const plan = await planUpdate(target)
      if ('error' in plan) return plan
      return plan.kind === 'migrate'
        ? { status: plan.status, job: gateway.migrate(target, plan.targetId, plan.targetVersion, plan.targetSpec) }
        : { status: plan.status, job: gateway.update(target, plan.version) }
    })
    if ('error' in outcome) {
      writeJson(res, outcome.status, { error: outcome.error })
      return
    }
    writeJson(res, outcome.status, outcome.job)
  }

  // Batch records per-row refusals instead of failing the whole request.
  const updatesHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJsonBody(req, { maxBytes: 64 * 1024, objectOnly: true }) ?? {}) as Record<string, unknown>
    const listed = body['ids']
    if (!Array.isArray(listed) || listed.length === 0) {
      writeJson(res, 400, { error: 'plugin-manager: updates needs a non-empty ids array' })
      return
    }
    if (listed.length > MAX_BATCH_UPDATES) {
      writeJson(res, 400, { error: `plugin-manager: updates accepts at most ${String(MAX_BATCH_UPDATES)} ids` })
      return
    }
    const targets: string[] = []
    for (const value of listed) {
      if (typeof value !== 'string' || value.trim() === '') {
        writeJson(res, 400, { error: 'plugin-manager: updates needs string ids' })
        return
      }
      const target = value.trim()
      const unsafe = unsafeSpecReason(target)
      if (unsafe !== undefined) {
        writeJson(res, 400, { error: unsafe })
        return
      }
      if (!targets.includes(target)) targets.push(target)
    }
    if (!deps.cliAvailable() && !gateway.usesNativeWriter()) {
      writeJson(res, 500, { error: 'plugin-manager: dsh CLI not found on PATH' })
      return
    }
    // Prefetch registry manifests outside the mutation lock with bounded concurrency.
    const preSnapshot = await snapshotGateway(facts, await readPatchText(facts.patchPath))
    const prefetchNames: string[] = []
    for (const target of targets) {
      const row = preSnapshot.plugins.find(plugin => plugin.id === target)
      if (row === undefined) continue
      const migration = legacyMigrationFor(target)
      if (migration !== undefined) {
        prefetchNames.push(migration.to)
      } else if (row.source.kind === 'npm' && isDirectRegistrySpec(row.source.spec)) {
        prefetchNames.push(target)
      }
    }
    const manifests = await prefetchManifests(prefetchNames, fetchManifest)
    const entries = await gateway.withMutationLock(async () => {
      const snapshot = await snapshotGateway(facts, await readPatchText(facts.patchPath))
      const plan: GatewayUpdateEntry[] = []
      for (const target of targets) {
        const row = await planUpdate(target, { snapshot, manifests })
        if ('error' in row) plan.push({ kind: 'refused', id: target, error: row.error })
        else if (row.kind === 'migrate') {
          plan.push({
            kind: 'migrate',
            id: target,
            targetId: row.targetId,
            targetVersion: row.targetVersion,
            targetSpec: row.targetSpec,
          })
        } else plan.push({ kind: 'apply', id: target, version: row.version })
      }
      return plan
    })
    writeJson(res, 200, gateway.updateAll(entries))
  }

  const removeHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJsonBody(req, { maxBytes: 64 * 1024, objectOnly: true }) ?? {}) as Record<string, unknown>
    const id = body['id']
    if (typeof id !== 'string' || id.trim() === '') {
      writeJson(res, 400, { error: 'plugin-manager: remove needs an id' })
      return
    }
    const unsafeId = unsafeSpecReason(id.trim())
    if (unsafeId !== undefined) {
      writeJson(res, 400, { error: unsafeId })
      return
    }
    if (!deps.cliAvailable() && !gateway.usesNativeWriter()) {
      writeJson(res, 500, { error: 'plugin-manager: dsh CLI not found on PATH' })
      return
    }
    writeJson(res, 200, gateway.remove(id.trim()))
  }

  const statusHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const jobId = url.searchParams.get('job')
    if (jobId === null) {
      writeJson(res, 400, { error: 'plugin-manager: status needs a job id' })
      return
    }
    const job = gateway.status(jobId)
    if (job === undefined) {
      writeJson(res, 404, { error: 'plugin-manager: unknown job' })
      return
    }
    writeJson(res, 200, { job })
  }

  const setEnabledHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = (await readJsonBody(req, { maxBytes: 64 * 1024, objectOnly: true }) ?? {}) as Record<string, unknown>
    const id = body['id']
    const enabled = body['enabled']
    if (typeof id !== 'string' || id.trim() === '' || typeof enabled !== 'boolean') {
      writeJson(res, 400, { error: 'plugin-manager: set-enabled needs an id and a boolean enabled' })
      return
    }
    const target = id.trim()
    const unsafeTarget = unsafeSpecReason(target)
    if (unsafeTarget !== undefined) {
      writeJson(res, 400, { error: unsafeTarget })
      return
    }
    const outcome = await gateway.withMutationLock(async () => {
      const patchText = await readPatchText(facts.patchPath)
      // Override rows must use the bundle's claimed entry id and exact inserted name.
      const manifest = await readProfileManifest(facts.packageJsonPath)
      let ownerName = target
      let entries: Array<{ id: string; name: string; baseEnabled: boolean }>
      if (manifest.dependencies[target] !== undefined) {
        entries = await claimedEntryRowsOf(facts, target)
      } else {
        // A row-level toggle targets one aggregate entry, not the whole dependency.
        const owner = await findRowOwner(facts, Object.keys(manifest.dependencies), target)
        if (owner === undefined) {
          return { error: `plugin-manager: plugin ${target} is not installed` } as const
        }
        if (!enabled && LOCKED_ENTRY_IDS.has(target)) {
          // Never disable the rows that expose this writer; the UI must remain able to undo a change.
          return { error: `plugin-manager: row ${target} is required by this manager and cannot be disabled` } as const
        }
        ownerName = owner.packageName
        entries = [owner.row]
      }
      let next = patchText
      for (const entry of entries) {
        // Whole-package disable still keeps locked rows mounted.
        const entryEnabled = enabled || LOCKED_ENTRY_IDS.has(entry.id)
        next = setRowEnabled(next, facts.patchPath, entry.id, entry.name, entryEnabled, entry.baseEnabled)
      }
      if (next !== patchText) {
        // Detach the patch write from the HMR transaction context to avoid nested-transaction rejection.
        await runDetached(() => new Promise<void>((resolve, reject) => {
          setImmediate(() => {
            writePatchAtomic(facts.patchPath, next).then(resolve, reject)
          })
        }))
      }
      const snapshot = await snapshotGateway(facts, next)
      const plugin = snapshot.plugins.find(item => item.id === ownerName)
      return plugin === undefined
        ? { error: `plugin-manager: plugin ${ownerName} is not installed` } as const
        : { plugin } as const
    })
    if ('error' in outcome) {
      writeJson(res, 404, { error: outcome.error })
      return
    }
    writeJson(res, 200, { plugin: outcome.plugin })
  }

  const failuresHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // This runtime has no boot-failure ring; install errors are the only repair surface.
    writeJson(res, 200, { items: [], pluginRoot: facts.profileDir, safeMode: false })
  }

  // The host verdict avoids a browser probe that 405s on the npm web runtime.
  let modePromise: Promise<{ official: boolean | null }> | undefined
  const probeOfficialChannels = (): Promise<boolean> => {
    const binary = findDshBinary()
    if (binary === null) return Promise.resolve(false)
    return detectOfficialChannels(binary, facts.profileName)
  }
  const modeHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (modePromise === undefined) {
      if (facts.desktop) {
        // Desktop registers installer services in process, so a null host verdict tells the browser to probe directly.
        modePromise = Promise.resolve({ official: null })
      } else {
        const probe = deps.officialChannels ?? probeOfficialChannels
        modePromise = probe().then(official => ({ official })).catch(() => ({ official: false }))
      }
    }
    writeJson(res, 200, await modePromise)
  }

  const checkUpdatesHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const patchText = await readPatchText(facts.patchPath)
    const snapshot = await snapshotGateway(facts, patchText)
    const prefetchNames: string[] = []
    for (const plugin of snapshot.plugins) {
      const migration = legacyMigrationFor(plugin.id)
      if (migration !== undefined) prefetchNames.push(migration.to)
      else if (plugin.source.kind === 'npm' && isDirectRegistrySpec(plugin.source.spec)) prefetchNames.push(plugin.id)
    }
    const manifests = await prefetchManifests(prefetchNames, fetchManifest)
    const updates: Array<{ id: string; current: string; latest: string; kind?: 'update' | 'migrate'; target?: string; targetVersion?: string; requiresDsh?: string; compatible?: boolean; hostVersion?: string }> = []
    for (const plugin of snapshot.plugins) {
      const migration = legacyMigrationFor(plugin.id)
      if (migration !== undefined) {
        const targetManifest = manifests.get(migration.to)
        if (targetManifest === undefined || targetManifest.version === '') continue
        const update: {
          id: string
          current: string
          latest: string
          kind: 'migrate'
          target: string
          targetVersion: string
          requiresDsh?: string
          compatible?: boolean
          hostVersion?: string
        } = {
          id: plugin.id,
          current: plugin.version,
          latest: targetManifest.version,
          kind: 'migrate',
          target: migration.to,
          targetVersion: targetManifest.version,
        }
        const requiresDsh = dshRequirementOf(targetManifest)
        if (requiresDsh !== undefined) {
          update.requiresDsh = requiresDsh
          const verdict = await compatibleVerdict(requiresDsh)
          update.compatible = verdict.compatible
          // An unverifiable requirement is blocked but must not be described as below the minimum.
          if (verdict.hostVersion !== undefined) update.hostVersion = verdict.hostVersion
        }
        updates.push(update)
        continue
      }
      if (plugin.source.kind !== 'npm' || !isDirectRegistrySpec(plugin.source.spec)) continue
      const manifest = manifests.get(plugin.id)
      if (manifest === undefined || manifest.version === plugin.version) continue
      const update: { id: string; current: string; latest: string; requiresDsh?: string; compatible?: boolean; hostVersion?: string } =
        { id: plugin.id, current: plugin.version, latest: manifest.version }
      const requiresDsh = dshRequirementOf(manifest)
      if (requiresDsh !== undefined) {
        update.requiresDsh = requiresDsh
        const verdict = await compatibleVerdict(requiresDsh)
        update.compatible = verdict.compatible
        if (verdict.hostVersion !== undefined) update.hostVersion = verdict.hostVersion
      }
      updates.push(update)
    }
    writeJson(res, 200, { updates })
  }

  // Restart facts come from the profile, this process's cgroup and environment, and its stdio.
  const liveRestartFacts = (): RestartFacts => ({
    desktop: facts.desktop,
    env: process.env,
    execPath: process.execPath,
    argv: process.argv.slice(1),
    execArgv: process.execArgv,
    cwd: process.cwd(),
    interactive: process.stdin.isTTY === true || process.stdout.isTTY === true,
    systemd: readSystemdFacts(),
  })

  // POST performs the planned restart; GET only reads the plan.
  const restartHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const plan = planRestart((deps.restartFacts ?? liveRestartFacts)())
    // GET must stay side-effect free so prefetch or probing can never stop the host.
    if (req.method === 'GET' || req.method === 'HEAD') {
      writeJson(res, 200, { restart: { mode: plan.mode, ...plan.unit === undefined ? {} : { unit: plan.unit } } })
      return
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'plugin-manager: restart needs GET (plan) or POST (execute)' })
      return
    }
    const mode = performRestart(plan, deps.restartRuntime ?? {})
    writeJson(res, 202, { restart: { mode } })
  }

  return [
    { kind: 'exact', path: `${GATEWAY_PREFIX}/list`, handler: guard(listHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/install`, handler: guard(installHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/update`, handler: guard(updateHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/updates`, handler: guard(updatesHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/remove`, handler: guard(removeHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/status`, handler: guard(statusHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/set-enabled`, handler: guard(setEnabledHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/failures`, handler: guard(failuresHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/mode`, handler: guard(modeHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/check-updates`, handler: guard(checkUpdatesHandler) },
    { kind: 'exact', path: `${GATEWAY_PREFIX}/restart`, handler: guard(restartHandler) },
  ]
}

export { buildPluginRow }
