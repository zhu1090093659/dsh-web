/**
 * Routes the New Session hero composer to the hero's selected remote workspace.
 *
 * The official hero composer belongs to the local Workspace flow. While the
 * hero targets a remote device, this capture listener takes over its submit
 * gesture (Enter or the primary send button), extracts the draft and image
 * attachments, clears the local composer, and starts the remote turn on the
 * selected device project instead of creating a local Session.
 */

import type { RemotePromptImageMediaType } from '../../protocol.ts'
import type { RemoteDraftImage, RemoteProjectsController } from './controller.ts'
import { openHeroWorkspaceMenu } from './HeroRemoteWorkspacePicker.tsx'

const PRIMARY_CLASS = /(?:^|\s)[A-Za-z0-9_-]*_primary(?:\s|$)/
const THUMBNAIL_CLASS = /(?:^|\s)[A-Za-z0-9_-]*_thumbnail(?:\s|$)/

function readDraftText(input: HTMLElement | null): string {
  if (input === null) return ''
  const inner = typeof input.innerText === 'string' && input.innerText !== ''
    ? input.innerText
    : (input.textContent ?? '')
  return inner.replace(/\u200b/g, '').trim()
}

function collectDraftImageElements(card: HTMLElement): HTMLImageElement[] {
  return [...card.querySelectorAll<HTMLImageElement>('img')].filter((image) => {
    const src = image.currentSrc !== '' ? image.currentSrc : image.src
    if (!src.startsWith('blob:') && !src.startsWith('data:image/')) return false
    const button = image.closest('button')
    return button !== null && THUMBNAIL_CLASS.test(button.className)
  })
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
    const item = image.closest('button')?.parentElement
    const remove = item?.querySelector<HTMLButtonElement>('button[class*="_remove"]')
    remove?.click()
  }
}

function clearDraftText(input: HTMLElement | null): void {
  if (input === null) return
  const lexical = input as HTMLElement & {
    __lexicalEditor?: {
      update?: (fn: () => void, options?: { discrete?: boolean }) => void
      getEditorState?: () => { _nodes?: Map<string, { clear?: () => void }>; _nodeMap?: Map<string, { clear?: () => void }> } | null
      _pendingEditorState?: { _nodes?: Map<string, { clear?: () => void }>; _nodeMap?: Map<string, { clear?: () => void }> } | null
    }
  }
  const editor = lexical.__lexicalEditor
  if (editor?.update !== undefined) {
    let clearedState = false
    try {
      editor.update(() => {
        const state = editor._pendingEditorState ?? editor.getEditorState?.()
        const root = state?._nodes?.get('root') ?? state?._nodeMap?.get('root')
        if (root?.clear !== undefined) {
          root.clear()
          clearedState = true
        }
      }, { discrete: true })
    } catch {
      clearedState = false
    }
    if (clearedState) return
  }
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

export function mountHeroRemoteSubmit(controller: RemoteProjectsController): () => void {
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
      if (button === null || !PRIMARY_CLASS.test(button.className)) return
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
        removeDraftAttachments(card)
        clearDraftText(input)
      })
      return
    }

    const send = (images: Omit<RemoteDraftImage, 'id'>[]): void => {
      const latest = controller.getSnapshot()
      if (latest.heroDevice === 'local' || latest.heroWorkspace === null
        || latest.heroWorkspace.alias !== latest.heroDevice) return
      removeDraftAttachments(card)
      clearDraftText(input)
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
