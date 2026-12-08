import type { ReactNode } from 'react'
import type { RemoteDirEntry } from '../../protocol.ts'

/** Factory slot owned by the official directory-picker browser plugin. */
export const DIRECTORY_BROWSER_DIALOG_FACTORY = 'directory.browser.dialog'

export interface DirectoryDialogEntry {
  readonly name: string
  readonly path: string
  readonly hidden: boolean
}

export interface DirectoryDialogListing {
  readonly path: string
  readonly home?: string
  readonly crumbs: readonly DirectoryDialogEntry[]
  readonly entries: readonly DirectoryDialogEntry[]
  readonly truncated: boolean
}

export interface DirectoryDialogRenderProps {
  readonly open: boolean
  readonly busy: boolean
  readonly listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryDialogListing>
  readonly onOpen: (path: string) => void
  readonly onClose: () => void
}

export type RenderDirectoryDialog = (props: DirectoryDialogRenderProps) => ReactNode

export type RenderFactorySlotFn = (
  name: string,
  props: Record<string, unknown>,
  options?: { readonly fallback?: ReactNode },
) => ReactNode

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

/** Normalize a POSIX directory path to `/` or a path without a trailing slash. */
export function normalizeRemoteDirPath(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '' || trimmed === '/') return '/'
  const prefixed = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  const collapsed = prefixed.replace(/\/+/g, '/').replace(/\/+$/, '')
  return collapsed === '' ? '/' : collapsed
}

/** Format a confirmed directory with a trailing slash for the transfer input. */
export function formatRemoteDirectoryPath(raw: string): string {
  const norm = normalizeRemoteDirPath(raw)
  return norm === '/' ? '/' : `${norm}/`
}

/** Build breadcrumbs from `/` through the normalized directory, inclusive. */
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

/** Adapt remote entries to directories sorted by name. */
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
