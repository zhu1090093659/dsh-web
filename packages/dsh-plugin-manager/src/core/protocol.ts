// Official RPC responses are untrusted; parsers reject shape drift so callers can fall back.
export interface InstalledPluginChild {
  id: string
  name: string
  enabled: boolean
  locked?: boolean
}

export interface InstalledPluginItem {
  id: string
  name: string
  version: string
  source: { kind: 'npm' | 'git'; spec: string }
  installedAt: string
  enabled: boolean
  commit?: string
  children?: InstalledPluginChild[]
}

export type RestartMode = 'relaunch' | 'shell' | 'systemd' | 'desktop' | 'manual'

// A leading dash would be parsed as a systemctl option instead of a unit name.
const SYSTEMD_UNIT_RE = /^(?!-)[a-zA-Z0-9:_.@-]+\.service$/

export function isSystemdUnitName(value: string): boolean {
  return SYSTEMD_UNIT_RE.test(value)
}

export type RestartPlanWire =
  | { mode: 'systemd'; unit: string }
  | { mode: 'relaunch' | 'shell' | 'desktop' | 'manual' }

export interface PluginUpdateResult {
  plugin: InstalledPluginItem
  // The version landed even when the running host still needs a restart to load it.
  restartRequired: string[]
}

export interface PluginUpdateOutcome {
  id: string
  phase: 'pending' | 'running' | 'done' | 'error'
  targetVersion?: string
  landed?: string
  error?: string
  restartRequired?: boolean
}

export interface PluginBatchUpdateResult {
  applied: PluginUpdateOutcome[]
  failed: PluginUpdateOutcome[]
}

export interface InstallProgressItem {
  kind: 'idle' | 'install' | 'update'
  stage: 'fetch' | 'download' | 'extract' | 'write'
  percent?: number
}

export type PluginUpdateKind = 'update' | 'migrate'

export interface PluginUpdateItem {
  id: string
  current: string
  latest: string
  kind?: PluginUpdateKind
  target?: string
  targetVersion?: string
  requiresDsh?: string
  compatible?: boolean
  // hostVersion is present only after a real comparison; absence means the requirement was unverifiable.
  hostVersion?: string
}

export interface PluginFailureItem {
  pluginId: string
  kind: 'load-failure' | 'hang' | 'late-rejection'
  message: string
  stack: string
  installPath: string
  at: string
}

export interface PluginFailuresSnapshot {
  items: PluginFailureItem[]
  pluginRoot: string
  safeMode: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function parsePluginChild(value: unknown, rowIndex: number, childIndex: number): InstalledPluginChild {
  if (!isRecord(value) || !isString(value.id) || !isString(value.name) || typeof value.enabled !== 'boolean') {
    throw new Error(`plugin-manager: plugin row ${String(rowIndex)} child ${String(childIndex)} is invalid`)
  }
  return {
    id: value.id,
    name: value.name,
    enabled: value.enabled,
    ...typeof value.locked === 'boolean' ? { locked: value.locked } : {},
  }
}

function parsePlugin(value: unknown, index: number): InstalledPluginItem {
  if (!isRecord(value) || !isString(value.id) || !isString(value.name)
    || !isString(value.version) || !isString(value.installedAt)
    || typeof value.enabled !== 'boolean'
    || !isRecord(value.source) || (value.source.kind !== 'npm' && value.source.kind !== 'git')
    || !isString(value.source.spec)) {
    throw new Error(`plugin-manager: plugin row ${String(index)} is invalid`)
  }
  if (value.children !== undefined && !Array.isArray(value.children)) {
    throw new Error(`plugin-manager: plugin row ${String(index)} children is invalid`)
  }
  const children = (value.children as unknown[] | undefined)?.map((child, childIndex) => parsePluginChild(child, index, childIndex))
  return {
    id: value.id,
    name: value.name,
    version: value.version,
    source: { kind: value.source.kind, spec: value.source.spec },
    installedAt: value.installedAt,
    enabled: value.enabled,
    ...isString(value.commit) ? { commit: value.commit } : {},
    ...children !== undefined ? { children } : {},
  }
}

export function parsePluginList(value: unknown): InstalledPluginItem[] {
  if (!isRecord(value) || !Array.isArray(value.plugins)) {
    throw new Error('plugin-manager: response must contain a plugins array')
  }
  return value.plugins.map((plugin, index) => parsePlugin(plugin, index))
}

export function parseInstalledPlugin(value: unknown): InstalledPluginItem {
  if (!isRecord(value) || value.plugin === undefined) {
    throw new Error('plugin-manager: response must contain a plugin row')
  }
  return parsePlugin(value.plugin, 0)
}

export function parseRestartRequired(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item !== '') names.push(item)
  }
  return names
}

export function parseInstallStatus(value: unknown): InstallProgressItem {
  if (!isRecord(value) || !isRecord(value.progress)
    || (value.progress.kind !== 'idle' && value.progress.kind !== 'install' && value.progress.kind !== 'update')
    || (value.progress.stage !== 'fetch' && value.progress.stage !== 'download'
      && value.progress.stage !== 'extract' && value.progress.stage !== 'write')
    || (value.progress.percent !== undefined
      && (typeof value.progress.percent !== 'number' || !Number.isFinite(value.progress.percent)))) {
    throw new Error('plugin-manager: response must contain a valid progress state')
  }
  return {
    kind: value.progress.kind,
    stage: value.progress.stage,
    ...typeof value.progress.percent === 'number' ? { percent: value.progress.percent } : {},
  }
}

export function parseUpdateList(value: unknown): PluginUpdateItem[] {
  if (!isRecord(value) || !Array.isArray(value.updates)) {
    throw new Error('plugin-manager: response must contain an updates array')
  }
  return value.updates.map((update, index) => {
    if (!isRecord(update) || !isString(update.id) || !isString(update.current) || !isString(update.latest)) {
      throw new Error(`plugin-manager: update row ${String(index)} is invalid`)
    }
    const kind = update.kind === undefined ? 'update' : update.kind
    if (kind !== 'update' && kind !== 'migrate') {
      throw new Error(`plugin-manager: update row ${String(index)} is invalid`)
    }
    const row: PluginUpdateItem = { id: update.id, current: update.current, latest: update.latest }
    if (kind === 'migrate') {
      if (!isString(update.target) || !isString(update.targetVersion)) {
        throw new Error(`plugin-manager: update row ${String(index)} is invalid`)
      }
      row.kind = 'migrate'
      row.target = update.target
      row.targetVersion = update.targetVersion
    }
    if (update.requiresDsh !== undefined) {
      if (!isString(update.requiresDsh)) {
        throw new Error(`plugin-manager: update row ${String(index)} is invalid`)
      }
      row.requiresDsh = update.requiresDsh
    }
    if (update.compatible !== undefined) {
      if (typeof update.compatible !== 'boolean') {
        throw new Error(`plugin-manager: update row ${String(index)} is invalid`)
      }
      row.compatible = update.compatible
    }
    if (update.hostVersion !== undefined) {
      if (!isString(update.hostVersion)) {
        throw new Error(`plugin-manager: update row ${String(index)} is invalid`)
      }
      row.hostVersion = update.hostVersion
    }
    return row
  })
}

export function parseUpdateOutcomes(value: unknown): PluginUpdateOutcome[] {
  if (!Array.isArray(value)) return []
  const rows: PluginUpdateOutcome[] = []
  for (const item of value) {
    if (!isRecord(item) || !isString(item.id) || item.id === '') continue
    const phase = item.phase
    if (phase !== 'pending' && phase !== 'running' && phase !== 'done' && phase !== 'error') continue
    const row: PluginUpdateOutcome = { id: item.id, phase }
    if (isString(item.targetVersion) && item.targetVersion !== '') row.targetVersion = item.targetVersion
    if (isString(item.landed) && item.landed !== '') row.landed = item.landed
    if (isString(item.error) && item.error !== '') row.error = item.error
    if (item.restartRequired === true) row.restartRequired = true
    rows.push(row)
  }
  return rows
}

export function batchUpdateResult(rows: readonly PluginUpdateOutcome[]): PluginBatchUpdateResult {
  const applied: PluginUpdateOutcome[] = []
  const failed: PluginUpdateOutcome[] = []
  for (const row of rows) {
    if (row.phase === 'done') applied.push(row)
    else if (row.phase === 'error') failed.push(row)
  }
  return { applied, failed }
}

export function parseRestartMode(value: unknown): RestartMode {
  const restart = isRecord(value) ? value.restart : undefined
  const mode = isRecord(restart) ? restart.mode : undefined
  if (mode !== 'relaunch' && mode !== 'shell' && mode !== 'systemd' && mode !== 'desktop' && mode !== 'manual') {
    throw new Error('plugin-manager: response must contain a restart mode')
  }
  return mode
}

export function parseRestartPlan(value: unknown): RestartPlanWire {
  const mode = parseRestartMode(value)
  if (mode !== 'systemd') return { mode }
  const restart = isRecord(value) ? value.restart : undefined
  const unit = isRecord(restart) ? restart.unit : undefined
  if (!isString(unit) || !isSystemdUnitName(unit)) {
    throw new Error('plugin-manager: response must name the systemd unit a systemd restart uses')
  }
  return { mode, unit }
}

export function parseFailuresSnapshot(value: unknown): PluginFailuresSnapshot {
  if (!isRecord(value) || !Array.isArray(value.items)
    || !isString(value.pluginRoot) || typeof value.safeMode !== 'boolean') {
    throw new Error('plugin-manager: response must contain a failures snapshot')
  }
  return {
    items: value.items.map((item, index) => {
      if (!isRecord(item) || !isString(item.pluginId)
        || (item.kind !== 'load-failure' && item.kind !== 'hang' && item.kind !== 'late-rejection')
        || !isString(item.message) || !isString(item.stack)
        || !isString(item.installPath) || !isString(item.at)) {
        throw new Error(`plugin-manager: failure row ${String(index)} is invalid`)
      }
      return {
        pluginId: item.pluginId,
        kind: item.kind,
        message: item.message,
        stack: item.stack,
        installPath: item.installPath,
        at: item.at,
      }
    }),
    pluginRoot: value.pluginRoot,
    safeMode: value.safeMode,
  }
}
