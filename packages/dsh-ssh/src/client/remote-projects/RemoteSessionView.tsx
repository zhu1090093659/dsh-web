/**
 * Central view for a remote SSH project's DSH session. Mirrors the native
 * conversation chrome: header utilities and session panel, collapsible turn
 * process groups, message actions, composer dock, and a right sidebar with
 * remote-backed files, git, tasks, and context clues.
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
  IconAgentsOutlineRegular,
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconChecklistOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconClockOutlineRegular,
  IconCodeOutlineRegular,
  IconContextInjectionOutlineRegular,
  IconCopyOutlineRegular,
  IconCordisPluginOutlineRegular,
  IconDatabaseOutlineRegular,
  IconEditOutlineRegular,
  IconFlatListOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconGlobeOutlineRegular,
  IconGoalOutlineRegular,
  IconHubOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPaperPlaneOutlineRegular,
  IconQuestionOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconTerminalOutlineRegular,
  IconThinkOutlineRegular,
  IconWarningOutlineRegular,
  Tooltip,
  FishLogo,
  MarkdownText,
  TextShimmer,
  UserMessageBubble,
  useClipboardCopy,
  type MarkdownFileMentions,
  type MarkdownLabels,
  type MarkdownPathImages,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  RemoteSessionCommandInfo,
  RemoteSessionItem,
  RemoteSessionRetryInfo,
  RemoteSessionTokenUsage,
  RemoteSessionToolCall,
  RemoteSessionTransportMeta,
  RemoteSessionTurn,
} from '../../protocol.ts'
import { buildRemoteImageUrl } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import type { ActiveRemoteSession, RemoteProjectsController, StreamingTurnState } from './controller.ts'
import { resolveSessionWorkingPaths } from '../../remote-projects/working-directory.ts'
import { RemoteComposer } from './RemoteComposer.tsx'
import { RemoteImageGallery } from './RemoteImageGallery.tsx'
import { RemoteRightSidebar } from './RemoteRightSidebar.tsx'
import css from './remote-projects.module.css'

type LocaleKey = Parameters<typeof tt>[0]

type ToolCategory =
  | 'read' | 'readImage' | 'write' | 'search' | 'edit' | 'commands' | 'code'
  | 'webSearch' | 'webFetch' | 'subagents' | 'plan' | 'questions' | 'tools'

const CATEGORY_LABEL: Record<ToolCategory, LocaleKey> = {
  read: 'projects.session.cat.read', readImage: 'projects.session.cat.readImage', write: 'projects.session.cat.write',
  search: 'projects.session.cat.search', edit: 'projects.session.cat.edit', commands: 'projects.session.cat.commands',
  code: 'projects.session.cat.code', webSearch: 'projects.session.cat.webSearch', webFetch: 'projects.session.cat.webFetch',
  subagents: 'projects.session.cat.subagents', plan: 'projects.session.cat.plan', questions: 'projects.session.cat.questions',
  tools: 'projects.session.cat.tools',
}

const CATEGORY_ROW: Record<ToolCategory, LocaleKey> = {
  read: 'projects.session.tool.read', readImage: 'projects.session.tool.readImage', write: 'projects.session.tool.write',
  search: 'projects.session.tool.search', edit: 'projects.session.tool.edit', commands: 'projects.session.tool.commands',
  code: 'projects.session.tool.code', webSearch: 'projects.session.tool.webSearch', webFetch: 'projects.session.tool.webFetch',
  subagents: 'projects.session.tool.subagents', plan: 'projects.session.tool.plan', questions: 'projects.session.tool.questions',
  tools: 'projects.session.tool.tools',
}

const DETAIL_KEYS = [
  'title', 'description', 'objective', 'task', 'task_name', 'name', 'question', 'questions',
  'prompt', 'message', 'command', 'cmd', 'queries', 'query', 'pattern', 'url', 'uri',
  'file_path', 'path', 'target', 'action', 'status',
] as const

const PREVIEW_MAX = 120

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatCompactTokens(value: number): string {
  if (value < 1_000) return String(Math.round(value))
  const scale = (n: number): string => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))
  if (value < 1_000_000) return `${scale(value / 1_000)}K`
  return `${scale(value / 1_000_000)}M`
}

function formatTransportSummary(meta?: RemoteSessionTransportMeta): string | undefined {
  if (meta === undefined) return undefined
  const parts: string[] = [meta.mode]
  if (meta.compressed) parts.push('gzip')
  if (meta.wireBytes > 0) parts.push(formatBytes(meta.wireBytes))
  if (meta.durationMs > 0) parts.push(`${meta.durationMs}ms`)
  return parts.join(' / ')
}

function pad2(n: number): string { return String(n).padStart(2, '0') }

function formatMessageClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const n = new Date()
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return clock
  const params = { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }
  const date = d.getFullYear() === n.getFullYear() ? tt('projects.session.clockMd', params) : tt('projects.session.clockYmd', params)
  return `${date} ${clock}`
}

function formatElapsedDuration(ms: number): string {
  const totalSec = Math.max(1, Math.floor(ms / 1000))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min > 0) return tt('projects.session.durationMinSec', { min, sec })
  return tt('projects.session.durationSec', { sec })
}

function toolCategory(name: string): ToolCategory {
  if (name === 'read') return 'read'
  if (name === 'read_image') return 'readImage'
  if (name === 'grep' || name === 'glob' || name.endsWith('_inspect')) return 'search'
  if (name === 'write') return 'write'
  if (name === 'edit' || name === 'apply_patch') return 'edit'
  if (['bash', 'pwsh', 'exec_command', 'write_stdin'].includes(name) || name.startsWith('terminal_')) return 'commands'
  if (name === 'run_code' || name === 'cua_run_code') return 'code'
  if (name === 'web_search') return 'webSearch'
  if (name === 'web_fetch') return 'webFetch'
  if (name === 'subagent' || name.startsWith('subagent_')) return 'subagents'
  if (['todo_write', 'create_goal', 'update_goal', 'get_goal'].includes(name)) return 'plan'
  if (name === 'ask_user_question' || name === 'request_user_input') return 'questions'
  return 'tools'
}

function categoryIcon(category: ToolCategory | 'thinking'): ReactNode {
  switch (category) {
    case 'thinking': return <IconThinkOutlineRegular size={14} />
    case 'read': case 'readImage': return <IconFolderOpenOutlineRegular size={14} />
    case 'write': case 'edit': return <IconEditOutlineRegular size={14} />
    case 'search': return <IconSearchOutlineRegular size={14} />
    case 'commands': return <IconTerminalOutlineRegular size={14} />
    case 'code': return <IconCodeOutlineRegular size={14} />
    case 'webSearch': case 'webFetch': return <IconGlobeOutlineRegular size={14} />
    case 'subagents': return <IconAgentsOutlineRegular size={14} />
    case 'plan': return <IconChecklistOutlineRegular size={14} />
    case 'questions': return <IconQuestionOutlineRegular size={14} />
    default: return <IconContextInjectionOutlineRegular size={14} />
  }
}

function normalizePreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= PREVIEW_MAX) return flat
  return `${flat.slice(0, PREVIEW_MAX - 1).trimEnd()}…`
}

function parseToolArguments(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch { /* partial or non-JSON tool input */ }
  return undefined
}

function readPartialJsonString(raw: string, key: string): string | undefined {
  const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(raw)
  if (match === null) return undefined
  let value = ''
  let index = match.index + match[0].length
  while (index < raw.length) {
    const char = raw[index]!
    if (char === '"') return value
    if (char !== '\\') { value += char; index += 1; continue }
    const next = raw[index + 1]
    if (next === undefined) return value
    if (next === 'n') value += '\n'
    else if (next === 'r') value += '\r'
    else if (next === 't') value += '\t'
    else if (next === 'u') {
      const code = Number.parseInt(raw.slice(index + 2, index + 6), 16)
      if (Number.isFinite(code) && raw.length >= index + 6) value += String.fromCharCode(code)
      index += 4
    } else value += next
    index += 2
  }
  return value
}

function applyPatchInput(raw: string): string | undefined {
  const parsed = parseToolArguments(raw)
  if (parsed !== undefined && typeof parsed.input === 'string') return parsed.input
  return readPartialJsonString(raw, 'input')
}

function applyPatchPaths(patch: string): string[] {
  const paths: string[] = []
  for (const line of patch.split(/\r?\n/)) {
    const file = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line)
    if (file !== null) { paths.push(file[1]!.trim()); continue }
    const move = /^\*\*\* Move to: (.+)$/.exec(line)
    if (move !== null && paths.length > 0) paths[paths.length - 1] = `${paths[paths.length - 1]} → ${move[1]!.trim()}`
  }
  return paths
}

function detailFromArguments(raw: string | undefined, toolName?: string): string {
  if (raw === undefined) return ''
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (toolName === 'apply_patch') {
    const patch = applyPatchInput(trimmed)
    if (patch !== undefined) {
      const paths = applyPatchPaths(patch)
      if (paths.length > 0) return normalizePreview(paths.join(', '))
    }
  }
  const parsed = parseToolArguments(trimmed)
  if (parsed !== undefined) {
    for (const key of DETAIL_KEYS) {
      if (!(key in parsed)) continue
      const value = parsed[key]
      if (typeof value === 'string' && value.trim() !== '') return normalizePreview(value)
      if (Array.isArray(value)) {
        if (key === 'questions') {
          for (const item of value) {
            if (item !== null && typeof item === 'object') {
              const q = (item as { question?: unknown }).question
              if (typeof q === 'string' && q.trim() !== '') return normalizePreview(q)
            }
          }
        } else if (value.every(item => typeof item === 'string')) {
          const joined = (value as string[]).join(', ')
          if (joined !== '') return normalizePreview(joined)
        }
      }
    }
    for (const value of Object.values(parsed)) {
      if (typeof value === 'string' && value.trim() !== '') return normalizePreview(value)
    }
    return ''
  }
  if (trimmed.startsWith('{')) return ''
  const firstLine = trimmed.split(/\r?\n/)[0] ?? ''
  return firstLine === '' ? '' : normalizePreview(firstLine)
}

function toolDetail(tool: Pick<RemoteSessionToolCall, 'name' | 'arguments'>): string {
  const fromArgs = detailFromArguments(tool.arguments, tool.name)
  return fromArgs !== '' ? fromArgs : normalizePreview(tool.name)
}

function formatToolInput(tool: Pick<RemoteSessionToolCall, 'name' | 'arguments'>): string {
  const raw = tool.arguments
  if (raw === undefined || raw === '') return ''
  if (tool.name === 'apply_patch') {
    const patch = applyPatchInput(raw)
    if (patch !== undefined) return patch
  }
  const parsed = parseToolArguments(raw)
  if (parsed === undefined) return raw
  if (['bash', 'pwsh', 'exec_command', 'write_stdin'].includes(tool.name) || tool.name.startsWith('terminal_')) {
    const command = typeof parsed.command === 'string' ? parsed.command : typeof parsed.cmd === 'string' ? parsed.cmd : undefined
    if (command !== undefined && command !== '') return command
  }
  if ((tool.name === 'run_code' || tool.name === 'cua_run_code') && typeof parsed.code === 'string') return parsed.code
  try { return JSON.stringify(parsed, null, 2) } catch { return raw }
}

function toolFilePath(tool: Pick<RemoteSessionToolCall, 'name' | 'arguments'>): string | undefined {
  if (!['read', 'write', 'edit', 'apply_patch'].includes(tool.name)) return undefined
  const parsed = parseToolArguments(tool.arguments)
  if (parsed !== undefined) {
    for (const key of ['file_path', 'path', 'target']) {
      const value = parsed[key]
      if (typeof value === 'string' && value !== '') return value
    }
    if (tool.name === 'apply_patch' && typeof parsed.input === 'string') {
      const paths = applyPatchPaths(parsed.input)
      if (paths.length > 0) return paths[0]!.split(' → ')[0]
    }
  }
  if (tool.name === 'apply_patch' && tool.arguments !== undefined) {
    const patch = applyPatchInput(tool.arguments)
    if (patch !== undefined) {
      const paths = applyPatchPaths(patch)
      if (paths.length > 0) return paths[0]!.split(' → ')[0]
    }
  }
  return undefined
}

function contextPreview(item: RemoteSessionItem): string {
  const context = item.context
  if (context === undefined) return normalizePreview(item.text)
  if (context.kind === 'agent-instructions' && context.changes !== undefined && context.changes.length > 0) {
    return normalizePreview(context.changes.map(change => change.path).join(', '))
  }
  if (context.kind === 'session-reference' && context.labels !== undefined && context.labels.length > 0) {
    return normalizePreview(context.labels.join(', '))
  }
  if (context.kind === 'skill-invocation' && context.name !== undefined && context.name !== '') return normalizePreview(context.name)
  if (context.summary !== undefined && context.summary !== '') return normalizePreview(context.summary)
  if (context.kind === 'runtime-context') return tt('projects.session.contextRuntime')
  if (context.kind === 'skill-catalog') return tt('projects.session.contextSkillCatalog')
  return context.kind === undefined ? '' : normalizePreview(context.kind)
}

function reasoningPreview(text: string): string {
  const cleaned = text.replace(/\*\*|__|`/g, '').replace(/^#+\s*/gm, '').trim()
  const paragraphs = cleaned.split(/\r?\n[\t ]*\r?\n/).map(p => p.trim()).filter(Boolean)
  return normalizePreview(paragraphs[paragraphs.length - 1] ?? '')
}

interface ProcessMember {
  key: string
  kind: 'reasoning' | 'tool'
  reasoning?: string
  tool?: RemoteSessionToolCall
  pending?: boolean
}

function categorySummary(tools: readonly RemoteSessionToolCall[]): string {
  const counts = new Map<ToolCategory, number>()
  for (const tool of tools) {
    const category = toolCategory(tool.name)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1])
  if (ordered.length === 0) return tt('projects.session.think')
  if (ordered.length === 1) return tt(CATEGORY_LABEL[ordered[0]![0]])
  const first = tt(CATEGORY_LABEL[ordered[0]![0]])
  if (ordered.length === 2) {
    return tt('projects.session.processJoin', { first, second: tt(CATEGORY_LABEL[ordered[1]![0]]) })
  }
  return tt('projects.session.processList', {
    first,
    second: tt(CATEGORY_LABEL[ordered[1]![0]]),
    third: tt(CATEGORY_LABEL[ordered[2]![0]]),
  })
}

function summarizeGroup(members: readonly ProcessMember[]): { title: string; count: number; preview: string; icon: ReactNode } {
  const tools = members.filter(m => m.kind === 'tool' && m.tool !== undefined).map(m => m.tool!)
  const counts = new Map<ToolCategory, number>()
  for (const tool of tools) {
    const category = toolCategory(tool.name)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1])
  let title: string
  if (ordered.length === 0) title = tt('projects.session.think')
  else if (ordered.length === 1) title = tt(CATEGORY_LABEL[ordered[0]![0]])
  else if (ordered.length === 2) {
    title = tt('projects.session.processJoin', {
      first: tt(CATEGORY_LABEL[ordered[0]![0]]),
      second: tt(CATEGORY_LABEL[ordered[1]![0]]),
    })
  } else {
    title = tt('projects.session.processMore', { title: tt(CATEGORY_LABEL[ordered[0]![0]]) })
  }
  const latest = members[members.length - 1]
  let preview = ''
  if (latest?.kind === 'reasoning') preview = reasoningPreview(latest.reasoning ?? '')
  else if (latest?.tool !== undefined) preview = toolDetail(latest.tool)
  const icon = ordered.length === 0 ? categoryIcon('thinking') : categoryIcon(ordered[0]![0])
  return { title, count: tools.length, preview, icon }
}

function ProcessLeaf({
  icon, title, preview, defaultOpen = false, streamingBody = false, error = false, children,
}: {
  icon: ReactNode; title: string; preview: string; defaultOpen?: boolean
  streamingBody?: boolean; error?: boolean; children?: ReactNode
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => { if (streamingBody) setOpen(true) }, [streamingBody])
  return (
    <div className={css.processLeaf} data-ssh-process-leaf="">
      <button type="button" className={css.processRow} aria-expanded={open} onClick={() => { setOpen(value => !value) }}>
        <span className={css.processLeading}>{icon}</span>
        <span className={css.processLeafTitle} data-error={error ? '' : undefined}>{title}</span>
        {preview !== '' && (<><span className={css.processSep} aria-hidden="true" /><span className={css.processPreview}>{preview}</span></>)}
        <IconChevronDownOutlineRegular size={14} className={open ? `${css.processChevron} ${css.processChevronOpen}` : css.processChevron} />
      </button>
      {open && children !== undefined && <div className={css.processBody}>{children}</div>}
    </div>
  )
}

function ToolLeaf({ tool, pending = false, defaultOpen = false, onOpenFile }: {
  tool: RemoteSessionToolCall; pending?: boolean; defaultOpen?: boolean
  onOpenFile?: (path: string) => void
}): ReactNode {
  const category = toolCategory(tool.name)
  const title = category === 'tools' ? tool.name : tt(CATEGORY_ROW[category])
  const preview = toolDetail(tool)
  const showOutput = tool.output !== undefined && tool.output !== ''
  const input = formatToolInput(tool)
  const showArgs = input !== ''
  const inputLabel = tool.name === 'apply_patch' ? tt('projects.session.toolInputPatch') : tt('projects.session.toolInput')
  const path = toolFilePath(tool)
  const subCalls = tool.subCalls ?? []
  return (
    <ProcessLeaf
      icon={categoryIcon(category)}
      title={pending ? `${title} (${tt('projects.status.syncing')})` : title}
      preview={preview}
      defaultOpen={defaultOpen}
      error={tool.isError === true}
    >
      {path !== undefined && onOpenFile !== undefined && (
        <button type="button" className={css.openFileBtn} onClick={() => onOpenFile(path)}>
          <IconFolderOpenOutlineRegular size={13} /> {path}
        </button>
      )}
      {showArgs && (
        <>
          <div className={css.toolBlockLabel}>{inputLabel}</div>
          <pre className={css.codeBlock}>{input}</pre>
        </>
      )}
      {showOutput && (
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
      {subCalls.length > 0 && (
        <div className={css.subCallList}>
          {subCalls.map((sub, index) => (
            <ToolLeaf key={sub.callId + ':' + index} tool={sub} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
      {tool.error !== undefined && tool.error !== '' && <div className={css.toolErrorText}>{tool.error}</div>}
    </ProcessLeaf>
  )
}

function ProcessGroup({
  members, alias, sessionId, cwd, markdownLabels, streaming = false, onOpenFile,
}: {
  members: readonly ProcessMember[]; alias: string; sessionId: string | null; cwd: string
  markdownLabels: MarkdownLabels; streaming?: boolean; onOpenFile?: (path: string) => void
}): ReactNode {
  const [open, setOpen] = useState(streaming)
  useEffect(() => { if (streaming) setOpen(true) }, [streaming])
  const summary = useMemo(() => summarizeGroup(members), [members])
  if (members.length === 0) return null
  return (
    <div className={css.processGroup} data-ssh-process-group="">
      <button
        type="button"
        className={`${css.processRow} ${css.processGroupRow}`}
        aria-expanded={open}
        data-ssh-process-toggle=""
        onClick={() => { setOpen(value => !value) }}
      >
        <span className={css.processLeading}>{summary.icon}</span>
        <span className={css.processTitle}>{summary.title}</span>
        {summary.count > 1 && <span className={css.processCount}>×{summary.count}</span>}
        {summary.preview !== '' && (<><span className={css.processSep} aria-hidden="true" /><span className={css.processPreview}>{summary.preview}</span></>)}
        <IconChevronDownOutlineRegular size={14} className={open ? `${css.processChevron} ${css.processChevronOpen}` : css.processChevron} />
      </button>
      {members.some(member => member.kind === 'tool' && (member.tool?.images?.length ?? 0) > 0) && (
        <div className={css.processImages}>
          {members.map(member => member.kind === 'tool' && (member.tool?.images?.length ?? 0) > 0
            ? <RemoteImageGallery key={`img:${member.key}`} alias={alias} sessionId={sessionId} cwd={cwd} images={member.tool!.images!} align="start" />
            : null)}
        </div>
      )}
      {open && (
        <div className={css.processMembers}>
          {members.map(member => member.kind === 'reasoning'
            ? (
                <ProcessLeaf
                  key={member.key}
                  icon={categoryIcon('thinking')}
                  title={tt('projects.session.think')}
                  preview={reasoningPreview(member.reasoning ?? '')}
                  defaultOpen={streaming}
                  streamingBody={streaming}
                >
                  <MarkdownText text={member.reasoning ?? ''} streaming={streaming} labels={markdownLabels} variant="compact" />
                </ProcessLeaf>
              )
            : member.tool !== undefined
              ? <ToolLeaf key={member.key} tool={member.tool} pending={member.pending === true} onOpenFile={onOpenFile} />
              : null)}
        </div>
      )}
    </div>
  )
}

function usageTotal(usage: RemoteSessionTokenUsage | undefined): number {
  if (usage === undefined) return 0
  return usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
}

function UsagePopover({ usage, model }: { usage: RemoteSessionTokenUsage; model?: string }): ReactNode {
  const rows: Array<{ key: string; label: string; value: number | undefined; extra?: string }> = [
    { key: 'input', label: tt('projects.session.usageInput'), value: usage.uncachedInputTokens },
    { key: 'cacheRead', label: tt('projects.session.usageCacheRead'), value: usage.cacheReadTokens },
    { key: 'cacheWrite', label: tt('projects.session.usageCacheWrite'), value: usage.cacheWriteTokens },
    { key: 'output', label: tt('projects.session.usageOutput'), value: usage.outputTokens },
  ]
  const total = usageTotal(usage)
  return (
    <div className={css.usagePopover} role="dialog" aria-label={tt('projects.session.usageTitle')}>
      <div className={css.usageTitle}>{tt('projects.session.usageTitle')}</div>
      {model !== undefined && <div className={css.usageModel}>{model}</div>}
      {rows.filter(row => row.value !== undefined).map(row => (
        <div key={row.key} className={css.usageRow}>
          <span className={css.usageLabel}>{row.label}</span>
          <span className={css.usageValue}>{formatCompactTokens(row.value ?? 0)}</span>
        </div>
      ))}
      {usage.reasoningTokens !== undefined && usage.reasoningTokens > 0 && (
        <div className={css.usageNote}>{tt('projects.session.usageReasoning', { tokens: formatCompactTokens(usage.reasoningTokens) })}</div>
      )}
      {total > 0 && <div className={css.usageTotal}>{tt('projects.session.usageTotal', { tokens: formatCompactTokens(total) })}</div>}
    </div>
  )
}

function AssistantFooter({ text, model, usage, time }: {
  text: string; model?: string; usage?: RemoteSessionTokenUsage; time: number
}): ReactNode {
  const { copied, onCopy } = useClipboardCopy(text)
  const [usageOpen, setUsageOpen] = useState(false)
  const clock = formatMessageClock(time)
  const total = usageTotal(usage)
  if (text === '' && total === 0 && clock === '') return null
  return (
    <div className={css.msgFooter} data-ssh-session-footer="">
      {text !== '' && (
        <Tooltip label={copied ? tt('projects.session.copied') : tt('projects.session.copy')} side="top">
          <button type="button" className={css.msgAction} aria-label={copied ? tt('projects.session.copied') : tt('projects.session.copy')} onClick={onCopy}>
            {copied ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
          </button>
        </Tooltip>
      )}
      {total > 0 && usage !== undefined && (
        <span className={css.usageAnchor}>
          <button
            type="button"
            className={css.msgFooterMeta}
            aria-expanded={usageOpen}
            onClick={() => setUsageOpen(value => !value)}
          >
            <IconDatabaseOutlineRegular size={14} />
            <span>{tt('projects.session.usage', { tokens: formatCompactTokens(total) })}</span>
          </button>
          {usageOpen && <UsagePopover usage={usage} model={model} />}
        </span>
      )}
      {clock !== '' && <span className={css.msgFooterMeta}>{clock}</span>}
    </div>
  )
}

function MessageActions({ text, time, side }: { text: string; time: number; side: 'start' | 'end' }): ReactNode {
  const { copied, onCopy } = useClipboardCopy(text)
  const clock = formatMessageClock(time)
  if (text === '' && clock === '') return null
  return (
    <div className={css.msgFooter} data-ssh-user-actions="">
      {side === 'start' && clock !== '' && <span className={css.msgFooterMeta}>{clock}</span>}
      {text !== '' && (
        <Tooltip label={copied ? tt('projects.session.copied') : tt('projects.session.copy')} side="top">
          <button type="button" className={css.msgAction} aria-label={copied ? tt('projects.session.copied') : tt('projects.session.copy')} onClick={onCopy}>
            {copied ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
          </button>
        </Tooltip>
      )}
      {side === 'end' && clock !== '' && <span className={css.msgFooterMeta}>{clock}</span>}
    </div>
  )
}

function itemMembers(item: RemoteSessionItem): ProcessMember[] {
  const members: ProcessMember[] = []
  if (item.reasoning !== undefined && item.reasoning !== '') {
    members.push({ key: `r:${item.seq}`, kind: 'reasoning', reasoning: item.reasoning })
  }
  for (const [index, tool] of (item.toolCalls ?? []).entries()) {
    members.push({ key: `t:${tool.callId}:${index}`, kind: 'tool', tool })
  }
  return members
}

interface TurnFooter {
  tokens: number
  time: number
  model?: string
  usage?: RemoteSessionTokenUsage
}

function addUsage(total: RemoteSessionTokenUsage, next: RemoteSessionTokenUsage): RemoteSessionTokenUsage {
  return {
    inputTokens: (total.inputTokens ?? 0) + (next.inputTokens ?? 0),
    outputTokens: (total.outputTokens ?? 0) + (next.outputTokens ?? 0),
    reasoningTokens: (total.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0),
    uncachedInputTokens: (total.uncachedInputTokens ?? 0) + (next.uncachedInputTokens ?? 0),
    cacheReadTokens: (total.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0),
    cacheWriteTokens: (total.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0),
    totalTokens: usageTotal(total) + usageTotal(next),
  }
}

function turnFooterMap(items: readonly RemoteSessionItem[]): Map<number, TurnFooter> {
  const result = new Map<number, TurnFooter>()
  for (const group of groupItems(items)) {
    let tail: RemoteSessionItem | undefined
    let usage: RemoteSessionTokenUsage = {}
    for (const entry of group.items) {
      if (entry.kind !== 'assistant') continue
      tail = entry
      if (entry.usage !== undefined) usage = addUsage(usage, entry.usage)
    }
    if (tail !== undefined) result.set(tail.seq, { tokens: usageTotal(usage), time: tail.time, model: tail.model, usage })
  }
  return result
}

interface ItemGroup { key: string; turn?: number; items: RemoteSessionItem[] }

function groupItems(items: readonly RemoteSessionItem[]): ItemGroup[] {
  const groups: ItemGroup[] = []
  for (const item of items) {
    const current = groups[groups.length - 1]
    if (item.turn !== undefined) {
      if (current !== undefined && current.turn === item.turn) current.items.push(item)
      else groups.push({ key: `turn:${item.turn}:${item.seq}`, turn: item.turn, items: [item] })
    } else if (current !== undefined && current.turn === undefined && item.kind !== 'user') {
      current.items.push(item)
    } else {
      groups.push({ key: `item:${item.seq}`, items: [item] })
    }
  }
  return groups
}

function turnStateLabel(turn: RemoteSessionTurn | undefined, running: boolean, now?: number): string {
  if (turn?.error !== undefined || turn?.reason === 'error') return tt('projects.session.turnFailed')
  if (turn?.reason === 'aborted' || turn?.reason === 'interrupted' || turn?.reason === 'cancelled' || turn?.reason === 'forked') {
    return tt('projects.session.turnStopped')
  }
  if (running || turn?.endedAt === undefined) {
    if (turn?.startedAt !== undefined && now !== undefined) {
      return tt('projects.session.turnDoneFor', { duration: formatElapsedDuration(Math.max(1000, now - turn.startedAt)) })
    }
    return running ? tt('projects.session.turnRunning') : tt('projects.session.turnDone')
  }
  const started = turn.startedAt ?? turn.endedAt
  return tt('projects.session.turnDoneFor', { duration: formatElapsedDuration(Math.max(1000, turn.endedAt - started)) })
}

function TurnProcess({
  groups, liveMembers, turn, running, alias, sessionId, cwd, markdownLabels, streaming = false, onOpenFile,
}: {
  groups: ProcessMember[][]; liveMembers?: ProcessMember[]; turn?: RemoteSessionTurn; running: boolean
  alias: string; sessionId: string | null
  cwd: string; markdownLabels: MarkdownLabels; streaming?: boolean; onOpenFile?: (path: string) => void
}): ReactNode {
  const [open, setOpen] = useState(streaming)
  useEffect(() => { if (streaming) setOpen(true) }, [streaming])
  const summary = useMemo(() => {
    const tools = [...groups.flat(), ...(liveMembers ?? [])]
      .filter(m => m.kind === 'tool' && m.tool !== undefined)
      .map(m => m.tool!)
    return tools.length > 0 ? categorySummary(tools) : tt('projects.session.think')
  }, [groups, liveMembers])
  const hasLive = liveMembers !== undefined && liveMembers.length > 0
  if (groups.length === 0 && !hasLive) return null
  const label = turnStateLabel(turn, running)
  return (
    <div className={css.turnProcess} data-ssh-turn-process="">
      <button type="button" className={css.turnProcessHeader} aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <span className={css.turnProcessLabel}>{label}</span>
        <IconChevronDownOutlineRegular size={14} className={open ? `${css.processChevron} ${css.processChevronOpen}` : css.processChevron} />
      </button>
      {!open && <div className={css.turnProcessSummary}>{summary}</div>}
      <div className={css.turnProcessBody} hidden={!open}>
        {groups.map((members, index) => (
          <ProcessGroup
            key={index}
            members={members}
            alias={alias}
            sessionId={sessionId}
            cwd={cwd}
            markdownLabels={markdownLabels}
            onOpenFile={onOpenFile}
          />
        ))}
        {hasLive && (
          <ProcessGroup
            members={liveMembers}
            alias={alias}
            sessionId={sessionId}
            cwd={cwd}
            markdownLabels={markdownLabels}
            streaming
            onOpenFile={onOpenFile}
          />
        )}
      </div>
    </div>
  )
}

function UserCard({ item, alias, sessionId, cwd }: {
  item: RemoteSessionItem; alias: string; sessionId: string | null; cwd: string
}): ReactNode {
  const hasImages = item.images !== undefined && item.images.length > 0
  const showBubble = item.text !== '' || Boolean(item.truncated)
  return (
    <div className={css.userRow} data-ssh-session-item-kind="user">
      <div className={css.userStack}>
        {hasImages && <RemoteImageGallery alias={alias} sessionId={sessionId} cwd={cwd} images={item.images!} align="end" />}
        {showBubble && (
          <UserMessageBubble className={css.userBubble}>
            {item.text}
            {item.truncated && item.totalBytes !== undefined && (
              <div className={css.msgMeta}>{tt('projects.session.truncated', { size: formatBytes(item.totalBytes) })}</div>
            )}
          </UserMessageBubble>
        )}
      </div>
      <MessageActions text={item.text} time={item.time} side="start" />
    </div>
  )
}

function ContextRow({ item }: { item: RemoteSessionItem }): ReactNode {
  return (
    <div className={css.contextRow} data-ssh-session-item-kind="context">
      <ProcessLeaf
        icon={<IconContextInjectionOutlineRegular size={14} />}
        title={tt('projects.session.contextInjection')}
        preview={contextPreview(item)}
      >
        <pre className={css.codeBlock}>{item.text}</pre>
      </ProcessLeaf>
    </div>
  )
}

function triggerTitle(item: RemoteSessionItem): string {
  const kind = item.sourceKind ?? item.context?.kind ?? ''
  switch (kind) {
    case 'agent-message': return tt('projects.session.triggerAgent')
    case 'team-message': return tt('projects.session.triggerTeam')
    case 'subagent-settled': {
      switch (item.context?.stopReason) {
        case 'completed': return tt('projects.session.triggerSubagentCompleted')
        case 'aborted': return tt('projects.session.triggerSubagentAborted')
        case 'error': return tt('projects.session.triggerSubagentError')
        case 'max-tokens': return tt('projects.session.triggerSubagentMaxTokens')
        case 'refusal': return tt('projects.session.triggerSubagentRefusal')
        case undefined:
        case '': return tt('projects.session.triggerSubagent')
        default: return tt('projects.session.triggerSubagentUnknown')
      }
    }
    case 'goal': return tt('projects.session.triggerGoal')
    case 'schedule': return tt('projects.session.triggerSchedule')
    case 'webhook': return item.context?.provider === 'github'
      ? tt('projects.session.triggerGithub')
      : tt('projects.session.triggerWebhook')
    case 'tool-jobs': return tt('projects.session.triggerJob')
    case 'cordis-host-runner': return tt('projects.session.triggerPlugin')
    default: return tt('projects.session.triggerRequest')
  }
}

function triggerIcon(item: RemoteSessionItem): ReactNode {
  const kind = item.sourceKind ?? item.context?.kind ?? ''
  switch (kind) {
    case 'agent-message': return <IconPaperPlaneOutlineRegular size={14} />
    case 'team-message':
    case 'subagent-settled': return <IconAgentsOutlineRegular size={14} />
    case 'goal': return <IconGoalOutlineRegular size={14} />
    case 'schedule': return <IconClockOutlineRegular size={14} />
    case 'tool-jobs': return <IconTerminalOutlineRegular size={14} />
    case 'cordis-host-runner': return <IconCordisPluginOutlineRegular size={14} />
    case 'webhook': return item.context?.provider === 'github'
      ? <IconBranchOutlineRegular size={14} />
      : <IconGlobeOutlineRegular size={14} />
    default: return <IconContextInjectionOutlineRegular size={14} />
  }
}

function TriggerRow({ item, markdownLabels }: { item: RemoteSessionItem; markdownLabels: MarkdownLabels }): ReactNode {
  const summary = item.context?.summary
  const preview = summary !== undefined && summary !== '' ? summary : item.text
  return (
    <div className={css.contextRow} data-ssh-session-item-kind="trigger">
      <ProcessLeaf
        icon={triggerIcon(item)}
        title={triggerTitle(item)}
        preview={normalizePreview(preview)}
      >
        <MarkdownText text={item.text} labels={markdownLabels} variant="compact" />
      </ProcessLeaf>
    </div>
  )
}

function NoticeRow({ icon, title, message, error = false, children }: {
  icon: ReactNode; title: string; message: string; error?: boolean; children?: ReactNode
}): ReactNode {
  return (
    <div className={css.turnNotice} data-ssh-session-item-kind="notice">
      <ProcessLeaf icon={icon} title={title} preview={normalizePreview(message)} error={error}>
        {children ?? <pre className={css.codeBlock}>{message}</pre>}
      </ProcessLeaf>
    </div>
  )
}

function retryTitle(retry: RemoteSessionRetryInfo): string {
  if (retry.state === 'cancelled') return tt('projects.session.retryCancelled')
  const max = retry.maxRetries !== undefined ? tt('projects.session.retryMax', { max: retry.maxRetries }) : ''
  if (retry.state === 'started') return tt('projects.session.retryStarted', { retry: retry.retry })
  return tt('projects.session.retryScheduled', {
    delay: `${Math.max(0, retry.delayMs)}ms`,
    retry: retry.retry,
    max,
  })
}

function CommandRow({ command }: { command: RemoteSessionCommandInfo }): ReactNode {
  const title = `${tt('projects.session.commandTitle')} /${command.name}${command.args !== undefined ? ' ' + command.args : ''}`
  const status = command.status === 'running'
    ? tt('projects.session.commandRunning')
    : command.status === 'error'
      ? tt('projects.session.commandFailed')
      : tt('projects.session.commandDone')
  return (
    <div className={css.turnNotice} data-ssh-session-item-kind="command">
      <ProcessLeaf icon={<IconTerminalOutlineRegular size={14} />} title={title} preview={status} error={command.status === 'error'}>
        {command.output !== undefined && command.output !== ''
          ? <pre className={css.codeBlock}>{command.output}</pre>
          : <div className={css.msgMeta}>{status}</div>}
      </ProcessLeaf>
    </div>
  )
}

function TurnSection({
  group, turnInfo, footers, alias, sessionId, cwd, markdownLabels, pathImages, fileMentions, running, liveMembers, onOpenFile,
}: {
  group: ItemGroup; turnInfo?: RemoteSessionTurn; footers: Map<number, TurnFooter>
  alias: string; sessionId: string | null; cwd: string; markdownLabels: MarkdownLabels
  pathImages: MarkdownPathImages; fileMentions: MarkdownFileMentions
  running: boolean; liveMembers?: ProcessMember[]; onOpenFile: (path: string) => void
}): ReactNode {
  const assistantItems = group.items.filter(item => item.kind === 'assistant')
  const processGroups = assistantItems.map(item => itemMembers(item))
  const hasProcess = processGroups.some(members => members.length > 0)
    || (liveMembers !== undefined && liveMembers.length > 0)
  let firstAssistantSeen = false
  return (
    <>
      {group.items.map(item => {
        if (item.kind === 'user') {
          return <UserCard key={item.seq} item={item} alias={alias} sessionId={sessionId} cwd={cwd} />
        }
        if (item.kind === 'context') return <ContextRow key={item.seq} item={item} />
        if (item.kind === 'trigger') return <TriggerRow key={item.seq} item={item} markdownLabels={markdownLabels} />
        if (item.kind === 'compaction') {
          return (
            <div key={item.seq} className={css.msgCompaction} data-ssh-session-item-kind="compaction">
              <ProcessLeaf icon={<IconContextInjectionOutlineRegular size={14} />} title={tt('projects.session.compaction')} preview={normalizePreview(item.text)}>
                <MarkdownText text={item.text} labels={markdownLabels} variant="compact" />
              </ProcessLeaf>
            </div>
          )
        }
        if (item.kind === 'turn-error') {
          const message = item.error?.message ?? tt('projects.session.turnFailed')
          return <NoticeRow key={item.seq} icon={<IconWarningOutlineRegular size={14} />} title={tt('projects.session.turnFailed')} message={message} error />
        }
        if (item.kind === 'turn-max-tokens') {
          return <NoticeRow key={item.seq} icon={<IconWarningOutlineRegular size={14} />} title={tt('projects.session.turnDone')} message={tt('projects.session.maxTokensHint')} />
        }
        if (item.kind === 'retry' && item.retry !== undefined) {
          const title = retryTitle(item.retry)
          return <NoticeRow key={item.seq} icon={<IconRefreshOutlineRegular size={14} />} title={title} message={item.retry.message} error={item.retry.state !== 'started'} />
        }
        if (item.kind === 'command' && item.command !== undefined) {
          return <CommandRow key={item.seq} command={item.command} />
        }
        if (item.kind === 'notice') {
          return <NoticeRow key={item.seq} icon={<IconContextInjectionOutlineRegular size={14} />} title={tt('projects.session.contextInjection')} message={item.text} />
        }
        if (item.kind !== 'assistant') return null
        const showProcess = !firstAssistantSeen && hasProcess
        const hasReply = item.text !== '' || (item.images !== undefined && item.images.length > 0)
        const footer = running ? undefined : footers.get(item.seq)
        if (!showProcess && !hasReply && footer === undefined) return null
        firstAssistantSeen = true
        return (
          <div key={item.seq} className={css.msgAssistant} data-ssh-session-item-kind="assistant">
            {showProcess && (
              <TurnProcess
                groups={processGroups.filter(members => members.length > 0)}
                liveMembers={liveMembers}
                turn={turnInfo}
                running={running}
                streaming={running && liveMembers !== undefined && liveMembers.length > 0}
                alias={alias}
                sessionId={sessionId}
                cwd={cwd}
                markdownLabels={markdownLabels}
                onOpenFile={onOpenFile}
              />
            )}
            {item.images !== undefined && item.images.length > 0 && (
              <RemoteImageGallery alias={alias} sessionId={sessionId} cwd={cwd} images={item.images} align="start" />
            )}
            {item.text !== '' && (
              <div className={css.assistantMarkdown}>
                <MarkdownText text={item.text} labels={markdownLabels} pathImages={pathImages} fileMentions={fileMentions} />
              </div>
            )}
            {footer !== undefined && (
              <AssistantFooter text={item.text} model={footer.model} usage={footer.usage} time={footer.time} />
            )}
          </div>
        )
      })}
    </>
  )
}

function streamingProcessMembers(turn: StreamingTurnState): ProcessMember[] {
  const members: ProcessMember[] = []
  if (turn.reasoning !== '') members.push({ key: 'stream:reasoning', kind: 'reasoning', reasoning: turn.reasoning })
  turn.tools.forEach((tool, index) => {
    members.push({
      key: `stream:${tool.callId ?? tool.name}:${index}`,
      kind: 'tool',
      tool: { callId: tool.callId ?? `${tool.name}:${index}`, name: tool.name, arguments: tool.arguments, output: tool.output, isError: tool.isError },
      pending: !tool.done,
    })
  })
  return members
}

function StreamingTurnCard({
  turn, showPrompt, showProcess, alias, sessionId, cwd, markdownLabels, onOpenFile,
}: {
  turn: StreamingTurnState; showPrompt: boolean; showProcess: boolean; alias: string; sessionId: string | null; cwd: string
  markdownLabels: MarkdownLabels; onOpenFile: (path: string) => void
}): ReactNode {
  const members = streamingProcessMembers(turn)
  return (
    <>
      {showPrompt && (
        <div className={css.userRow} data-ssh-session-item-kind="user-pending">
          <div className={css.userStack}>
            {turn.prompt !== '' && <UserMessageBubble className={css.userBubble}>{turn.prompt}</UserMessageBubble>}
            {turn.images !== undefined && turn.images.length > 0 && (
              <div className={css.userImages} data-ssh-stream-images="">
                {turn.images.map(image => (
                  <img key={image.id} className={css.userImageThumb} src={`data:${image.mediaType};base64,${image.dataBase64}`} alt={image.name ?? tt('projects.session.image')} />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      <div className={css.msgAssistant} data-ssh-session-item-kind="assistant-streaming">
        {showProcess && members.length > 0 && (
          <ProcessGroup members={members} alias={alias} sessionId={sessionId} cwd={cwd} markdownLabels={markdownLabels} streaming onOpenFile={onOpenFile} />
        )}
        {turn.text !== '' && (
          <div className={css.assistantMarkdown}>
            <MarkdownText text={turn.text} streaming labels={markdownLabels} />
          </div>
        )}
      </div>
    </>
  )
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
      <span className={css.runningGlyph} aria-hidden="true"><FishLogo size={16} /></span>
      <TextShimmer className={css.runningLabel}>{label}</TextShimmer>
    </div>
  )
}

function watchStatusLabel(active: ActiveRemoteSession): { text: string; dotClass: string } {
  if (active.streamingTurn !== null || active.running) return { text: tt('projects.session.liveStreaming'), dotClass: `${css.dot} ${css.dotSyncing}` }
  if (active.watchState === 'watching') return { text: tt('projects.session.synced'), dotClass: `${css.dot} ${css.dotOnline}` }
  if (active.watchState === 'connecting') return { text: tt('projects.status.syncing'), dotClass: `${css.dot} ${css.dotSyncing}` }
  if (active.watchState === 'error') return { text: tt('projects.status.offline'), dotClass: `${css.dot} ${css.dotError}` }
  return { text: tt('projects.session.draft'), dotClass: `${css.dot} ${css.dotIdle}` }
}

function countTools(items: readonly RemoteSessionItem[]): { total: number; subagents: number } {
  let total = 0
  let subagents = 0
  const visit = (tool: RemoteSessionToolCall): void => {
    total += 1
    if (toolCategory(tool.name) === 'subagents') subagents += 1
    for (const child of tool.subCalls ?? []) visit(child)
  }
  for (const item of items) for (const tool of item.toolCalls ?? []) visit(tool)
  return { total, subagents }
}

export function SessionPanel({ controller, active, device }: {
  controller: RemoteProjectsController; active: ActiveRemoteSession
  device?: { host: string; hostname?: string; user?: string }
}): ReactNode {
  const panel = active.rightPanel
  useEffect(() => {
    if (panel.git === null && !panel.loading) void controller.refreshRightPanelGit()
  }, [controller, panel.git, panel.loading, active.sessionId])
  const toolCounts = useMemo(() => countTools(active.items), [active.items])
  const stats = active.stats
  const contextWindow = stats?.contextWindow ?? active.contextWindow
  const contextTokens = stats?.contextTokens
  const contextPct = contextWindow !== undefined && contextWindow > 0 && contextTokens !== undefined
    ? Math.min(100, Math.round((contextTokens / contextWindow) * 100))
    : undefined
  const totalTokens = stats !== undefined
    ? stats.uncachedInputTokens + stats.outputTokens + stats.cacheReadTokens + stats.cacheWriteTokens
    : 0
  const cacheHit = stats !== undefined && (stats.uncachedInputTokens + stats.cacheReadTokens + stats.cacheWriteTokens) > 0
    ? Math.round((stats.cacheReadTokens / (stats.uncachedInputTokens + stats.cacheReadTokens + stats.cacheWriteTokens)) * 100)
    : undefined
  const changed = panel.git?.repo === true ? panel.git.files.length : undefined
  const dirs = resolveSessionWorkingPaths(active)
  return (
    <div className={css.sessionPanel} role="dialog" aria-label={tt('projects.session.sessionPanel')} data-ssh-session-panel="">
      <div className={css.sessionPanelTitle}>{tt('projects.session.environment')}</div>
      <div className={css.sessionPanelRow}>
        <IconFolderOpenOutlineRegular size={15} />
        <span className={css.sessionPanelPrimary}>{active.projectTitle}</span>
        <span className={css.sessionPanelValue} title={dirs.localDirectory} data-ssh-local-cwd={dirs.localDirectory}>{dirs.localDirectory}</span>
      </div>
      {dirs.host !== null && (
        <div className={css.sessionPanelRow} data-ssh-exec-host="" data-ssh-exec-host-id={dirs.host.id}>
          <IconHubOutlineRegular size={15} />
          <span className={css.sessionPanelPrimary}>{dirs.host.id}</span>
          <span className={css.sessionPanelValue} title={dirs.host.cwd}>{dirs.host.cwd}</span>
        </div>
      )}
      <div className={css.sessionPanelRow}>
        <IconBranchOutlineRegular size={15} />
        <span className={css.sessionPanelPrimary}>{active.branch ?? active.alias}</span>
        <span className={css.sessionPanelValue}>{active.branch !== undefined && active.branch !== null ? tt('projects.session.projectRoot') : (device?.hostname ?? device?.host ?? '')}</span>
      </div>
      <div className={css.sessionPanelRow}>
        <IconEditOutlineRegular size={15} />
        <span className={css.sessionPanelPrimary}>
          {changed === undefined
            ? tt('projects.session.noChangedFiles')
            : changed > 0 ? tt('projects.session.changedFiles', { count: changed }) : tt('projects.session.noChangedFiles')}
        </span>
      </div>
      <div className={css.sessionPanelRow}>
        <IconTerminalOutlineRegular size={15} />
        <span className={css.sessionPanelPrimary}>{active.alias}</span>
        <span className={css.sessionPanelValue}>{device?.host ?? active.alias}</span>
      </div>
      {stats !== undefined && (
        <>
          <div className={css.sessionPanelTitle}>{tt('projects.session.usageSection')}</div>
          <div className={css.sessionPanelRow}>
            <IconDatabaseOutlineRegular size={15} />
            <span className={css.sessionPanelPrimary}>{tt('projects.session.statsTurnsSteps', { turns: stats.turns, steps: stats.steps })}</span>
            <span className={css.sessionPanelValue}>{tt('projects.session.statsTokens', { tokens: formatCompactTokens(totalTokens) })}</span>
          </div>
          {(cacheHit !== undefined || contextPct !== undefined) && (
            <div className={css.sessionPanelRow}>
              <IconDatabaseOutlineRegular size={15} />
              <span className={css.sessionPanelPrimary}>
                {cacheHit !== undefined ? tt('projects.session.statsCacheHit', { pct: cacheHit }) : ''}
              </span>
              <span className={css.sessionPanelValue}>
                {contextPct !== undefined ? tt('projects.session.statsContextTitle', {
                  used: formatCompactTokens(contextTokens ?? 0),
                  total: formatCompactTokens(contextWindow ?? 0),
                  pct: contextPct,
                }) : ''}
              </span>
            </div>
          )}
        </>
      )}
      <div className={css.sessionPanelTitle}>{tt('projects.session.activity')}</div>
      <div className={css.sessionPanelRow}>
        <IconChecklistOutlineRegular size={15} />
        <span className={css.sessionPanelPrimary}>{tt('projects.session.toolsCalled', { count: toolCounts.total })}</span>
        <span className={css.sessionPanelValue}>{tt('projects.session.subagentsCount', { count: toolCounts.subagents })}</span>
      </div>
    </div>
  )
}

function streamingPromptDurable(active: ActiveRemoteSession): boolean {
  const turn = active.streamingTurn
  if (turn === null) return true
  const prompt = turn.prompt.trim()
  const images = turn.images?.length ?? 0
  for (const item of active.items) {
    if (item.kind !== 'user') continue
    if (turn.startedAt > 0 && item.time > 0 && item.time < turn.startedAt - 1_000) continue
    if (prompt !== '' && item.text.trim() === prompt) return true
    if (prompt === '' && images > 0 && (item.images?.length ?? 0) >= images) return true
  }
  return false
}

function stripDurablePrefix(stream: string, durable: readonly string[]): string {
  let rest = stream
  for (const part of durable) {
    const needle = part.trim()
    if (needle === '') continue
    let r = 0
    let n = 0
    while (n < needle.length && r < rest.length) {
      const c = rest[r]!
      const d = needle[n]!
      if (c === d) {
        r += 1
        n += 1
      } else if (/\s/.test(c)) {
        r += 1
      } else if (/\s/.test(d)) {
        n += 1
      } else {
        break
      }
    }
    if (n < needle.length) break
    rest = rest.slice(r)
  }
  return rest.trim()
}

function reconcileStreamingTurn(turn: StreamingTurnState, items: readonly RemoteSessionItem[]): StreamingTurnState | null {
  const durableToolIds = new Set<string>()
  let latestAssistant: RemoteSessionItem | undefined
  let lastUserSeq = -1
  for (const item of items) {
    if (item.kind === 'user') lastUserSeq = item.seq
    if (item.kind === 'assistant') latestAssistant = item
    for (const tool of item.toolCalls ?? []) {
      if ((tool.callId ?? '') !== '') durableToolIds.add(tool.callId)
      for (const sub of tool.subCalls ?? []) {
        if ((sub.callId ?? '') !== '') durableToolIds.add(sub.callId)
      }
    }
  }
  const currentTurn = latestAssistant?.turn
  const durableReasoning: string[] = []
  const durableTexts: string[] = []
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    const current = currentTurn !== undefined ? item.turn === currentTurn : item.seq > lastUserSeq
    if (!current) continue
    if (item.reasoning !== undefined && item.reasoning.trim() !== '') durableReasoning.push(item.reasoning)
    if (item.text.trim() !== '') durableTexts.push(item.text)
  }
  const tools = turn.tools.filter(tool => tool.callId === undefined || !durableToolIds.has(tool.callId))
  const reasoning = stripDurablePrefix(turn.reasoning, durableReasoning)
  const text = stripDurablePrefix(turn.text, durableTexts)
  if (tools.length === 0 && reasoning === '' && text === '') return null
  if (tools.length === turn.tools.length && reasoning === turn.reasoning.trim() && text === turn.text.trim()) {
    return turn
  }
  return { ...turn, tools, reasoning, text }
}

function looksLikeFileMention(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.includes(' ')) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false
  return trimmed.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(trimmed)
}

export interface RemoteSessionViewProps {
  controller: RemoteProjectsController
}

export function RemoteSessionView({ controller }: RemoteSessionViewProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const active = snap.activeSession
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const nearBottomRef = useRef(true)
  const [panelOpen, setPanelOpen] = useState(false)
  const panelWrapRef = useRef<HTMLDivElement | null>(null)

  const copyLabel = tt('projects.session.copy')
  const copiedLabel = tt('projects.session.copied')
  const codeLabel = tt('projects.session.codeTitle')
  const wrapLabel = tt('projects.session.codeWrap')
  const unwrapLabel = tt('projects.session.codeUnwrap')
  const footnotesLabel = tt('projects.session.footnotes')

  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: { copyLabel, copiedLabel, toolbarLabels: { codeLabel, wrapLabel, unwrapLabel } },
    footnotes: footnotesLabel,
  }), [copyLabel, copiedLabel, codeLabel, wrapLabel, unwrapLabel, footnotesLabel])

  const activeAlias = active?.alias ?? ''
  const activeCwd = active === null || active === undefined ? '' : resolveSessionWorkingPaths(active).executionDirectory
  const pathImages = useMemo<MarkdownPathImages>(() => ({
    resolve: (rawValue: string): string | undefined => {
      if (activeAlias === '') return undefined
      const trimmed = rawValue.trim()
      if (trimmed === '' || trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return undefined
      let decoded = trimmed
      try { decoded = decodeURIComponent(trimmed) } catch { decoded = trimmed }
      if (!/\.(?:png|jpe?g|webp|gif)$/i.test(decoded)) return undefined
      return buildRemoteImageUrl({ alias: activeAlias, image: { source: 'path', path: decoded }, cwd: activeCwd })
    },
  }), [activeAlias, activeCwd])

  const fileMentions = useMemo<MarkdownFileMentions>(() => ({
    resolve: (value: string) => {
      if (!looksLikeFileMention(value)) return undefined
      return {
        open: () => { void controller.openRemoteFile(value) },
        label: value,
        title: value,
      }
    },
  }), [controller])

  useEffect(() => {
    if (!panelOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      const el = panelWrapRef.current
      if (el !== null && event.target instanceof Node && !el.contains(event.target)) setPanelOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => { document.removeEventListener('mousedown', onPointerDown) }
  }, [panelOpen])

  const sessionKey = active === null ? '' : `${active.alias}\0${active.projectPath}\0${active.sessionId ?? 'draft'}`
  const items = active?.items
  const footers = useMemo(() => turnFooterMap(items ?? []), [items])
  const groups = useMemo(() => groupItems(items ?? []), [items])
  const streamingTurn = useMemo(
    () => active?.streamingTurn === null || active?.streamingTurn === undefined
      ? null
      : reconcileStreamingTurn(active.streamingTurn, items ?? []),
    [active?.streamingTurn, items],
  )
  const liveMembers = useMemo(
    () => streamingTurn === null ? [] : streamingProcessMembers(streamingTurn),
    [streamingTurn],
  )
  const turnInfoByNo = useMemo(() => {
    const map = new Map<number, RemoteSessionTurn>()
    for (const turn of active?.turns ?? []) map.set(turn.turn, turn)
    return map
  }, [active?.turns])
  const lastSeq = active?.latestSeq
  const streamLen = active?.streamingTurn?.text.length ?? 0
  const streamReasoningLen = active?.streamingTurn?.reasoning.length ?? 0
  const streamToolCount = active?.streamingTurn?.tools.length ?? 0
  const itemCount = active?.items.length ?? 0
  const isRunning = active?.streamingTurn !== null || Boolean(active?.running)
  const lastGroup = groups[groups.length - 1]
  const lastTurnRunning = isRunning && lastGroup !== undefined
    && (lastGroup.turn !== undefined ? turnInfoByNo.get(lastGroup.turn)?.endedAt === undefined : true)
  const mergeLiveIntoProcess = lastTurnRunning && lastGroup !== undefined
    && liveMembers.length > 0
    && lastGroup.items.some(item => item.kind === 'assistant')

  useEffect(() => { nearBottomRef.current = true }, [sessionKey])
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
          <button type="button" className={`${css.btn} ${css.backBtn}`} onClick={() => { controller.backToLocalConversation() }}>
            <span aria-hidden="true">‹</span><span>{tt('panel.backToConversation')}</span>
          </button>
        </div>
      </div>
    )
  }

  const deviceSnap = snap.devices.find(d => d.alias === active.alias)
  const dshUnavailable = deviceSnap !== undefined && !deviceSnap.stale && !deviceSnap.dshAvailable
  const syncStatus = watchStatusLabel(active)
  const transportText = formatTransportSummary(active.transport)
  const openFile = (path: string): void => { void controller.openRemoteFile(path) }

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

  const showPrompt = active.streamingTurn !== null && !streamingPromptDurable(active)
  const showStreamingCard = showPrompt
    || (streamingTurn !== null && (streamingTurn.text !== '' || (!mergeLiveIntoProcess && liveMembers.length > 0)))

  return (
    <div className={css.remoteView} data-dsh-plugin="ssh" data-ssh-remote-session-view="">
      <div className={css.remoteWorkspace}>
        <div className={css.remoteMain}>
          <header className={`${css.remoteHeader} ${(items?.length ?? 0) === 0 && active.streamingTurn === null ? css.remoteHeaderBlank : ''}`}>
            <Tooltip label={tt('panel.backToConversation')} side="bottom">
              <button
                type="button"
                className={css.headerIconBtn}
                aria-label={tt('panel.backToConversation')}
                data-dsh-center-view-back=""
                onClick={() => { controller.backToLocalConversation() }}
              >
                <IconChevronLeftOutlineRegular size={16} />
              </button>
            </Tooltip>
            <div className={css.remoteHeaderMeta}>
              <div className={css.remoteTitleRow}>
                <h2 className={css.remoteTitle} title={active.cwd}>{active.title || active.projectTitle}</h2>
                <span className={css.deviceChip}>{active.alias}</span>
              </div>
            </div>
            <div className={css.headerUtilities}>
              <span className={css.syncBadge} title={transportText}>
                <span className={syncStatus.dotClass} aria-hidden="true" />
                <span className={css.syncText}>{syncStatus.text}</span>
              </span>
              <div className={css.sessionPanelWrap} ref={panelWrapRef}>
                <Tooltip label={tt('projects.session.sessionPanel')} side="bottom">
                  <button
                    type="button"
                    className={css.headerIconBtn}
                    aria-label={tt('projects.session.sessionPanel')}
                    aria-expanded={panelOpen}
                    onClick={() => { setPanelOpen(value => !value) }}
                  >
                    <IconFlatListOutlineRegular size={15} />
                  </button>
                </Tooltip>
                {panelOpen && (
                  <SessionPanel
                    controller={controller}
                    active={active}
                    device={deviceSnap}
                  />
                )}
              </div>
              {active.sessionId !== null && (
                <Tooltip label={tt('common.refresh')} side="bottom">
                  <button
                    type="button"
                    className={css.headerIconBtn}
                    aria-label={tt('common.refresh')}
                    disabled={active.loading}
                    onClick={() => { void controller.refreshActiveSession() }}
                  >
                    <IconRefreshOutlineRegular size={15} />
                  </button>
                </Tooltip>
              )}
              <Tooltip label={tt('tab.terminal')} side="bottom">
                <button
                  type="button"
                  className={css.headerIconBtn}
                  aria-label={tt('tab.terminal')}
                  onClick={() => { controller.openTerminalForDevice(active.alias) }}
                >
                  <IconTerminalOutlineRegular size={15} />
                </button>
              </Tooltip>
            </div>
            <div className={css.headerCorner}>
              <Tooltip label={active.rightPanel.open ? tt('projects.rightPanel.close') : tt('projects.rightPanel.open')} side="bottom">
                <button
                  type="button"
                  className={css.headerIconBtn}
                  aria-label={active.rightPanel.open ? tt('projects.rightPanel.close') : tt('projects.rightPanel.open')}
                  aria-pressed={active.rightPanel.open}
                  onClick={() => { controller.toggleRightPanel() }}
                >
                  <IconPanelLeftOutlineRegular size={16} className={css.rightbarIcon} />
                </button>
              </Tooltip>
            </div>
          </header>

          <div ref={scrollRef} className={css.timeline} onScroll={handleScroll}>
            <div className={css.timelineInner}>
              {active.error !== null && active.errorSource === 'read' && (
                <div className={css.errorBanner} role="alert">
                  <span>{active.error}</span>
                  {active.sessionId !== null && (
                    <button type="button" className={css.btn} onClick={() => { void controller.refreshActiveSession() }}>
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

              {active.loading && active.items.length === 0 && <div className={css.emptyHero}>{tt('common.loading')}</div>}

              {!active.loading && active.items.length === 0 && active.streamingTurn === null && active.errorSource !== 'read' && (
                <div className={css.emptyHero}>
                  <strong>{active.alias} / {active.projectTitle}</strong>
                  <span>{active.sessionId === null ? tt('projects.session.newHint') : tt('projects.session.noMessages')}</span>
                </div>
              )}

              {groups.map((group, index) => (
                <TurnSection
                  key={`${sessionKey}:${group.key}`}
                  group={group}
                  turnInfo={group.turn !== undefined ? turnInfoByNo.get(group.turn) : undefined}
                  footers={footers}
                  alias={active.alias}
                  sessionId={active.sessionId}
                  cwd={activeCwd}
                  markdownLabels={markdownLabels}
                  pathImages={pathImages}
                  fileMentions={fileMentions}
                  running={lastTurnRunning && index === groups.length - 1}
                  liveMembers={mergeLiveIntoProcess && index === groups.length - 1 ? liveMembers : undefined}
                  onOpenFile={openFile}
                />
              ))}

              {active.streamingTurn !== null && showStreamingCard && (
                <StreamingTurnCard
                  turn={streamingTurn ?? { ...active.streamingTurn, text: '', reasoning: '', tools: [] }}
                  showPrompt={showPrompt}
                  showProcess={streamingTurn !== null && !mergeLiveIntoProcess}
                  alias={active.alias}
                  sessionId={active.sessionId}
                  cwd={activeCwd}
                  markdownLabels={markdownLabels}
                  onOpenFile={openFile}
                />
              )}

              {(active.streamingTurn !== null || active.running) && (
                <LiveRunningStatus startTime={active.streamingTurn?.startedAt ?? active.turnStartedAt} />
              )}
            </div>
          </div>

          <RemoteComposer controller={controller} active={active} device={deviceSnap} dshUnavailable={dshUnavailable} />
        </div>

        {active.rightPanel.open && <RemoteRightSidebar controller={controller} active={active} />}
      </div>
    </div>
  )
}
