import { type ReactNode, useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  IconBranchOutlineRegular,
  IconWindowOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionMetaCache } from './session-meta.ts'
import { readSessionRowMetaMode, type SessionRowMetaMode, type SessionRowMetaPreference } from './session-row-meta.ts'
import css from './remote-projects.module.css'

export interface SessionMetaLineProps {
  branch?: string | null
  device?: string
}

export function SessionMetaLine({ branch, device }: SessionMetaLineProps): ReactNode {
  if (!branch && !device) return null
  return (
    <span className={css.sessionMetaLine} data-dsh-ssh-session-meta-line="" aria-hidden="true">
      {branch ? (
        <span className={css.sessionMetaItem} data-ssh-session-branch="" title={branch}>
          <IconBranchOutlineRegular size={12} />
          <span className={css.sessionMetaText}>{branch}</span>
        </span>
      ) : null}
      {device ? (
        <span className={css.sessionMetaItem} data-ssh-session-device="" title={device}>
          <IconWindowOutlineRegular size={12} />
          <span className={css.sessionMetaText}>{device}</span>
        </span>
      ) : null}
    </span>
  )
}

export function useSessionMeta(
  cache: SessionMetaCache,
  alias: string | undefined,
  path: string,
): SessionMetaCacheEntry {
  const entry = useSyncExternalStore(
    cache.subscribe,
    () => cache.get(alias, path),
  )
  useEffect(() => {
    if (path !== '') cache.request(alias, [path])
  }, [cache, alias, path])
  return entry
}

export function useSessionRowMetaMode(preference?: SessionRowMetaPreference): SessionRowMetaMode {
  const subscribe = useCallback(
    (listener: () => void) => preference?.subscribe(listener) ?? (() => {}),
    [preference],
  )
  return useSyncExternalStore(subscribe, () => readSessionRowMetaMode(preference))
}

type SessionMetaCacheEntry = ReturnType<SessionMetaCache['get']>