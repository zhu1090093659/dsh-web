import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export interface Config {
  realBrowserEnabled: Volatile<boolean>
  cdpEndpoint: Volatile<string>
  idleCloseDays: Volatile<number>
  exposeDebugTools: Volatile<boolean>
}

export interface ConfigInput {
  realBrowserEnabled?: boolean
  cdpEndpoint?: string
  idleCloseDays?: number
  exposeDebugTools?: boolean
}

export interface ResolvedConfig {
  realBrowserEnabled: boolean
  cdpEndpoint: string
  idleCloseDays: number
  exposeDebugTools: boolean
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
  exposeDebugTools: z.boolean().default(true).volatile().description(
    'Register the 4 DevTools diagnostic tools (browser_console, browser_network, browser_network_request, browser_evaluate). Turn off to keep only the 12 core visual browsing and screenshot tools.',
  ),
})

export function effectiveConfig(config?: Config): ResolvedConfig {
  return {
    realBrowserEnabled: config?.realBrowserEnabled?.get() ?? false,
    cdpEndpoint: config?.cdpEndpoint?.get() ?? 'http://127.0.0.1:9222',
    idleCloseDays: config?.idleCloseDays?.get() ?? 3,
    exposeDebugTools: config?.exposeDebugTools?.get() ?? true,
  }
}
