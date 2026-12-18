/**
 * Central view for a remote SSH project's DSH session. Renders with the same
 * visual language as the native conversation: compact icon process rows,
 * grouped tool activity, a date-aware message footer, and the native-style
 * RemoteComposer capsule.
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
  IconCheckOutlineRegular,
  IconChecklistOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconCodeOutlineRegular,
  IconContextInjectionOutlineRegular,
  IconCopyOutlineRegular,
  IconDatabaseOutlineRegular,
  IconEditOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconGlobeOutlineRegular,
  IconQuestionOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconTerminalOutlineRegular,
  IconThinkOutlineRegular,
  Tooltip,
  FishLogo,
  MarkdownText,
  TextShimmer,
  UserMessageBubble,
  useClipboardCopy,
  type MarkdownLabels,
  type MarkdownPathImages,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  RemoteSessionItem,
  RemoteSessionTokenUsage,
  RemoteSessionToolCall,
  RemoteSessionTransportMeta,
} from '../../protocol.ts'
import { buildRemoteImageUrl } from '../api.ts'
import { tt } from '../panel/helpers.ts'
import type { ActiveRemoteSession, RemoteProjectsController, StreamingTurnState } from './controller.ts'
import { RemoteComposer } from './RemoteComposer.tsx'
import { RemoteImageGallery } from './RemoteImageGallery.tsx'
import css from './remote-projects.module.css'

type LocaleKey = Parameters<typeof tt>[0]

type ToolCategory =
  | 'read' | 'readImage' | 'write' | 'search' | 'edit' | 'commands' | 'code'
  | 'webSearch' | 'webFetch' | 'subagents' | 'plan' | 'questions' | 'tools'

const CATEGORY_LABEL: Record<ToolCategory, LocaleKey> = {
  read: 'projects.session.cat.read',
  readImage: 'projects.session.cat.readImage',
  write: 'projects.session.cat.write',
  search: 'projects.session.cat.search',
  edit: 'projects.session.cat.edit',
  commands: 'projects.session.cat.commands',
  code: 'projects.session.cat.code',
  webSearch: 'projects.session.cat.webSearch',
  webFetch: 'projects.session.cat.webFetch',
  subagents: 'projects.session.cat.subagents',
  plan: 'projects.session.cat.plan',
  questions: 'projects.session.cat.questions',
  tools: 'projects.session.cat.tools',
}

const CATEGORY_ROW: Record<ToolCategory, LocaleKey> = {
  read: 'projects.session.tool.read',
  readImage: 'projects.session.tool.readImage',
  write: 'projects.session.tool.write',
  search: 'projects.session.tool.search',
  edit: 'projects.session.tool.edit',
  commands: 'projects.session.tool.commands',
  code: 'projects.session.tool.code',
  webSearch: 'projects.session.tool.webSearch',
  webFetch: 'projects.session.tool.webFetch',
  subagents: 'projects.session.tool.subagents',
  plan: 'projects.session.tool.plan',
  questions: 'projects.session.tool.questions',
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
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
    return clock
  }
  const params = { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }
  const date = d.getFullYear() === n.getFullYear()
    ? tt('projects.session.clockMd', params)
    : tt('projects.session.clockYmd', params)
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
    case 'read': return <IconFolderOpenOutlineRegular size={14} />
    case 'readImage': return <IconFolderOpenOutlineRegular size={14} />
    case 'write': return <IconEditOutlineRegular size={14} />
    case 'search': return <IconSearchOutlineRegular size={14} />
    case 'edit': return <IconEditOutlineRegular size={14} />
    case 'commands': return <IconTerminalOutlineRegular size={14} />
    case 'code': return <IconCodeOutlineRegular size={14} />
    case 'webSearch': return <IconGlobeOutlineRegular size={14} />
    case 'webFetch': return <IconGlobeOutlineRegular size={14} />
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
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Partial streaming arguments or non-JSON tool input.
  }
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
    if (char !== '\\') {
      value += char
      index += 1
      continue
    }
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
    if (file !== null) {
      paths.push(file[1]!.trim())
      continue
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line)
    if (move !== null && paths.length > 0) {
      paths[paths.length - 1] = `${paths[paths.length - 1]} → ${move[1]!.trim()}`
    }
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
    const command = typeof parsed.command === 'string'
      ? parsed.command
      : typeof parsed.cmd === 'string' ? parsed.cmd : undefined
    if (command !== undefined && command !== '') return command
  }
  if ((tool.name === 'run_code' || tool.name === 'cua_run_code') && typeof parsed.code === 'string') {
    return parsed.code
  }
  try {
    return JSON.stringify(parsed, null, 2)
  } catch {
    return raw
  }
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
  if (context.kind === 'skill-invocation' && context.name !== undefined && context.name !== '') {
    return normalizePreview(context.name)
  }
  if (context.summary !== undefined && context.summary !== '') return normalizePreview(context.summary)
  if (context.kind === 'runtime-context') return tt('projects.session.contextRuntime')
  if (context.kind === 'skill-catalog') return tt('projects.session.contextSkillCatalog')
  return context.kind === undefined ? '' : normalizePreview(context.kind)
}

function reasoningPreview(text: string): string {
  const cleaned = text.replace(/\*\*|__|`/g, '').replace(/^#+\s*/gm, '').trim()
  const paragraphs = cleaned.split(/\r?\n[\t ]*\r?\n/).map(p => p.trim()).filter(Boolean)
  const last = paragraphs[paragraphs.length - 1] ?? ''
  return normalizePreview(last)
}

interface ProcessMember {
  key: string
  kind: 'reasoning' | 'tool'
  reasoning?: string
  tool?: RemoteSessionToolCall
  pending?: boolean
}

function summarizeGroup(members: readonly ProcessMember[]): {
  title: string
  count: number
  preview: string
  icon: ReactNode
} {
  const tools = members.filter(m => m.kind === 'tool' && m.tool !== undefined).map(m => m.tool!)
  const counts = new Map<ToolCategory, number>()
  for (const tool of tools) {
    const category = toolCategory(tool.name)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1])
  let title: string
  if (ordered.length === 0) {
    title = tt('projects.session.think')
  } else if (ordered.length === 1) {
    title = tt(CATEGORY_LABEL[ordered[0]![0]])
  } else if (ordered.length === 2) {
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
  const icon = ordered.length === 0
    ? categoryIcon('thinking')
    : categoryIcon(ordered[0]![0])
  return { title, count: tools.length, preview, icon }
}

function ProcessLeaf({
  icon, title, preview, defaultOpen = false, streamingBody = false, error = false, children,
}: {
  icon: ReactNode
  title: string
  preview: string
  defaultOpen?: boolean
  streamingBody?: boolean
  error?: boolean
  children?: ReactNode
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => { if (streamingBody) setOpen(true) }, [streamingBody])
  return (
    <div className={css.processLeaf} data-ssh-process-leaf="">
      <button
        type="button"
        className={css.processRow}
        aria-expanded={open}
        onClick={() => { setOpen(value => !value) }}
      >
        <span className={css.processLeading}>{icon}</span>
        <span className={css.processLeafTitle} data-error={error ? '' : undefined}>{title}</span>
        {preview !== '' && (
          <>
            <span className={css.processSep} aria-hidden="true" />
            <span className={css.processPreview}>{preview}</span>
          </>
        )}
        <IconChevronDownOutlineRegular
          size={14}
          className={open ? `${css.processChevron} ${css.processChevronOpen}` : css.processChevron}
        />
      </button>
      {open && children !== undefined && <div className={css.processBody}>{children}</div>}
    </div>
  )
}

function ProcessGroup({
  members, alias, sessionId, cwd, markdownLabels, streaming = false,
}: {
  members: readonly ProcessMember[]
  alias: string
  sessionId: string | null
  cwd: string
  markdownLabels: MarkdownLabels
  streaming?: boolean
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
        {summary.preview !== '' && (
          <>
            <span className={css.processSep} aria-hidden="true" />
            <span className={css.processPreview}>{summary.preview}</span>
          </>
        )}
        <IconChevronDownOutlineRegular
          size={14}
          className={open ? `${css.processChevron} ${css.processChevronOpen}` : css.processChevron}
        />
      </button>
      {members.some(member => member.kind === 'tool' && (member.tool?.images?.length ?? 0) > 0) && (
        <div className={css.processImages}>
          {members.map(member => member.kind === 'tool' && (member.tool?.images?.length ?? 0) > 0
            ? (
                <RemoteImageGallery
                  key={`img:${member.key}`}
                  alias={alias}
                  sessionId={sessionId}
                  cwd={cwd}
                  images={member.tool!.images!}
                  align="start"
                />
              )
            : null,
          )}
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
              ? (
                  <ToolLeaf
                    key={member.key}
                    tool={member.tool}
                    pending={member.pending === true}
                  />
                )
              : null,
          )}
        </div>
      )}
    </div>
  )
}

function ToolLeaf({
  tool, pending = false, defaultOpen = false,
}: {
  tool: RemoteSessionToolCall
  pending?: boolean
  defaultOpen?: boolean
}): ReactNode {
  const category = toolCategory(tool.name)
  const title = category === 'tools' ? tool.name : tt(CATEGORY_ROW[category])
  const preview = toolDetail(tool)
  const showOutput = tool.output !== undefined && tool.output !== ''
  const input = formatToolInput(tool)
  const showArgs = input !== ''
  const inputLabel = tool.name === 'apply_patch'
    ? tt('projects.session.toolInputPatch')
    : tt('projects.session.toolInput')
  return (
    <ProcessLeaf
      icon={categoryIcon(category)}
      title={pending ? `${title} (${tt('projects.status.syncing')})` : title}
      preview={preview}
      defaultOpen={defaultOpen}
      error={tool.isError === true}
    >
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
      {tool.error !== undefined && tool.error !== '' && (
        <div className={css.toolErrorText}>{tool.error}</div>
      )}
    </ProcessLeaf>
  )
}

function usageTotal(usage: RemoteSessionTokenUsage | undefined): number {
  if (usage === undefined) return 0
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
}

function AssistantFooter({
  text, model, tokens, time,
}: {
  text: string
  model?: string
  tokens: number
  time: number
}): ReactNode {
  const { copied, onCopy } = useClipboardCopy(text)
  const clock = formatMessageClock(time)
  const detail = [
    model,
    tokens > 0 ? tt('projects.session.usage', { tokens: formatCompactTokens(tokens) }) : undefined,
  ].filter(Boolean).join(' · ')
  if (text === '' && tokens === 0 && clock === '') return null
  return (
    <div className={css.msgFooter} data-ssh-session-footer="">
      {text !== '' && (
        <Tooltip label={copied ? tt('projects.session.copied') : tt('projects.session.copy')} side="top">
          <button
            type="button"
            className={css.msgAction}
            aria-label={copied ? tt('projects.session.copied') : tt('projects.session.copy')}
            onClick={onCopy}
          >
            {copied ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
          </button>
        </Tooltip>
      )}
      {tokens > 0 && (
        <span className={css.msgFooterMeta} title={detail}>
          <IconDatabaseOutlineRegular size={14} />
          <span>{tt('projects.session.usage', { tokens: formatCompactTokens(tokens) })}</span>
        </span>
      )}
      {clock !== '' && <span className={css.msgFooterMeta}>{clock}</span>}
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
}

/** Only the last assistant item of each turn carries the turn footer, mirroring the native conversation. */
function turnFooterMap(items: readonly RemoteSessionItem[]): Map<number, TurnFooter> {
  const result = new Map<number, TurnFooter>()
  let run: RemoteSessionItem[] = []
  const flush = (): void => {
    if (run.length === 0) return
    let tail: RemoteSessionItem | undefined
    let tokens = 0
    for (const entry of run) {
      if (entry.kind !== 'assistant') continue
      tail = entry
      tokens += usageTotal(entry.usage)
    }
    if (tail !== undefined) result.set(tail.seq, { tokens, time: tail.time, model: tail.model })
    run = []
  }
  for (const item of items) {
    const previousTurn = run[run.length - 1]?.turn
    if (run.length > 0 && previousTurn !== undefined && item.turn !== undefined && previousTurn !== item.turn) {
      flush()
    }
    run.push(item)
  }
  flush()
  return result
}

function SessionItemCard({
  alias, sessionId, cwd, item, footer, markdownLabels, pathImages,
}: {
  alias: string
  sessionId: string | null
  cwd: string
  item: RemoteSessionItem
  footer?: TurnFooter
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
            <RemoteImageGallery alias={alias} sessionId={sessionId} cwd={cwd} images={item.images!} align="end" />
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

  if (item.kind === 'context') {
    return (
      <div className={css.msgAssistant} data-ssh-session-item-kind="context">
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

  const members = itemMembers(item)
  return (
    <div className={css.msgAssistant} data-ssh-session-item-kind="assistant">
      {members.length > 0 && (
        <ProcessGroup
          members={members}
          alias={alias}
          sessionId={sessionId}
          cwd={cwd}
          markdownLabels={markdownLabels}
        />
      )}

      {item.images !== undefined && item.images.length > 0 && (
        <RemoteImageGallery alias={alias} sessionId={sessionId} cwd={cwd} images={item.images} align="start" />
      )}

      {item.text !== '' && (
        <div className={css.assistantMarkdown}>
          <MarkdownText text={item.text} labels={markdownLabels} pathImages={pathImages} />
        </div>
      )}

      {footer !== undefined && (
        <AssistantFooter text={item.text} model={footer.model} tokens={footer.tokens} time={footer.time} />
      )}
    </div>
  )
}

function StreamingTurnCard({
  turn, alias, sessionId, cwd, markdownLabels,
}: {
  turn: StreamingTurnState
  alias: string
  sessionId: string | null
  cwd: string
  markdownLabels: MarkdownLabels
}): ReactNode {
  const members: ProcessMember[] = []
  if (turn.reasoning !== '') {
    members.push({ key: 'stream:reasoning', kind: 'reasoning', reasoning: turn.reasoning })
  }
  turn.tools.forEach((tool, index) => {
    members.push({
      key: `stream:${tool.callId ?? tool.name}:${index}`,
      kind: 'tool',
      tool: {
        callId: tool.callId ?? `${tool.name}:${index}`,
        name: tool.name,
        arguments: tool.arguments,
        output: tool.output,
        isError: tool.isError,
      },
      pending: !tool.done,
    })
  })
  return (
    <>
      <div className={css.userRow} data-ssh-session-item-kind="user-pending">
        <div className={css.userStack}>
          {turn.prompt !== '' && (
            <UserMessageBubble className={css.userBubble}>{turn.prompt}</UserMessageBubble>
          )}
          {turn.images !== undefined && turn.images.length > 0 && (
            <div className={css.userImages} data-ssh-stream-images="">
              {turn.images.map(image => (
                <img
                  key={image.id}
                  className={css.userImageThumb}
                  src={`data:${image.mediaType};base64,${image.dataBase64}`}
                  alt={image.name ?? tt('projects.session.image')}
                />
              ))}
            </div>
          )}
        </div>
      </div>
      <div className={css.msgAssistant} data-ssh-session-item-kind="assistant-streaming">
        {members.length > 0 && (
          <ProcessGroup
            members={members}
            alias={alias}
            sessionId={sessionId}
            cwd={cwd}
            markdownLabels={markdownLabels}
            streaming
          />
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
      <span className={css.runningGlyph} aria-hidden="true">
        <FishLogo size={16} />
      </span>
      <TextShimmer className={css.runningLabel}>{label}</TextShimmer>
    </div>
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

  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel,
      copiedLabel,
      toolbarLabels: { codeLabel, wrapLabel, unwrapLabel },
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
      try { decoded = decodeURIComponent(trimmed) } catch { decoded = trimmed }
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
  const items = active?.items
  const footers = useMemo(() => turnFooterMap(items ?? []), [items])
  const lastSeq = active?.latestSeq
  const streamLen = active?.streamingTurn?.text.length ?? 0
  const streamReasoningLen = active?.streamingTurn?.reasoning.length ?? 0
  const streamToolCount = active?.streamingTurn?.tools.length ?? 0
  const itemCount = active?.items.length ?? 0
  const isRunning = active?.streamingTurn !== null || Boolean(active?.running)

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
            <h2 className={css.remoteTitle}>{active.title || active.projectTitle}</h2>
            <span className={css.deviceChip}>{active.alias}</span>
          </div>
          <div className={css.remotePath} title={active.cwd}>{active.projectTitle} - {active.cwd}</div>
        </div>

        <div className={css.headerControls}>
          <span className={css.syncBadge} title={transportText}>
            <span className={syncStatus.dotClass} aria-hidden="true" />
            <span className={css.syncText}>{syncStatus.text}</span>
          </span>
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
              footer={footers.get(item.seq)}
              markdownLabels={markdownLabels}
              pathImages={pathImages}
            />
          ))}

          {active.streamingTurn !== null && (
            <StreamingTurnCard
              turn={active.streamingTurn}
              alias={active.alias}
              sessionId={active.sessionId}
              cwd={active.cwd || active.projectPath}
              markdownLabels={markdownLabels}
            />
          )}

          {(active.streamingTurn !== null || active.running) && (
            <LiveRunningStatus startTime={active.streamingTurn?.startedAt ?? active.turnStartedAt} />
          )}
        </div>
      </div>

      <RemoteComposer controller={controller} active={active} device={deviceSnap} dshUnavailable={dshUnavailable} />
    </div>
  )
}
