/** Frame-wide live panel for a Harness run woken from the composer. */
import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { AgentsTransport } from './host-api.ts'
import type { HarnessWakeStore } from './harness-wake.ts'
import { useHarnessLive } from './harness-live.ts'
import { HarnessLiveTranscript } from './HarnessLiveTranscript.tsx'
import { t } from './locales.ts'
import type { HarnessLiveQuery, HarnessLiveSessionView } from '../protocol.ts'
import css from './harness-live.module.css'

export interface HarnessWakeOverlayProps {
  transport: AgentsTransport
  wake: HarnessWakeStore
}

function matchesTarget(query: HarnessLiveQuery | undefined, session: HarnessLiveSessionView): boolean {
  if (query === undefined) return false
  if (query.id !== undefined && session.id !== query.id) return false
  if (query.runId !== undefined && session.runId !== query.runId) return false
  return true
}

export function HarnessWakeOverlay({ transport, wake }: HarnessWakeOverlayProps): ReactNode {
  const target = useSyncExternalStore(wake.subscribe, wake.getSnapshot, wake.getSnapshot)
  const live = useHarnessLive(transport, target?.query)
  const [seenKey, setSeenKey] = useState<string | undefined>(undefined)
  const [settledKey, setSettledKey] = useState<string | undefined>(undefined)
  const session = live.sessions.find(candidate => matchesTarget(target?.query, candidate))
  const targetKey = target?.key
  const sessionId = session?.id

  useEffect(() => {
    setSeenKey(undefined)
    setSettledKey(undefined)
  }, [targetKey])

  useEffect(() => {
    if (targetKey !== undefined && sessionId !== undefined) setSeenKey(targetKey)
  }, [targetKey, sessionId])

  useEffect(() => {
    if (targetKey === undefined || live.loading || sessionId !== undefined) return
    const timer = window.setTimeout(() => { setSettledKey(targetKey) }, 400)
    return () => { window.clearTimeout(timer) }
  }, [targetKey, live.loading, sessionId])

  if (target === undefined) return null
  return (
    <aside
      className={css.wakeOverlay}
      data-dsh-plugin="agents"
      data-dsh-part="harness-wake"
      aria-label={t('harness.wake.label', { name: target.profileName })}
    >
      <button
        type="button"
        className={css.wakeDismiss}
        aria-label={t('harness.wake.dismiss')}
        onClick={() => { wake.dismiss(target.key) }}
      >
        {t('harness.wake.dismiss')}
      </button>
      <div className={css.wakeBody}>
        {session !== undefined ? (
          <HarnessLiveTranscript session={session} actions={live} error={live.error} />
        ) : (
          <div className={css.wakePending} role={live.error === undefined ? 'status' : 'alert'}>
            <span className={css.wakePendingName}>{target.profileName}</span>
            <span>{live.error ?? (settledKey === target.key ? (seenKey === target.key ? t('harness.wake.ended') : t('harness.wake.noLive')) : t('harness.live.loading'))}</span>
          </div>
        )}
      </div>
    </aside>
  )
}
