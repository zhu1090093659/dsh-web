/**
 * Central view for a remote SSH project's DSH session, rendered with native DSH
 * primitives (MarkdownText, UserMessageBubble, TextShimmer, FishLogo) and the
 * native-style capsule RemoteComposer for full local-parity comfort and fluidity.
 */

import {
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  FishLogo,
  MarkdownText,
  TextShimmer,
  UserMessageBubble,
  type MarkdownLabels,
  type MarkdownPathImages,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteSessionItem, RemoteSessionTransportMeta } from '../../protocol.ts'
import { buildRemoteImageUrl } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import type { ActiveRemoteSession, RemoteProjectsController, StreamingTurnState } from './controller.ts'
import { RemoteComposer } from './RemoteComposer.tsx'
import { RemoteImageGallery } from './RemoteImageGallery.tsx'
import css from './remote-projects.module.css'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTransportSummary(meta?: RemoteSessionTransportMeta): string | undefined {
  if (meta === undefined) return undefined
  const parts: string[] = [meta.mode]
  if (meta.compressed) parts.push('gzip')
  if (meta.wireBytes > 0) parts.push(formatBytes(meta.wireBytes))
  if (meta.durationMs > 0) parts.push(`${meta.durationMs}ms`)
  return parts.join(' / ')
}

function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function formatElapsedDuration(ms: number): string {
  const totalSec = Math.max(1, Math.floor(ms / 1000))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min > 0) return tt('projects.session.durationMinSec', { min, sec })
  return tt('projects.session.durationSec', { sec })
}

function LiveRunningStatus({ startTime }: { startTime: number | undefined }): ReactNode {
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    if (startTime === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [startTime])

  const label = startTime === undefined
    ? tt('projects.session.deepDiving')
    : tt('projects.session.deepDivingFor', { duration: formatElapsedDuration(Math.max(1000, now - startTime)) })

  return (
    <div className={css.runningStrip} role="status" aria-live="polite" data-ssh-running-status="">
      <span className={css.runningGlyph} aria-hidden="true">
        <FishLogo size={16} />
      </span>
      <TextShimmer className={css.runningLabel}>{label}</TextShimmer>
    </div>
  )
}

function SessionItemCard({
  alias,
  sessionId,
  cwd,
  item,
  markdownLabels,
  pathImages,
}: {
  alias: string
  sessionId: string | null
  cwd: string
  item: RemoteSessionItem
  markdownLabels: MarkdownLabels
  pathImages: MarkdownPathImages
}): ReactNode {
  if (item.kind === 'user') {
    const hasImages = item.images !== undefined && item.images.length > 0
    const showBubble = item.text !== '' || Boolean(item.truncated)
    return (
      <div className={css.userRow} data-ssh-session-item-kind="user">
        <div className={css.userStack}>
          {hasImages && (
            <RemoteImageGallery
              alias={alias}
              sessionId={sessionId}
              cwd={cwd}
              images={item.images!}
              align="end"
            />
          )}
          {showBubble && (
            <UserMessageBubble className={css.userBubble}>
              {item.text}
              {item.truncated && item.totalBytes !== undefined && (
                <div className={css.msgMeta}>
                  {tt('projects.session.truncated', { size: formatBytes(item.totalBytes) })}
                </div>
              )}
            </UserMessageBubble>
          )}
        </div>
      </div>
    )
  }

  if (item.kind === 'compaction') {
    return (
      <div className={css.msgCompaction} data-ssh-session-item-kind="compaction">
        <details>
          <summary>{tt('projects.session.compaction')}</summary>
          <div className={css.compactionBody}>
            <MarkdownText text={item.text} labels={markdownLabels} variant="compact" />
          </div>
        </details>
      </div>
    )
  }

  return (
    <div className={css.msgAssistant} data-ssh-session-item-kind="assistant">
      {item.reasoning !== undefined && item.reasoning !== '' && (
        <details className={css.disclosure}>
          <summary>{tt('projects.session.reasoning')}</summary>
          <div className={css.disclosureBody}>
            <MarkdownText text={item.reasoning} labels={markdownLabels} variant="compact" />
          </div>
        </details>
      )}

      {item.images !== undefined && item.images.length > 0 && (
        <RemoteImageGallery
          alias={alias}
          sessionId={sessionId}
          cwd={cwd}
          images={item.images}
          align="start"
        />
      )}

      {item.text !== '' && (
        <div className={css.assistantMarkdown}>
          <MarkdownText text={item.text} labels={markdownLabels} pathImages={pathImages} />
        </div>
      )}

      {item.toolCalls !== undefined && item.toolCalls.length > 0 && (
        <div className={css.toolList}>
          {item.toolCalls.map((tool, index) => (
            <div key={`${tool.callId}-${index}`} className={css.toolEntry}>
              <details className={css.disclosure}>
                <summary className={tool.isError ? css.toolError : undefined}>
                  {tool.name}
                  {tool.isError ? ` (${tt('projects.session.toolError')})` : ''}
                  {tool.outputTruncated && tool.outputTotalBytes !== undefined
                    ? ` - ${formatBytes(tool.outputTotalBytes)}`
                    : ''}
                </summary>
                {tool.arguments !== undefined && tool.arguments !== '' && (
                  <>
                    <div className={css.toolBlockLabel}>{tt('projects.session.toolInput')}</div>
                    <pre className={css.codeBlock}>{tool.arguments}</pre>
                  </>
                )}
                {tool.output !== undefined && tool.output !== '' && (
                  <>
                    <div className={css.toolBlockLabel}>{tt('projects.session.toolOutput')}</div>
                    <pre className={css.codeBlock}>
                      {tool.output}
                      {tool.outputTruncated && tool.outputTotalBytes !== undefined
                        ? `\n... ${tt('projects.session.truncated', { size: formatBytes(tool.outputTotalBytes) })}`
                        : ''}
                    </pre>
                  </>
                )}
              </details>
              {tool.images !== undefined && tool.images.length > 0 && (
                <RemoteImageGallery
                  alias={alias}
                  sessionId={sessionId}
                  cwd={cwd}
                  images={tool.images}
                  align="start"
                />
              )}
            </div>
          ))}
        </div>
      )}

      <div className={css.msgMeta}>
        {item.model !== undefined && <span>{item.model}</span>}
        {item.usage?.outputTokens !== undefined && (
          <span>
            {tt('projects.session.tokens', {
              input: item.usage.inputTokens ?? 0,
              output: item.usage.outputTokens,
            })}
          </span>
        )}
        {item.time > 0 && <span>{formatTimestamp(item.time)}</span>}
      </div>
    </div>
  )
}

function StreamingTurnCard({
  turn,
  markdownLabels,
}: {
  turn: StreamingTurnState
  markdownLabels: MarkdownLabels
}): ReactNode {
  return (
    <>
      <div className={css.userRow} data-ssh-session-item-kind="user-pending">
        <div className={css.userStack}>
          <UserMessageBubble className={css.userBubble}>
            {turn.prompt}
          </UserMessageBubble>
        </div>
      </div>
      <div className={css.msgAssistant} data-ssh-session-item-kind="assistant-streaming">
        {turn.reasoning !== '' && (
          <details className={css.disclosure} open>
            <summary>{tt('projects.session.reasoning')}</summary>
            <div className={css.disclosureBody}>
              <MarkdownText text={turn.reasoning} streaming labels={markdownLabels} variant="compact" />
            </div>
          </details>
        )}
        {turn.text !== '' && (
          <div className={css.assistantMarkdown}>
            <MarkdownText text={turn.text} streaming labels={markdownLabels} />
          </div>
        )}
        {turn.tools.length > 0 && (
          <div className={css.toolList}>
            {turn.tools.map((tool, index) => (
              <details key={`${tool.callId ?? tool.name}-${index}`} className={css.disclosure}>
                <summary className={tool.isError ? css.toolError : undefined}>
                  {tool.name} {tool.done ? '' : `(${tt('projects.status.syncing')})`}
                </summary>
                {tool.arguments !== undefined && tool.arguments !== '' && (
                  <>
                    <div className={css.toolBlockLabel}>{tt('projects.session.toolInput')}</div>
                    <pre className={css.codeBlock}>{tool.arguments}</pre>
                  </>
                )}
                {tool.output !== undefined && tool.output !== '' && (
                  <>
                    <div className={css.toolBlockLabel}>{tt('projects.session.toolOutput')}</div>
                    <pre className={css.codeBlock}>{tool.output}</pre>
                  </>
                )}
              </details>
            ))}
          </div>
        )}
      </div>
    </>
  )
}

function watchStatusLabel(active: ActiveRemoteSession): { text: string; dotClass: string } {
  if (active.streamingTurn !== null || active.running) {
    return { text: tt('projects.session.liveStreaming'), dotClass: `${css.dot} ${css.dotSyncing}` }
  }
  if (active.watchState === 'watching') {
    return { text: tt('projects.session.synced'), dotClass: `${css.dot} ${css.dotOnline}` }
  }
  if (active.watchState === 'connecting') {
    return { text: tt('projects.status.syncing'), dotClass: `${css.dot} ${css.dotSyncing}` }
  }
  if (active.watchState === 'error') {
    return { text: tt('projects.status.offline'), dotClass: `${css.dot} ${css.dotError}` }
  }
  return { text: tt('projects.session.draft'), dotClass: `${css.dot} ${css.dotIdle}` }
}

export interface RemoteSessionViewProps {
  controller: RemoteProjectsController
}

export function RemoteSessionView({ controller }: RemoteSessionViewProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const active = snap.activeSession
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const nearBottomRef = useRef(true)

  const copyLabel = tt('projects.session.copy')
  const copiedLabel = tt('projects.session.copied')
  const codeLabel = tt('projects.session.codeTitle')
  const wrapLabel = tt('projects.session.codeWrap')
  const unwrapLabel = tt('projects.session.codeUnwrap')
  const footnotesLabel = tt('projects.session.footnotes')

  // Reference-stable MarkdownLabels keeps MarkdownText's incremental streaming cache intact.
  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel,
      copiedLabel,
      toolbarLabels: {
        codeLabel,
        wrapLabel,
        unwrapLabel,
      },
    },
    footnotes: footnotesLabel,
  }), [copyLabel, copiedLabel, codeLabel, wrapLabel, unwrapLabel, footnotesLabel])

  const activeAlias = active?.alias ?? ''
  const activeCwd = active?.cwd || active?.projectPath || ''
  const pathImages = useMemo<MarkdownPathImages>(() => ({
    resolve: (rawValue: string): string | undefined => {
      if (activeAlias === '') return undefined
      const trimmed = rawValue.trim()
      if (trimmed === '' || trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
        return undefined
      }
      let decoded = trimmed
      try {
        decoded = decodeURIComponent(trimmed)
      } catch {
        decoded = trimmed
      }
      if (!/\.(?:png|jpe?g|webp|gif)$/i.test(decoded)) return undefined
      return buildRemoteImageUrl({
        alias: activeAlias,
        image: { source: 'path', path: decoded },
        cwd: activeCwd,
      })
    },
  }), [activeAlias, activeCwd])

  const sessionKey = active === null
    ? ''
    : `${active.alias}\0${active.projectPath}\0${active.sessionId ?? 'draft'}`
  const lastSeq = active?.latestSeq
  const streamLen = active?.streamingTurn?.text.length ?? 0
  const streamReasoningLen = active?.streamingTurn?.reasoning.length ?? 0
  const streamToolCount = active?.streamingTurn?.tools.length ?? 0
  const itemCount = active?.items.length ?? 0
  const isRunning = active?.streamingTurn !== null || Boolean(active?.running)

  useEffect(() => {
    nearBottomRef.current = true
  }, [sessionKey])

  useEffect(() => {
    const el = scrollRef.current
    if (el === null || !nearBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [sessionKey, lastSeq, streamLen, streamReasoningLen, streamToolCount, itemCount, isRunning])

  if (active === null) {
    return (
      <div className={css.remoteView} data-dsh-plugin="ssh" data-ssh-remote-session-view="">
        <div className={css.emptyHero}>
          <h3>{tt('projects.session.emptyTitle')}</h3>
          <button
            type="button"
            className={`${css.btn} ${css.backBtn}`}
            onClick={() => { controller.backToLocalConversation() }}
          >
            <span aria-hidden="true">‹</span>
            <span>{tt('panel.backToConversation')}</span>
          </button>
        </div>
      </div>
    )
  }

  const deviceSnap = snap.devices.find(d => d.alias === active.alias)
  const dshUnavailable = deviceSnap !== undefined && !deviceSnap.stale && !deviceSnap.dshAvailable
  const syncStatus = watchStatusLabel(active)
  const transportText = formatTransportSummary(active.transport)

  const handleScroll = (): void => {
    const el = scrollRef.current
    if (el === null) return
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96
  }

  const handleLoadEarlier = async (): Promise<void> => {
    const el = scrollRef.current
    const prevHeight = el?.scrollHeight ?? 0
    await controller.loadEarlierMessages()
    if (el !== null) {
      const diff = el.scrollHeight - prevHeight
      if (diff > 0) el.scrollTop += diff
    }
  }

  return (
    <div className={css.remoteView} data-dsh-plugin="ssh" data-ssh-remote-session-view="">
      <header className={css.remoteHeader}>
        <button
          type="button"
          className={`${css.btn} ${css.backBtn}`}
          aria-label={tt('panel.backToConversation')}
          data-dsh-center-view-back=""
          onClick={() => { controller.backToLocalConversation() }}
        >
          <span aria-hidden="true">‹</span>
          <span>{tt('panel.backToConversation')}</span>
        </button>

        <div className={css.remoteHeaderMeta}>
          <div className={css.remoteTitleRow}>
            <span className={css.deviceChip}>
              <span>{active.alias}</span>
            </span>
            <h2 className={css.remoteTitle}>
              {active.title || active.projectTitle}
            </h2>
          </div>
          <div className={css.remotePath} title={active.cwd}>
            {active.projectTitle} - {active.cwd}
          </div>
        </div>

        <div className={css.headerControls}>
          <span className={css.syncBadge} title={transportText}>
            <span className={syncStatus.dotClass} aria-hidden="true" />
            <span>{syncStatus.text}</span>
          </span>
          {active.sessionId !== null && (
            <button
              type="button"
              className={css.btn}
              disabled={active.loading}
              onClick={() => { void controller.refreshActiveSession() }}
            >
              {tt('common.refresh')}
            </button>
          )}
          <button
            type="button"
            className={css.btn}
            onClick={() => { controller.openTerminalForDevice(active.alias) }}
          >
            {tt('tab.terminal')}
          </button>
        </div>
      </header>

      <div ref={scrollRef} className={css.timeline} onScroll={handleScroll}>
        <div className={css.timelineInner}>
          {active.error !== null && (
            <div className={css.errorBanner} role="alert">
              <span>{active.error}</span>
              {active.sessionId !== null && (
                <button
                  type="button"
                  className={css.btn}
                  onClick={() => { void controller.refreshActiveSession() }}
                >
                  {tt('projects.action.retry')}
                </button>
              )}
            </div>
          )}

          {active.hasMoreBefore && (
            <div className={css.loadMoreWrap}>
              <button
                type="button"
                className={css.btn}
                disabled={active.loadingMore}
                onClick={() => { void handleLoadEarlier() }}
              >
                {active.loadingMore ? tt('common.loading') : tt('projects.session.loadEarlier')}
              </button>
            </div>
          )}

          {active.loading && active.items.length === 0 && (
            <div className={css.emptyHero}>{tt('common.loading')}</div>
          )}

          {!active.loading && active.items.length === 0 && active.streamingTurn === null && (
            <div className={css.emptyHero}>
              <strong>{active.alias} / {active.projectTitle}</strong>
              <span>{active.sessionId === null ? tt('projects.session.newHint') : tt('projects.session.noMessages')}</span>
            </div>
          )}

          {active.items.map(item => (
            <SessionItemCard
              key={`${sessionKey}:${item.seq}`}
              alias={active.alias}
              sessionId={active.sessionId}
              cwd={active.cwd || active.projectPath}
              item={item}
              markdownLabels={markdownLabels}
              pathImages={pathImages}
            />
          ))}

          {active.streamingTurn !== null && (
            <StreamingTurnCard turn={active.streamingTurn} markdownLabels={markdownLabels} />
          )}

          {(active.streamingTurn !== null || active.running) && (
            <LiveRunningStatus startTime={active.streamingTurn?.startedAt ?? active.turnStartedAt} />
          )}
        </div>
      </div>

      <RemoteComposer
        controller={controller}
        active={active}
        device={deviceSnap}
        dshUnavailable={dshUnavailable}
      />
    </div>
  )
}
