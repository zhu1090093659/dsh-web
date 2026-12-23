/**
 * Native-style right sidebar for remote sessions: a guide page plus remote-backed
 * files, git changes, session task list, context clues, and file preview/editor.
 */

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  IconBranchOutlineRegular,
  IconCheckCircleOutlineRegular,
  IconChecklistOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconContextInjectionOutlineRegular,
  IconEllipsisOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenOutlineRegular,
  IconLoadingOutlineRegular,
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
  IconSaveOutlineRegular,
  IconSendOutlineRegular,
  IconStopFillRegular,
  IconCloseOutlineRegular,
  IconInfoOutlineRegular,
  MarkdownText,
  UserMessageBubble,
  Tooltip,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { tt } from '../panel/helpers.ts'
import type { ActiveRemoteSession, RemoteDirectoryEntry, RemoteProjectsController, RemoteRightPanelTab } from './controller.ts'
import { localWorkingDirectoryOf } from '../../remote-projects/working-directory.ts'
import css from './remote-projects.module.css'

const GUIDE_ENTRIES: ReadonlyArray<{
  id: RemoteRightPanelTab
  icon: ReactNode
  titleKey: string
  descriptionKey: string
}> = [
  { id: 'files', icon: <IconFolderOpenOutlineRegular size={22} />, titleKey: 'projects.rightPanel.files', descriptionKey: 'projects.rightPanel.filesDesc' },
  { id: 'side', icon: <IconNewChatOutlineRegular size={22} />, titleKey: 'projects.rightPanel.side', descriptionKey: 'projects.rightPanel.sideDesc' },
  { id: 'git', icon: <IconBranchOutlineRegular size={22} />, titleKey: 'projects.rightPanel.git', descriptionKey: 'projects.rightPanel.gitDesc' },
  { id: 'context', icon: <IconContextInjectionOutlineRegular size={22} />, titleKey: 'projects.rightPanel.context', descriptionKey: 'projects.rightPanel.contextDesc' },
  { id: 'tasks', icon: <IconChecklistOutlineRegular size={22} />, titleKey: 'projects.rightPanel.tasks', descriptionKey: 'projects.rightPanel.tasksDesc' },
]

function joinRemotePath(base: string, name: string): string {
  if (base.endsWith('/')) return base + name
  return base + '/' + name
}

function fileBaseName(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return String(bytes) + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

function GuideBody({ controller, active }: { controller: RemoteProjectsController; active: ActiveRemoteSession }): ReactNode {
  const [moreOpen, setMoreOpen] = useState(false)
  return (
    <div className={css.guideBody} data-ssh-right-guide="">
      <div className={css.guideList}>
        {GUIDE_ENTRIES.map(entry => (
          <button
            key={entry.id}
            type="button"
            className={css.guideEntry}
            data-ssh-right-entry={entry.id}
            onClick={() => controller.openRightPanelTab(entry.id)}
          >
            <span className={css.guideEntryIcon}>{entry.icon}</span>
            <span className={css.guideEntryWords}>
              <span className={css.guideEntryTitle}>{tt(entry.titleKey as never)}</span>
              <span className={css.guideEntryDescription}>{tt(entry.descriptionKey as never)}</span>
            </span>
          </button>
        ))}
        <button
          type="button"
          className={css.guideEntry}
          aria-expanded={moreOpen}
          data-ssh-right-entry="more"
          onClick={() => setMoreOpen(value => !value)}
        >
          <span className={css.guideEntryIcon}><IconEllipsisOutlineRegular size={22} /></span>
          <span className={css.guideEntryWords}>
            <span className={css.guideEntryTitle}>{tt('projects.rightPanel.more')}</span>
            <span className={css.guideEntryDescription}>{tt('projects.rightPanel.moreDesc')}</span>
          </span>
        </button>
        {moreOpen && (
          <div className={css.guideMoreList}>
            <button type="button" className={css.guideMoreRow} onClick={() => controller.openTerminalForDevice(active.alias)}>
              {tt('projects.rightPanel.moreTerminal')}
            </button>
            <button type="button" className={css.guideMoreRow} onClick={() => { void controller.refreshActiveSession() }}>
              {tt('projects.rightPanel.moreRefresh')}
            </button>
            <button type="button" className={css.guideMoreRow} onClick={() => controller.openSshHostsManager('projects')}>
              {tt('projects.rightPanel.moreHosts')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function DirectoryBranch({ controller, path, name, depth, kind }: {
  controller: RemoteProjectsController
  path: string
  name: string
  depth: number
  kind: 'dir' | 'file' | 'other'
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [children, setChildren] = useState<RemoteDirectoryEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const entries = await controller.listRemoteDirectory(path)
      const sorted = [...entries].sort((a, b) => {
        if (a.type !== b.type) {
          if (a.type === 'dir') return -1
          if (b.type === 'dir') return 1
        }
        return a.name.localeCompare(b.name)
      })
      setChildren(sorted)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [controller, path])
  useEffect(() => {
    if (open && children === null && !loading) void load()
  }, [open, children, loading, load])
  if (kind !== 'dir') {
    if (kind !== 'file') return null
    return (
      <button
        type="button"
        className={css.fileTreeFile}
        style={{ paddingInlineStart: 10 + depth * 14 }}
        title={path}
        onClick={() => { void controller.openRemoteFile(path) }}
      >
        <span className={css.fileTreeGlyph}>{'·'}</span>
        <span className={css.fileTreeName}>{name}</span>
      </button>
    )
  }
  return (
    <div className={css.fileTreeDir}>
      <button
        type="button"
        className={css.fileTreeDirRow}
        style={{ paddingInlineStart: 10 + depth * 14 }}
        aria-expanded={open}
        title={path}
        onClick={() => setOpen(value => !value)}
      >
        <span className={css.fileTreeGlyph}>{open ? <IconFolderOpenOutlineRegular size={14} /> : <IconFolderCloseRegular size={14} />}</span>
        <span className={css.fileTreeName}>{name}</span>
      </button>
      {open && (
        <div className={css.fileTreeChildren}>
          {loading && <div className={css.rightMuted} style={{ paddingInlineStart: 24 + depth * 14 }}>{tt('projects.rightPanel.loading')}</div>}
          {error !== null && <div className={css.rightError} style={{ paddingInlineStart: 24 + depth * 14 }}>{error}</div>}
          {children?.map(entry => (
            <DirectoryBranch
              key={entry.name}
              controller={controller}
              path={joinRemotePath(path, entry.name)}
              name={entry.name}
              depth={depth + 1}
              kind={entry.type}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function FilesBody({ controller, active }: { controller: RemoteProjectsController; active: ActiveRemoteSession }): ReactNode {
  const root = localWorkingDirectoryOf(active)
  const [entries, setEntries] = useState<RemoteDirectoryEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const listed = await controller.listRemoteDirectory(root)
      setEntries([...listed].sort((a, b) => {
        if (a.type !== b.type) {
          if (a.type === 'dir') return -1
          if (b.type === 'dir') return 1
        }
        return a.name.localeCompare(b.name)
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [controller, root])
  useEffect(() => { void load() }, [load, active.sessionId])
  return (
    <div className={css.rightBodyScroll} data-ssh-right-files="">
      <div className={css.rightToolbar}>
        <span className={css.rightToolbarPath} title={root}>{root}</span>
        <button type="button" className={css.rightIconBtn} title={tt('projects.rightPanel.refresh')} onClick={() => void load()}>
          <IconRefreshOutlineRegular size={14} />
        </button>
      </div>
      {loading && <div className={css.rightMuted}>{tt('projects.rightPanel.loading')}</div>}
      {error !== null && <div className={css.rightError}>{error}</div>}
      {entries?.map(entry => (
        <DirectoryBranch
          key={entry.name}
          controller={controller}
          path={joinRemotePath(root, entry.name)}
          name={entry.name}
          depth={0}
          kind={entry.type}
        />
      ))}
    </div>
  )
}

function DiffBlock({ diff }: { diff: string }): ReactNode {
  const lines = diff.split('\n')
  return (
    <pre className={css.diffBlock} data-ssh-git-diff="">
      {lines.map((line, index) => {
        const kind = line.startsWith('+++') || line.startsWith('---')
          ? 'meta'
          : line.startsWith('@@')
            ? 'hunk'
            : line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'del'
                : 'ctx'
        return <span key={index} className={css['diff_' + kind]}>{line}{'\n'}</span>
      })}
    </pre>
  )
}

function GitBody({ controller, active }: { controller: RemoteProjectsController; active: ActiveRemoteSession }): ReactNode {
  const panel = active.rightPanel
  useEffect(() => {
    if (panel.git === null && !panel.loading) void controller.refreshRightPanelGit()
  }, [controller, panel.git, panel.loading, active.sessionId])
  const git = panel.git
  return (
    <div className={css.rightBodyScroll} data-ssh-right-git="">
      <div className={css.rightToolbar}>
        <span className={css.rightToolbarPath}>{git?.branch ?? tt('projects.rightPanel.gitBranchUnknown')}</span>
        <button type="button" className={css.rightIconBtn} title={tt('projects.rightPanel.refresh')} onClick={() => void controller.refreshRightPanelGit()}>
          <IconRefreshOutlineRegular size={14} />
        </button>
      </div>
      {panel.loading && <div className={css.rightMuted}>{tt('projects.rightPanel.loading')}</div>}
      {panel.error !== null && <div className={css.rightError}>{panel.error}</div>}
      {git !== null && !git.repo && <div className={css.rightMuted}>{tt('projects.rightPanel.notGitRepo')}</div>}
      {git !== null && git.repo && git.files.length === 0 && (
        <div className={css.rightMuted}>{tt('projects.rightPanel.gitClean')}</div>
      )}
      <div className={css.gitFileList}>
        {git?.files.map(file => (
          <button
            key={file.path}
            type="button"
            className={css.gitFileRow}
            data-ssh-git-file=""
            data-active={panel.diffPath === file.path ? '' : undefined}
            onClick={() => void controller.refreshRightPanelGit(file.path)}
          >
            <span className={css.gitStatus} data-status={file.status}>{file.status}</span>
            <span className={css.gitFilePath} title={file.path}>{file.path}</span>
          </button>
        ))}
      </div>
      {git?.diff !== undefined && (
        <div className={css.gitDiffWrap}>
          <div className={css.rightSubheader}>{git.diffPath}</div>
          <DiffBlock diff={git.diff} />
          {git.diffTruncated && <div className={css.rightMuted}>{tt('projects.rightPanel.diffTruncated')}</div>}
        </div>
      )}
    </div>
  )
}

function TasksBody({ active }: { active: ActiveRemoteSession }): ReactNode {
  const todos = active.todos ?? []
  if (todos.length === 0) {
    return <div className={css.rightBodyScroll}><div className={css.rightMuted}>{tt('projects.rightPanel.noTasks')}</div></div>
  }
  return (
    <div className={css.rightBodyScroll} data-ssh-right-tasks="">
      <ul className={css.todoList}>
        {todos.map((todo, index) => (
          <li key={index} className={css.todoRow} data-status={todo.status}>
            <span className={css.todoGlyph} aria-hidden>
              {todo.status === 'completed' ? <IconCheckCircleOutlineRegular size={14} /> : <span className={css.todoDot} />}
            </span>
            <span className={css.todoText}>{todo.content}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function ContextBody({ controller, active }: { controller: RemoteProjectsController; active: ActiveRemoteSession }): ReactNode {
  const contexts = active.items.filter(item => item.kind === 'context')
  const referenced = useMemo(() => {
    const seen = new Set<string>()
    const files: string[] = []
    const add = (value: string | undefined) => {
      if (value === undefined || value === '') return
      if (!value.includes('/') && !/\.[A-Za-z0-9]{1,8}$/.test(value)) return
      if (seen.has(value)) return
      seen.add(value)
      files.push(value)
    }
    for (const item of active.items) {
      for (const call of item.toolCalls ?? []) {
        if (toolPathFromArgs(call.arguments) !== undefined) add(toolPathFromArgs(call.arguments))
      }
    }
    return files.slice(0, 60)
  }, [active.items])
  return (
    <div className={css.rightBodyScroll} data-ssh-right-context="">
      {contexts.length === 0 && referenced.length === 0 && <div className={css.rightMuted}>{tt('projects.rightPanel.noContext')}</div>}
      {contexts.map(item => (
        <details key={item.seq} className={css.clueRow}>
          <summary className={css.clueSummary}>
            <IconContextInjectionOutlineRegular size={14} />
            <span className={css.clueTitle}>{tt('projects.session.contextInjection')}</span>
            <span className={css.cluePreview}>{contextSummary(item)}</span>
          </summary>
          <pre className={css.codeBlock}>{item.text}</pre>
        </details>
      ))}
      {referenced.length > 0 && (
        <div className={css.clueFiles}>
          <div className={css.rightSubheader}>{tt('projects.rightPanel.referencedFiles')}</div>
          {referenced.map(path => (
            <button key={path} type="button" className={css.clueFileRow} title={path} onClick={() => { void controller.openRemoteFile(path) }}>
              <IconFolderOpenOutlineRegular size={13} />
              <span className={css.fileTreeName}>{path}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function contextSummary(item: { context?: { kind?: string; labels?: string[]; changes?: Array<{ path: string }>; name?: string; summary?: string }; sourceKind?: string }): string {
  const ctx = item.context
  if (ctx?.summary !== undefined) return ctx.summary
  if (ctx?.kind === 'runtime-context') return tt('projects.session.contextRuntime')
  if (ctx?.kind === 'skill-catalog') return tt('projects.session.contextSkillCatalog')
  const labels = ctx?.labels !== undefined && ctx.labels.length > 0
    ? ctx.labels
    : (ctx?.changes?.map(change => change.path) ?? [])
  if (labels.length > 0) return labels.slice(0, 2).join(', ')
  return ctx?.name ?? ctx?.kind ?? item.sourceKind ?? ''
}

function toolPathFromArgs(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    for (const key of ['file_path', 'path', 'target']) {
      const value = parsed[key]
      if (typeof value === 'string' && value !== '') return value
    }
  } catch {
    // Non-JSON arguments carry no structured path.
  }
  return undefined
}

function FileBody({ controller, active }: { controller: RemoteProjectsController; active: ActiveRemoteSession }): ReactNode {
  const panel = active.rightPanel
  return (
    <div className={css.rightBodyScroll} data-ssh-right-file="">
      <div className={css.rightToolbar}>
        <span className={css.rightToolbarPath} title={panel.filePath ?? ''}>{panel.filePath ?? ''}</span>
        <button
          type="button"
          className={css.rightIconBtn}
          title={tt('projects.rightPanel.save')}
          disabled={!panel.fileDirty || panel.loading || panel.fileContent === null}
          onClick={() => { void controller.saveRightPanelFile() }}
        >
          <IconSaveOutlineRegular size={14} />
        </button>
        <button
          type="button"
          className={css.rightIconBtn}
          title={tt('projects.rightPanel.refresh')}
          onClick={() => { if (panel.filePath !== null) void controller.openRemoteFile(panel.filePath) }}
        >
          <IconRefreshOutlineRegular size={14} />
        </button>
      </div>
      {panel.loading && (
        <div className={css.rightMuted}><IconLoadingOutlineRegular size={14} /> {tt('projects.rightPanel.loading')}</div>
      )}
      {panel.error !== null && <div className={css.rightError}>{panel.error}</div>}
      {panel.fileBinary && <div className={css.rightMuted}>{tt('projects.rightPanel.binaryFile')}</div>}
      {panel.fileTruncated && <div className={css.rightNotice}>{tt('projects.rightPanel.fileTruncated', { size: formatSize(panel.fileSize) })}</div>}
      {!panel.fileBinary && panel.fileContent !== null && (
        <textarea
          className={css.fileEditor}
          spellCheck={false}
          value={panel.fileContent}
          onChange={event => controller.setRightPanelFileDraft(event.target.value)}
          aria-label={panel.filePath ?? ''}
        />
      )}
    </div>
  )
}

function SideChatBody({ controller }: { controller: RemoteProjectsController }): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const active = snap.activeSession
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const labels = useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel: tt('projects.session.copy'),
      copiedLabel: tt('projects.session.copied'),
      toolbarLabels: {
        codeLabel: tt('projects.session.codeTitle'),
        wrapLabel: tt('projects.session.codeWrap'),
        unwrapLabel: tt('projects.session.codeUnwrap'),
      },
    },
    footnotes: tt('projects.session.footnotes'),
  }), [])
  const itemCount = active?.items.length ?? 0
  const streamLen = active?.streamingTurn?.text.length ?? 0
  useEffect(() => {
    const el = scrollRef.current
    if (el !== null) el.scrollTop = el.scrollHeight
  }, [itemCount, streamLen])
  if (active === null) {
    return <div className={css.rightBodyScroll}><div className={css.rightMuted}>{tt('projects.rightPanel.sideLoading')}</div></div>
  }
  const isRunning = active.streamingTurn !== null || active.running
  const items = active.items
  return (
    <div className={css.sideChat} data-ssh-side-chat="">
      <div className={css.sideTranscript} ref={scrollRef}>
        {items.length === 0 && active.streamingTurn === null && active.loading && (
          <div className={css.rightMuted}>{tt('projects.rightPanel.loading')}</div>
        )}
        {items.length === 0 && active.streamingTurn === null && !active.loading && (
          <div className={css.rightMuted}>{tt('projects.rightPanel.sideEmpty')}</div>
        )}
        {items.map(item => {
          if (item.kind === 'user') {
            return (
              <div key={item.seq} className={css.sideUserRow}>
                <UserMessageBubble className={css.userBubble}>{item.text}</UserMessageBubble>
              </div>
            )
          }
          if (item.kind !== 'assistant') return null
          const tools = item.toolCalls ?? []
          return (
            <div key={item.seq} className={css.sideAssistant}>
              {item.reasoning !== undefined && item.reasoning !== '' && (
                <details className={css.sideReasoning}>
                  <summary>{tt('projects.session.think')}</summary>
                  <MarkdownText text={item.reasoning} labels={labels} variant="compact" />
                </details>
              )}
              {tools.length > 0 && (
                <details className={css.sideReasoning}>
                  <summary>{tt('projects.session.toolsCalled', { count: tools.length })}</summary>
                  {tools.map((tool, index) => (
                    <div key={tool.callId + ':' + index} className={css.sideToolRow}>{tool.name}</div>
                  ))}
                </details>
              )}
              {item.text !== '' && (
                <div className={css.assistantMarkdown}>
                  <MarkdownText text={item.text} labels={labels} />
                </div>
              )}
            </div>
          )
        })}
        {active.streamingTurn !== null && (
          <div className={css.sideAssistant}>
            {active.streamingTurn.text !== '' && (
              <div className={css.assistantMarkdown}>
                <MarkdownText text={active.streamingTurn.text} streaming labels={labels} />
              </div>
            )}
            {active.streamingTurn.text === '' && (
              <div className={css.rightMuted}>{tt('projects.session.deepDiving')}</div>
            )}
          </div>
        )}
        {active.error !== null && <div className={css.rightError}>{active.error}</div>}
      </div>
      <div className={css.sideComposer}>
        <textarea
          className={css.sideInput}
          rows={2}
          value={active.draftPrompt}
          placeholder={tt('projects.rightPanel.sideInput')}
          onChange={event => controller.setDraftPrompt(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              if (!isRunning && active.draftPrompt.trim() !== '') controller.sendPrompt()
            }
          }}
        />
        {isRunning ? (
          <button
            type="button"
            className={css.sideSend}
            aria-label={tt('projects.rightPanel.sideStop')}
            onClick={() => controller.cancelActiveTurn()}
          >
            <IconStopFillRegular size={14} />
          </button>
        ) : (
          <button
            type="button"
            className={css.sideSend}
            aria-label={tt('projects.rightPanel.sideSend')}
            disabled={active.draftPrompt.trim() === ''}
            onClick={() => controller.sendPrompt()}
          >
            <IconSendOutlineRegular size={14} />
          </button>
        )}
      </div>
    </div>
  )
}

function SideChat({ parent }: { parent: RemoteProjectsController }): ReactNode {
  const [child, setChild] = useState<RemoteProjectsController | null>(() => parent.getSideController())
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(child === null)
  useEffect(() => {
    if (child !== null) return
    let cancelled = false
    setLoading(true)
    parent.ensureSideController().then(controller => {
      if (cancelled) return
      setChild(controller)
      setLoading(false)
    }).catch(err => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [parent, child])
  if (error !== null) {
    return <div className={css.rightBodyScroll}><div className={css.rightError}>{error}</div></div>
  }
  if (loading || child === null) {
    return <div className={css.rightBodyScroll}><div className={css.rightMuted}>{tt('projects.rightPanel.sideLoading')}</div></div>
  }
  return <SideChatBody controller={child} />
}

function titleForTab(active: ActiveRemoteSession): string {
  const tab = active.rightPanel.tab
  if (tab === 'guide') return tt('projects.rightPanel.start')
  if (tab === 'files') return tt('projects.rightPanel.files')
  if (tab === 'side') return tt('projects.rightPanel.side')
  if (tab === 'git') return tt('projects.rightPanel.git')
  if (tab === 'tasks') return tt('projects.rightPanel.tasks')
  if (tab === 'context') return tt('projects.rightPanel.context')
  return active.rightPanel.filePath !== null ? fileBaseName(active.rightPanel.filePath) : tt('projects.rightPanel.files')
}

export function RemoteRightSidebar({ controller, active }: { controller: RemoteProjectsController; active: ActiveRemoteSession }): ReactNode {
  const panel = active.rightPanel
  const tab = panel.tab
  return (
    <aside className={css.rightPanel} data-ssh-right-panel="" data-tab={tab}>
      <div className={css.rightHeader}>
        <div className={css.rightHeaderTitle}>
          {tab === 'guide' && <span className={css.rightCompass}><IconInfoOutlineRegular size={15} /></span>}
          <span>{titleForTab(active)}</span>
        </div>
        <div className={css.rightHeaderActions}>
          {tab !== 'guide' && (
            <Tooltip label={tt('projects.rightPanel.back')}>
              <button type="button" className={css.rightIconBtn} aria-label={tt('projects.rightPanel.back')} onClick={() => controller.backToRightPanelGuide()}>
                <IconChevronLeftOutlineRegular size={15} />
              </button>
            </Tooltip>
          )}
          <Tooltip label={tt('projects.rightPanel.close')}>
            <button type="button" className={css.rightIconBtn} aria-label={tt('projects.rightPanel.close')} onClick={() => controller.toggleRightPanel()}>
              <IconCloseOutlineRegular size={15} />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className={css.rightContent}>
        {tab === 'guide' && <GuideBody controller={controller} active={active} />}
        {tab === 'files' && <FilesBody controller={controller} active={active} />}
        {tab === 'side' && <SideChat parent={controller} />}
        {tab === 'git' && <GitBody controller={controller} active={active} />}
        {tab === 'tasks' && <TasksBody active={active} />}
        {tab === 'context' && <ContextBody controller={controller} active={active} />}
        {tab === 'file' && <FileBody controller={controller} active={active} />}
      </div>
    </aside>
  )
}
