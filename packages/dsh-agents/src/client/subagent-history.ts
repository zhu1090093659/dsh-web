import { useCallback, useEffect, useState } from 'react'
import type { SessionReference, SessionRetainOptions, SessionTarget } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SubagentActivityRow } from './team-source.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    agentsTeamLive: unknown
  }
}

export interface SubagentSessionRetainer {
  retain(target: SessionTarget, options: SessionRetainOptions): SessionReference
}

type EventWindow = ReturnType<SessionReference['binding']['eventSource']['getSnapshot']>
type SessionSnapshotLike = ReturnType<SessionReference['binding']['session']['getSnapshot']>

export type SubagentStageKind = 'prompt' | 'relay' | 'progress' | 'assistant' | 'turn-error' | 'turn-aborted'

export interface SubagentTimelineItem {
  key: string
  at: number
  kind: SubagentStageKind
  text: string
  live?: boolean
}

export interface SubagentStageTrace {
  items: SubagentTimelineItem[]
  runningToolName?: string
}

export interface SubagentSessionView {
  phase: 'unavailable' | 'loading' | 'ready' | 'error'
  running: boolean
  openState: SessionSnapshotLike['openState']
  items: readonly SubagentTimelineItem[]
  runningToolName?: string
  hasMore: boolean
  loadingOlder: boolean
  error?: string
  loadOlder: () => void
}

type AddressId = SubagentAddress['childSessionId']

function makeAddress(parentSessionId: AddressId, childSessionId: AddressId, mode: SubagentAddress['mode']): SubagentAddress {
  if (mode === 'one-shot') return { parentSessionId, childSessionId, mode }
  if (mode === 'continuable') return { parentSessionId, childSessionId, mode }
  return { parentSessionId, childSessionId, mode: 'unknown' }
}

export function subagentAddressFor(row: SubagentActivityRow, leadSessionId: string): SubagentAddress | undefined {
  if (row.mode === 'external') return undefined
  const mode: SubagentAddress['mode'] = row.mode === 'one-shot' ? 'one-shot' : row.mode === 'continuable' ? 'continuable' : 'unknown'
  return makeAddress((row.parentId ?? leadSessionId) as AddressId, row.id as AddressId, mode)
}

export function subagentSessionKey(address: SubagentAddress | undefined): string {
  return address === undefined ? '' : address.parentSessionId + '\n' + address.childSessionId + '\n' + address.mode
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  if (typeof error === 'object' && error !== null && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}

const DELIVERY_GUIDANCE_PREFIX = 'Your final answer is delivered automatically if your '

function textOfBlocks(content: unknown, skipDeliveryGuidance = false): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content as unknown[]) {
    if (typeof block !== 'object' || block === null) continue
    const row = block as { type?: unknown; text?: unknown }
    if (row.type === 'text' && typeof row.text === 'string' && row.text !== '') {
      if (skipDeliveryGuidance && row.text.startsWith(DELIVERY_GUIDANCE_PREFIX)) continue
      parts.push(row.text)
    }
  }
  return parts.join('\n')
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

export function stripInstructionWrappers(text: string): string {
  return text
    .replace(/^Agent [^\n]* sent a message:\s*/u, '')
    .replace(/```dsh-mandate-v2[\s\S]*?```/gu, '')
    .replace(/^\s*Role:\s*[A-Za-z]+\s*$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

function progressMessageOf(argumentsJson: string): string {
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed !== 'object' || parsed === null) return ''
    const record = parsed as Record<string, unknown>
    const message = typeof record.message === 'string' ? record.message.trim() : ''
    if (message === '') return ''
    const title = typeof record.title === 'string' ? record.title.trim() : ''
    return clip(title === '' ? message : title + ': ' + message, 1200)
  } catch {
    return ''
  }
}

export function buildSubagentStageTrace(entries: EventWindow['entries'], sessionRunning: boolean): SubagentStageTrace {
  const items: SubagentTimelineItem[] = []
  const liveIndexByAttempt = new Map<string, number>()
  const openTools = new Map<string, string>()
  let hasPrompt = false
  for (const entry of entries) {
    if (entry.type === 'transient') {
      const chunk = entry.event.data.chunk
      if (chunk.type !== 'text-delta' || chunk.text === '') continue
      const attempt = String(entry.event.data.attemptId)
      const existing = liveIndexByAttempt.get(attempt)
      if (existing !== undefined) {
        const current = items[existing]
        if (current !== undefined) items[existing] = { ...current, text: (current.text + chunk.text).slice(0, 24_000) }
      } else {
        liveIndexByAttempt.set(attempt, items.length)
        items.push({ key: 'live:' + attempt, at: entry.event.time, kind: 'assistant', text: chunk.text.slice(0, 24_000), live: true })
      }
      continue
    }
    const event = entry.event
    if (event.type === 'user/message') {
      const sourceKind = (event.data.source as { kind?: unknown } | undefined)?.kind
      if (sourceKind !== 'user' && sourceKind !== 'agent-message') continue
      const text = stripInstructionWrappers(textOfBlocks(event.data.content, true))
      if (text === '') continue
      const isRelay = sourceKind === 'agent-message' && hasPrompt
      items.push({ key: 'seq:' + String(event.seq), at: event.time, kind: isRelay ? 'relay' : 'prompt', text: clip(text, 1600) })
      hasPrompt = true
    } else if (event.type === 'assistant/message') {
      const text = textOfBlocks(event.data.message.content).trim()
      if (text !== '') items.push({ key: 'seq:' + String(event.seq), at: event.time, kind: 'assistant', text: clip(text, 2800), live: false })
    } else if (event.type === 'tool/call') {
      const callId = String(event.data.callId)
      openTools.set(callId, event.data.name)
      if (event.data.name === 'progress_update') {
        const message = progressMessageOf(event.data.arguments)
        if (message !== '') items.push({ key: 'progress:' + String(event.seq), at: event.time, kind: 'progress', text: message })
      }
    } else if (event.type === 'tool/result') {
      openTools.delete(String(event.data.message.toolCallId))
    } else if (event.type === 'turn/end') {
      openTools.clear()
      const reason = event.data.reason
      if (reason.kind === 'error') {
        items.push({ key: 'end:' + String(event.seq), at: event.time, kind: 'turn-error', text: clip(reason.error?.message ?? '', 320) })
      } else if (reason.kind === 'aborted') {
        items.push({ key: 'end:' + String(event.seq), at: event.time, kind: 'turn-aborted', text: '' })
      }
    }
  }
  const lastTool = openTools.size === 0 ? undefined : Array.from(openTools.values()).at(-1)
  const runningToolName = sessionRunning ? lastTool : undefined
  return runningToolName === undefined ? { items } : { items, runningToolName }
}

function maxWindowItems(items: SubagentTimelineItem[]): SubagentTimelineItem[] {
  return items.length > 60 ? items.slice(-60) : items
}

export function subagentTimelineOf(entries: EventWindow['entries'], sessionRunning: boolean, maxItems = 60): SubagentTimelineItem[] {
  const items = buildSubagentStageTrace(entries, sessionRunning).items
  return maxItems > 0 && items.length > maxItems ? items.slice(-maxItems) : items
}

export type SubagentCurrentAction =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'replying' }
  | { kind: 'tool'; toolName: string }

export function subagentCurrentAction(view: SubagentSessionView): SubagentCurrentAction {
  if (!view.running) return { kind: 'idle' }
  if (view.runningToolName !== undefined) return { kind: 'tool', toolName: view.runningToolName }
  const last = view.items.at(-1)
  if (last?.kind === 'assistant' && last.live === true) return { kind: 'replying' }
  return { kind: 'working' }
}

export function useSubagentSession(retainer: SubagentSessionRetainer | undefined, address: SubagentAddress | undefined): SubagentSessionView {
  const sessionKey = subagentSessionKey(address)
  const [state, setState] = useState<{ key: string; ref?: SessionReference; version: number; error?: string }>({ key: '', version: 0 })
  const parentId = address?.parentSessionId
  const childId = address?.childSessionId
  const addressMode = address?.mode
  useEffect(() => {
    if (retainer === undefined || parentId === undefined || childId === undefined || addressMode === undefined || sessionKey === '') {
      setState({ key: '', version: 0 })
      return
    }
    const target: SubagentAddress = makeAddress(parentId, childId, addressMode)
    let active = true
    let currentRef: SessionReference
    try {
      currentRef = retainer.retain(target, { source: 'agentsTeamLive' })
    } catch (error) {
      setState({ key: sessionKey, version: 0, error: errorText(error) })
      return
    }
    void currentRef.ready.catch(() => {})
    const publish = (): void => {
      if (!active) return
      setState(previous => previous.ref === currentRef
        ? { ...previous, version: previous.version + 1 }
        : { key: sessionKey, ref: currentRef, version: 1 })
    }
    publish()
    const stopEvents = currentRef.binding.eventSource.subscribe(publish)
    const stopSession = currentRef.binding.session.subscribe(publish)
    return () => {
      active = false
      stopEvents()
      stopSession()
      currentRef.release()
    }
  }, [retainer, parentId, childId, addressMode, sessionKey])

  const boundRef = state.key === sessionKey ? state.ref : undefined
  const loadOlder = useCallback(() => {
    if (boundRef === undefined) return
    void boundRef.binding.session.loadOlder().catch(() => {})
  }, [boundRef])

  if (retainer === undefined || address === undefined || sessionKey === '') {
    return { phase: 'unavailable', running: false, openState: 'cold', items: [], hasMore: false, loadingOlder: false, loadOlder }
  }
  if (state.error !== undefined && state.key === sessionKey) {
    return { phase: 'error', running: false, openState: 'error', items: [], hasMore: false, loadingOlder: false, error: state.error, loadOlder }
  }
  if (boundRef === undefined) {
    return { phase: 'loading', running: false, openState: 'loading', items: [], hasMore: false, loadingOlder: false, loadOlder }
  }
  const snap = boundRef.binding.session.getSnapshot()
  const window = boundRef.binding.eventSource.getSnapshot()
  if (snap.openState === 'error') {
    return { phase: 'error', running: snap.running, openState: 'error', items: [], hasMore: false, loadingOlder: false, error: snap.openError?.message ?? '', loadOlder }
  }
  if (snap.openState === 'loading' || snap.openState === 'cold') {
    return { phase: 'loading', running: snap.running, openState: snap.openState, items: [], hasMore: false, loadingOlder: false, loadOlder }
  }
  const trace = buildSubagentStageTrace(window.entries, snap.running)
  return {
    phase: 'ready',
    running: snap.running,
    openState: snap.openState,
    items: maxWindowItems(trace.items),
    ...(trace.runningToolName === undefined ? {} : { runningToolName: trace.runningToolName }),
    hasMore: snap.hasMore || window.hasMore,
    loadingOlder: snap.loadingOlder,
    loadOlder,
  }
}
