/**
 * Routes the New Session hero composer to the hero's selected remote workspace.
 *
 * The official hero composer belongs to the local Workspace flow. While the
 * hero targets a remote device, this capture listener takes over its submit
 * gesture (Enter or the primary send button), extracts the draft and image
 * attachments, clears the local composer, and starts the remote turn on the
 * selected device project instead of creating a local Session. Draft and
 * attachment clearing go through the official SessionInput facade (the same
 * backing face as slot inputActions) so the Lexical document and the input
 * store update together, without touching Lexical private fields.
 */

import type { RemotePromptImageMediaType } from '../../protocol.ts'
import type { RemoteDraftImage, RemoteProjectsController } from './controller.ts'
import { openHeroWorkspaceMenu } from './HeroRemoteWorkspacePicker.tsx'


function readDraftText(input: HTMLElement | null): string {
  if (input === null) return ''
  const inner = typeof input.innerText === 'string' && input.innerText !== ''
    ? input.innerText
    : (input.textContent ?? '')
  return inner.replace(/\u200b/g, '').trim()
}

function collectDraftImageElements(card: HTMLElement): HTMLImageElement[] {
  // The official composer renders each draft attachment preview as an <img> inside its thumbnail button.
  return [...card.querySelectorAll<HTMLImageElement>('img')].filter((image) => {
    const src = image.currentSrc !== '' ? image.currentSrc : image.src
    if (!src.startsWith('blob:') && !src.startsWith('data:image/')) return false
    return image.closest('button') !== null
  })
}

// The official composer keeps the primary send/stop control as the last button inside the composer card.
function primaryButton(card: HTMLElement): HTMLButtonElement | null {
  const buttons = card.querySelectorAll<HTMLButtonElement>('button')
  return buttons.item(buttons.length - 1)
}

function imageMediaType(type: string): RemotePromptImageMediaType | null {
  const normalized = type.split(';')[0]?.trim().toLowerCase()
  return normalized === 'image/png' || normalized === 'image/jpeg'
    || normalized === 'image/webp' || normalized === 'image/gif'
    ? normalized
    : null
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : '')
    }
    reader.onerror = () => { reject(reader.error ?? new Error('failed to read draft image')) }
    reader.readAsDataURL(blob)
  })
}

async function readDraftImages(elements: readonly HTMLImageElement[]): Promise<Omit<RemoteDraftImage, 'id'>[]> {
  const images: Omit<RemoteDraftImage, 'id'>[] = []
  for (const image of elements) {
    try {
      const src = image.currentSrc !== '' ? image.currentSrc : image.src
      const response = await fetch(src)
      const blob = await response.blob()
      const mediaType = imageMediaType(blob.type)
      if (mediaType === null) continue
      const dataBase64 = await blobToBase64(blob)
      if (dataBase64 === '') continue
      images.push({
        mediaType,
        ...(image.alt !== '' ? { name: image.alt } : {}),
        dataBase64,
        bytes: blob.size,
      })
    } catch {
      // An unreadable preview is skipped; the remaining draft still submits.
    }
  }
  return images
}

function removeDraftAttachments(card: HTMLElement): void {
  for (const image of collectDraftImageElements(card)) {
    const thumbnail = image.closest('button')
    const item = thumbnail?.parentElement ?? null
    if (item === null) continue
    // The attachment item renders the preview button and its sibling remove button.
    for (const child of Array.from(item.children)) {
      if (child instanceof HTMLButtonElement && child !== thumbnail) {
        child.click()
        break
      }
    }
  }
}

interface HeroInputFacade {
  setDraft(text: string): void
  removeAttachment?(id: string): unknown
  state?: { getSnapshot?(): { attachmentIds?: readonly unknown[] } | undefined }
}

function readServiceFace(ctx: unknown, name: string): Record<string, unknown> | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const face = ctx as { get?(service: string): unknown } & Record<string, unknown>
  try {
    if (typeof face.get === 'function') {
      const value = face.get(name)
      if (value !== null && typeof value === 'object') return value as Record<string, unknown>
    }
  } catch {
    // Service may not be declared in this context's inject list.
  }
  const direct = face[name]
  return direct !== null && typeof direct === 'object' ? direct as Record<string, unknown> : undefined
}

function resolveHeroInputFacade(ctx: unknown, card: HTMLElement, content: HTMLElement): HeroInputFacade | undefined {
  const sessionId = card.getAttribute('data-composer-session') || content.getAttribute('data-conversation-session') || ''
  if (sessionId === '') return undefined
  const sessions = readServiceFace(ctx, 'sessions')
  const conversation = readServiceFace(ctx, 'conversation')
  try {
    if (sessions === undefined || typeof sessions.scope !== 'function') return undefined
    const inputRegistry = conversation?.input
    if (inputRegistry === null || typeof inputRegistry !== 'object') return undefined
    const forScope = (inputRegistry as { for?(scope: unknown): unknown }).for
    if (typeof forScope !== 'function') return undefined
    const scoped = (sessions.scope as (id: string) => unknown).call(sessions, sessionId)
    if (scoped === undefined || scoped === null) return undefined
    const facade = forScope.call(inputRegistry, scoped) as HeroInputFacade | undefined
    return facade !== null && typeof facade === 'object' && typeof facade.setDraft === 'function' ? facade : undefined
  } catch {
    return undefined
  }
}

function clearDraftTextDom(input: HTMLElement | null): void {
  if (input === null) return
  input.focus()
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null
  if (selection !== null) {
    const range = document.createRange()
    range.selectNodeContents(input)
    selection.removeAllRanges()
    selection.addRange(range)
  }
  let cleared = false
  try {
    if (typeof document.execCommand === 'function') cleared = document.execCommand('delete')
  } catch {
    cleared = false
  }
  if (!cleared) input.textContent = ''
}

function clearHeroComposerDraft(ctx: unknown, card: HTMLElement, content: HTMLElement, input: HTMLElement | null): void {
  const facade = resolveHeroInputFacade(ctx, card, content)
  if (facade !== undefined) {
    try {
      facade.setDraft('')
      const ids = facade.state?.getSnapshot?.()?.attachmentIds
      if (Array.isArray(ids) && typeof facade.removeAttachment === 'function') {
        for (const id of ids) {
          if (typeof id === 'string' && id !== '') {
            try { facade.removeAttachment(id) } catch { /* attachment already removed */ }
          }
        }
      }
      return
    } catch {
      // Fall back to native editing events if the facade rejects the edit.
    }
  }
  removeDraftAttachments(card)
  clearDraftTextDom(input)
}

export function mountHeroRemoteSubmit(controller: RemoteProjectsController, ctx?: unknown): () => void {
  if (typeof document === 'undefined') return () => {}
  let handling = false

  const handler = (event: Event): void => {
    if (handling) return
    const snap = controller.getSnapshot()
    if (snap.heroDevice === 'local') return
    const target = event.target instanceof Element ? event.target : null
    if (target === null) return
    const card = target.closest('[data-composer-card]')
    if (!(card instanceof HTMLElement)) return
    const content = card.closest('[data-conversation-content]')
    if (!(content instanceof HTMLElement) || content.getAttribute('data-content-phase') !== 'hero') return

    if (event.type === 'keydown') {
      const keyboard = event as KeyboardEvent
      if (keyboard.key !== 'Enter' || keyboard.shiftKey || keyboard.altKey || keyboard.isComposing || keyboard.keyCode === 229) return
      if (target.closest('[data-composer-input]') === null) return
      if (document.querySelector('[role="listbox"]') !== null) return
    } else if (event.type === 'click') {
      const button = target.closest('button')
      if (button === null || button !== primaryButton(card)) return
      if (button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true') return
    } else {
      return
    }

    const input = card.querySelector<HTMLElement>('[data-composer-input]')
    const text = readDraftText(input)
    const imageElements = collectDraftImageElements(card)
    if (text === '' && imageElements.length === 0) return

    event.preventDefault()
    event.stopImmediatePropagation()

    const targetWorkspace = snap.heroWorkspace
    if (targetWorkspace === null || targetWorkspace.alias !== snap.heroDevice) {
      openHeroWorkspaceMenu()
      return
    }

    if (snap.heroHarness !== null) {
      if (imageElements.length > 0 || text === '') {
        controller.rejectHeroHarnessImages()
        return
      }
      if (snap.heroHarnessLaunching) return
      void controller.sendHeroRemotePrompt(text, [], () => {
        if (readDraftText(input) !== text) return
        clearHeroComposerDraft(ctx, card, content, input)
      })
      return
    }

    const send = (images: Omit<RemoteDraftImage, 'id'>[]): void => {
      const latest = controller.getSnapshot()
      if (latest.heroDevice === 'local' || latest.heroWorkspace === null
        || latest.heroWorkspace.alias !== latest.heroDevice) return
      clearHeroComposerDraft(ctx, card, content, input)
      controller.sendHeroRemotePrompt(text, images)
    }

    if (imageElements.length === 0) {
      send([])
      return
    }
    handling = true
    void readDraftImages(imageElements).then((images) => {
      if (images.length === 0 && text === '') return
      send(images)
    }).finally(() => { handling = false })
  }

  document.addEventListener('keydown', handler, true)
  document.addEventListener('click', handler, true)
  return () => {
    document.removeEventListener('keydown', handler, true)
    document.removeEventListener('click', handler, true)
  }
}
