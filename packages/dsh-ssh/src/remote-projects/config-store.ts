/**
 * Persists non-secret multi-device aggregation settings (`~/.dsh/dsh-ssh-projects.json`)
 * and warm-start metadata snapshots (`~/.dsh/dsh-ssh-projects-cache.json`).
 * Never stores SSH credentials or conversation message bodies.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from '../dsh-home.ts'
import type {
  RemoteDeviceConfig,
  RemoteDeviceConfigPatch,
  RemoteDeviceSnapshot,
  RemotePinnedProject,
  RemoteProjectsConfig,
} from '../protocol.ts'

const MAX_PINNED_PER_DEVICE = 64
const MAX_IGNORED_PER_DEVICE = 256
const MAX_CACHED_DEVICES = 32
const MAX_CACHED_PROJECTS_PER_DEVICE = 80
const MAX_CACHED_SESSIONS_PER_PROJECT = 50
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function defaultConfigPath(): string {
  return join(dshHome(), 'dsh-ssh-projects.json')
}

function defaultCachePath(): string {
  return join(dshHome(), 'dsh-ssh-projects-cache.json')
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, filePath)
}

function sanitizeOptionalPath(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${field} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (hasControlChar(trimmed)) throw new Error(`${field} contains invalid control characters`)
  return trimmed
}

function sanitizeProjects(value: unknown, limit = MAX_PINNED_PER_DEVICE): RemotePinnedProject[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: RemotePinnedProject[] = []
  for (const item of value) {
    if (out.length >= limit) break
    if (typeof item !== 'object' || item === null) continue
    const rawPath = (item as { path?: unknown }).path
    if (typeof rawPath !== 'string') continue
    const trimmed = rawPath.trim()
    if (trimmed === '' || hasControlChar(trimmed)) continue
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    const rawTitle = (item as { title?: unknown }).title
    const title = typeof rawTitle === 'string' && rawTitle.trim() !== '' && !hasControlChar(rawTitle)
      ? rawTitle.trim()
      : undefined
    out.push(title !== undefined ? { path: trimmed, title } : { path: trimmed })
  }
  return out
}

function normalizeDeviceConfig(raw: unknown): RemoteDeviceConfig | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.alias !== 'string' || rec.alias.trim() === '' || hasControlChar(rec.alias)) {
    return undefined
  }
  const alias = rec.alias.trim()
  const enabled = Boolean(rec.enabled)
  let dshHomeVal: string | undefined
  let dshBinVal: string | undefined
  try {
    dshHomeVal = sanitizeOptionalPath(rec.dshHome, 'dshHome')
    dshBinVal = sanitizeOptionalPath(rec.dshBin, 'dshBin')
  } catch {
    return undefined
  }
  const ignoredProjects = sanitizeProjects(rec.ignoredProjects, MAX_IGNORED_PER_DEVICE)
  return {
    alias,
    enabled,
    ...(dshHomeVal !== undefined ? { dshHome: dshHomeVal } : {}),
    ...(dshBinVal !== undefined ? { dshBin: dshBinVal } : {}),
    pinnedProjects: sanitizeProjects(rec.pinnedProjects),
    ...(ignoredProjects.length > 0 ? { ignoredProjects } : {}),
  }
}

export class RemoteProjectsConfigStore {
  readonly configPath: string
  readonly cachePath: string

  constructor(configPath = defaultConfigPath(), cachePath = defaultCachePath()) {
    this.configPath = configPath
    this.cachePath = cachePath
  }

  readConfig(): RemoteProjectsConfig {
    if (!existsSync(this.configPath)) {
      return { version: 1, devices: [] }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as { devices?: unknown }
      const rawDevices = Array.isArray(parsed?.devices) ? parsed.devices : []
      const seen = new Set<string>()
      const devices: RemoteDeviceConfig[] = []
      for (const item of rawDevices) {
        const normalized = normalizeDeviceConfig(item)
        if (normalized === undefined || seen.has(normalized.alias)) continue
        seen.add(normalized.alias)
        devices.push(normalized)
      }
      return { version: 1, devices }
    } catch {
      return { version: 1, devices: [] }
    }
  }

  getDevice(alias: string): RemoteDeviceConfig {
    const existing = this.readConfig().devices.find(d => d.alias === alias)
    if (existing !== undefined) return existing
    return { alias, enabled: false, pinnedProjects: [] }
  }

  patchDevice(patch: RemoteDeviceConfigPatch): RemoteDeviceConfig {
    const alias = typeof patch.alias === 'string' ? patch.alias.trim() : ''
    if (alias === '' || hasControlChar(alias)) {
      throw new Error('alias is required')
    }
    const config = this.readConfig()
    const index = config.devices.findIndex(d => d.alias === alias)
    const prev: RemoteDeviceConfig = index >= 0
      ? config.devices[index]!
      : { alias, enabled: false, pinnedProjects: [] }

    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled
    const nextDshHome = patch.dshHome === null
      ? undefined
      : (patch.dshHome !== undefined ? sanitizeOptionalPath(patch.dshHome, 'dshHome') : prev.dshHome)
    const nextDshBin = patch.dshBin === null
      ? undefined
      : (patch.dshBin !== undefined ? sanitizeOptionalPath(patch.dshBin, 'dshBin') : prev.dshBin)
    const nextPinned = patch.pinnedProjects !== undefined
      ? sanitizeProjects(patch.pinnedProjects)
      : prev.pinnedProjects
    const nextIgnored = patch.ignoredProjects !== undefined
      ? sanitizeProjects(patch.ignoredProjects, MAX_IGNORED_PER_DEVICE)
      : prev.ignoredProjects ?? []

    const updated: RemoteDeviceConfig = {
      alias,
      enabled: nextEnabled,
      ...(nextDshHome !== undefined ? { dshHome: nextDshHome } : {}),
      ...(nextDshBin !== undefined ? { dshBin: nextDshBin } : {}),
      pinnedProjects: nextPinned,
      ...(nextIgnored.length > 0 ? { ignoredProjects: nextIgnored } : {}),
    }

    if (index >= 0) {
      config.devices[index] = updated
    } else {
      config.devices.push(updated)
    }
    atomicWriteJson(this.configPath, config)
    return updated
  }

  addPinnedProject(alias: string, path: string, title?: string): RemoteDeviceConfig {
    const cleanPath = sanitizeOptionalPath(path, 'path')
    if (cleanPath === undefined) throw new Error('project path is required')
    const cleanTitle = sanitizeOptionalPath(title, 'title')
    const current = this.getDevice(alias)
    const nextPinned = current.pinnedProjects.filter(p => p.path !== cleanPath)
    nextPinned.unshift(cleanTitle !== undefined ? { path: cleanPath, title: cleanTitle } : { path: cleanPath })
    const nextIgnored = (current.ignoredProjects ?? []).filter(p => p.path !== cleanPath)
    return this.patchDevice({
      alias,
      enabled: true,
      pinnedProjects: nextPinned.slice(0, MAX_PINNED_PER_DEVICE),
      ignoredProjects: nextIgnored,
    })
  }

  removePinnedProject(alias: string, path: string): RemoteDeviceConfig {
    const current = this.getDevice(alias)
    return this.patchDevice({
      alias,
      pinnedProjects: current.pinnedProjects.filter(p => p.path !== path),
    })
  }

  removeAlias(alias: string): void {
    const config = this.readConfig()
    const next = config.devices.filter(d => d.alias !== alias)
    if (next.length !== config.devices.length) {
      atomicWriteJson(this.configPath, { version: 1, devices: next })
    }
    const cached = this.readCache()
    if (cached.some(s => s.alias === alias)) {
      this.writeCache(cached.filter(s => s.alias !== alias))
    }
  }

  readCache(): RemoteDeviceSnapshot[] {
    if (!existsSync(this.cachePath)) return []
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as { version?: unknown; devices?: unknown }
      if (parsed?.version !== 1 || !Array.isArray(parsed.devices)) return []
      return (parsed.devices as RemoteDeviceSnapshot[])
        .filter(d => typeof d?.alias === 'string' && Array.isArray(d.projects))
        .slice(0, MAX_CACHED_DEVICES)
        .map(d => ({ ...d, stale: true }))
    } catch {
      return []
    }
  }

  writeCache(snapshots: readonly RemoteDeviceSnapshot[]): void {
    const bounded = snapshots.slice(0, MAX_CACHED_DEVICES).map(snap => ({
      alias: snap.alias,
      host: snap.host,
      user: snap.user,
      port: snap.port,
      enabled: snap.enabled,
      status: snap.status === 'syncing' ? 'idle' : snap.status,
      ...(snap.hostname !== undefined ? { hostname: snap.hostname } : {}),
      ...(snap.platform !== undefined ? { platform: snap.platform } : {}),
      ...(snap.dshHome !== undefined ? { dshHome: snap.dshHome } : {}),
      dshAvailable: snap.dshAvailable,
      ...(snap.dshPath !== undefined ? { dshPath: snap.dshPath } : {}),
      ...(snap.hostTurnAvailable !== undefined ? { hostTurnAvailable: snap.hostTurnAvailable } : {}),
      ...(snap.hostTurnPresetsAvailable !== undefined ? { hostTurnPresetsAvailable: snap.hostTurnPresetsAvailable } : {}),
      ...(snap.models !== undefined && snap.models.length > 0 ? { models: snap.models.slice(0, 200) } : {}),
      ...(snap.defaultModel !== undefined ? { defaultModel: snap.defaultModel } : {}),
      ...(snap.agentPresets !== undefined && snap.agentPresets.length > 0 ? { agentPresets: snap.agentPresets.slice(0, 100) } : {}),
      ...(snap.fingerprint !== undefined ? { fingerprint: snap.fingerprint } : {}),
      ...(snap.fetchedAt !== undefined ? { fetchedAt: snap.fetchedAt } : {}),
      ...(snap.latencyMs !== undefined ? { latencyMs: snap.latencyMs } : {}),
      stale: true,
      projects: snap.projects.slice(0, MAX_CACHED_PROJECTS_PER_DEVICE).map(p => ({
        ...p,
        sessions: p.sessions.slice(0, MAX_CACHED_SESSIONS_PER_PROJECT),
      })),
      ungroupedSessions: snap.ungroupedSessions.slice(0, MAX_CACHED_SESSIONS_PER_PROJECT),
    }))
    try {
      atomicWriteJson(this.cachePath, { version: 1, savedAt: Date.now(), devices: bounded })
    } catch {
      // Cache persistence is best-effort and never breaks live operation.
    }
  }
}
