/**
 * Adapter bridging `dsh-ssh` remote SFTP directory listings (`api.ls`) onto the
 * official reusable `directory.browser.dialog` Component Factory (DSH 0.2.3-alpha.4+).
 */
import type { ReactNode } from 'react'
import type { RemoteDirEntry } from '../../protocol.ts'

/** Slot factory name owned by `@deepseek-ai/dsh-client-ui-directory-picker-browse`. */
export const DIRECTORY_BROWSER_DIALOG_FACTORY = 'directory.browser.dialog'

/** One directory row matching `DirectoryBrowserEntry`. */
export interface DirectoryDialogEntry {
  readonly name: string
  readonly path: string
  readonly hidden: boolean
}

/** One listed level matching `DirectoryBrowserListing`. */
export interface DirectoryDialogListing {
  readonly path: string
  readonly home?: string
  readonly crumbs: readonly DirectoryDialogEntry[]
  readonly entries: readonly DirectoryDialogEntry[]
  readonly truncated: boolean
}

/** Input props passed to `renderFactorySlot('directory.browser.dialog', ...)`. */
export interface DirectoryDialogRenderProps {
  readonly open: boolean
  readonly busy: boolean
  readonly listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryDialogListing>
  readonly onOpen: (path: string) => void
  readonly onClose: () => void
}

/** Bound renderer for the optional `directory.browser.dialog` factory. */
export type RenderDirectoryDialog = (props: DirectoryDialogRenderProps) => ReactNode

/** Structural slice of the slot renderer's `renderFactorySlot` helper. */
export type RenderFactorySlotFn = (
  name: string,
  props: Record<string, unknown>,
  options?: { readonly fallback?: ReactNode },
) => ReactNode

/** Check whether the slot registry currently carries the `directory.browser.dialog` factory. */
export function hasDirectoryBrowserFactory(slots: unknown): boolean {
  if (typeof slots !== 'object' || slots === null) return false
  const snapshot = (slots as { snapshot?: (root?: string) => unknown }).snapshot
  if (typeof snapshot !== 'function') return false
  try {
    const nodes = snapshot.call(slots, `factory:${DIRECTORY_BROWSER_DIALOG_FACTORY}`)
    return Array.isArray(nodes) && nodes.length > 0
  } catch {
    return false
  }
}

/** Normalize a POSIX remote path for directory listing (`''` / `'/'` -> `'/'`, no trailing slash otherwise). */
export function normalizeRemoteDirPath(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '' || trimmed === '/') return '/'
  const prefixed = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const collapsed = prefixed.replace(/\/+/g, '/').replace(/\/+$/, '')
  return collapsed === '' ? '/' : collapsed
}

/** Format a confirmed remote directory path for the transfer path input (always ends with `/`). */
export function formatRemoteDirectoryPath(raw: string): string {
  const norm = normalizeRemoteDirPath(raw)
  return norm === '/' ? '/' : `${norm}/`
}

/** Build breadcrumb ancestry from `/` through `normalizedDir` inclusive. */
function buildPosixCrumbs(normalizedDir: string): DirectoryDialogEntry[] {
  const crumbs: DirectoryDialogEntry[] = [{ name: '/', path: '/', hidden: false }]
  if (normalizedDir === '/') return crumbs
  let current = ''
  for (const segment of normalizedDir.slice(1).split('/')) {
    if (segment === '') continue
    current += `/${segment}`
    crumbs.push({ name: segment, path: current, hidden: segment.startsWith('.') })
  }
  return crumbs
}

/** Convert `api.ls` entries into a `DirectoryBrowserListing` (directories only, sorted by name). */
export function remoteEntriesToDirectoryListing(
  dir: string | undefined,
  entries: readonly RemoteDirEntry[],
): DirectoryDialogListing {
  const path = normalizeRemoteDirPath(dir)
  const dirs = entries
    .filter(entry => entry.type === 'dir' && entry.name !== '.' && entry.name !== '..')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => ({
      name: entry.name,
      path: path === '/' ? `/${entry.name}` : `${path}/${entry.name}`,
      hidden: entry.name.startsWith('.'),
    }))
  return {
    path,
    crumbs: buildPosixCrumbs(path),
    entries: dirs,
    truncated: false,
  }
}
