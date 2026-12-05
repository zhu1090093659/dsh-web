// @vitest-environment jsdom
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SshApi } from '../src/client/api.ts'
import {
  formatRemoteDirectoryPath,
  hasDirectoryBrowserFactory,
  remoteEntriesToDirectoryListing,
  type DirectoryDialogRenderProps,
} from '../src/client/panel/directory-dialog.ts'
import { TransferTab } from '../src/client/panel/TransferTab.tsx'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

function mount(element: ReactElement): { host: HTMLElement; rerender: (next: ReactElement) => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(element) })
  mounted.push({ root, host })
  return {
    host,
    rerender: (next: ReactElement) => { act(() => { root.render(next) }) },
  }
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  setter?.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

afterEach(() => {
  while (mounted.length > 0) {
    const item = mounted.pop()!
    act(() => { item.root.unmount() })
    item.host.remove()
  }
})

describe('dsh-ssh directory.browser.dialog adapter', () => {
  it('operator converts remote SFTP entries into a directory-only DirectoryBrowserListing with breadcrumbs', () => {
    // Given mixed remote files, dot-directories, and normal directories under /var/www/
    const listing = remoteEntriesToDirectoryListing('/var/www/', [
      { name: 'index.html', type: 'file', size: 120, mtimeMs: 1 },
      { name: 'zeta', type: 'dir', size: 0, mtimeMs: 1 },
      { name: '.git', type: 'dir', size: 0, mtimeMs: 1 },
      { name: 'alpha', type: 'dir', size: 0, mtimeMs: 1 },
      { name: '..', type: 'dir', size: 0, mtimeMs: 1 },
    ])

    // When reading normalized path, crumbs, and filtered directory entries
    // Then only sorted subdirectories remain with hidden flagged on dot entries
    expect(listing.path).toBe('/var/www')
    expect(listing.truncated).toBe(false)
    expect(listing.crumbs).toEqual([
      { name: '/', path: '/', hidden: false },
      { name: 'var', path: '/var', hidden: false },
      { name: 'www', path: '/var/www', hidden: false },
    ])
    expect(listing.entries).toEqual([
      { name: '.git', path: '/var/www/.git', hidden: true },
      { name: 'alpha', path: '/var/www/alpha', hidden: false },
      { name: 'zeta', path: '/var/www/zeta', hidden: false },
    ])
    expect(formatRemoteDirectoryPath('/var/www')).toBe('/var/www/')
    expect(formatRemoteDirectoryPath('/')).toBe('/')
    expect(hasDirectoryBrowserFactory({ snapshot: () => [{ type: 'factory' }] })).toBe(true)
    expect(hasDirectoryBrowserFactory({ snapshot: () => [] })).toBe(false)
  })

  it('user sees the pick-folder button only when directory.browser.dialog is supplied and fills remotePath on pick', async () => {
    // Given an SshApi serving one host and remote ls entries
    const api = {
      listHosts: vi.fn(async () => [{ alias: 'prod', host: '10.0.0.1', port: 22, user: 'ops', auth: 'key', keyReady: true, proxyJump: [], tags: [], forwardAgent: false, createdAt: 1, updatedAt: 1 }]),
      ls: vi.fn(async () => [{ name: 'releases', type: 'dir' as const, size: 0, mtimeMs: 1 }]),
    } as unknown as SshApi

    // When rendered without renderDirectoryDialog
    const view = mount(<TransferTab api={api} />)
    await act(async () => { await Promise.resolve() })
    const findPick = () => [...view.host.querySelectorAll('button')].find(btn => /Pick folder|选择目录/.test(btn.textContent ?? ''))
    expect(findPick()).toBeUndefined()

    // When rendered with renderDirectoryDialog and selecting a remote folder
    let capturedProps: DirectoryDialogRenderProps | undefined
    view.rerender(
      <TransferTab
        api={api}
        renderDirectoryDialog={(props) => {
          capturedProps = props
          return (
            <button
              type="button"
              data-testid="ssh-dir-confirm"
              onClick={() => { props.onOpen('/srv/releases') }}
            >
              Use dir
            </button>
          )
        }}
      />,
    )
    const select = view.host.querySelector('select') as HTMLSelectElement
    act(() => { setSelectValue(select, 'prod') })
    const pickBtn = findPick()
    expect(pickBtn?.disabled).toBe(false)
    act(() => { pickBtn!.click() })
    expect(capturedProps?.open).toBe(true)
    const listed = await capturedProps!.listDirectory('/srv')
    expect(listed.entries).toEqual([{ name: 'releases', path: '/srv/releases', hidden: false }])

    const confirmBtn = view.host.querySelector('button[data-testid="ssh-dir-confirm"]') as HTMLButtonElement | null
    expect(confirmBtn?.textContent).toBe('Use dir')
    act(() => { confirmBtn!.click() })

    // Then remotePath is filled with a trailing slash ready for upload
    const values = [...view.host.querySelectorAll('input')].map(el => el.value)
    expect(values).toContain('/srv/releases/')
  })
})
