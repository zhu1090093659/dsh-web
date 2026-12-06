// Manage only netsh, firewalld, ufw and iptables; other platforms report unmanaged.

import { spawnSync } from 'node:child_process'

export const FIREWALL_RULE_NAME = 'remote-web-ui (auto)'

export interface ToolResult {
  ok: boolean
  out: string
  err: string
  missing?: boolean
}

export type CommandRunner = (cmd: string, args: readonly string[]) => ToolResult

export const spawnRunner: CommandRunner = (cmd, args) => {
  const result = spawnSync(cmd, args, {
    shell: false,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
    timeout: 20_000,
  })
  return {
    ok: result.status === 0,
    out: result.stdout ?? '',
    err: result.stderr ?? '',
    missing: result.error !== undefined,
  }
}

export interface FirewallBackend {
  readonly label: string
  ruleExists(port: number): boolean
  addRule(port: number): boolean
  removeRule(port: number): boolean
}

function netshBackend(run: CommandRunner): FirewallBackend {
  // netsh exits successfully for a missing localized rule, so match the locale-independent full rule name.
  const show = (): boolean => {
    const result = run('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`, 'verbose'])
    return result.ok && result.out.includes(FIREWALL_RULE_NAME)
  }
  return {
    label: 'netsh',
    ruleExists: show,
    addRule: (port) => run('netsh', [
      'advfirewall', 'firewall', 'add', 'rule', `name=${FIREWALL_RULE_NAME}`,
      'dir=in', 'action=allow', 'protocol=TCP', `localport=${String(port)}`, 'profile=private,domain',
    ]).ok,
    removeRule: () => {
      if (!show()) return true
      return run('netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE_NAME}`]).ok
    },
  }
}

function firewalldBackend(run: CommandRunner): FirewallBackend {
  return {
    label: 'firewalld',
    ruleExists: (port) => run('firewall-cmd', ['--permanent', '--query-port', `${String(port)}/tcp`]).ok,
    addRule: (port) => {
      const add = run('firewall-cmd', ['--permanent', '--add-port', `${String(port)}/tcp`])
      const reload = run('firewall-cmd', ['--reload'])
      return add.ok && reload.ok
    },
    removeRule: (port) => {
      const del = run('firewall-cmd', ['--permanent', '--remove-port', `${String(port)}/tcp`])
      const reload = run('firewall-cmd', ['--reload'])
      return del.ok && reload.ok
    },
  }
}

function ufwBackend(run: CommandRunner): FirewallBackend {
  return {
    label: 'ufw',
    ruleExists: (port) => {
      const result = run('ufw', ['status'])
      // Anchor the port match so 1443 cannot satisfy a probe for 443.

      return result.ok && new RegExp(`(^|\\s)${String(port)}/tcp\\s+ALLOW`, 'i').test(result.out)
    },
    addRule: (port) => run('ufw', ['allow', `${String(port)}/tcp`]).ok,
    removeRule: (port) => run('ufw', ['delete', 'allow', `${String(port)}/tcp`]).ok,
  }
}

function iptablesBackend(run: CommandRunner): FirewallBackend {
  const rule = (port: number): string[] => ['INPUT', '-p', 'tcp', '--dport', String(port), '-j', 'ACCEPT']
  return {
    label: 'iptables',
    ruleExists: (port) => run('iptables', ['-C', ...rule(port)]).ok,
    addRule: (port) => run('iptables', ['-A', ...rule(port)]).ok,
    removeRule: (port) => run('iptables', ['-D', ...rule(port)]).ok,
  }
}

function toolAvailable(run: CommandRunner, cmd: string): boolean {
  try {


    return run(cmd, ['--version']).missing !== true
  } catch {
    return false
  }
}






export function detectFirewallBackend(
  platform: NodeJS.Platform,
  run: CommandRunner = spawnRunner,
): FirewallBackend | undefined {
  if (platform === 'win32') return netshBackend(run)
  if (platform !== 'linux') return undefined
  if (toolAvailable(run, 'firewall-cmd')) {
    // Count firewalld only when its daemon answers.

    if (run('firewall-cmd', ['--state']).ok) return firewalldBackend(run)
  }
  if (toolAvailable(run, 'ufw')) return ufwBackend(run)
  if (toolAvailable(run, 'iptables')) return iptablesBackend(run)
  return undefined
}

let cachedBackend: { platform: NodeJS.Platform; backend: FirewallBackend | undefined } | undefined


export function firewallBackend(): FirewallBackend | undefined {
  const platform = process.platform
  if (cachedBackend === undefined || cachedBackend.platform !== platform) {
    cachedBackend = { platform, backend: detectFirewallBackend(platform) }
  }
  return cachedBackend.backend
}


export interface FirewallSummary {

  ok: boolean

  managed: boolean

  note?: string
}

// Recreate the rule because localized netsh output makes in-place parsing fragile.




export function ensureFirewallRule(port: number): boolean {
  invalidateFirewallSummary()
  const backend = firewallBackend()
  if (backend === undefined) return true
  backend.removeRule(port)
  return backend.addRule(port)
}

export function removeFirewallRule(port: number): boolean {
  invalidateFirewallSummary()
  const backend = firewallBackend()
  if (backend === undefined) return true
  return backend.removeRule(port)
}






export function computeFirewallSummary(
  port: number,
  lanEnabled: boolean,
  backend: FirewallBackend | undefined,
): FirewallSummary {
  if (backend === undefined) return { ok: true, managed: false }
  return { ok: lanEnabled ? backend.ruleExists(port) : !backend.ruleExists(port), managed: true, note: backend.label }
}


export const FIREWALL_SUMMARY_TTL_MS = 30_000

let summaryCache: { key: string; at: number; value: FirewallSummary } | undefined


export function invalidateFirewallSummary(): void {
  summaryCache = undefined
}

// Cache blocking firewall probes briefly so status polling cannot freeze the host event loop.




export function firewallSummary(port: number, lanEnabled: boolean): FirewallSummary {
  const key = `${String(port)}|${lanEnabled ? '1' : '0'}`
  const now = Date.now()
  if (summaryCache !== undefined && summaryCache.key === key && now - summaryCache.at < FIREWALL_SUMMARY_TTL_MS) {
    return summaryCache.value
  }
  const value = computeFirewallSummary(port, lanEnabled, firewallBackend())
  summaryCache = { key, at: now, value }
  return value
}
