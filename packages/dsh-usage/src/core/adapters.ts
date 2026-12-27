

import type { PlanWindowView } from './types.ts'


export interface ProbeSpec {
  url: string
  headers: Record<string, string>
}


export interface AdapterProbeContext {

  apiKey: string

  accountId?: string

  baseURL?: string
}


export interface BalanceParse {
  currency: string
  totalBalance: string
}


export interface PlanParse {
  planName?: string
  windows: PlanWindowView[]
}


export interface ProviderAdapter {

  ids: readonly string[]

  familyOnlyIds?: readonly string[]

  displayName: string
  balance?: {

    origin?: string
    build(context: AdapterProbeContext): ProbeSpec
    parse(status: number, body: unknown): BalanceParse | undefined
  }
  plan?: {
    build(context: AdapterProbeContext): ProbeSpec
    parse(status: number, body: unknown): PlanParse | undefined
  }
}


function toNum(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}


function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}


function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}


function money(value: number): string {
  return value.toFixed(2)
}


function toIso(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
  }
  const text = str(value)
  if (text === undefined) return undefined

  if (/^\d+$/.test(text)) return toIso(Number(text))
  const date = new Date(text)

  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}


export function quotaUsedPercent(used: unknown, remaining: unknown, limit: unknown): number | undefined {
  const limitNum = toNum(limit)
  if (limitNum === undefined || limitNum <= 0) return undefined
  const usedNum = toNum(used)
  if (usedNum !== undefined) return clampPercent((usedNum / limitNum) * 100)
  const remainingNum = toNum(remaining)
  if (remainingNum !== undefined) return clampPercent(((limitNum - remainingNum) / limitNum) * 100)
  return undefined
}

function bearer(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}` }
}



export const DEEPSEEK_API_ORIGIN = 'https://api.deepseek.com'

const DEEPSEEK: ProviderAdapter = {
  ids: ['deepseek', 'deepseek-official'],
  // The signed-in account route joins the family for accounting but stays out of API-key probing (#1772).
  familyOnlyIds: ['deepseek-account'],
  displayName: 'DeepSeek',
  balance: {
    origin: DEEPSEEK_API_ORIGIN,
    build: ({ apiKey }) => ({ url: 'https://api.deepseek.com/user/balance', headers: bearer(apiKey) }),
    parse: (status, body) => {
      if (status !== 200 || typeof body !== 'object' || body === null) return undefined
      const infos = (body as Record<string, unknown>).balance_infos
      if (!Array.isArray(infos) || infos.length === 0) return undefined
      const first = infos[0]
      if (typeof first !== 'object' || first === null) return undefined
      const currency = str((first as Record<string, unknown>).currency)
      const total = str((first as Record<string, unknown>).total_balance)
      if (currency === undefined || total === undefined) return undefined
      return { currency, totalBalance: total }
    },
  },
}


function moonshotBalance(host: string, currency: string, ids: readonly string[]): ProviderAdapter {
  return {
    ids,
    displayName: 'Moonshot AI',
    balance: {
      build: ({ apiKey }) => ({ url: `https://${host}/v1/users/me/balance`, headers: bearer(apiKey) }),
      parse: (status, body) => {
        if (status !== 200 || typeof body !== 'object' || body === null) return undefined
        const data = (body as Record<string, unknown>).data
        if (typeof data !== 'object' || data === null) return undefined
        const available = toNum((data as Record<string, unknown>).available_balance)
        if (available === undefined) return undefined
        return { currency, totalBalance: money(available) }
      },
    },
  }
}


const KIMI_USAGE_WINDOWS: ReadonlyArray<readonly [string, string]> = [
  ['limit_5h', '5h'],
  ['limit_7d', 'week'],
  ['limit_month_total', 'monthMembership'],
  ['limit_month_code', 'monthCode'],
]

function kimiLimitKey(window: unknown): string {
  if (typeof window !== 'object' || window === null) return 'window'
  const row = window as Record<string, unknown>
  const duration = toNum(row.duration)
  const unit = str(row.timeUnit)?.toUpperCase().replace(/^TIME_UNIT_/, '')
  const minutesPerUnit = unit === 'MINUTE' ? 1 : unit === 'HOUR' ? 60 : unit === 'DAY' ? 1_440 : undefined
  if (duration === undefined) return 'window'
  if (minutesPerUnit === undefined) return `w-${duration}`
  const minutes = duration * minutesPerUnit
  return minutes === 300 ? '5h' : minutes === 10_080 ? 'week' : `w-${duration}`
}

const KIMI_CODING: ProviderAdapter = {
  ids: ['kimi-coding'],
  displayName: 'Kimi For Coding',
  plan: {
    build: ({ apiKey }) => ({ url: 'https://api.kimi.com/coding/v1/usages', headers: bearer(apiKey) }),
    parse: (status, body) => {
      if (status !== 200 || typeof body !== 'object' || body === null) return undefined
      const root = body as Record<string, unknown>
      const windows = new Map<string, PlanWindowView>()
      const limits = root.limits
      if (Array.isArray(limits)) {
        for (const entry of limits) {
          if (typeof entry !== 'object' || entry === null) continue
          const detail = (entry as Record<string, unknown>).detail
          const window = (entry as Record<string, unknown>).window
          if (typeof detail !== 'object' || detail === null) continue
          const row = detail as Record<string, unknown>
          const key = kimiLimitKey(window)
          const percent = quotaUsedPercent(row.used, row.remaining, row.limit)
          windows.set(key, { key, name: str(row.name), percent, resetsAt: toIso(row.resetTime) })
        }
      }
      const usages = root.usages
      if (typeof usages === 'object' && usages !== null && !Array.isArray(usages)) {
        const rows = usages as Record<string, unknown>
        for (const [id, key] of KIMI_USAGE_WINDOWS) {
          const value = rows[id]
          if (typeof value !== 'object' || value === null) continue
          const row = value as Record<string, unknown>
          const ratio = toNum(row.used_ratio)
          const previous = windows.get(key)
          const percent = ratio === undefined ? previous?.percent : clampPercent(ratio * 100)
          const resetsAt = toIso(row.reset_time) ?? previous?.resetsAt
          windows.set(key, { key, ...(percent !== undefined ? { percent } : {}), ...(resetsAt !== undefined ? { resetsAt } : {}) })
        }
      } else {
        const usage = root.usage
        if (typeof usage === 'object' && usage !== null) {
        const weekly = usage as Record<string, unknown>
          windows.set('week', {
          key: 'week',
          name: 'Weekly',
          percent: quotaUsedPercent(weekly.used, weekly.remaining, weekly.limit),
          resetsAt: toIso(weekly.resetTime),
        })
        }
      }
      if (windows.size === 0) return undefined
      const user = root.user
      const membership = typeof user === 'object' && user !== null ? (user as Record<string, unknown>).membership : undefined
      const planName = typeof membership === 'object' && membership !== null ? str((membership as Record<string, unknown>).level) : undefined
      return { planName, windows: [...windows.values()] }
    },
  },
}

// Key quota windows by the provider's unit code, not row order, so reordered limits keep their meaning.
const GLM_UNIT_KEYS: Readonly<Record<number, string>> = { 3: '5h', 5: 'month', 6: 'week' }


function glmCreditPercent(row: Record<string, unknown>): number | undefined {
  const used = toNum(row.currentValue)
  const limit = toNum(row.usage)
  if (used !== undefined && limit !== undefined && limit > 0) return clampPercent((used / limit) * 100)
  const percentage = toNum(row.percentage)
  return percentage === undefined ? undefined : clampPercent(percentage)
}

function glmPlan(host: string, ids: readonly string[]): ProviderAdapter {
  return {
    ids,
    displayName: 'GLM Coding Plan',
    plan: {
      build: ({ apiKey }) => ({
        url: `https://${host}/api/monitor/usage/quota/limit`,
        headers: { authorization: apiKey, 'accept-language': 'en-US,en' },
      }),
      parse: (status, body) => {
        if (status !== 200 || typeof body !== 'object' || body === null) return undefined
        const root = body as Record<string, unknown>
        if (root.success !== true) return undefined
        const data = root.data
        if (typeof data !== 'object' || data === null) return undefined
        const limits = (data as Record<string, unknown>).limits
        if (!Array.isArray(limits)) return undefined
        const windows: PlanWindowView[] = []
        for (const entry of limits) {
          if (typeof entry !== 'object' || entry === null) continue
          const row = entry as Record<string, unknown>
          const kind = str(row.type)

          if (kind === 'TIME_LIMIT') continue
          const key = GLM_UNIT_KEYS[toNum(row.unit) ?? Number.NaN]

          if (key === undefined) continue
          if (kind !== 'TOKENS_LIMIT' && kind !== 'CREDIT_LIMIT') continue
          windows.push({
            key,
            percent: kind === 'CREDIT_LIMIT'
              ? glmCreditPercent(row)
              : (() => {
                  const percentage = toNum(row.percentage)
                  return percentage === undefined ? undefined : clampPercent(percentage)
                })(),
            resetsAt: toIso(row.nextResetTime),
          })
        }
        if (windows.length === 0) return undefined
        return { planName: str((data as Record<string, unknown>).level), windows }
      },
    },
  }
}


const OPENCODE_GO: ProviderAdapter = {
  ids: ['opencode-go'],
  displayName: 'OpenCode Go',
  plan: {
    build: ({ apiKey }) => ({ url: 'https://opencode.ai/zen/go/v1/usage', headers: bearer(apiKey) }),
    parse: (status, body) => {
      if (status !== 200 || typeof body !== 'object' || body === null) return undefined
      const usage = (body as Record<string, unknown>).usage
      if (typeof usage !== 'object' || usage === null) return undefined
      const windows: PlanWindowView[] = []
      const keys: Array<[string, string]> = [['rolling', '5h'], ['weekly', 'week'], ['monthly', 'month']]
      for (const [field, key] of keys) {
        const entry = (usage as Record<string, unknown>)[field]
        if (typeof entry !== 'object' || entry === null) continue
        const row = entry as Record<string, unknown>
        const percent = toNum(row.percent)
        windows.push({
          key,
          percent: percent === undefined ? undefined : Math.max(0, Math.min(100, percent)),

          resetsAt: percent === 0 ? undefined : toIso(row.resetsAt),
        })
      }
      if (windows.length === 0) return undefined
      return { windows }
    },
  },
}


function minimaxPlan(host: string, ids: readonly string[]): ProviderAdapter {
  return {
    ids,
    displayName: 'MiniMax Coding Plan',
    plan: {
      build: ({ apiKey }) => ({ url: `https://${host}/v1/api/openplatform/coding_plan/remains`, headers: bearer(apiKey) }),
      parse: (status, body) => {
        if (status !== 200 || typeof body !== 'object' || body === null) return undefined
        const remains = (body as Record<string, unknown>).model_remains
        if (!Array.isArray(remains)) return undefined
        const general = remains.find((entry) => typeof entry === 'object' && entry !== null
          && (entry as Record<string, unknown>).model_name === 'general')
        if (typeof general !== 'object' || general === null) return undefined
        const row = general as Record<string, unknown>
        const windows: PlanWindowView[] = []
        const intervalRemaining = toNum(row.current_interval_remaining_percent)
        if (intervalRemaining !== undefined) {
          windows.push({ key: '5h', percent: Math.max(0, Math.min(100, 100 - intervalRemaining)), resetsAt: toIso(row.end_time) })
        }
        if (row.current_weekly_status === 1) {
          const weeklyRemaining = toNum(row.current_weekly_remaining_percent)
          if (weeklyRemaining !== undefined) {
            windows.push({ key: 'week', percent: Math.max(0, Math.min(100, 100 - weeklyRemaining)), resetsAt: toIso(row.weekly_end_time) })
          }
        }
        if (windows.length === 0) return undefined
        return { windows }
      },
    },
  }
}

const OPENROUTER: ProviderAdapter = {
  ids: ['openrouter'],
  displayName: 'OpenRouter',
  balance: {
    build: ({ apiKey }) => ({ url: 'https://openrouter.ai/api/v1/credits', headers: bearer(apiKey) }),
    parse: (status, body) => {
      if (status !== 200 || typeof body !== 'object' || body === null) return undefined
      const data = (body as Record<string, unknown>).data
      if (typeof data !== 'object' || data === null) return undefined
      const credits = toNum((data as Record<string, unknown>).total_credits)
      const used = toNum((data as Record<string, unknown>).total_usage) ?? 0
      if (credits === undefined) return undefined
      return { currency: 'USD', totalBalance: money(credits - used) }
    },
  },
}

function siliconFlow(host: string, ids: readonly string[], currency: string): ProviderAdapter {
  return {
    ids,
    displayName: 'SiliconFlow',
    balance: {
      build: ({ apiKey }) => ({ url: `https://${host}/v1/user/info`, headers: bearer(apiKey) }),
      parse: (status, body) => {
        if (status !== 200 || typeof body !== 'object' || body === null) return undefined
        const data = (body as Record<string, unknown>).data
        if (typeof data !== 'object' || data === null) return undefined
        const total = str((data as Record<string, unknown>).totalBalance)
        if (total === undefined) return undefined
        return { currency, totalBalance: total }
      },
    },
  }
}

const ZENMUX: ProviderAdapter = {
  ids: ['zenmux'],
  displayName: 'ZenMux',
  balance: {
    build: ({ apiKey }) => ({ url: 'https://zenmux.ai/api/v1/management/payg/balance', headers: bearer(apiKey) }),
    parse: (status, body) => {
      if (status !== 200 || typeof body !== 'object' || body === null) return undefined
      const data = (body as Record<string, unknown>).data
      if (typeof data !== 'object' || data === null) return undefined
      const credits = toNum((data as Record<string, unknown>).total_credits)
      if (credits === undefined) return undefined
      return { currency: 'USD', totalBalance: money(credits) }
    },
  },
}


const OPENAI_CODEX: ProviderAdapter = {
  ids: ['openai-codex'],
  displayName: 'Codex (ChatGPT)',
  plan: {
    build: ({ apiKey, accountId }) => ({
      url: 'https://chatgpt.com/backend-api/wham/usage',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'user-agent': 'codex-cli',
        accept: 'application/json',
        ...(accountId !== undefined ? { 'chatgpt-account-id': accountId } : {}),
      },
    }),
    parse: (status, body) => {
      if (status !== 200 || typeof body !== 'object' || body === null) return undefined
      const rateLimit = (body as Record<string, unknown>).rate_limit
      if (typeof rateLimit !== 'object' || rateLimit === null) return undefined
      const windows: PlanWindowView[] = []
      const rows = (rateLimit as Record<string, unknown>).primary_window !== undefined || (rateLimit as Record<string, unknown>).secondary_window !== undefined
        ? [(rateLimit as Record<string, unknown>).primary_window, (rateLimit as Record<string, unknown>).secondary_window]
        : []
      for (const entry of rows) {
        if (typeof entry !== 'object' || entry === null) continue
        const row = entry as Record<string, unknown>
        const percent = toNum(row.used_percent)
        if (percent === undefined) continue
        const seconds = toNum(row.limit_window_seconds)
        windows.push({
          key: codexWindowKey(seconds),
          percent: Math.max(0, Math.min(100, percent)),

          resetsAt: toIso(row.reset_at),
        })
      }
      if (windows.length === 0) return undefined
      return { windows }
    },
  },
}


function codexWindowKey(seconds: number | undefined): string {
  if (seconds === undefined) return 'window'
  if (seconds === 18000) return '5h'
  if (seconds === 604800) return 'week'
  if (seconds === 2_592_000) return 'month'
  const hours = seconds / 3600
  return hours >= 24 ? `${Math.round(hours / 24)}_day` : `${Math.round(hours)}_hour`
}

const MOONSHOT_CN = moonshotBalance('api.moonshot.cn', 'CNY', ['moonshotai-cn'])
const MOONSHOT_INTL = moonshotBalance('api.moonshot.ai', 'USD', ['moonshotai'])
const GLM_CN = glmPlan('open.bigmodel.cn', ['zai-coding-cn'])
const GLM_INTL = glmPlan('api.z.ai', ['zai', 'zai-coding'])
const MINIMAX_CN = minimaxPlan('api.minimaxi.com', ['minimax-cn'])
const MINIMAX_INTL = minimaxPlan('api.minimax.io', ['minimax'])
const SILICONFLOW_CN = siliconFlow('api.siliconflow.cn', ['siliconflow', 'siliconflow-cn'], 'CNY')
const SILICONFLOW_INTL = siliconFlow('api.siliconflow.com', ['siliconflow-intl'], 'USD')


export const PROVIDER_ADAPTERS: readonly ProviderAdapter[] = [
  DEEPSEEK,
  MOONSHOT_CN,
  MOONSHOT_INTL,
  KIMI_CODING,
  GLM_CN,
  GLM_INTL,
  OPENCODE_GO,
  MINIMAX_CN,
  MINIMAX_INTL,
  OPENAI_CODEX,
  OPENROUTER,
  SILICONFLOW_CN,
  SILICONFLOW_INTL,
  ZENMUX,
]

interface EndpointAdapterRule {
  readonly host: string
  readonly pathPrefix: string
  readonly adapter: ProviderAdapter
}

// Match custom route ids to trusted official HTTPS endpoints only; longest prefix wins when rules share a host.
const ENDPOINT_ADAPTERS: readonly EndpointAdapterRule[] = [
  { host: 'api.kimi.com', pathPrefix: '/coding', adapter: KIMI_CODING },
  { host: 'api.deepseek.com', pathPrefix: '', adapter: DEEPSEEK },
  { host: 'api.moonshot.cn', pathPrefix: '', adapter: MOONSHOT_CN },
  { host: 'api.moonshot.ai', pathPrefix: '', adapter: MOONSHOT_INTL },
  { host: 'open.bigmodel.cn', pathPrefix: '/api/coding/paas', adapter: GLM_CN },
  { host: 'open.bigmodel.cn', pathPrefix: '/api/paas', adapter: GLM_CN },
  { host: 'open.bigmodel.cn', pathPrefix: '/api/anthropic', adapter: GLM_CN },
  { host: 'api.z.ai', pathPrefix: '/api/coding/paas', adapter: GLM_INTL },
  { host: 'api.z.ai', pathPrefix: '/api/paas', adapter: GLM_INTL },
  { host: 'api.z.ai', pathPrefix: '/api/anthropic', adapter: GLM_INTL },
  { host: 'opencode.ai', pathPrefix: '/zen/go', adapter: OPENCODE_GO },
  { host: 'api.minimaxi.com', pathPrefix: '', adapter: MINIMAX_CN },
  { host: 'api.minimax.io', pathPrefix: '', adapter: MINIMAX_INTL },
  { host: 'openrouter.ai', pathPrefix: '/api', adapter: OPENROUTER },
  { host: 'api.siliconflow.cn', pathPrefix: '', adapter: SILICONFLOW_CN },
  { host: 'api.siliconflow.com', pathPrefix: '', adapter: SILICONFLOW_INTL },
  { host: 'zenmux.ai', pathPrefix: '/api', adapter: ZENMUX },
]


export function adapterFor(provider: string): ProviderAdapter | undefined {
  return PROVIDER_ADAPTERS.find((adapter) => adapter.ids.includes(provider))
}


export function resolveRouteAdapter(provider: string, baseURL: string | undefined): ProviderAdapter | undefined {
  if (PROVIDER_ADAPTERS.some((adapter) => adapter.familyOnlyIds?.includes(provider))) return undefined
  const byId = adapterFor(provider)
  if (byId !== undefined) return byId
  if (baseURL === undefined || baseURL.trim() === '') return undefined
  let url: URL
  try {
    url = new URL(baseURL)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:') return undefined
  const host = url.hostname.toLowerCase()
  const path = url.pathname
  for (const rule of ENDPOINT_ADAPTERS) {
    if (rule.host !== host) continue
    if (rule.pathPrefix === '' || path === rule.pathPrefix || path.startsWith(`${rule.pathPrefix}/`)) {
      return rule.adapter
    }
  }
  return undefined
}


export function originOf(baseURL: string | undefined): string | undefined {
  if (baseURL === undefined || baseURL.trim() === '') return undefined
  try {
    return new URL(baseURL).origin
  } catch {
    return undefined
  }
}

// A shared route id bound to another origin must not report this adapter family's account.
export function balanceAppliesToRoute(adapter: ProviderAdapter, baseURL: string | undefined): boolean {
  const expected = adapter.balance?.origin
  if (expected === undefined) return true
  const configured = originOf(baseURL)
  if (configured === undefined) return true
  return configured === expected
}


export function isDeepSeekProviderRoute(provider: string): boolean {
  if (adapterFor(provider) === DEEPSEEK) return true
  return DEEPSEEK.familyOnlyIds?.includes(provider) === true
}


export function providerErrorMessage(status: number, body: unknown): string {
  let message: string | undefined
  if (typeof body === 'object' && body !== null) {
    const root = body as Record<string, unknown>
    const nested = typeof root.error === 'object' && root.error !== null ? (root.error as Record<string, unknown>) : undefined
    message = str(root.message) ?? str(root.msg) ?? (nested !== undefined ? str(nested.message) : undefined)
  }
  const detail = message === undefined ? '' : `: ${message.slice(0, 120)}`
  return `HTTP ${status}${detail}`
}
