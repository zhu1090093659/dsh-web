/**
 * Declare the bundled preset to the registry and re-declare it after settings
 * writes. The declaration disposer belongs to this plugin, and the optional
 * announcement stays off by default.
 */

import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { AgentPresetRegistry, PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import z from '@deepseek-ai/schemastery'
import { applyPresetOverrides, omitUnavailablePresetRows, readPresetDefinition } from './composition.ts'
import { LIANGSHEN_PRESET_ID } from './core/lever.ts'
import { PREDICTION_TIMING_CHOICES, type PredictionTiming } from './core/prediction.ts'
import { mountOnce } from './mount-once.ts'
import { installTeamAutostart } from './team-mode.ts'
import { installPredictionHost } from './host/prediction.ts'
import { installEnhancementHost } from './host/enhancement.ts'

export const name = 'liangshen'

export const LIANGSHEN_SETTINGS_NAMESPACE = 'liangshen' as SettingsNamespace

export const LIANGSHEN_WORKFLOW_SERVICE = 'liangshenWorkflow'

export const inject = ['systemPrompt']

export const PRESENTATION_OPTIONS = ['ptc', 'native'] as const

export type Presentation = (typeof PRESENTATION_OPTIONS)[number]

/** Volatile fields arrive as stable references; plain values support patches and tests. */
export type ConfigField<T> = Volatile<T> | T | undefined

/** Every field is volatile so the Host can commit settings without remounting the row. */
export interface Config {
  enabled?: ConfigField<boolean>
  announceToAgent?: ConfigField<boolean>
  /** Legacy `both` normalizes to `ptc` so saved profiles keep booting. */
  presentation?: ConfigField<Presentation | 'both'>
  /** Dispatcher changes the prompt only; it is orthogonal to tool presentation. */
  dispatcher?: ConfigField<boolean>
  /** The paging list must stay identical across catalog, activation, and context rows. */
  pagedToolPatterns?: ConfigField<string>
  /** Reclaim applies only at activation or compaction boundaries to avoid cache rebuilds. */
  idleReclaimSteps?: ConfigField<number>
  autoPlanEntry?: ConfigField<boolean>
  planApprovalGate?: ConfigField<boolean>
  promptPrediction?: ConfigField<boolean>
  predictionHistoryReference?: ConfigField<boolean>
  promptEnhancement?: ConfigField<boolean>
  predictionCandidates?: ConfigField<number>
  predictionModel?: ConfigField<string>
  predictionTiming?: ConfigField<PredictionTiming>
  enhancementModel?: ConfigField<string>
}

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  announceToAgent: z.boolean().default(false).volatile(),
  presentation: z.union([
    ...PRESENTATION_OPTIONS,
    z.transform('both', (): Presentation => 'ptc').deprecated().hidden(),
  ]).default('ptc').volatile(),
  dispatcher: z.boolean().default(true).volatile(),
  pagedToolPatterns: z.string().default('').volatile(),
  idleReclaimSteps: z.number().min(0).default(0).volatile(),
  autoPlanEntry: z.boolean().default(true).volatile(),
  planApprovalGate: z.boolean().default(true).volatile(),
  promptPrediction: z.boolean().default(false).volatile(),
  predictionHistoryReference: z.boolean().default(false).volatile(),
  promptEnhancement: z.boolean().default(false).volatile(),
  predictionCandidates: z.number().step(1).min(1).max(3).default(3).volatile(),
  predictionModel: z.string().default('').volatile(),
  predictionTiming: z.union([...PREDICTION_TIMING_CHOICES]).default('turn').volatile(),
  enhancementModel: z.string().default('').volatile(),
})

export interface ResolvedConfig {
  enabled: boolean
  announceToAgent: boolean
  presentation: Presentation
  dispatcher: boolean
  pagedToolPatterns: string
  idleReclaimSteps: number
  autoPlanEntry: boolean
  planApprovalGate: boolean
  promptPrediction: boolean
  predictionHistoryReference: boolean
  promptEnhancement: boolean
  predictionCandidates: number
  predictionModel: string
  predictionTiming: PredictionTiming
  enhancementModel: string
}

export interface LiangShenWorkflowService {
  get(): ResolvedConfig
}

export const DEFAULT_CONFIG: ResolvedConfig = {
  enabled: true,
  announceToAgent: false,
  presentation: 'ptc',
  dispatcher: true,
  pagedToolPatterns: '',
  idleReclaimSteps: 0,
  autoPlanEntry: true,
  planApprovalGate: true,
  promptPrediction: false,
  predictionHistoryReference: false,
  promptEnhancement: false,
  predictionCandidates: 3,
  predictionModel: '',
  predictionTiming: 'turn',
  enhancementModel: '',
}

/** Read volatile references through `get()`; plain values pass through. */
function readField<T>(field: ConfigField<T>, fallback: T): T {
  if (field === undefined || field === null) return fallback
  const ref = field as { get?: () => T | undefined }
  const value = typeof ref.get === 'function' ? ref.get() : field as T
  return value === undefined ? fallback : value
}

function readPredictionCandidates(field: ConfigField<number>): number {
  const value = readField(field, DEFAULT_CONFIG.predictionCandidates)
  return Number.isInteger(value) && value >= 1 && value <= 3 ? value : DEFAULT_CONFIG.predictionCandidates
}

function readPredictionModel(field: ConfigField<string>): string {
  const value = readField(field, DEFAULT_CONFIG.predictionModel)
  return typeof value === 'string' ? value.trim() : ''
}

function readPredictionTiming(field: ConfigField<PredictionTiming>): PredictionTiming {
  const value = readField(field, DEFAULT_CONFIG.predictionTiming)
  return (PREDICTION_TIMING_CHOICES as readonly unknown[]).includes(value) ? value : DEFAULT_CONFIG.predictionTiming
}

export function resolveConfig(config?: Config): ResolvedConfig {
  const rawPresentation = readField<Presentation | 'both'>(config?.presentation, DEFAULT_CONFIG.presentation)
  return {
    enabled: readField(config?.enabled, DEFAULT_CONFIG.enabled),
    announceToAgent: readField(config?.announceToAgent, DEFAULT_CONFIG.announceToAgent),
    presentation: rawPresentation === 'both' ? 'ptc' : rawPresentation,
    dispatcher: readField(config?.dispatcher, DEFAULT_CONFIG.dispatcher),
    pagedToolPatterns: readField(config?.pagedToolPatterns, DEFAULT_CONFIG.pagedToolPatterns),
    idleReclaimSteps: readField(config?.idleReclaimSteps, DEFAULT_CONFIG.idleReclaimSteps),
    autoPlanEntry: readField(config?.autoPlanEntry, DEFAULT_CONFIG.autoPlanEntry),
    planApprovalGate: readField(config?.planApprovalGate, DEFAULT_CONFIG.planApprovalGate),
    promptPrediction: readField(config?.promptPrediction, DEFAULT_CONFIG.promptPrediction),
    predictionHistoryReference: readField(config?.predictionHistoryReference, DEFAULT_CONFIG.predictionHistoryReference),
    promptEnhancement: readField(config?.promptEnhancement, DEFAULT_CONFIG.promptEnhancement),
    predictionCandidates: readPredictionCandidates(config?.predictionCandidates),
    predictionModel: readPredictionModel(config?.predictionModel),
    predictionTiming: readPredictionTiming(config?.predictionTiming),
    enhancementModel: readPredictionModel(config?.enhancementModel),
  }
}

export const LIANGSHEN_GUIDANCE = [
  '用户提到梁神模式、锚定模式或 anchored standard 时，指 dsh-liangshen 预设。可在新会话选择器或模型旁的拨杆中启用。',
  '默认 ptc 使用宿主运行时的 run_code，也可在设置中选择 native。两种方式都支持批量独立读取。具体用法以当前工具目录和宿主 SDK 为准。',
  '按需工具族通过 tool_activate 激活后从下一次请求起可用。fact_register 可保留长任务的关键事实。权限和工作区指令由宿主管理。',
].join('')

const SECTION_ORDER = 150

export function bundledPresetDir(): string {
  // Resolve from the module URL so declaration does not depend on the host CWD.
  return fileURLToPath(new URL('../presets/liangshen/', import.meta.url))
}

function hostPackageAvailable(ctx: Context, specifier: string): boolean {
  const bases = [ctx.baseUrl, process.argv[1] === undefined ? undefined : resolve(process.argv[1])]
  for (const base of bases) {
    if (base === undefined) continue
    try {
      createRequire(base).resolve(`${specifier}/package.json`)
      return true
    } catch {
    }
  }
  return false
}

function declaration(ctx: Context, base: PresetDefinition, values: ResolvedConfig): PresetDefinition {
  const plugins = omitUnavailablePresetRows(base.plugins, specifier => hostPackageAvailable(ctx, specifier))
  return { ...base, plugins: applyPresetOverrides(plugins, values) }
}

export const apply = mountOnce('@linxin666/dsh-liangshen', applyImpl)

function applyImpl(ctx: Context, config?: Config): void {
  installPredictionHost(ctx, () => resolveConfig(config))
  installEnhancementHost(ctx, () => resolveConfig(config))

  ctx.effect(() => {
    if (typeof ctx.provide !== 'function') return () => {}
    const service: LiangShenWorkflowService = { get: () => resolveConfig(config) }
    return ctx.provide(LIANGSHEN_WORKFLOW_SERVICE, service)
  }, 'dsh-liangshen: workflow config service')

  const registryOf = (): AgentPresetRegistry | undefined => {
    try {
      return ctx.get('agentPresets')
    } catch {
      return undefined
    }
  }

  let release: (() => Promise<void>) | undefined
  let generation = 0
  let closed = false
  let queue: Promise<void> = Promise.resolve()
  /** Late-registry recovery acts only after an activation missed the registry. */
  let registryMissing = false
  /** Cache the parsed preset after a successful read; retry disk after failures. */
  let basePreset: PresetDefinition | undefined

  const baseDefinition = (): PresetDefinition => {
    if (basePreset === undefined) basePreset = readPresetDefinition(LIANGSHEN_PRESET_ID, bundledPresetDir())
    return basePreset
  }

  const warn = (message: string): void => { ctx.logger?.warn?.(`dsh-liangshen: ${message}`) }

  const undeclare = async (): Promise<void> => {
    const dispose = release
    release = undefined
    if (dispose === undefined) return
    try {
      await dispose()
    } catch (error) {
      warn(`releasing the preset declaration failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Queue declarations and skip superseded generations so a write burst settles on the last value. */
  const declare = (): void => {
    const target = ++generation
    queue = queue.then(async () => {
      if (closed || target !== generation) return
      await undeclare()
      const values = resolveConfig(config)
      if (!values.enabled) {
        registryMissing = false
        return
      }
      const registry = registryOf()
      if (registry === undefined) {
        registryMissing = true
        warn('the agent-preset registry is unavailable; the preset is not declared')
        return
      }
      try {
        release = await registry.register(declaration(ctx, baseDefinition(), values))
        registryMissing = false
        ctx.logger?.info?.(`liangshen: preset ${LIANGSHEN_PRESET_ID} declared`)
      } catch (error) {
        warn(`declaring the preset failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).catch((error: unknown) => {
      warn(`preset declaration failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  let disposeSection: (() => void) | undefined

  const rearm = (): void => {
    disposeSection?.()
    disposeSection = undefined
    const values = resolveConfig(config)
    if (values.enabled && values.announceToAgent) {
      disposeSection = ctx.systemPrompt.section({
        name: 'plugin:dsh-liangshen',
        order: SECTION_ORDER,
        text: LIANGSHEN_GUIDANCE,
      })
    }
    declare()
  }

  ctx.on('loader/volatile-update', () => { rearm() })

  /**
   * Do not hard-inject the registry: a registry-less deployment must still boot.
   * `ctx.inject` repairs only an activation that missed a later publication, and
   * the closed/generation guards prevent duplicate or post-unload declarations.
   */
  ctx.inject(['agentPresets'], () => {
    if (registryMissing) rearm()
  })

  ctx.effect(() => {
    rearm()
    return async () => {
      disposeSection?.()
      disposeSection = undefined
      closed = true
      generation += 1
      await queue
      await undeclare()
    }
  }, 'dsh-liangshen: preset declaration and announcement')

  ctx.effect(() => installTeamAutostart(ctx, {
    active: () => resolveConfig(config).enabled,
    warn: message => { warn(message) },
  }), 'dsh-liangshen: official team collaboration autostart')
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    liangshenWorkflow?: LiangShenWorkflowService
  }
  interface Events {
    /**
     * Match the Loader's volatile-config event shape without depending on its package.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}
