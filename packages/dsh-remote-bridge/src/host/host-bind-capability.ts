// Never assume wildcard support from an unreadable host package; every failure answers unsupported.

import * as webserver from '@deepseek-ai/dsh-host-webserver'

export type ConfigSchemaFactory = (value: unknown) => unknown

const PROBE_BIND = { host: '0.0.0.0', port: 3080 } as const

function isHolder(value: unknown): boolean {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

export function configSchemaOf(moduleNamespace: unknown): ConfigSchemaFactory | undefined {
  const seen = new Set<unknown>()
  const queue: unknown[] = [moduleNamespace]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!isHolder(current) || seen.has(current)) continue
    seen.add(current)
    let config: unknown
    try {
      config = (current as { Config?: unknown }).Config
    } catch {
      continue
    }
    if (typeof config === 'function') return config as ConfigSchemaFactory
    try {
      const holder = current as { default?: unknown; WebServer?: unknown }
      queue.push(holder.default, holder.WebServer)
    } catch {
    }
  }
  return undefined
}

export function probeWildcardBindSupport(configOf: ConfigSchemaFactory | undefined): boolean {
  if (typeof configOf !== 'function') return false
  try {
    configOf({ host: PROBE_BIND.host, port: PROBE_BIND.port })
    return true
  } catch {
    return false
  }
}

const probeAnswers = new WeakMap<ConfigSchemaFactory, boolean>()

export function wildcardBindSupported(configOf?: ConfigSchemaFactory): boolean {
  const factory = configOf ?? configSchemaOf(webserver)
  // An unreadable capability shape must not be treated as wildcard bind support.
  if (typeof factory !== 'function') return false
  const cached = probeAnswers.get(factory)
  if (cached !== undefined) return cached
  const supported = probeWildcardBindSupport(factory)
  probeAnswers.set(factory, supported)
  return supported
}

export function probeBindAccepted(configOf: ConfigSchemaFactory | undefined, host: string): boolean {
  if (typeof configOf !== 'function' || typeof host !== 'string' || host === '') return false
  try {
    configOf({ host, port: PROBE_BIND.port })
    return true
  } catch {
    return false
  }
}

const acceptedHostAnswers = new WeakMap<ConfigSchemaFactory, Map<string, boolean>>()

export function bindAccepted(host: string | undefined, configOf?: ConfigSchemaFactory): boolean {
  if (typeof host !== 'string' || host === '') return false
  const factory = configOf ?? configSchemaOf(webserver)
  // An invalid factory answers unsupported instead of breaking host startup.
  if (typeof factory !== 'function') return false
  let answers = acceptedHostAnswers.get(factory)
  if (answers === undefined) {
    answers = new Map<string, boolean>()
    acceptedHostAnswers.set(factory, answers)
  }
  const cached = answers.get(host)
  if (cached !== undefined) return cached
  const accepted = probeBindAccepted(factory, host)
  answers.set(host, accepted)
  return accepted
}

function hostPredicate(name: 'isWildcardHost' | 'isLoopbackHost', host: string): boolean | undefined {
  try {
    const fn = (webserver as unknown as Record<string, unknown>)[name]
    if (typeof fn !== 'function') return undefined
    return (fn as (value: string) => boolean)(host) === true
  } catch {
    return undefined
  }
}

function localWildcard(token: string): boolean {
  return token === '0.0.0.0'
    || token === '::'
    || token === '0:0:0:0:0:0:0:0'
    || token === '::ffff:0.0.0.0'
}

function localLoopback(token: string): boolean {
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(token)) return true
  if (token === '::1' || token === '0:0:0:0:0:0:0:1') return true
  return /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(token)
}

function isIPv4Literal(token: string): boolean {
  const parts = token.split('.')
  if (parts.length !== 4) return false
  return parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

export function isWildcardLiteral(host: string | undefined): boolean {
  if (typeof host !== 'string' || host === '') return false
  return hostPredicate('isWildcardHost', host) ?? localWildcard(host.trim().toLowerCase())
}

export function isLoopbackBind(host: string | undefined): boolean {
  if (typeof host !== 'string') return true
  const token = host.trim().toLowerCase()
  if (token === '' || token === 'localhost') return true
  return hostPredicate('isLoopbackHost', host) ?? localLoopback(token)
}

export function bindUrlHostOf(host: string): string | undefined {
  try {
    const fn = (webserver as unknown as { bindUrlHost?: unknown }).bindUrlHost
    if (typeof fn === 'function') return (fn as (value: string) => string | undefined)(host)
  } catch {
  }
  const token = host.trim().toLowerCase()
  return isIPv4Literal(token) ? host : undefined
}
