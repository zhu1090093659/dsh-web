/**
 * Native-grade DSH composer capsule for remote SSH sessions, mirroring
 * DSH's InputBar, PermissionSelect, ModelSelect, StatsPills, and ContextMeter.
 */

import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconDatabaseOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconGaugeOutlineRegular,
  IconPlusOutlineMedium,
  IconRefreshOutlineRegular,
  IconSparkleRegular,
  IconTerminalOutlineRegular,
  PermissionIconFullAccessMedium,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyMedium,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteMedium,
  PermissionIconWorkspaceWriteRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  REMOTE_PROMPT_IMAGE_MAX_BYTES,
  REMOTE_PROMPT_IMAGE_MAX_COUNT,
  REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES,
  type RemoteDeviceSnapshot,
  type RemoteModelOption,
  type RemoteProjectFileMatch,
  type RemoteProjectSkill,
  type RemotePromptImageMediaType,
  type RemoteSessionStats,
} from '../../protocol.ts'
import { tt } from '../panel/helpers.ts'
import type { ActiveRemoteSession, RemoteProjectsController, RemoteSubmitMode } from './controller.ts'
import css from './remote-projects.module.css'

type PermissionPreset = 'workspace-write' | 'danger-full-access' | 'read-only'
type OpenPopover = 'none' | 'commands' | 'files' | 'permission' | 'model'

interface ComposerSlashCommand {
  id: string
  code: string
  label: string
  icon: ReactNode
  run: () => void
  skillName?: string
}

type LocaleKey = Parameters<typeof tt>[0]

const PERMISSION_PRESETS: ReadonlyArray<{
  value: PermissionPreset
  labelKey: LocaleKey
  descKey: LocaleKey
  triggerIcon: () => ReactNode
  menuIcon: () => ReactNode
}> = [
  {
    value: 'workspace-write',
    labelKey: 'projects.permission.workspaceWrite',
    descKey: 'projects.permission.workspaceWriteDesc',
    triggerIcon: () => <PermissionIconWorkspaceWriteMedium />,
    menuIcon: () => <PermissionIconWorkspaceWriteRegular />,
  },
  {
    value: 'danger-full-access',
    labelKey: 'projects.permission.fullAccess',
    descKey: 'projects.permission.fullAccessDesc',
    triggerIcon: () => <PermissionIconFullAccessMedium />,
    menuIcon: () => <PermissionIconFullAccessRegular />,
  },
  {
    value: 'read-only',
    labelKey: 'projects.permission.readOnly',
    descKey: 'projects.permission.readOnlyDesc',
    triggerIcon: () => <PermissionIconReadOnlyMedium />,
    menuIcon: () => <PermissionIconReadOnlyRegular />,
  },
]

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'max'] as const
const CONTEXT_RING_RADIUS = 5.5
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS

function formatEffortLabel(effort: string | undefined): string {
  if (effort === undefined || effort.trim() === '') return ''
  const lower = effort.trim().toLowerCase()
  if (lower === 'xhigh') return 'XHigh'
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

function formatCompactTokens(value: number): string {
  if (value < 1_000) return String(Math.round(value))
  const scale = (n: number): string => (n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10))
  if (value < 1_000_000) return `${scale(value / 1_000)}K`
  return `${scale(value / 1_000_000)}M`
}

function formatImageBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`
  return `${Math.round(bytes / 1024)} KB`
}

function normalizeImageMediaType(raw: string): RemotePromptImageMediaType | undefined {
  const lower = raw.trim().toLowerCase()
  if (lower === 'image/jpg') return 'image/jpeg'
  if (lower === 'image/png' || lower === 'image/jpeg' || lower === 'image/webp' || lower === 'image/gif') {
    return lower
  }
  return undefined
}

function readFileAsBase64(file: File): Promise<{ dataBase64: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : ''
      const comma = raw.indexOf(',')
      if (comma < 0) {
        reject(new Error('invalid image data'))
        return
      }
      resolve({ dataBase64: raw.slice(comma + 1), bytes: file.size })
    }
    reader.onerror = () => { reject(reader.error ?? new Error('failed to read image')) }
    reader.readAsDataURL(file)
  })
}

function extractActiveAtQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const match = /(?:^|\s)@([^\s@]{0,80})$/.exec(before)
  if (match === null) return null
  const atIndex = before.lastIndexOf('@')
  if (atIndex < 0) return null
  return { start: atIndex, query: match[1] ?? '' }
}

function FileGlyph(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <path d="M9 2.5V6h3.5" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
    </svg>
  )
}

function SendArrowIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path
        d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z"
        fill="currentColor"
      />
    </svg>
  )
}

function StopSquareIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
    </svg>
  )
}

function ContextRing({
  used,
  windowSize,
}: {
  used: number
  windowSize: number
}): ReactNode {
  const ratio = Math.min(1, Math.max(0, used / windowSize))
  const pct = Math.min(100, Math.max(1, Math.round(ratio * 100)))
  const offset = CONTEXT_RING_CIRCUMFERENCE * (1 - ratio)
  const toneClass = pct >= 90 ? css.contextRingDanger : pct >= 75 ? css.contextRingWarn : css.contextRingNormal
  const title = tt('projects.session.statsContextTitle', {
    used: formatCompactTokens(used),
    total: formatCompactTokens(windowSize),
    pct,
  })
  return (
    <span className={css.statsPill} title={title} data-ssh-context-meter="">
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className={toneClass}>
        <circle
          cx="7"
          cy="7"
          r={CONTEXT_RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.22"
          strokeWidth="2"
        />
        <circle
          cx="7"
          cy="7"
          r={CONTEXT_RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
          strokeDashoffset={offset}
          strokeLinecap="round"
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span>{pct}%</span>
    </span>
  )
}

function ComposerStatsDock({
  stats,
  contextWindowFallback,
}: {
  stats: RemoteSessionStats | undefined
  contextWindowFallback: number | undefined
}): ReactNode {
  if (stats === undefined) {
    return <div className={css.composerStatsDock} data-ssh-composer-dock="" />
  }
  const uncached = stats.uncachedInputTokens ?? 0
  const output = stats.outputTokens ?? 0
  const cacheRead = stats.cacheReadTokens ?? 0
  const cacheWrite = stats.cacheWriteTokens ?? 0
  const totalTokens = uncached + output + cacheRead + cacheWrite
  const totalInput = uncached + cacheRead + cacheWrite
  const cacheHitPct = totalInput > 0 && cacheRead > 0
    ? Math.round((cacheRead / totalInput) * 100)
    : null
  const speedTps = stats.decodeMs !== undefined && stats.decodeMs >= 200
    && stats.decodeTokens !== undefined && stats.decodeTokens > 0
    ? Math.round((stats.decodeTokens * 1000) / stats.decodeMs)
    : stats.lastDurationMs !== undefined && stats.lastDurationMs >= 200
      && stats.lastOutputTokens !== undefined && stats.lastOutputTokens > 0
      ? Math.round((stats.lastOutputTokens * 1000) / stats.lastDurationMs)
      : null
  const ctxWindow = stats.contextWindow ?? contextWindowFallback
  const showContext = stats.contextTokens !== undefined && stats.contextTokens > 0
    && ctxWindow !== undefined && ctxWindow > 0

  return (
    <div className={css.composerStatsDock} data-ssh-composer-dock="">
      {(stats.turns > 0 || stats.steps > 0) && (
        <span className={css.statsPill}>
          <IconGaugeOutlineRegular size={14} />
          <span>{tt('projects.session.statsTurnsSteps', { turns: stats.turns, steps: stats.steps })}</span>
          {speedTps !== null && (
            <>
              <span className={css.statsSep} aria-hidden="true">·</span>
              <span>{tt('projects.session.statsSpeed', { tps: speedTps })}</span>
            </>
          )}
        </span>
      )}

      {totalTokens > 0 && (
        <span className={css.statsPill}>
          <IconDatabaseOutlineRegular size={14} />
          <span>{tt('projects.session.statsTokens', { tokens: formatCompactTokens(totalTokens) })}</span>
          {cacheHitPct !== null && (
            <>
              <span className={css.statsSep} aria-hidden="true">·</span>
              <span>{tt('projects.session.statsCacheHit', { pct: cacheHitPct })}</span>
            </>
          )}
        </span>
      )}

      {showContext && (
        <ContextRing used={stats.contextTokens!} windowSize={ctxWindow!} />
      )}
    </div>
  )
}

export interface RemoteComposerProps {
  controller: RemoteProjectsController
  active: ActiveRemoteSession
  device: RemoteDeviceSnapshot | undefined
  dshUnavailable: boolean
}

export function RemoteComposer({
  controller,
  active,
  device,
  dshUnavailable,
}: RemoteComposerProps): ReactNode {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [popover, setPopover] = useState<OpenPopover>('none')
  const [highlightIdx, setHighlightIdx] = useState(0)
  const [atContext, setAtContext] = useState<{ start: number; query: string } | null>(null)
  const [fileResults, setFileResults] = useState<RemoteProjectFileMatch[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [remoteSkills, setRemoteSkills] = useState<RemoteProjectSkill[]>([])
  const [imageNotice, setImageNotice] = useState<string | null>(null)
  const [skillsTick, setSkillsTick] = useState(0)
  const skillsKeyRef = useRef('')
  const skillsLoadedAtRef = useRef(0)
  const popoverRef = useRef<OpenPopover>('none')

  const streaming = active.streamingTurn !== null
  const running = streaming || active.running
  const locked = dshUnavailable
  const isDraftHero = active.sessionId === null && active.items.length === 0

  useEffect(() => {
    let cancelled = false
    const key = `${active.alias}\0${active.cwd || active.projectPath}`
    if (skillsKeyRef.current !== key) {
      skillsKeyRef.current = key
      setRemoteSkills([])
      setImageNotice(null)
      skillsLoadedAtRef.current = 0
    }
    void controller.listRemoteProjectSkills().then((list) => {
      if (cancelled) return
      skillsLoadedAtRef.current = Date.now()
      setRemoteSkills(list)
    }).catch(() => {
      if (cancelled) return
      skillsLoadedAtRef.current = 0
    })
    return () => { cancelled = true }
  }, [controller, active.alias, active.cwd, active.projectPath, skillsTick])

  // Re-probe remote skills when the slash menu opens after a failed or stale attempt.
  useEffect(() => {
    if (
      popover === 'commands'
      && popoverRef.current !== 'commands'
      && (skillsLoadedAtRef.current === 0 || Date.now() - skillsLoadedAtRef.current > 30_000)
    ) {
      setSkillsTick(tick => tick + 1)
    }
    popoverRef.current = popover
  }, [popover])

  // Auto-grow borderless textarea smoothly without a native resize drag handle.
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (el === null) return
    const floor = isDraftHero ? 52 : 36
    el.style.height = 'auto'
    const next = el.scrollHeight > 0 ? Math.max(floor, Math.min(336, el.scrollHeight)) : floor
    el.style.height = `${next}px`
  }, [active.draftPrompt, isDraftHero])

  // Dismiss any floating popover on outside pointerdown or Escape.
  useEffect(() => {
    if (popover === 'none') return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target !== null && rootRef.current?.contains(target)) return
      setPopover('none')
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setPopover('none')
        textareaRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [popover])

  // Debounced remote project file lookup while @ mention popover is open.
  useEffect(() => {
    if (popover !== 'files' || dshUnavailable) return
    let cancelled = false
    setFilesLoading(true)
    const timer = setTimeout(() => {
      void controller.searchProjectFiles(atContext?.query ?? '').then((list) => {
        if (cancelled) return
        setFileResults(list)
        setHighlightIdx(0)
        setFilesLoading(false)
      })
    }, 90)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [popover, atContext?.query, controller, dshUnavailable])

  const models = useMemo<RemoteModelOption[]>(() => {
    const list = [...(device?.models ?? [])]
    if (active.provider && active.model && !list.some(m => m.provider === active.provider && m.id === active.model)) {
      list.unshift({ provider: active.provider, id: active.model, name: active.model })
    }
    return list
  }, [device?.models, active.provider, active.model])

  const matchedModel = useMemo(
    () => models.find(m => m.id === active.model && (active.provider === undefined || m.provider === active.provider)),
    [models, active.model, active.provider],
  )

  const modelGroups = useMemo(() => {
    const grouped = new Map<string, { label: string; items: RemoteModelOption[] }>()
    for (const item of models) {
      const group = grouped.get(item.provider) ?? {
        label: item.providerName ?? item.provider,
        items: [],
      }
      group.items.push(item)
      grouped.set(item.provider, group)
    }
    return [...grouped.entries()]
  }, [models])

  const effortOptions = useMemo(() => {
    if (matchedModel?.reasoningEfforts !== undefined && matchedModel.reasoningEfforts.length > 0) {
      return matchedModel.reasoningEfforts
    }
    return [...DEFAULT_EFFORTS]
  }, [matchedModel])

  const activePermission = PERMISSION_PRESETS.find(p => p.value === active.permissionMode) ?? PERMISSION_PRESETS[0]!

  const slashCommands = useMemo(() => {
    const localCommands: ComposerSlashCommand[] = [
      {
        id: 'at-file',
        code: '@',
        label: tt('projects.composer.cmdAtFile'),
        icon: <IconFolderOpenOutlineRegular size={14} />,
        run: () => {
          const el = textareaRef.current
          const cur = active.draftPrompt
          const stripped = cur.startsWith('/') ? '' : cur
          const sep = stripped !== '' && !/\s$/.test(stripped) ? ' ' : ''
          const next = `${stripped}${sep}@`
          controller.setDraftPrompt(next)
          setAtContext({ start: next.length - 1, query: '' })
          setPopover('files')
          setHighlightIdx(0)
          requestAnimationFrame(() => {
            el?.focus()
            el?.setSelectionRange(next.length, next.length)
          })
        },
      },
      {
        id: 'new',
        code: '/new',
        label: tt('projects.composer.cmdNewSession'),
        icon: <IconSparkleRegular size={14} />,
        run: () => {
          setPopover('none')
          controller.startNewRemoteSession({
            alias: active.alias,
            projectPath: active.projectPath,
            projectTitle: active.projectTitle,
          })
        },
      },
      ...(active.sessionId !== null ? [{
        id: 'refresh',
        code: '/refresh',
        label: tt('projects.composer.cmdRefresh'),
        icon: <IconRefreshOutlineRegular size={14} />,
        run: () => {
          setPopover('none')
          controller.setDraftPrompt('')
          void controller.refreshActiveSession()
        },
      }] : []),
      {
        id: 'terminal',
        code: '/terminal',
        label: tt('projects.composer.cmdTerminal'),
        icon: <IconTerminalOutlineRegular size={14} />,
        run: () => {
          setPopover('none')
          controller.setDraftPrompt('')
          controller.openTerminalForDevice(active.alias)
        },
      },
    ]
    const trimmed = active.draftPrompt.trim()
    const slashMode = trimmed.startsWith('/')
    const query = slashMode ? trimmed.slice(1).toLowerCase() : ''
    const localFiltered = slashMode
      ? localCommands.filter(cmd => cmd.code.toLowerCase().includes(trimmed.toLowerCase()) || cmd.label.toLowerCase().includes(query))
      : localCommands
    const localCodes = new Set(localCommands.map(cmd => cmd.code))
    const skillCommands: ComposerSlashCommand[] = remoteSkills
      .filter(skill => skill.userInvocable !== false && !localCodes.has(`/${skill.name}`))
      .filter((skill) => {
        if (query === '') return true
        return skill.name.toLowerCase().includes(query) || skill.description.toLowerCase().includes(query)
      })
      .map(skill => ({
        id: `skill:${skill.name}`,
        code: `/${skill.name}`,
        label: skill.description,
        icon: <IconSparkleRegular size={14} />,
        skillName: skill.name,
        run: () => {
          const el = textareaRef.current
          const cur = active.draftPrompt
          const caret = el?.selectionStart ?? cur.length
          const slashQuery = /^\/([^\s]*)\s*$/.exec(cur)
          let next: string
          let nextCaret: number
          if (slashQuery !== null) {
            next = `/${skill.name} `
            nextCaret = next.length
          } else {
            const before = cur.slice(0, caret)
            const after = cur.slice(caret)
            const sep = before !== '' && !/\s$/.test(before) ? ' ' : ''
            const insert = `${sep}/${skill.name} `
            next = `${before}${insert}${after}`
            nextCaret = before.length + insert.length
          }
          controller.setDraftPrompt(next)
          setAtContext(null)
          setPopover('none')
          requestAnimationFrame(() => {
            el?.focus()
            el?.setSelectionRange(nextCaret, nextCaret)
          })
        },
      }))
    return [...localFiltered, ...skillCommands]
  }, [active.alias, active.draftPrompt, active.projectPath, active.projectTitle, active.sessionId, controller, remoteSkills])

  const insertFileMention = useCallback((filePath: string): void => {
    const el = textareaRef.current
    const text = active.draftPrompt
    const caret = el?.selectionStart ?? text.length
    let next: string
    let nextCaret: number
    if (atContext !== null) {
      const prefix = text.slice(0, atContext.start)
      const suffix = text.slice(caret)
      const token = `@${filePath} `
      next = `${prefix}${token}${suffix}`
      nextCaret = prefix.length + token.length
    } else {
      const sep = text !== '' && !/\s$/.test(text) ? ' ' : ''
      next = `${text}${sep}@${filePath} `
      nextCaret = next.length
    }
    controller.setDraftPrompt(next)
    setAtContext(null)
    setPopover('none')
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(nextCaret, nextCaret)
    })
  }, [active.draftPrompt, atContext, controller])

  const addPastedImages = async (
    files: ReadonlyArray<{ file: File; mediaType: RemotePromptImageMediaType }>,
  ): Promise<void> => {
    const existing = controller.getSnapshot().activeSession?.draftImages ?? []
    const remainingCount = REMOTE_PROMPT_IMAGE_MAX_COUNT - existing.length
    let notice: string | null = null
    if (remainingCount <= 0) {
      setImageNotice(tt('projects.composer.imageTooMany', { count: REMOTE_PROMPT_IMAGE_MAX_COUNT }))
      return
    }
    let totalBytes = existing.reduce((sum, image) => sum + image.bytes, 0)
    const accepted: Array<{ file: File; mediaType: RemotePromptImageMediaType }> = []
    for (const entry of files) {
      if (accepted.length >= remainingCount) {
        notice = tt('projects.composer.imageTooMany', { count: REMOTE_PROMPT_IMAGE_MAX_COUNT })
        break
      }
      if (entry.file.size > REMOTE_PROMPT_IMAGE_MAX_BYTES) {
        notice = tt('projects.composer.imageTooLarge', { size: formatImageBytes(REMOTE_PROMPT_IMAGE_MAX_BYTES) })
        continue
      }
      if (totalBytes + entry.file.size > REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES) {
        notice = tt('projects.composer.imageTotalTooLarge', {
          size: formatImageBytes(REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES),
        })
        break
      }
      accepted.push(entry)
      totalBytes += entry.file.size
    }
    if (accepted.length === 0) {
      if (notice !== null) setImageNotice(notice)
      return
    }
    try {
      const payload = await Promise.all(accepted.map(async (entry) => {
        const { dataBase64, bytes } = await readFileAsBase64(entry.file)
        return {
          mediaType: entry.mediaType,
          ...(entry.file.name !== '' ? { name: entry.file.name } : {}),
          dataBase64,
          bytes,
        }
      }))
      setImageNotice(null)
      controller.appendDraftImages(payload)
    } catch (error) {
      setImageNotice(tt('projects.composer.imageReadFailed', {
        error: error instanceof Error ? error.message : String(error),
      }))
      return
    }
    if (notice !== null) setImageNotice(notice)
  }

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (locked) return
    const items = event.clipboardData?.items
    if (items === undefined || items === null) return
    const files: Array<{ file: File; mediaType: RemotePromptImageMediaType }> = []
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue
      const mediaType = normalizeImageMediaType(item.type)
      if (mediaType === undefined) continue
      const file = item.getAsFile()
      if (file === null) continue
      files.push({ file, mediaType })
    }
    if (files.length === 0) return
    event.preventDefault()
    setImageNotice(null)
    void addPastedImages(files)
  }

  const handleDraftChange = (nextText: string, caretPos: number): void => {
    controller.setDraftPrompt(nextText)
    if (nextText.startsWith('/') && !nextText.includes(' ') && !nextText.includes('\n')) {
      setPopover('commands')
      setHighlightIdx(0)
      setAtContext(null)
      return
    }
    const foundAt = extractActiveAtQuery(nextText, caretPos)
    if (foundAt !== null) {
      setAtContext(foundAt)
      setPopover('files')
      return
    }
    if (popover !== 'none') {
      setPopover('none')
      setAtContext(null)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return

    if (popover === 'commands' && slashCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setHighlightIdx(i => (i + 1) % slashCommands.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlightIdx(i => (i - 1 + slashCommands.length) % slashCommands.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        slashCommands[Math.min(highlightIdx, slashCommands.length - 1)]?.run()
        return
      }
    }

    if (popover === 'files' && fileResults.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setHighlightIdx(i => (i + 1) % fileResults.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlightIdx(i => (i - 1 + fileResults.length) % fileResults.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const picked = fileResults[Math.min(highlightIdx, fileResults.length - 1)]
        if (picked !== undefined) insertFileMention(picked.path)
        return
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (!locked && (active.draftPrompt.trim() !== '' || active.draftImages.length > 0)) {
        setPopover('none')
        const mode: RemoteSubmitMode = running && (event.metaKey || event.ctrlKey) ? 'steer' : 'queue'
        controller.sendPrompt(undefined, mode)
      }
    }
  }

  const resolvedProvider = active.provider ?? matchedModel?.provider
  const modelBaseName = matchedModel?.name ?? active.model ?? tt('projects.composer.modelDefault')
  const modelLabel = matchedModel?.providerName !== undefined
    && matchedModel.providerName !== ''
    && !modelBaseName.includes(matchedModel.providerName)
    ? `${modelBaseName} · ${matchedModel.providerName}`
    : modelBaseName
  const effortLabel = formatEffortLabel(active.reasoningEffort)
  const draftEmpty = active.draftPrompt.trim() === '' && active.draftImages.length === 0
  const canSend = !locked && !draftEmpty
  const sendLabel = running ? tt('projects.session.sendQueueHint') : tt('projects.session.send')
  const redetecting = controller.getSnapshot().syncingAliases.has(active.alias)

  return (
    <div ref={rootRef} className={css.composerDockRoot} data-ssh-remote-composer="">
      {dshUnavailable && (
        <div className={css.composerNotice} role="status">
          <span className={css.composerNoticeText}>{tt('projects.session.noRemoteDsh')}</span>
          <span className={css.composerNoticeActions}>
            <button
              type="button"
              className={css.composerNoticeAction}
              data-ssh-configure-dsh=""
              onClick={() => { controller.openSshHostsManager('projects') }}
            >
              {tt('projects.session.configureRemoteDsh')}
            </button>
            <button
              type="button"
              className={css.composerNoticeAction}
              data-ssh-redetect-dsh=""
              disabled={redetecting}
              onClick={() => { void controller.syncDevices({ alias: active.alias, force: true }) }}
            >
              {redetecting ? tt('projects.status.syncing') : tt('projects.session.redetectRemoteDsh')}
            </button>
          </span>
        </div>
      )}
      {imageNotice !== null && (
        <div className={css.composerNotice} role="alert" data-ssh-composer-image-error="">{imageNotice}</div>
      )}
      {active.queuedPrompts.length > 0 && (
        <div className={css.queueDock} data-ssh-queue-dock="">
          <div className={css.queueDockTitle} data-ssh-queue-count="">
            {tt('projects.composer.queueCount', { n: active.queuedPrompts.length })}
          </div>
          {active.queuedPrompts.map(item => (
            <div key={item.id} className={css.queueRow} data-ssh-queued-prompt={item.id}>
              <span className={css.queuePreview}>
                {item.prompt !== '' ? item.prompt : tt('projects.composer.queueImage')}
              </span>
              {item.images.length > 0 && (
                <span className={css.queueMeta}>
                  {tt('projects.composer.queueImageCount', { count: item.images.length })}
                </span>
              )}
              <button
                type="button"
                className={css.queueAction}
                aria-label={tt('projects.composer.queueSteer')}
                disabled={locked}
                data-ssh-queue-steer={item.id}
                onMouseDown={(e) => { e.preventDefault() }}
                onClick={() => { controller.steerQueuedPrompt(item.id) }}
              >
                {tt('projects.composer.queueSteer')}
              </button>
              <button
                type="button"
                className={css.queueAction}
                aria-label={tt('projects.composer.queueRemove')}
                disabled={locked}
                data-ssh-queue-remove={item.id}
                onMouseDown={(e) => { e.preventDefault() }}
                onClick={() => { controller.removeQueuedPrompt(item.id) }}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div
        className={css.composerCapsule}
        data-composer-card=""
        onMouseDown={(event) => {
          const target = event.target as HTMLElement | null
          if (target !== null && target.closest('button, [role="menu"], [role="listbox"], textarea') === null) {
            event.preventDefault()
            if (popover === 'permission' || popover === 'model') {
              setPopover('none')
            }
            textareaRef.current?.focus()
          }
        }}
      >
        {(popover === 'commands' || popover === 'files') && (
          <div className={css.composerOverlayAnchor}>
            <div className={css.composerPopup} role="listbox" data-ssh-composer-popup={popover}>
              {popover === 'commands' ? (
                slashCommands.length === 0 ? (
                  <div className={css.menuEmpty}>{tt('projects.composer.commandsEmpty')}</div>
                ) : (
                  slashCommands.map((cmd, idx) => (
                    <button
                      key={cmd.id}
                      type="button"
                      role="option"
                      aria-selected={idx === highlightIdx}
                      className={idx === highlightIdx ? `${css.popupOption} ${css.popupOptionActive}` : css.popupOption}
                      data-ssh-composer-option={cmd.code}
                      data-ssh-composer-skill={cmd.skillName}
                      onMouseEnter={() => { setHighlightIdx(idx) }}
                      onMouseDown={(e) => { e.preventDefault() }}
                      onClick={() => { cmd.run() }}
                    >
                      <span className={css.popupOptionIcon}>{cmd.icon}</span>
                      <span className={css.popupOptionCode}>{cmd.code}</span>
                      <span className={css.popupOptionDesc}>{cmd.label}</span>
                    </button>
                  ))
                )
              ) : filesLoading ? (
                <div className={css.menuEmpty}>{tt('projects.composer.filesLoading')}</div>
              ) : fileResults.length === 0 ? (
                <div className={css.menuEmpty}>{tt('projects.composer.filesEmpty')}</div>
              ) : (
                fileResults.map((file, idx) => (
                  <button
                    key={file.path}
                    type="button"
                    role="option"
                    aria-selected={idx === highlightIdx}
                    className={idx === highlightIdx ? `${css.popupOption} ${css.popupOptionActive}` : css.popupOption}
                    onMouseEnter={() => { setHighlightIdx(idx) }}
                    onMouseDown={(e) => { e.preventDefault() }}
                    onClick={() => { insertFileMention(file.path) }}
                  >
                    <span className={css.popupOptionIcon}>
                      {file.kind === 'dir' ? <IconFolderOpenOutlineRegular size={14} /> : <FileGlyph />}
                    </span>
                    <span className={css.popupOptionPath}>{file.path}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {active.draftImages.length > 0 && (
          <div className={css.composerImages} data-ssh-composer-images="">
            {active.draftImages.map(image => (
              <span key={image.id} className={css.composerImageItem} data-ssh-composer-image={image.id}>
                <img
                  className={css.composerImageThumb}
                  src={`data:${image.mediaType};base64,${image.dataBase64}`}
                  alt={image.name ?? tt('projects.session.image')}
                />
                <button
                  type="button"
                  className={css.composerImageRemove}
                  aria-label={tt('projects.composer.removeImage')}
                  data-ssh-composer-image-remove={image.id}
                  disabled={locked}
                  onMouseDown={(e) => { e.preventDefault() }}
                  onClick={() => {
                    setImageNotice(null)
                    controller.removeDraftImage(image.id)
                  }}
                >
                  <IconCloseOutlineRegular size={12} />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className={css.composerScroll}>
          <textarea
            ref={textareaRef}
            rows={1}
            className={css.composerTextarea}
            value={active.draftPrompt}
            placeholder={dshUnavailable
              ? tt('projects.session.noRemoteDshPlaceholder')
              : tt('projects.session.promptPlaceholder', { alias: active.alias, project: active.projectTitle })}
            disabled={locked}
            onMouseDown={() => {
              if (popover === 'permission' || popover === 'model') setPopover('none')
            }}
            onFocus={() => {
              if (popover === 'permission' || popover === 'model') setPopover('none')
            }}
            onChange={(e) => { handleDraftChange(e.target.value, e.target.selectionStart ?? e.target.value.length) }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
          />
        </div>

        <div className={css.composerRow}>
          <div className={css.composerTools}>
            <Tooltip label={tt('projects.composer.commands')} side="top" delayMs={500} portal>
              <button
                type="button"
                className={css.composerAddBtn}
                aria-label={tt('projects.composer.commands')}
                aria-haspopup="listbox"
                aria-expanded={popover === 'commands'}
                disabled={locked}
                data-ssh-composer-add=""
                onMouseDown={(e) => { e.preventDefault() }}
                onClick={() => {
                  setHighlightIdx(0)
                  setPopover(p => (p === 'commands' ? 'none' : 'commands'))
                }}
              >
                <IconPlusOutlineMedium size={14} />
              </button>
            </Tooltip>

            <div className={css.composerChipAnchor}>
              <button
                type="button"
                className={css.composerPermTrigger}
                aria-label={tt('projects.session.permissionMode')}
                aria-haspopup="menu"
                aria-expanded={popover === 'permission'}
                disabled={locked}
                data-ssh-composer-permission=""
                onMouseDown={(e) => { e.preventDefault() }}
                onClick={() => { setPopover(p => (p === 'permission' ? 'none' : 'permission')) }}
              >
                <span className={css.composerPermIcon} aria-hidden="true">
                  {activePermission.triggerIcon()}
                </span>
                <span className={css.composerChipLabel}>{tt(activePermission.labelKey)}</span>
                <IconChevronDownOutlineRegular
                  size={12}
                  className={popover === 'permission' ? `${css.composerChevron} ${css.composerChevronOpen}` : css.composerChevron}
                />
              </button>

              {popover === 'permission' && (
                <div
                  role="menu"
                  className={`${css.composerPopover} ${css.composerPopoverLeft}`}
                  data-ssh-permission-menu=""
                >
                  {PERMISSION_PRESETS.map(preset => {
                    const selected = active.permissionMode === preset.value
                    return (
                      <button
                        key={preset.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                        onClick={() => {
                          controller.setPermissionMode(preset.value)
                          setPopover('none')
                          textareaRef.current?.focus()
                        }}
                      >
                        <span className={css.popoverRowIcon} aria-hidden="true">{preset.menuIcon()}</span>
                        <span className={css.popoverRowText}>
                          <span className={css.popoverRowTitle}>{tt(preset.labelKey)}</span>
                          <span className={css.popoverRowDesc}>{tt(preset.descKey)}</span>
                        </span>
                        <span className={css.popoverRowCheck} aria-hidden="true">
                          {selected && <IconCheckOutlineRegular size={14} />}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          <div className={css.composerTrailing}>
            <div className={css.composerChipAnchor}>
              <button
                type="button"
                className={css.composerModelTrigger}
                aria-label={tt('projects.composer.modelAria')}
                aria-haspopup="menu"
                aria-expanded={popover === 'model'}
                disabled={locked}
                data-ssh-composer-model=""
                onMouseDown={(e) => { e.preventDefault() }}
                onClick={() => { setPopover(p => (p === 'model' ? 'none' : 'model')) }}
              >
                <span className={css.composerModelName}>{modelLabel}</span>
                {effortLabel !== '' && (
                  <span className={css.composerModelEffort}>{effortLabel}</span>
                )}
                <IconChevronDownOutlineRegular
                  size={12}
                  className={popover === 'model' ? `${css.composerChevron} ${css.composerChevronOpen}` : css.composerChevron}
                />
              </button>

              {popover === 'model' && (
                <div
                  role="menu"
                  className={`${css.composerPopover} ${css.composerPopoverRight} ${css.composerModelPopover}`}
                  data-ssh-model-menu=""
                >
                  {resolvedProvider && active.model && (
                    <>
                      <div className={css.menuSectionTitle}>{tt('projects.composer.effortSection')}</div>
                      <div className={css.effortPills}>
                        {effortOptions.map(eff => {
                          const selected = (active.reasoningEffort ?? '').toLowerCase() === eff.toLowerCase()
                          return (
                            <button
                              key={eff}
                              type="button"
                              className={selected ? `${css.effortPill} ${css.effortPillActive}` : css.effortPill}
                              onClick={() => {
                                controller.setModelSelection({
                                  provider: resolvedProvider,
                                  model: active.model!,
                                  reasoningEffort: eff,
                                })
                              }}
                            >
                              {formatEffortLabel(eff)}
                            </button>
                          )
                        })}
                      </div>
                      <div className={css.menuDivider} />
                    </>
                  )}

                  <div className={css.menuSectionTitle}>{tt('projects.composer.modelSection')}</div>
                  {modelGroups.length === 0 ? (
                    <div className={css.menuEmpty}>{tt('projects.composer.noModels')}</div>
                  ) : (
                    <div className={css.modelScroll}>
                      {modelGroups.map(([providerId, group]) => (
                        <div key={providerId}>
                          <div className={css.modelGroupTitle}>{group.label}</div>
                          {group.items.map(opt => {
                            const selected = active.model === opt.id && (active.provider === undefined || active.provider === opt.provider)
                            return (
                              <button
                                key={`${opt.provider}:${opt.id}`}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                                onClick={() => {
                                  const nextEffort = opt.reasoningEfforts !== undefined && opt.reasoningEfforts.length > 0
                                    ? (active.reasoningEffort && opt.reasoningEfforts.includes(active.reasoningEffort)
                                        ? active.reasoningEffort
                                        : opt.reasoningEfforts[opt.reasoningEfforts.length - 1])
                                    : active.reasoningEffort
                                  controller.setModelSelection({
                                    provider: opt.provider,
                                    model: opt.id,
                                    reasoningEffort: nextEffort,
                                  })
                                  setPopover('none')
                                  textareaRef.current?.focus()
                                }}
                              >
                                <span className={css.popoverRowText}>
                                  <span className={css.popoverRowTitle}>{opt.name}</span>
                                </span>
                                {opt.contextWindow !== undefined && (
                                  <span className={css.menuItemMeta}>{formatCompactTokens(opt.contextWindow)}</span>
                                )}
                                <span className={css.popoverRowCheck} aria-hidden="true">
                                  {selected && <IconCheckOutlineRegular size={14} />}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {running && draftEmpty ? (
              <Tooltip label={tt('projects.session.stop')} side="top" delayMs={500} portal>
                <button
                  type="button"
                  className={css.composerPrimaryBtn}
                  aria-label={tt('projects.session.stop')}
                  data-ssh-composer-stop=""
                  onMouseDown={(e) => { e.preventDefault() }}
                  onClick={() => { controller.cancelActiveTurn() }}
                >
                  <StopSquareIcon />
                </button>
              </Tooltip>
            ) : (
              <Tooltip label={sendLabel} side="top" delayMs={500} portal>
                <button
                  type="button"
                  className={css.composerPrimaryBtn}
                  aria-label={running ? tt('projects.session.sendQueue') : tt('projects.session.send')}
                  disabled={!canSend}
                  data-ssh-composer-send=""
                  onMouseDown={(e) => { e.preventDefault() }}
                  onClick={() => {
                    setPopover('none')
                    controller.sendPrompt()
                  }}
                >
                  <SendArrowIcon />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>

      <ComposerStatsDock
        stats={active.stats}
        contextWindowFallback={active.stats?.contextWindow ?? active.contextWindow ?? matchedModel?.contextWindow}
      />
    </div>
  )
}
