/**
 * The published summary is the browser's only host-to-client channel besides card
 * payloads; every field is decoded defensively and unknown shapes read as absent.
 */
import { useSyncExternalStore } from 'react'
import { SSH_EXTENSION_ID } from '../../core/action.ts'
import type { SshAgentKind, SshExecutionMode, SshRunPhase, SshWorkspaceKind } from '../../core/target.ts'

/**
 * Secret-free host projection without ProxyCommand text.
 */
export interface SshSummaryHost {
  alias: string
  host: string
  user: string
  port: number
  environment?: string
  description?: string
}

/**
 * Each log window covers `[baseOffset, endOffset)`; zero starts a replay and a window
 * continuing at the previous end is the running tail.
 */
export interface SshSummaryLogWindow {
  runId: string
  baseOffset: number
  endOffset: number
  text: string
  /**
   * Legacy gap flag; `hasMore` distinguishes trailing unread bytes.
   */
  truncated?: boolean
  /**
   * More trailing bytes exist after `endOffset`.
   */
  hasMore?: boolean
}

export interface SshBoardWorkspaceOption {
  workspaceId: string
  title: string
}

export interface SshSummaryDefaults {
  host?: string
  mode?: SshExecutionMode
  agent?: SshAgentKind
  workspace?: SshWorkspaceKind
}

export interface SshSummaryRun {
  taskId: string
  runId: string
  phase: SshRunPhase
  host: string
  bytes?: number
  /**
   * Absent means the strategy did not report untracked files; zero means none remained.
   */
  untrackedFiles?: number
}

export interface SshSummary {
  enabled?: boolean
  hosts?: SshSummaryHost[]
  defaults?: SshSummaryDefaults
  caps?: Record<string, number>
  logs?: Record<string, SshSummaryLogWindow>
  runs?: SshSummaryRun[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function decodeHosts(value: unknown): SshSummaryHost[] | undefined {
  if (!Array.isArray(value)) return undefined
  const hosts: SshSummaryHost[] = []
  for (const entry of value) {
    if (!isPlainObject(entry)) continue
    const alias = readText(entry.alias)
    const host = readText(entry.host)
    const user = readText(entry.user)
    if (alias === undefined || host === undefined || user === undefined) continue
    const decoded: SshSummaryHost = { alias, host, user, port: typeof entry.port === 'number' ? entry.port : 22 }
    const environment = readText(entry.environment)
    const description = readText(entry.description)
    if (environment !== undefined) decoded.environment = environment
    if (description !== undefined) decoded.description = description
    hosts.push(decoded)
  }
  return hosts
}

function decodeDefaults(value: unknown): SshSummaryDefaults | undefined {
  if (!isPlainObject(value)) return undefined
  const defaults: SshSummaryDefaults = {}
  if (typeof value.host === 'string' && value.host !== '') defaults.host = value.host
  if (value.mode === 'direct' || value.mode === 'proxy') defaults.mode = value.mode
  if (value.agent === 'dsh' || value.agent === 'claude' || value.agent === 'codex' || value.agent === 'custom') defaults.agent = value.agent
  if (value.workspace === 'in-place' || value.workspace === 'git') defaults.workspace = value.workspace
  return Object.keys(defaults).length === 0 ? undefined : defaults
}

function decodeCaps(value: unknown): Record<string, number> | undefined {
  if (!isPlainObject(value)) return undefined
  const caps: Record<string, number> = {}
  for (const [alias, cap] of Object.entries(value)) {
    if (typeof cap === 'number' && Number.isFinite(cap) && cap > 0) caps[alias] = Math.floor(cap)
  }
  return Object.keys(caps).length === 0 ? undefined : caps
}

function decodeLogs(value: unknown): Record<string, SshSummaryLogWindow> | undefined {
  if (!isPlainObject(value)) return undefined
  const logs: Record<string, SshSummaryLogWindow> = {}
  for (const [taskId, entry] of Object.entries(value)) {
    if (!isPlainObject(entry)) continue
    const runId = readText(entry.runId)
    if (runId === undefined || typeof entry.text !== 'string') continue
    if (typeof entry.baseOffset !== 'number' || typeof entry.endOffset !== 'number') continue
    const window: SshSummaryLogWindow = {
      runId,
      baseOffset: entry.baseOffset,
      endOffset: entry.endOffset,
      text: entry.text,
    }
    if (entry.truncated === true) window.truncated = true
    if (entry.hasMore === true) window.hasMore = true
    logs[taskId] = window
  }
  return Object.keys(logs).length === 0 ? undefined : logs
}

function decodeRuns(value: unknown): SshSummaryRun[] | undefined {
  if (!Array.isArray(value)) return undefined
  const runs: SshSummaryRun[] = []
  for (const entry of value) {
    if (!isPlainObject(entry)) continue
    const taskId = readText(entry.taskId)
    const runId = readText(entry.runId)
    const host = readText(entry.host)
    const phase = entry.phase
    if (taskId === undefined || runId === undefined || host === undefined) continue
    if (phase !== 'queued' && phase !== 'running' && phase !== 'succeeded' && phase !== 'failed' && phase !== 'cancelled' && phase !== 'lost') continue
    const run: SshSummaryRun = { taskId, runId, phase, host }
    if (typeof entry.bytes === 'number' && Number.isFinite(entry.bytes)) run.bytes = entry.bytes
    if (typeof entry.untrackedFiles === 'number' && Number.isFinite(entry.untrackedFiles) && entry.untrackedFiles > 0) {
      run.untrackedFiles = entry.untrackedFiles
    }
    runs.push(run)
  }
  return runs.length === 0 ? undefined : runs
}

/**
 * A foreign or unusable payload reads as absent.
 */
export function decodeSummary(value: unknown): SshSummary | undefined {
  if (!isPlainObject(value)) return undefined
  const summary: SshSummary = {}
  if (typeof value.enabled === 'boolean') summary.enabled = value.enabled
  const hosts = decodeHosts(value.hosts)
  if (hosts !== undefined) summary.hosts = hosts
  const defaults = decodeDefaults(value.defaults)
  if (defaults !== undefined) summary.defaults = defaults
  const caps = decodeCaps(value.caps)
  if (caps !== undefined) summary.caps = caps
  const logs = decodeLogs(value.logs)
  if (logs !== undefined) summary.logs = logs
  const runs = decodeRuns(value.runs)
  if (runs !== undefined) summary.runs = runs
  return summary
}

/**
 * A frame without the ssh key proves the host half is unmounted; before the first frame
 * the status stays unknown.
 */
export type SshHostHalfStatus =
  | 'unknown'
  | 'mounted'
  | 'unmounted'

let current: SshSummary | undefined
let framesSeen = 0
let publishedEver = false
let boardWorkspaces: readonly SshBoardWorkspaceOption[] = []
let lastBoardError: string | undefined
const listeners = new Set<() => void>()

/**
 * Subscribers are isolated so one cannot break extension bookkeeping.
 */
function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
    }
  }
}

function setSummary(next: SshSummary | undefined): void {
  if (current === next) return
  current = next
  notify()
}

export function acceptPublishedSummary(published: Readonly<Record<string, unknown>>): void {
  const before = getHostHalfStatus()
  framesSeen += 1
  if (Object.hasOwn(published, SSH_EXTENSION_ID)) publishedEver = true
  setSummary(decodeSummary(published[SSH_EXTENSION_ID]))
  if (getHostHalfStatus() !== before) notify()
}

export function clearSummary(): void {
  setSummary(undefined)
}

export function getHostHalfStatus(): SshHostHalfStatus {
  if (publishedEver) return 'mounted'
  return framesSeen === 0 ? 'unknown' : 'unmounted'
}

export function resetSummaryStore(): void {
  current = undefined
  framesSeen = 0
  publishedEver = false
  boardWorkspaces = []
  lastBoardError = undefined
  notify()
}

export function acceptBoardContext(context: {
  workspaces?: readonly SshBoardWorkspaceOption[]
  lastError?: string
}): void {
  let changed = false
  if (context.workspaces !== undefined) {
    const prev = boardWorkspaces
    const next = context.workspaces
    if (prev.length !== next.length || prev.some((item, index) => item.workspaceId !== next[index]?.workspaceId || item.title !== next[index]?.title)) {
      boardWorkspaces = next
      changed = true
    }
  }
  if (lastBoardError !== context.lastError) {
    lastBoardError = context.lastError
  }
  if (changed) notify()
}

export function getLastBoardError(): string | undefined {
  return lastBoardError
}

export function getBoardWorkspaces(): readonly SshBoardWorkspaceOption[] {
  return boardWorkspaces
}

export function useBoardWorkspaces(): readonly SshBoardWorkspaceOption[] {
  return useSyncExternalStore(subscribe, getBoardWorkspaces, getBoardWorkspaces)
}

export function getSummary(): SshSummary | undefined {
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function usePublishedSummary(): SshSummary | undefined {
  return useSyncExternalStore(subscribe, getSummary, getSummary)
}

export function useHostHalfStatus(): SshHostHalfStatus {
  return useSyncExternalStore(subscribe, getHostHalfStatus, getHostHalfStatus)
}
