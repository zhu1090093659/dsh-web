import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, dirname, join } from 'node:path'
import { resolveDshHome } from '../dsh-home.ts'
import { isReleaseVersion, type UsageApplyJob } from '../core/update.ts'
export type { UsageApplyJob, UsageApplyPhase } from '../core/update.ts'
import { withIdentityEncoding } from './http.ts'
import { installedFamilyVersion, fetchRegistryLatest } from './update.ts'
import {
  getNativePluginManager,
  installedVersionOnDisk,
  isFamilyUpdatePackage,
  isSafeProfileDir,
  isSafeProfileName,
  readProfileManifestSafe,
  resolveProfileLocation,
  type NativePluginManagerLike,
  type ServiceContextLike,
} from './update-service.ts'


interface PersistedUpdateJob extends UsageApplyJob {
  startedAt: number
  updatedAt: number
  ownerPid?: number
  profileDir?: string
  registry?: string | null
  gatewayJobId?: string
  gatewayPort?: number
  viaGateway?: boolean
}

interface ChangeResultLike {
  application?: unknown
  restartReason?: unknown
  version?: unknown
  warnings?: unknown
  error?: {
    code?: unknown
    diagnostic?: unknown
    incompatible?: unknown
  }
}

interface UpdateBundleOutcomeLike {
  from?: unknown
  to?: unknown
  step?: unknown
  result?: ChangeResultLike
  restore?: ChangeResultLike
}

export interface UpdateRunnerStartParams {
  target: string
  targetVersion: string
  registry?: string | null
}

export interface UsageUpdateRunnerOptions {
  ctx?: ServiceContextLike
  getManager?: () => NativePluginManagerLike | undefined
  profileDir?: string | (() => string | undefined)
  readInstalledVersion?: (target: string, profileDir?: string) => string | undefined
  readFamilyVersion?: () => string
  stateFile?: string
  fetchImpl?: typeof fetch
  fetchLatestVersion?: (target: string) => Promise<string | undefined>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  pollIntervalMs?: number
  timeoutMs?: number
  idFactory?: () => string
}

interface SharedRunnerState {
  records: Map<string, PersistedUpdateJob>
  recordFiles: Map<string, string>
  runningLoops: Set<string>
  lastStatusCheck: Map<string, number>
  unavailableSince: Map<string, number>
  startChains: Map<string, Promise<void>>
  tmpCounter: number
}

const SHARED_KEY = Symbol.for('dsh-web.usage-update-runner-state')

function sharedState(): SharedRunnerState {
  const root = globalThis as unknown as { [SHARED_KEY]?: SharedRunnerState }
  if (root[SHARED_KEY] === undefined) {
    root[SHARED_KEY] = { records: new Map(), recordFiles: new Map(), runningLoops: new Set(), lastStatusCheck: new Map(), unavailableSince: new Map(), startChains: new Map(), tmpCounter: 0 }
  }
  const state = root[SHARED_KEY]
  if (state.startChains === undefined) state.startChains = new Map()
  if (state.unavailableSince === undefined) {
    state.unavailableSince = new Map()
  }
  if (state.recordFiles === undefined) {
    state.recordFiles = new Map()
  }
  return state
}

export const UPDATE_JOB_TIMEOUT_MS = 8 * 60 * 1000
const DEFAULT_POLL_MS = 1_500
const GATEWAY_TIMEOUT_MS = 5_000
const GATEWAY_UNAVAILABLE_DONE_MS = 5_000

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function publicJob(record: PersistedUpdateJob): UsageApplyJob {
  const job: UsageApplyJob = {
    id: record.id,
    phase: record.phase,
    target: record.target,
    targetVersion: record.targetVersion,
  }
  if (record.landed !== undefined) job.landed = record.landed
  if (record.restartRequired !== undefined) job.restartRequired = record.restartRequired
  if (record.error !== undefined) job.error = record.error
  if (record.warning !== undefined) job.warning = record.warning
  return job
}

function validPersistedJob(value: unknown): value is PersistedUpdateJob {
  if (value === null || typeof value !== 'object') return false
  const record = value as Partial<PersistedUpdateJob>
  return typeof record.id === 'string'
    && (record.phase === 'running' || record.phase === 'done' || record.phase === 'error')
    && typeof record.target === 'string'
    && typeof record.targetVersion === 'string'
    && typeof record.startedAt === 'number'
}

function refusalCode(result: ChangeResultLike | undefined): string | undefined {
  if (result?.application !== 'failed') return undefined
  return typeof result.error?.code === 'string' && result.error.code !== '' ? result.error.code : undefined
}

function failureText(result: ChangeResultLike | undefined, step: unknown): string {
  if (result?.application === 'cancelled') return '本次更新已取消'
  const error = result?.error
  const diagnostic = typeof error?.diagnostic === 'string' ? error.diagnostic.trim() : ''
  const code = typeof error?.code === 'string' ? error.code : ''
  const incompatible = Array.isArray(error?.incompatible) ? error.incompatible : []
  let detail = diagnostic
  if (detail === '' && incompatible.length > 0) {
    detail = incompatible.map((item) => {
      if (item === null || typeof item !== 'object') return '不兼容依赖'
      const row = item as { name?: unknown; version?: unknown; runtimeVersion?: unknown }
      return `${String(row.name ?? '')}@${String(row.version ?? '')}`
    }).join('、')
  }
  if (detail === '' && code !== '') detail = `官方插件管理器拒绝执行（${code}）`
  if (detail === '') detail = '官方插件管理器报告更新失败'
  const labels: Record<string, string> = {
    check: '检查目标版本时被拒：',
    remove: '移除旧版本时被拒：',
    install: '安装新版本时失败：',
  }
  const label = typeof step === 'string' ? labels[step] ?? '' : ''
  return label + detail
}

function restoreNote(restore: ChangeResultLike | undefined): string {
  if (restore === undefined || restore === null) return ''
  if (restore.application === 'failed' || restore.application === 'cancelled') return '；自动回滚旧版本也失败'
  if (restore.application === 'restart-required') return '；已回滚旧版本文件，需重启 DSH 后生效'
  return '；已恢复旧版本'
}

function restartRequiredFromResult(result: ChangeResultLike | undefined): boolean {
  if (result?.application === 'restart-required') return true
  return result?.application !== 'applied' && result?.restartReason !== undefined && result?.restartReason !== null && result?.restartReason !== ''
}

function gatewayJobRestartRequired(job: Record<string, unknown>): boolean {
  const raw = job.restartRequired
  if (Array.isArray(raw)) return raw.length > 0
  return raw === true
}

export function portFromHostHeader(host: unknown): number | undefined {
  if (typeof host !== 'string' || host === '' || /[\s@/\\?#]/.test(host)) return undefined
  try {
    const url = new URL('http://' + host)
    if (url.port === '') return undefined
    const port = Number(url.port)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
  } catch {
    return undefined
  }
}

export function gatewayRequestHeaders(req: IncomingMessage, port: number): Record<string, string> {
  const hostHeader = `127.0.0.1:${port}`
  const headers: Record<string, string> = {
    host: hostHeader,
    origin: `http://${hostHeader}`,
  }
  const cookie = req.headers.cookie
  if (typeof cookie === 'string' && cookie !== '') headers.cookie = cookie
  const authorization = req.headers.authorization
  if (typeof authorization === 'string' && authorization !== '') headers.authorization = authorization
  return headers
}

export class UsageUpdateRunner {
  private readonly options: UsageUpdateRunnerOptions
  private readonly stateFile: string
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly pollIntervalMs: number
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(options: UsageUpdateRunnerOptions = {}) {
    this.options = options
    this.stateFile = options.stateFile ?? join(resolveDshHome(), 'dsh-usage', 'update-job.json')
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) }))
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS
    this.timeoutMs = options.timeoutMs ?? UPDATE_JOB_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private shared(): SharedRunnerState {
    return sharedState()
  }

  private getManager(): NativePluginManagerLike | undefined {
    if (this.options.getManager !== undefined) return this.options.getManager()
    return getNativePluginManager(this.options.ctx)
  }

  private profileDir(record?: PersistedUpdateJob): string | undefined {
    const source = this.options.profileDir
    const resolved = typeof source === 'function' ? source() : source
    return resolved ?? record?.profileDir ?? resolveProfileLocation(this.options.ctx)?.dir
  }

  private installedVersion(target: string, profileDir: string | undefined): string | undefined {
    if (this.options.readInstalledVersion !== undefined) return this.options.readInstalledVersion(target, profileDir)
    return installedVersionOnDisk(profileDir, target)
  }

  private familyVersion(): string | undefined {
    try {
      return this.options.readFamilyVersion !== undefined ? this.options.readFamilyVersion() : installedFamilyVersion()
    } catch {
      return undefined
    }
  }

  private isLanded(record: PersistedUpdateJob): boolean {
    const profileDir = this.profileDir(record)
    const onDisk = this.installedVersion(record.target, profileDir)
    if (onDisk !== undefined) return onDisk === record.targetVersion
    return this.familyVersion() === record.targetVersion
  }

  private loopKeyOf(record: PersistedUpdateJob): string {
    return `${this.stateFile}:${record.id}`
  }

  private diskLandedWithDependency(record: PersistedUpdateJob): boolean {
    if (this.installedVersion(record.target, this.profileDir(record)) !== record.targetVersion) return false
    const manifest = readProfileManifestSafe(this.profileDir(record))
    if (Object.keys(manifest.dependencies).length > 0 && manifest.dependencies[record.target] === undefined) return false
    return true
  }

  private resolveRestartRequired(record: PersistedUpdateJob, officialRequired?: boolean): boolean {
    if (officialRequired === true || record.restartRequired === true) return true
    return this.familyVersion() !== record.targetVersion
  }

  private isActiveRecord(record: PersistedUpdateJob): boolean {
    return record.phase === 'running' || (record.phase === 'done' && record.restartRequired === true && this.familyVersion() !== record.targetVersion)
  }

  private isRecordRunning(id: string): boolean {
    return this.findRecord(id)?.phase === 'running'
  }

  private recoveryCommand(record: PersistedUpdateJob, version: string | undefined): string {
    const profileDir = this.profileDir(record)
    const base = profileDir !== undefined ? basename(profileDir) : 'web'
    const profileName = isSafeProfileName(base) ? base : 'web'
    const versionSpec = version !== undefined && isReleaseVersion(version) ? version : '<version>'
    return `dsh plugin --profile ${profileName} add ${record.target}@${versionSpec} --registry=https://registry.npmjs.org`
  }

  private withStartLock<T>(fn: () => Promise<T>): Promise<T> {
    const shared = this.shared()
    const prev = shared.startChains.get(this.stateFile) ?? Promise.resolve()
    const run = prev.then(fn)
    const tracked = run.then(() => undefined, () => undefined)
    shared.startChains.set(this.stateFile, tracked)
    void tracked.then(() => {
      if (shared.startChains.get(this.stateFile) === tracked) shared.startChains.delete(this.stateFile)
    })
    return run
  }

  private readPersistedFromDisk(): PersistedUpdateJob | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.stateFile, 'utf8'))
      return validPersistedJob(parsed) ? parsed : undefined
    } catch {
      return undefined
    }
  }

  private findRecord(id?: string): PersistedUpdateJob | undefined {
    const shared = this.shared()
    const fromDisk = this.readPersistedFromDisk()
    const candidates: PersistedUpdateJob[] = []
    if (fromDisk !== undefined) candidates.push(fromDisk)
    if (id !== undefined) {
      const inMemory = shared.records.get(id)
      if (inMemory !== undefined && (shared.recordFiles.get(inMemory.id) ?? this.stateFile) === this.stateFile) candidates.push(inMemory)
    } else {
      for (const record of shared.records.values()) {
        if (shared.recordFiles.get(record.id) === this.stateFile) candidates.push(record)
      }
    }
    let best: PersistedUpdateJob | undefined
    for (const record of candidates) {
      if (id !== undefined && record.id !== id) continue
      if (best === undefined || record.updatedAt >= best.updatedAt) best = record
    }
    return best
  }

  private persist(record: PersistedUpdateJob): PersistedUpdateJob {
    const shared = this.shared()
    const previous = shared.records.get(record.id)
    const updatedAt = Math.max(record.updatedAt, this.now(), (previous?.updatedAt ?? 0) + 1)
    const next: PersistedUpdateJob = { ...record, updatedAt }
    shared.records.set(next.id, next)
    shared.recordFiles.set(next.id, this.stateFile)
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true })
      shared.tmpCounter += 1
      const tmp = `${this.stateFile}.${process.pid}.${shared.tmpCounter}.tmp`
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, this.stateFile)
    } catch {
    }
    return next
  }

  private async updateProfileBundleIndex(record: PersistedUpdateJob, index: number | undefined): Promise<string | undefined> {
    if (index === undefined || index < 0) return undefined
    const profileDir = this.profileDir(record)
    if (profileDir === undefined || !isSafeProfileDir(profileDir)) return undefined
    try {
      const packageJsonPath = join(profileDir, 'package.json')
      const raw = readFileSync(packageJsonPath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw) as { dependencies?: unknown; dsh?: { profile?: { bundles?: unknown } } }
      const deps = parsed.dependencies
      if (deps === null || typeof deps !== 'object' || !Object.hasOwn(deps, record.target)) return undefined
      const profile = parsed.dsh?.profile
      if (profile === undefined || !Array.isArray(profile.bundles)) return undefined
      const bundles = profile.bundles.filter((item): item is string => typeof item === 'string')
      if (!bundles.includes(record.target) || bundles.indexOf(record.target) === index) return undefined
      const nextBundles = bundles.filter(name => name !== record.target)
      nextBundles.splice(Math.min(index, nextBundles.length), 0, record.target)
      profile.bundles = nextBundles
      let mode = 0o600
      try { mode = statSync(packageJsonPath).mode & 0o777 } catch {}
      try { copyFileSync(packageJsonPath, `${packageJsonPath}.bak-usage-update`) } catch {}
      const shared = this.shared()
      shared.tmpCounter += 1
      const tmp = `${packageJsonPath}.usage-update-${process.pid}-${shared.tmpCounter}.tmp`
      writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { mode })
      renameSync(tmp, packageJsonPath)
      return undefined
    } catch (error) {
      return `未能恢复原 bundle 顺序：${messageOf(error)}`
    }
  }

  private async restoreBundleSelection(manager: NativePluginManagerLike, record: PersistedUpdateJob): Promise<string | undefined> {
    const profileDir = this.profileDir(record)
    const manifest = readProfileManifestSafe(profileDir)
    if (manifest.dependencies[record.target] === undefined || manifest.bundles.includes(record.target)) return undefined
    if (typeof manager.setBundleEnabled !== 'function') return '未能恢复 bundle 勾选：当前环境缺少 setBundleEnabled'
    try {
      await manager.setBundleEnabled(record.target, true)
      return undefined
    } catch (error) {
      return `未能恢复 bundle 勾选：${messageOf(error)}`
    }
  }

  private combineWarnings(...parts: Array<string | undefined>): string | undefined {
    const list = parts.filter((part): part is string => part !== undefined && part.trim() !== '')
    return list.length > 0 ? list.join('；') : undefined
  }

  private async reconcile(record: PersistedUpdateJob, req?: IncomingMessage): Promise<PersistedUpdateJob> {
    if (record.phase === 'done' || record.phase === 'error') return record
    const shared = this.shared()
    const loopRunning = shared.runningLoops.has(this.loopKeyOf(record))
    if (!loopRunning && this.diskLandedWithDependency(record)) {
      shared.unavailableSince.delete(record.id)
      return this.persist({
        ...record,
        phase: 'done',
        landed: record.targetVersion,
        restartRequired: this.resolveRestartRequired(record),
      })
    }
    if (record.ownerPid !== undefined && record.ownerPid !== process.pid) {
      return this.persist({
        ...record,
        phase: 'error',
        error: record.error ?? '宿主进程已重启，上次更新任务已中断，请重新发起更新',
      })
    }
    if (!loopRunning && this.now() - record.startedAt >= this.timeoutMs) {
      return this.persist({
        ...record,
        phase: 'error',
        error: '更新超时（超过 8 分钟无活跃执行器），请检查插件管理任务或稍后重试',
      })
    }
    if (record.viaGateway && record.gatewayJobId !== undefined && record.gatewayPort !== undefined && req !== undefined) {
      const lastCheck = shared.lastStatusCheck.get(record.id) ?? 0
      if (lastCheck === 0 || this.now() - lastCheck >= 1_000) {
        shared.lastStatusCheck.set(record.id, this.now())
        const status = await this.queryGatewayJob(req, record.gatewayPort, record.gatewayJobId)
        if (status.kind === 'job') {
          shared.unavailableSince.delete(record.id)
          if (!loopRunning) {
            const warnings = Array.isArray(status.job.warnings) ? status.job.warnings.filter((w): w is string => typeof w === 'string') : []
            if (status.job.phase === 'done' && this.isLanded(record)) {
              return this.persist({
                ...record,
                phase: 'done',
                landed: record.targetVersion,
                restartRequired: gatewayJobRestartRequired(status.job) || this.resolveRestartRequired(record),
                ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
              })
            }
            if (status.job.phase === 'error') {
              return this.persist({
                ...record,
                phase: 'error',
                error: typeof status.job.error === 'string' && status.job.error !== '' ? status.job.error : '更新任务失败',
                ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
              })
            }
          }
        } else if (!loopRunning) {
          const since = shared.unavailableSince.get(record.id)
          if (since === undefined) {
            shared.unavailableSince.set(record.id, this.now())
          } else if (this.now() - since >= GATEWAY_UNAVAILABLE_DONE_MS && this.diskLandedWithDependency(record)) {
            return this.persist({
              ...record,
              phase: 'done',
              landed: record.targetVersion,
              restartRequired: this.resolveRestartRequired(record),
            })
          }
        }
      }
    }
    return record
  }

  private async queryGatewayJob(
    req: IncomingMessage,
    port: number,
    gatewayJobId: string,
  ): Promise<{ kind: 'job'; job: Record<string, unknown> } | { kind: 'unavailable' }> {
    try {
      const response = await this.fetchImpl(
        `http://127.0.0.1:${port}/api/plugin-manager/status?job=${encodeURIComponent(gatewayJobId)}`,
        withIdentityEncoding({
          headers: gatewayRequestHeaders(req, port),
          cache: 'no-store',
          signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
        }),
      )
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        return { kind: 'unavailable' }
      }
      const body = await response.json().catch(() => undefined) as { job?: unknown } | undefined
      if (body === undefined || body.job === null || typeof body.job !== 'object') return { kind: 'unavailable' }
      return { kind: 'job', job: body.job as Record<string, unknown> }
    } catch {
      return { kind: 'unavailable' }
    }
  }

  async start(params: UpdateRunnerStartParams, req?: IncomingMessage): Promise<{ status: number; job?: UsageApplyJob; error?: string }> {
    if (!isFamilyUpdatePackage(params.target) || !isReleaseVersion(params.targetVersion)) {
      return { status: 400, error: '无效的更新目标包或目标版本' }
    }
    return this.withStartLock<{ status: number; job?: UsageApplyJob; error?: string }>(async () => {
      const existing = this.findRecord()
      if (existing !== undefined) {
        const reconciled = await this.reconcile(existing, req)
        if (reconciled.phase === 'running') {
          if (reconciled.target !== params.target || reconciled.targetVersion !== params.targetVersion) {
            return { status: 409, error: `另一个更新任务正在进行中（${reconciled.target}@${reconciled.targetVersion}），请等待其完成后再试` }
          }
          this.ensureBackground(reconciled, req)
          return { status: 200, job: publicJob(reconciled) }
        }
      }
      const now = this.now()
      const profileDir = this.profileDir()
      const record: PersistedUpdateJob = {
        id: this.options.idFactory !== undefined ? this.options.idFactory() : randomUUID(),
        phase: 'running',
        target: params.target,
        targetVersion: params.targetVersion,
        startedAt: now,
        updatedAt: now,
        ownerPid: process.pid,
        ...(profileDir !== undefined ? { profileDir } : {}),
        ...(params.registry !== undefined ? { registry: params.registry } : {}),
      }
      const saved = this.persist(record)
      this.ensureBackground(saved, req)
      return { status: 200, job: publicJob(saved) }
    })
  }

  async get(id: string | undefined, req?: IncomingMessage): Promise<{ status: number; job?: UsageApplyJob | null }> {
    const record = this.findRecord(id)
    if (record === undefined) return id !== undefined ? { status: 404, job: null } : { status: 200, job: null }
    const reconciled = await this.reconcile(record, req)
    if (reconciled.phase === 'running') this.ensureBackground(reconciled, req)
    if (id === undefined && !this.isActiveRecord(reconciled)) return { status: 200, job: null }
    return { status: 200, job: publicJob(reconciled) }
  }

  async getActiveSummary(): Promise<UsageApplyJob | null> {
    const record = this.findRecord()
    if (record === undefined) return null
    const reconciled = await this.reconcile(record)
    return this.isActiveRecord(reconciled) ? publicJob(reconciled) : null
  }

  private ensureBackground(record: PersistedUpdateJob, req?: IncomingMessage): void {
    const shared = this.shared()
    const loopKey = this.loopKeyOf(record)
    if (shared.runningLoops.has(loopKey)) return
    if (record.ownerPid !== undefined && record.ownerPid !== process.pid) return
    const manager = this.getManager()
    const hasNative = manager !== undefined && typeof manager.updateBundle === 'function'
    if (!hasNative && record.viaGateway !== true && req === undefined) return
    shared.runningLoops.add(loopKey)
    const task = hasNative ? this.executeNative(record) : this.executeGatewayFallback(record, req)
    void task.catch((error: unknown) => {
      const current = this.findRecord(record.id) ?? record
      if (current.phase !== 'running') return
      this.persist({ ...current, phase: 'error', error: messageOf(error) })
    }).finally(() => {
      shared.runningLoops.delete(loopKey)
    })
  }

  private async executeNative(initial: PersistedUpdateJob): Promise<void> {
    const manager = this.getManager()
    if (manager === undefined || typeof manager.updateBundle !== 'function') return
    let current = this.findRecord(initial.id) ?? initial
    const profileDir = this.profileDir(current)
    const beforeManifest = readProfileManifestSafe(profileDir)
    const rawIndex = beforeManifest.bundles.indexOf(current.target)
    const bundleIndex = rawIndex >= 0 ? rawIndex : undefined
    const previousVersion = this.installedVersion(current.target, profileDir)
    const options = {
      requestId: current.id,
      ...(current.registry !== undefined ? { registry: current.registry } : {}),
    }
    const invoke = async (): Promise<UpdateBundleOutcomeLike> => {
      const outcome = await manager.updateBundle!(current.target, current.targetVersion, options)
      return (outcome ?? {}) as UpdateBundleOutcomeLike
    }

    let outcome: UpdateBundleOutcomeLike
    try {
      outcome = await invoke()
      if (refusalCode(outcome.result) === 'bundle-in-use' && this.isRecordRunning(current.id)) {
        await this.sleep(1_000)
        if (!this.isRecordRunning(current.id)) return
        outcome = await invoke()
        if (refusalCode(outcome.result) === 'bundle-in-use') {
          current = this.findRecord(current.id) ?? current
          if (current.phase === 'running') {
            const selectionWarning = await this.restoreBundleSelection(manager, current)
            const orderWarning = await this.updateProfileBundleIndex(current, bundleIndex)
            this.persist({
              ...current,
              phase: 'error',
              error: '插件仍被当前 DSH 进程占用（bundle-in-use），请重启 DSH 后再执行更新',
              ...(this.combineWarnings(selectionWarning, orderWarning) !== undefined ? { warning: this.combineWarnings(selectionWarning, orderWarning) } : {}),
            })
          }
          return
        }
      }
    } catch (error) {
      current = this.findRecord(initial.id) ?? current
      if (current.phase === 'running') {
        const selectionWarning = await this.restoreBundleSelection(manager, current)
        const orderWarning = await this.updateProfileBundleIndex(current, bundleIndex)
        this.persist({
          ...current,
          phase: 'error',
          error: messageOf(error),
          ...(this.combineWarnings(selectionWarning, orderWarning) !== undefined ? { warning: this.combineWarnings(selectionWarning, orderWarning) } : {}),
        })
      }
      return
    }

    current = this.findRecord(initial.id) ?? current
    if (current.phase !== 'running') return
    const application = outcome.result?.application
    if (application === 'failed' || application === 'cancelled') {
      const selectionWarning = await this.restoreBundleSelection(manager, current)
      const orderWarning = await this.updateProfileBundleIndex(current, bundleIndex)
      const manifestNow = readProfileManifestSafe(this.profileDir(current))
      const restoreFailed = outcome.restore !== undefined && (outcome.restore.application === 'failed' || outcome.restore.application === 'cancelled')
      const recoveryHint = restoreFailed && manifestNow.dependencies[current.target] === undefined
        ? `；请执行官方命令恢复：${this.recoveryCommand(current, previousVersion ?? (typeof outcome.from === 'string' ? outcome.from : undefined))}`
        : ''
      this.persist({
        ...current,
        phase: 'error',
        error: failureText(outcome.result, outcome.step) + restoreNote(outcome.restore) + recoveryHint,
        ...(this.combineWarnings(selectionWarning, orderWarning) !== undefined ? { warning: this.combineWarnings(selectionWarning, orderWarning) } : {}),
      })
      return
    }

    let installed = this.installedVersion(current.target, profileDir)
    let manifestAfter = readProfileManifestSafe(profileDir)
    const hasProfileDir = profileDir !== undefined
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (!this.isRecordRunning(current.id)) return
      if (installed === current.targetVersion && (!hasProfileDir || manifestAfter.dependencies[current.target] !== undefined)) break
      await this.sleep(500)
      installed = this.installedVersion(current.target, profileDir)
      manifestAfter = readProfileManifestSafe(profileDir)
    }
    if (installed !== current.targetVersion || (profileDir !== undefined && manifestAfter.dependencies[current.target] === undefined)) {
      current = this.findRecord(current.id) ?? current
      if (current.phase === 'running') {
        const selectionWarning = await this.restoreBundleSelection(manager, current)
        const orderWarning = await this.updateProfileBundleIndex(current, bundleIndex)
        this.persist({
          ...current,
          phase: 'error',
          error: `官方插件管理器报告完成，但安装版本仍为 ${installed ?? '未知'}（目标 ${current.targetVersion}），更新未生效`,
          ...(this.combineWarnings(selectionWarning, orderWarning) !== undefined ? { warning: this.combineWarnings(selectionWarning, orderWarning) } : {}),
        })
      }
      return
    }

    current = this.findRecord(current.id) ?? current
    if (current.phase !== 'running') return
    const selectionWarning = await this.restoreBundleSelection(manager, current)
    const orderWarning = await this.updateProfileBundleIndex(current, bundleIndex)
    if (!this.isRecordRunning(current.id)) return
    const resultWarnings = Array.isArray(outcome.result?.warnings)
      ? outcome.result.warnings.filter((item): item is string => typeof item === 'string' && item.trim() !== '').join('；')
      : undefined
    this.persist({
      ...current,
      phase: 'done',
      landed: installed,
      restartRequired: restartRequiredFromResult(outcome.result) || this.familyVersion() !== current.targetVersion,
      ...(this.combineWarnings(selectionWarning, orderWarning, resultWarnings) !== undefined ? { warning: this.combineWarnings(selectionWarning, orderWarning, resultWarnings)! } : {}),
    })
  }

  private async fetchNpmLatestVersion(target: string): Promise<string | undefined> {
    if (this.options.fetchLatestVersion !== undefined) return this.options.fetchLatestVersion(target)
    const info = await fetchRegistryLatest(target, this.fetchImpl)
    return info?.version
  }

  private async executeGatewayFallback(initial: PersistedUpdateJob, req?: IncomingMessage): Promise<void> {
    let current = this.findRecord(initial.id) ?? initial
    const port = current.gatewayPort ?? (req !== undefined ? portFromHostHeader(req.headers.host) : undefined)
    if (port === undefined || req === undefined) {
      this.persist({ ...current, phase: 'error', error: '当前环境缺少官方 updateBundle，且无法确定本机插件管理网关端口' })
      return
    }
    if (current.viaGateway !== true || current.gatewayJobId === undefined) {
      const npmLatest = await this.fetchNpmLatestVersion(current.target)
      if (npmLatest !== current.targetVersion) {
        this.persist({
          ...current,
          phase: 'error',
          error: `回退网关只能安装 npm latest（${npmLatest ?? '未知'}），与兼容目标版本 ${current.targetVersion} 不一致，已拒绝执行`,
        })
        return
      }
      try {
        const probe = await this.fetchImpl(`http://127.0.0.1:${port}/api/plugin-manager/mode`, withIdentityEncoding({
          headers: gatewayRequestHeaders(req, port),
          cache: 'no-store',
          signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
        }))
        await probe.body?.cancel().catch(() => {})
        if (!probe.ok) {
          this.persist({ ...current, phase: 'error', error: `插件管理网关不可用（HTTP ${String(probe.status)}）` })
          return
        }
        const response = await this.fetchImpl(`http://127.0.0.1:${port}/api/plugin-manager/update`, withIdentityEncoding({
          method: 'POST',
          headers: { ...gatewayRequestHeaders(req, port), 'content-type': 'application/json' },
          body: JSON.stringify({ id: current.target }),
          signal: AbortSignal.timeout(30_000),
        }))
        const body = await response.json().catch(() => ({})) as { jobId?: unknown; error?: unknown }
        if (response.status === 409 && typeof body.error === 'string' && /already at/i.test(body.error)) {
          if (this.isLanded(current)) {
            this.persist({ ...current, phase: 'done', landed: current.targetVersion, restartRequired: this.resolveRestartRequired(current) })
            return
          }
          this.persist({ ...current, phase: 'error', error: body.error })
          return
        }
        if (!response.ok) {
          this.persist({ ...current, phase: 'error', error: typeof body.error === 'string' && body.error !== '' ? body.error : `网关更新请求失败（HTTP ${String(response.status)}）` })
          return
        }
        if (typeof body.jobId !== 'string' || body.jobId === '') {
          this.persist({ ...current, phase: 'error', error: '网关更新接口未返回 jobId' })
          return
        }
        current = this.persist({ ...current, viaGateway: true, gatewayJobId: body.jobId, gatewayPort: port })
      } catch (error) {
        if (this.isLanded(current)) {
          this.persist({ ...current, phase: 'done', landed: current.targetVersion, restartRequired: false })
          return
        }
        this.persist({ ...current, phase: 'error', error: messageOf(error) })
        return
      }
    }

    let unavailableSince: number | undefined
    for (;;) {
      current = this.findRecord(initial.id) ?? current
      if (current.phase !== 'running') return
      if (this.now() - current.startedAt >= this.timeoutMs) {
        this.persist({ ...current, phase: 'error', error: '更新超时（超过 8 分钟未完成），请稍后重试' })
        return
      }
      await this.sleep(this.pollIntervalMs)
      const status = await this.queryGatewayJob(req, port, current.gatewayJobId!)
      if (status.kind === 'unavailable') {
        if (unavailableSince === undefined) unavailableSince = this.now()
        if (this.now() - unavailableSince >= GATEWAY_UNAVAILABLE_DONE_MS && this.isLanded(current)) {
          this.persist({
            ...current,
            phase: 'done',
            landed: current.targetVersion,
            restartRequired: this.resolveRestartRequired(current),
          })
          return
        }
        continue
      }
      unavailableSince = undefined
      if (status.kind === 'job') {
        if (status.job.phase === 'done') {
          if (this.isLanded(current) || this.installedVersion(current.target, this.profileDir(current)) === current.targetVersion) {
            this.persist({
              ...current,
              phase: 'done',
              landed: current.targetVersion,
              restartRequired: gatewayJobRestartRequired(status.job) || this.resolveRestartRequired(current),
            })
            return
          }
          continue
        }
        if (status.job.phase === 'error') {
          const warnings = Array.isArray(status.job.warnings) ? status.job.warnings.filter((w): w is string => typeof w === 'string') : []
          this.persist({
            ...current,
            phase: 'error',
            error: typeof status.job.error === 'string' ? status.job.error : '网关更新失败',
            ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
          })
          return
        }
      }
    }
  }
}
