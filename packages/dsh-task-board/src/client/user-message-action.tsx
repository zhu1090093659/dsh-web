import { createElement, useCallback, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { BoardController, ComposeTaskDraft } from '../core/controller.ts'
import { t } from './locales.ts'
import css from './board.module.css'

export const USER_ACTION_CREATE_TASK_ID = 'task-board-create-card'

const DRAFT_TITLE_MAX_CHARS = 80

interface ChatUserNodeLike {
  readonly kind?: string
  readonly data?: {
    readonly messageId?: unknown
    readonly content?: unknown
  }
  readonly messageId?: unknown
  readonly content?: unknown
}

export interface ChatSnapshotLike {
  readonly nodes?: {
    values?(): readonly ChatUserNodeLike[]
  }
  readonly legacy?: {
    readonly nodes?: readonly ChatUserNodeLike[]
  }
}

export interface UserMessageTaskActionProps {
  readonly messageId: unknown
  readonly sessionId?: unknown
  readonly useChat?: <T>(selector: (snapshot: ChatSnapshotLike) => T) => T
}

export type WorkspaceIdResolver = (sessionId: string) => string | undefined

interface SlotsFace {
  inject(name: string, register: () => () => void): () => void
  register(
    options: { name: string; id: string; order: number; label: () => string },
    component: (props: UserMessageTaskActionProps) => ReactNode,
  ): () => void
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.length > 0) parts.push(part)
      continue
    }
    if (typeof part !== 'object' || part === null) continue
    const record = part as { type?: unknown; text?: unknown }
    if ((record.type === 'text' || record.type === undefined) && typeof record.text === 'string' && record.text.length > 0) {
      parts.push(record.text)
    }
  }
  return parts.join('\n').trim()
}

export function extractUserMessageText(snapshot: ChatSnapshotLike | undefined, messageId: unknown): string {
  if (snapshot === undefined || messageId === undefined || messageId === null) return ''
  const target = String(messageId)
  if (target === '') return ''

  const materialized = snapshot.nodes?.values?.()
  if (Array.isArray(materialized)) {
    for (const node of materialized) {
      if (node?.kind !== 'user') continue
      const id = node.data?.messageId ?? node.messageId
      if (id !== undefined && id !== null && String(id) === target) {
        return textFromContent(node.data?.content ?? node.content)
      }
    }
  }

  const legacy = snapshot.legacy?.nodes
  if (Array.isArray(legacy)) {
    for (const node of legacy) {
      if (node?.kind !== 'user') continue
      const id = node.data?.messageId ?? node.messageId
      if (id !== undefined && id !== null && String(id) === target) {
        return textFromContent(node.data?.content ?? node.content)
      }
    }
  }

  return ''
}

export function draftFromUserMessage(text: string, workspaceId?: string): ComposeTaskDraft {
  const normalized = text.trim()
  const firstLine = normalized
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? ''
  const title = firstLine.length > DRAFT_TITLE_MAX_CHARS
    ? `${firstLine.slice(0, DRAFT_TITLE_MAX_CHARS - 1)}…`
    : firstLine
  return {
    title,
    prompt: normalized,
    ...(workspaceId !== undefined && workspaceId !== '' ? { workspaceId } : {}),
  }
}

function resolveSessionWorkspaceId(resolver: WorkspaceIdResolver | undefined, sessionId: unknown): string | undefined {
  if (resolver === undefined || sessionId === undefined || sessionId === null) return undefined
  const id = String(sessionId)
  if (id === '') return undefined
  try {
    const raw = resolver(id)
    return typeof raw === 'string' && raw !== '' ? raw : undefined
  } catch {
    return undefined
  }
}

function TaskActionGlyph(): ReactNode {
  return createElement(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: 15,
      height: 15,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.3',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    createElement('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 1.5 }),
    createElement('path', { d: 'M2 6.5h12M6.5 6.5v7' }),
  )
}

export function registerUserMessageTaskAction(
  ctx: ClientContext,
  controller: Pick<BoardController, 'openNewTaskWithDraft'>,
  resolveWorkspaceId?: WorkspaceIdResolver,
): () => void {
  const slots = (ctx as unknown as { slots?: SlotsFace }).slots
  if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
    return () => {}
  }

  function UserMessageTaskAction({ messageId, sessionId, useChat }: UserMessageTaskActionProps): ReactNode {
    const selector = useCallback(
      (snapshot: ChatSnapshotLike) => extractUserMessageText(snapshot, messageId),
      [messageId],
    )
    const text = typeof useChat === 'function' ? useChat(selector) : ''
    if (text === '') return null
    const label = t('chat.turnIntoTask')
    return createElement(
      'button',
      {
        type: 'button',
        className: css.chatUserAction,
        'aria-label': label,
        title: label,
        'data-dsh-taskboard-action': 'turn-into-task',
        onClick: () => {
          const workspaceId = resolveSessionWorkspaceId(resolveWorkspaceId, sessionId)
          controller.openNewTaskWithDraft(draftFromUserMessage(text, workspaceId))
        },
      },
      createElement(TaskActionGlyph),
    )
  }

  return slots.inject(
    'conversation.chat.user-actions',
    () => slots.register({
      name: 'conversation.chat.user-actions',
      id: USER_ACTION_CREATE_TASK_ID,
      order: 50,
      label: () => t('chat.turnIntoTask'),
    }, UserMessageTaskAction),
  )
}
