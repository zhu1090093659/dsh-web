/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { en, type PluginManagerKey } from '../src/client/locales.ts'
import { IGNORED_UPDATES_STORAGE_KEY } from '../src/client/ignored-updates.ts'
import {
  PluginUpdatePatch,
  type PluginPageSubject,
  type PluginUpdatePatchInjected,
} from '../src/client/PluginUpdatePatch.tsx'
import type { InstallProgressItem } from '../src/core/protocol.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const t: ComponentProps<typeof PluginUpdatePatch>['t'] = (key, params) => {
  const text = (en as Record<string, string>)[key as PluginManagerKey] ?? String(key)
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => String(params[name] ?? match))
}

function bundlePage(installed = true): PluginPageSubject {
  return {
    kind: 'bundle',
    pkg: {
      name: '@linxin666/dsh-web-all',
      version: '0.4.22',
      installed,
      enabled: true,
      rows: [],
    },
  }
}

const injected: PluginUpdatePatchInjected = {
  isLoopback: true,
  checkUpdates: async () => [],
  update: async () => ({
    plugin: {
      id: '@linxin666/dsh-web-all',
      name: '@linxin666/dsh-web-all',
      version: '0.4.22',
      source: { kind: 'npm', spec: '@linxin666/dsh-web-all@0.4.22' },
      installedAt: '2026-11-24T00:00:00.000Z',
      enabled: true,
    },
    restartRequired: [],
  }),
  status: async (): Promise<InstallProgressItem> => ({ kind: 'idle', stage: 'fetch' }),
}

describe('update patch ignored-version restore strip', () => {
  it('user sees no section on an uninstalled bundle page or official plugin item', () => {
    // Given an uninstalled bundle and an official item subject
    localStorage.setItem(IGNORED_UPDATES_STORAGE_KEY, JSON.stringify([
      { id: '@linxin666/dsh-web-all', version: '0.5.0' },
    ]))
    const first = render(
      <PluginUpdatePatch {...injected as unknown as ComponentProps<typeof PluginUpdatePatch>} subject={bundlePage(false)} t={t} />,
    )
    const second = render(
      <PluginUpdatePatch {...injected as unknown as ComponentProps<typeof PluginUpdatePatch>} subject={{ kind: 'item', id: 'shell' }} t={t} />,
    )

    // When the sections render
    // Then neither contributes any DOM node
    expect(first.container.querySelector('[data-update-patch]')).toBeNull()
    expect(second.container.querySelector('[data-update-patch]')).toBeNull()
  })

  it('user sees no section when this bundle has no ignored versions', () => {
    // Given an installed bundle with no ignored version stored
    const { container } = render(
      <PluginUpdatePatch {...injected as unknown as ComponentProps<typeof PluginUpdatePatch>} subject={bundlePage()} t={t} />,
    )

    // When the patch renders
    // Then it defers completely to the official Versions section
    expect(container.querySelector('[data-update-patch]')).toBeNull()
  })

  it('user restores a locally ignored version from the compact strip', () => {
    // Given one ignored version stored for this bundle
    localStorage.setItem(IGNORED_UPDATES_STORAGE_KEY, JSON.stringify([
      { id: '@linxin666/dsh-web-all', version: '0.5.0' },
    ]))
    const { container } = render(
      <PluginUpdatePatch {...injected as unknown as ComponentProps<typeof PluginUpdatePatch>} subject={bundlePage()} t={t} />,
    )

    // When the user restores that version
    const section = container.querySelector('[data-update-patch]')
    expect(section?.getAttribute('data-update-patch-mode')).toBe('ignored-only')
    expect(screen.queryByRole('button', { name: t('checkUpdates') })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('restoreUpdate') }))

    // Then the ignored entry is removed and the strip disappears
    expect(JSON.parse(localStorage.getItem(IGNORED_UPDATES_STORAGE_KEY) ?? '[]')).toEqual([])
    expect(container.querySelector('[data-update-patch]')).toBeNull()
  })
})
