
export interface SessionArchiveConfig {
  enabled?: boolean
  autoArchiveEnabled?: boolean
  autoArchiveDays?: number
  autoDeleteEnabled?: boolean
  autoDeleteDays?: number
  /**
   * Default off. When enabled, a session found already archived with no ledger
   * entry (archived from the official sidebar, which never reaches this
   * plugin) gets one backfilled `observed` entry at the moment the plugin
   * observes it, so the retention clock starts for that session.
   */
  recordManualArchive?: boolean
  checkIntervalMin?: number
}

export interface ConfigFieldRef<T> {
  get(): T | undefined
}

export type ConfigField<T> = T | ConfigFieldRef<T> | undefined

export interface SessionArchiveConfigFields {
  enabled?: ConfigField<boolean>
  autoArchiveEnabled?: ConfigField<boolean>
  autoArchiveDays?: ConfigField<number>
  autoDeleteEnabled?: ConfigField<boolean>
  autoDeleteDays?: ConfigField<number>
  recordManualArchive?: ConfigField<boolean>
  checkIntervalMin?: ConfigField<number>
}

export function readConfigField<T>(field: ConfigField<T>): T | undefined {
  if (field === undefined) return undefined
  const ref = field as ConfigFieldRef<T>
  return typeof ref.get === 'function' ? ref.get() : field as T
}

export function readArchiveConfig(config?: SessionArchiveConfigFields): SessionArchiveConfig {
  return {
    enabled: readConfigField(config?.enabled),
    autoArchiveEnabled: readConfigField(config?.autoArchiveEnabled),
    autoArchiveDays: readConfigField(config?.autoArchiveDays),
    autoDeleteEnabled: readConfigField(config?.autoDeleteEnabled),
    autoDeleteDays: readConfigField(config?.autoDeleteDays),
    recordManualArchive: readConfigField(config?.recordManualArchive),
    checkIntervalMin: readConfigField(config?.checkIntervalMin),
  }
}

export interface ResolvedAutoConfig {
  enabled: boolean
  autoArchiveEnabled: boolean
  autoArchiveDays: number
  autoDeleteEnabled: boolean
  autoDeleteDays: number
  recordManualArchive: boolean
  checkIntervalMin: number
}

export const AUTO_ARCHIVE_DAYS_MIN = 1
export const AUTO_ARCHIVE_DAYS_MAX = 3650
export const AUTO_DELETE_DAYS_MIN = 1
export const AUTO_DELETE_DAYS_MAX = 3650
export const CHECK_INTERVAL_MIN_MIN = 15
export const CHECK_INTERVAL_MIN_MAX = 1440

export const DEFAULT_AUTO_CONFIG: ResolvedAutoConfig = {
  enabled: true,
  autoArchiveEnabled: false,
  autoArchiveDays: 7,
  autoDeleteEnabled: false,
  autoDeleteDays: 7,
  recordManualArchive: false,
  checkIntervalMin: 60,
}

export function validateDays(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  if (rounded < min || rounded > max) return undefined
  return rounded
}

export function resolveAutoConfig(config?: SessionArchiveConfig): ResolvedAutoConfig {
  const days = validateDays(config?.autoArchiveDays, AUTO_ARCHIVE_DAYS_MIN, AUTO_ARCHIVE_DAYS_MAX)
  const retain = validateDays(config?.autoDeleteDays, AUTO_DELETE_DAYS_MIN, AUTO_DELETE_DAYS_MAX)
  const interval = validateDays(config?.checkIntervalMin, CHECK_INTERVAL_MIN_MIN, CHECK_INTERVAL_MIN_MAX)
  return {
    enabled: config?.enabled ?? DEFAULT_AUTO_CONFIG.enabled,
    autoArchiveEnabled: config?.autoArchiveEnabled ?? DEFAULT_AUTO_CONFIG.autoArchiveEnabled,
    autoArchiveDays: days ?? DEFAULT_AUTO_CONFIG.autoArchiveDays,
    autoDeleteEnabled: config?.autoDeleteEnabled ?? DEFAULT_AUTO_CONFIG.autoDeleteEnabled,
    autoDeleteDays: retain ?? DEFAULT_AUTO_CONFIG.autoDeleteDays,
    recordManualArchive: config?.recordManualArchive ?? DEFAULT_AUTO_CONFIG.recordManualArchive,
    checkIntervalMin: interval ?? DEFAULT_AUTO_CONFIG.checkIntervalMin,
  }
}
