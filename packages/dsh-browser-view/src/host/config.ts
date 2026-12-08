import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export interface Config {
  realBrowserEnabled: Volatile<boolean>
  cdpEndpoint: Volatile<string>
  idleCloseDays: Volatile<number>
}

export interface ConfigInput {
  realBrowserEnabled?: boolean
  cdpEndpoint?: string
  idleCloseDays?: number
}

export interface ResolvedConfig {
  realBrowserEnabled: boolean
  cdpEndpoint: string
  idleCloseDays: number
}

export const Config: z<ConfigInput, Config> = z.object({
  realBrowserEnabled: z.boolean().default(false).volatile().description(
    'Connect the browser tools to a real Chrome/Edge over CDP instead of launching an isolated temporary browser. Off by default.',
  ),
  cdpEndpoint: z.string().default('http://127.0.0.1:9222').volatile().description(
    'Loopback CDP endpoint only. Chrome 136+ ignores remote debugging on its default data directory; use a browser profile explicitly started with remote debugging and a non-default --user-data-dir.',
  ),
  idleCloseDays: z.number().min(0).default(3).volatile().description(
    'Close tabs DSH opened itself once no browser tool has touched them for this many days. Adopted real-browser tabs are never closed; 0 disables the sweep.',
  ),
})

export function effectiveConfig(config?: Config): ResolvedConfig {
  return {
    realBrowserEnabled: config?.realBrowserEnabled?.get() ?? false,
    cdpEndpoint: config?.cdpEndpoint?.get() ?? 'http://127.0.0.1:9222',
    idleCloseDays: config?.idleCloseDays?.get() ?? 3,
  }
}
