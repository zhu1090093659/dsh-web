/**
 * Central main-column view for browsing, paginating, live-watching, and continuing
 * conversations that live on remote SSH devices.
 */

import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { RemoteSessionItem, RemoteSessionTransportMeta } from '../../protocol.ts'
import { tt } from '../panel/helpers.ts'
import type { ActiveRemoteSession, RemoteProjectsController, StreamingTurnState } from './controller.ts'
import css from './remote-projects.module.css'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTransportSummary(meta: RemoteSessionTransportMeta | undefined): string | undefined {
  if (meta === undefined) return undefined
  const parts: string[] = [meta.mode]
  if (meta.compressed) parts.push('gzip')
  if (meta.wireBytes > 0) parts.push(formatBytes(meta.wireBytes))
  parts.push(`${meta.durationMs}ms`)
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

interface CodeBlockProps {
  lang: string
  code: string
}

function CodeBlock({ lang, code }: CodeBlockProps): ReactNode {
  const [copied, setCopied] = useState(false)
  const copy = (): void => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      setTimeout(() => { setCopied(false) }, 1500)
    }).catch(() => undefined)
  }
  return (
    <div className={css.disclosure}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5 }}>
        <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{lang || 'code'}</span>
        <button type="button" className={css.linkBtn} onClick={copy}>
          {copied ? tt('projects.session.copied') : tt('projects.session.copy')}
        </button>
      </div>
      <pre className={css.codeBlock}>{code}</pre>
    </div>
  )
}

/** Lightweight XSS-safe Markdown block renderer for fenced code and prose without extra SDK runtime deps. */
function RichMessageText({ text }: { text: string }): ReactNode {
  const blocks: Array<{ kind: 'code'; lang: string; content: string } | { kind: 'text'; content: string }> = []
  const fenceRe = /```([A-Za-z0-9_+-]*)\n([\s\S]*?)```/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const before = text.slice(lastIndex, match.index).trim()
      if (before !== '') blocks.push({ kind: 'text', content: before })
    }
    blocks.push({ kind: 'code', lang: match[1] ?? '', content: (match[2] ?? '').replace(/\n$/, '') })
    lastIndex = match.index + match[0].length
  }
  const tail = text.slice(lastIndex).trim()
  if (tail !== '') blocks.push({ kind: 'text', content: tail })

  if (blocks.length === 0) return null
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {blocks.map((block, index) => (
        block.kind === 'code'
          ? <CodeBlock key={index} lang={block.lang} code={block.content} />
          : <div key={index} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{block.content}</div>
      ))}
    </div>
  )
}

function SessionItemCard({ item }: { item: RemoteSessionItem }): ReactNode {
  if (item.kind === 'user') {
    return (
      <div className={css.msgUser} data-ssh-session-item-kind="user">
        {item.text}
        {item.truncated && item.totalBytes !== undefined && (
          <div className={css.msgMeta}>
            {tt('projects.session.truncated', { size: formatBytes(item.totalBytes) })}
          </div>
        )}
      </div>
    )
  }

  if (item.kind === 'compaction') {
    return (
      <details className={css.msgCompaction} data-ssh-session-item-kind="compaction">
        <summary>{tt('projects.session.compaction')}</summary>
        <div style={{ marginTop: 6 }}><RichMessageText text={item.text} /></div>
      </details>
    )
  }

  return (
    <div className={css.msgAssistant} data-ssh-session-item-kind="assistant">
      {item.reasoning !== undefined && item.reasoning !== '' && (
        <details className={css.disclosure}>
          <summary>{tt('projects.session.reasoning')}</summary>
          <pre className={css.codeBlock}>{item.reasoning}</pre>
        </details>
      )}

      {item.text !== '' && <RichMessageText text={item.text} />}

      {item.toolCalls !== undefined && item.toolCalls.length > 0 && (
        <div className={css.toolList}>
          {item.toolCalls.map((tool, index) => (
            <details key={`${tool.callId}-${index}`} className={css.disclosure}>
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

function StreamingTurnCard({ turn }: { turn: StreamingTurnState }): ReactNode {
  return (
    <>
      <div className={css.msgUser} data-ssh-session-item-kind="user-pending">
        {turn.prompt}
      </div>
      <div className={css.msgAssistant} data-ssh-session-item-kind="assistant-streaming">
        {turn.reasoning !== '' && (
          <details className={css.disclosure} open>
            <summary>{tt('projects.session.reasoning')}</summary>
            <pre className={css.codeBlock}>{turn.reasoning}</pre>
          </details>
        )}
        {turn.text !== '' ? (
          <RichMessageText text={turn.text} />
        ) : (
          <div className={css.msgMeta}>
            <span className={`${css.dot} ${css.dotSyncing}`} aria-hidden="true" />
            <span>{tt('projects.session.streaming')}</span>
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

  const lastSeq = active?.latestSeq
  const streamLen = active?.streamingTurn?.text.length ?? 0
  const itemCount = active?.items.length ?? 0

  useEffect(() => {
    const el = scrollRef.current
    if (el === null || !nearBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [lastSeq, streamLen, itemCount])

  if (active === null) {
    return (
      <div className={css.remoteView} data-dsh-plugin="ssh" data-ssh-remote-session-view="">
        <div className={css.emptyHero}>
          <h3>{tt('projects.session.emptyTitle')}</h3>
          <button
            type="button"
            className={css.btn}
            onClick={() => { controller.backToLocalConversation() }}
          >
            {tt('panel.backToConversation')}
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

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (!dshUnavailable) controller.sendPrompt()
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
            <SessionItemCard key={item.seq} item={item} />
          ))}

          {active.streamingTurn !== null && (
            <StreamingTurnCard turn={active.streamingTurn} />
          )}
        </div>
      </div>

      <div className={css.composerWrap}>
        <div className={css.composerCard}>
          {dshUnavailable && (
            <div className={css.msgMeta}>{tt('projects.session.noRemoteDsh')}</div>
          )}
          <textarea
            className={css.composerInput}
            value={active.draftPrompt}
            placeholder={tt('projects.session.promptPlaceholder', { alias: active.alias, project: active.projectTitle })}
            disabled={active.streamingTurn !== null || dshUnavailable}
            onChange={(e) => { controller.setDraftPrompt(e.target.value) }}
            onKeyDown={handleKeyDown}
          />
          <div className={css.composerFooter}>
            <select
              className={css.select}
              aria-label={tt('projects.session.permissionMode')}
              value={active.permissionMode}
              disabled={active.streamingTurn !== null || dshUnavailable}
              onChange={(e) => {
                controller.setPermissionMode(e.target.value as 'workspace-write' | 'danger-full-access' | 'read-only')
              }}
            >
              <option value="workspace-write">{tt('projects.permission.workspaceWrite')}</option>
              <option value="danger-full-access">{tt('projects.permission.fullAccess')}</option>
              <option value="read-only">{tt('projects.permission.readOnly')}</option>
            </select>

            <div className={css.composerActions}>
              {active.streamingTurn !== null ? (
                <button
                  type="button"
                  className={`${css.btn} ${css.btnDanger}`}
                  onClick={() => { controller.cancelActiveTurn() }}
                >
                  {tt('projects.session.stop')}
                </button>
              ) : (
                <button
                  type="button"
                  className={`${css.btn} ${css.btnPrimary}`}
                  disabled={dshUnavailable || active.draftPrompt.trim() === ''}
                  onClick={() => { controller.sendPrompt() }}
                >
                  {tt('projects.session.send')}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
