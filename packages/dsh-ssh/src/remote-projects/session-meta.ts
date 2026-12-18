/**
 * Host-side resolution for sidebar session metadata: filesystem-only git
 * branch lookup and local SSH alias matching. No shell or git process runs here.
 */

import { readFile, stat } from 'node:fs/promises'
import { hostname as osHostname, networkInterfaces } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { SshHostSummary } from '../protocol.ts'

export const MAX_SESSION_META_PATHS = 100
export const MAX_SESSION_META_PARENT_LEVELS = 64
export const MAX_SESSION_META_CONCURRENCY = 8

const HEAD_SHA_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/
const HEADS_PREFIX = 'refs/heads/'
const LOOPBACK_TOKENS = ['127.0.0.1', 'localhost', '::1'] as const

export function normalizeSessionMetaPaths(input: readonly unknown[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const value of input) {
    if (typeof value !== 'string' || seen.has(value)) continue
    seen.add(value)
    unique.push(value)
  }
  if (unique.length > MAX_SESSION_META_PATHS) {
    throw new Error(`too many paths (max ${MAX_SESSION_META_PATHS})`)
  }
  return unique
}

export function parseGitHead(head: string): string | null {
  const text = head.trim()
  if (text === '') return null
  if (text.startsWith('ref:')) {
    const ref = text.slice(4).trim()
    if (ref === '') return null
    if (ref.startsWith(HEADS_PREFIX)) {
      const name = ref.slice(HEADS_PREFIX.length)
      return name === '' ? null : name
    }
    const slash = ref.lastIndexOf('/')
    const tail = slash >= 0 ? ref.slice(slash + 1) : ref
    return tail === '' ? null : tail
  }
  if (HEAD_SHA_RE.test(text)) return text.slice(0, 7)
  return null
}

async function readGitDir(dotGit: string): Promise<string | null> {
  let info
  try {
    info = await stat(dotGit)
  } catch {
    return null
  }
  if (info.isDirectory()) return dotGit
  if (!info.isFile()) return null
  let raw: string
  try {
    raw = await readFile(dotGit, 'utf8')
  } catch {
    return null
  }
  const line = raw.trim()
  if (!line.startsWith('gitdir:')) return null
  const value = line.slice('gitdir:'.length).trim()
  if (value === '') return null
  return resolve(dirname(dotGit), value)
}

export async function resolveLocalBranch(targetPath: string): Promise<string | null> {
  if (typeof targetPath !== 'string' || !isAbsolute(targetPath)) return null
  let dir = resolve(targetPath)
  for (let depth = 0; depth <= MAX_SESSION_META_PARENT_LEVELS; depth += 1) {
    const gitDir = await readGitDir(join(dir, '.git'))
    if (gitDir !== null) {
      try {
        return parseGitHead(await readFile(join(gitDir, 'HEAD'), 'utf8'))
      } catch {
        return null
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export async function resolveLocalBranches(paths: readonly string[]): Promise<Record<string, string | null>> {
  const branches: Record<string, string | null> = {}
  let cursor = 0
  const workerCount = Math.min(MAX_SESSION_META_CONCURRENCY, paths.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < paths.length) {
      const current = paths[cursor]!
      cursor += 1
      branches[current] = await resolveLocalBranch(current)
    }
  })
  await Promise.all(workers)
  return branches
}

export interface LocalDeviceIdentity {
  hostname: string
  addresses: string[]
}

export function readLocalDeviceIdentity(
  hostname: string = osHostname(),
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): LocalDeviceIdentity {
  const addresses: string[] = []
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info.internal) continue
      addresses.push(info.address)
    }
  }
  return { hostname, addresses }
}

function normalizeHostToken(value: string): string | undefined {
  let token = value.trim().toLowerCase()
  if (token === '') return undefined
  if (token.startsWith('[') && token.endsWith(']')) token = token.slice(1, -1)
  const zone = token.indexOf('%')
  if (zone >= 0) token = token.slice(0, zone)
  while (token.endsWith('.')) token = token.slice(0, -1)
  return token === '' ? undefined : token
}

export function resolveLocalDeviceLabel(
  hosts: ReadonlyArray<Pick<SshHostSummary, 'alias' | 'host'>>,
  identity: LocalDeviceIdentity = readLocalDeviceIdentity(),
): string {
  const candidates = new Set<string>()
  const add = (value: string): void => {
    const token = normalizeHostToken(value)
    if (token !== undefined) candidates.add(token)
  }
  add(identity.hostname)
  const normalizedHostname = normalizeHostToken(identity.hostname)
  if (normalizedHostname !== undefined) {
    const dot = normalizedHostname.indexOf('.')
    if (dot > 0) candidates.add(normalizedHostname.slice(0, dot))
  }
  for (const address of identity.addresses) add(address)
  for (const loopback of LOOPBACK_TOKENS) add(loopback)
  for (const host of hosts) {
    const token = normalizeHostToken(host.host)
    if (token !== undefined && candidates.has(token)) return host.alias
  }
  return identity.hostname
}
