import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HarnessLiveQuery, HarnessLiveSessionView } from '../protocol.ts'
import { failureOf } from './host-api.ts'
import type { AgentsTransport } from './host-api.ts'

export const HARNESS_LIVE_POLL_MS = 600

const QUERY_FIELDS = ['id', 'callId', 'parentSessionId', 'runId', 'profileId'] as const

export interface HarnessLiveOptions {
  pollMs?: number
}

/** Callbacks the transcript surface needs; the hook controller satisfies it. */
export interface HarnessLiveActions {
  send(id: string, text: string): Promise<boolean | void> | boolean | void
  cancel(id: string): Promise<unknown> | unknown
  respond(id: string, requestId: string, optionId: string): Promise<unknown> | unknown
  close(id: string): Promise<unknown> | unknown
}

export interface HarnessLiveController extends HarnessLiveActions {
  readonly sessions: readonly HarnessLiveSessionView[]
  readonly loading: boolean
  readonly error: string | undefined
  refresh(): Promise<void>
}

/** Stable key over only the filter fields so object churn never restarts polling. */
function queryKeyOf(query: HarnessLiveQuery | undefined): string | undefined {
  if (query === undefined) return undefined
  const parts: string[] = []
  for (const field of QUERY_FIELDS) {
    const value = query[field]
    if (value !== undefined) parts.push(field + '=' + encodeURIComponent(value))
  }
  return parts.join('&')
}

function matchesQuery(query: HarnessLiveQuery | undefined, session: HarnessLiveSessionView): boolean {
  if (query === undefined) return false
  if (query.id !== undefined && session.id !== query.id) return false
  if (query.callId !== undefined && session.callId !== query.callId) return false
  if (query.parentSessionId !== undefined && session.parentSessionId !== query.parentSessionId) return false
  if (query.runId !== undefined && session.runId !== query.runId) return false
  if (query.profileId !== undefined && session.profileId !== query.profileId) return false
  return true
}

export function useHarnessLive(
  transport: AgentsTransport | undefined,
  query?: HarnessLiveQuery,
  options?: HarnessLiveOptions,
): HarnessLiveController {
  const pollMs = options?.pollMs ?? HARNESS_LIVE_POLL_MS
  const queryKey = queryKeyOf(query)
  const queryRef = useRef(query)
  queryRef.current = query
  const queryKeyRef = useRef(queryKey)
  queryKeyRef.current = queryKey
  const transportRef = useRef(transport)
  transportRef.current = transport
  const mountedRef = useRef(true)
  const inflightRef = useRef<Set<AbortController>>(new Set())
  const epochRef = useRef(0)
  const [sessions, setSessions] = useState<readonly HarnessLiveSessionView[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    const inflight = inflightRef.current
    return () => {
      mountedRef.current = false
      for (const controller of inflight) controller.abort()
      inflight.clear()
    }
  }, [])

  useEffect(() => {
    if (queryKey === undefined || transport === undefined) {
      setSessions([])
      setLoading(false)
      setError(undefined)
      return
    }
    const controller = new AbortController()
    let disposed = false
    let inFlight = false
    setSessions(previous => (previous.length === 0 ? previous : []))
    setLoading(true)
    const load = async (): Promise<void> => {
      if (inFlight) return
      inFlight = true
      const startedEpoch = epochRef.current
      try {
        const view = await transport.harnessLive(queryRef.current ?? {}, controller.signal)
        if (disposed || epochRef.current !== startedEpoch) return
        setSessions(previous => (previous.length === 0 && view.sessions.length === 0 ? previous : view.sessions))
        setError(undefined)
      } catch (failure) {
        if (disposed || controller.signal.aborted || epochRef.current !== startedEpoch) return
        setError(failureOf(failure).message)
      } finally {
        inFlight = false
        if (!disposed) setLoading(false)
      }
    }
    void load()
    let timer: ReturnType<typeof setInterval> | undefined
    if (pollMs > 0) {
      timer = globalThis.setInterval(() => { void load() }, pollMs)
    }
    return () => {
      disposed = true
      controller.abort()
      if (timer !== undefined) globalThis.clearInterval(timer)
    }
  }, [transport, queryKey, pollMs])

  const upsert = useCallback((next: HarnessLiveSessionView): void => {
    if (!mountedRef.current) return
    setSessions((previous) => {
      const index = previous.findIndex(item => item.id === next.id)
      if (index === -1) return matchesQuery(queryRef.current, next) ? [next, ...previous] : previous
      const copy = previous.slice()
      copy[index] = next
      return copy
    })
  }, [])

  const refresh = useCallback(async (): Promise<void> => {
    const currentTransport = transportRef.current
    const currentQuery = queryRef.current
    if (currentTransport === undefined || currentQuery === undefined || queryKey === undefined) return
    const controller = new AbortController()
    const inflight = inflightRef.current
    inflight.add(controller)
    const startedEpoch = epochRef.current
    try {
      const view = await currentTransport.harnessLive(currentQuery, controller.signal)
      if (controller.signal.aborted || queryKeyRef.current !== queryKey) return
      if (!mountedRef.current || epochRef.current !== startedEpoch) return
      setSessions(previous => (previous.length === 0 && view.sessions.length === 0 ? previous : view.sessions))
      setError(undefined)
    } catch (failure) {
      if (controller.signal.aborted) return
      if (!mountedRef.current || queryKeyRef.current !== queryKey || epochRef.current !== startedEpoch) return
      setError(failureOf(failure).message)
    } finally {
      inflight.delete(controller)
    }
  }, [queryKey])

  const send = useCallback(async (id: string, text: string): Promise<boolean> => {
    const currentTransport = transportRef.current
    if (currentTransport === undefined) return false
    try {
      const body = await currentTransport.harnessMessage(id, text)
      epochRef.current += 1
      if (mountedRef.current) {
        upsert(body.session)
        setError(undefined)
      }
      return true
    } catch (failure) {
      if (mountedRef.current) setError(failureOf(failure).message)
      return false
    }
  }, [upsert])

  const cancel = useCallback(async (id: string): Promise<boolean> => {
    const currentTransport = transportRef.current
    if (currentTransport === undefined) return false
    try {
      const body = await currentTransport.harnessCancel(id)
      epochRef.current += 1
      if (mountedRef.current) {
        upsert(body.session)
        setError(undefined)
      }
      return true
    } catch (failure) {
      if (mountedRef.current) setError(failureOf(failure).message)
      return false
    }
  }, [upsert])

  const respond = useCallback(async (id: string, requestId: string, optionId: string): Promise<boolean> => {
    const currentTransport = transportRef.current
    if (currentTransport === undefined) return false
    try {
      const body = await currentTransport.harnessPermission(id, requestId, optionId)
      epochRef.current += 1
      if (mountedRef.current) {
        upsert(body.session)
        setError(undefined)
      }
      return true
    } catch (failure) {
      if (mountedRef.current) setError(failureOf(failure).message)
      return false
    }
  }, [upsert])

  const close = useCallback(async (id: string): Promise<boolean> => {
    const currentTransport = transportRef.current
    if (currentTransport === undefined) return false
    try {
      await currentTransport.harnessClose(id)
      epochRef.current += 1
      if (mountedRef.current) {
        setSessions((previous) => {
          let changed = false
          const next = previous.map((item) => {
            if (item.id !== id) return item
            changed = true
            const closed: HarnessLiveSessionView = {
              ...item,
              status: 'closed',
              activeTurn: undefined,
              permission: undefined,
              canFollowUp: false,
            }
            return closed
          })
          return changed ? next : previous
        })
        setError(undefined)
      }
      return true
    } catch (failure) {
      if (mountedRef.current) setError(failureOf(failure).message)
      return false
    }
  }, [])

  return useMemo(() => ({
    sessions,
    loading,
    error,
    refresh,
    send,
    cancel,
    respond,
    close,
  }), [sessions, loading, error, refresh, send, cancel, respond, close])
}
