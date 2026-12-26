/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => { // test-standards-allow: no-ad-hoc-mock - SDK primitives replaced with plain DOM elements
  const create = (React.createElement as (...args: unknown[]) => unknown).bind(React)
  return {
    Button: (props: Record<string, unknown>) =>
      create('button', { disabled: props['disabled'], onClick: props['onClick'], className: props['className'] }, props['children']),
    Modal: (props: Record<string, unknown>) =>
      props['open'] === true ? create('div', { role: 'dialog' }, props['title'], props['children']) : null,
  }
})

import { MarketCard, type MarketCardProps } from '../src/client/MarketCard.tsx'
import { FakeScope, cardProps } from './market-card.spec.tsx'

const REMOTE = {
  items: {
    skin: [
      { id: 'miku', name: '初音未来', nameEn: 'Hatsune Miku' },
      { id: 'whale-song', name: '鲸吟', nameEn: 'Whale Song' },
    ],
    pet: [],
    plugin: [],
    preset: [],
  },
  stats: { skin: { miku: 1, 'whale-song': 3 }, pet: {}, plugin: {}, preset: {} },
}

let INSTALLED: string[] = []
vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
  const url = String(input)
  if (url.includes('api/market/installed')) {
    return new Response(JSON.stringify({ skins: INSTALLED, pets: [], presets: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
}))

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

interface Run {
  installedIds: string[]
  reportedIds: string[]
  reportCalls: number
}

function mount(
  installed: string[],
  options: { failFor?: string; gateway?: MarketCardProps['gateway']; reportCounts?: Record<string, number> } = {},
): Run {
  INSTALLED = installed
  const run: Run = { installedIds: [], reportedIds: [], reportCalls: 0 }
  const gateway = options.gateway === undefined
    ? {
        install: async (_kind: string, id: string) => {
          if (options.failFor === id) throw { code: 'write', message: 'disk full' }
          run.installedIds.push(id)
          return { dest: `/home/.dsh/skins/${id}` }
        },
        list: async () => ({ skins: installed, pets: [], presets: [] }),
      }
    : options.gateway
  render(<MarketCard {...cardProps(new FakeScope({}), {
    remote: REMOTE,
    gateway,
    pluginManager: null,
    turnstileToken: async () => 'verified-token',
    marketOrigin: 'https://dsh-market.test',
    reportInstallBatch: async (_kind: string, ids: string[]) => {
      run.reportCalls += 1
      run.reportedIds = ids
      return options.reportCounts ?? Object.fromEntries(ids.map((id) => [id, 1]))
    },
  })} />)
  return run
}

describe('Workshop card: install all missing', () => {
  it('operator arms the bulk action, which then installs only the absent skin', async () => {
    // Given one of the two published skins is already on this machine
    const run = mount(['whale-song'])
    // When the operator taps the bulk action once
    await waitFor(() => expect(screen.getByRole('button', { name: '全部安装' })).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByRole('button', { name: '全部安装' }))
    // Then the button offers the exact count instead of downloading anything
    await waitFor(() => expect(screen.getByRole('button', { name: /确认补装 1 款/ })).toHaveProperty('disabled', false))
    expect(run.installedIds).toEqual([])
  })

  it('operator completing the confirmation installs every absent skin and reports one aggregated event', async () => {
    // Given no published skin is installed yet
    const run = mount([])
    // When the operator arms and then confirms the bulk install
    await waitFor(() => expect(screen.getByRole('button', { name: '全部安装' })).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByRole('button', { name: '全部安装' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /确认补装 2 款/ })).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByRole('button', { name: /确认补装 2 款/ }))
    // Then both skins are on disk and the market saw a single aggregated event
    await waitFor(() => expect(screen.getByText(/已安装 2 款皮肤/).textContent).toContain('已安装 2 款皮肤'))
    expect(run.installedIds).toEqual(['miku', 'whale-song'])
    expect(run.reportCalls).toBe(1)
    expect(run.reportedIds).toEqual(['miku', 'whale-song'])
    expect(screen.getByText(/已汇总上报 2 款安装记录/).textContent).toContain('已汇总上报 2 款安装记录')
  })

  it('operator sees a partial failure reported without the asset that never landed', async () => {
    // Given one skin's download cannot complete
    const run = mount([], { failFor: 'miku' })
    // When the operator runs the bulk install
    await waitFor(() => expect(screen.getByRole('button', { name: '全部安装' })).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByRole('button', { name: '全部安装' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /确认补装 2 款/ })).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByRole('button', { name: /确认补装 2 款/ }))
    // Then the failure is on screen and only the landed asset is reported
    await waitFor(() => expect(screen.getByText(/1 款皮肤安装失败/).textContent).toContain('1 款皮肤安装失败'))
    expect(run.reportedIds).toEqual(['whale-song'])
  })

  it('operator with a complete catalog is told so and nothing is downloaded', async () => {
    // Given every published skin is already installed
    const run = mount(['miku', 'whale-song'])
    // When the operator taps the bulk action
    await waitFor(() => expect(screen.getByRole('button', { name: '全部安装' })).toHaveProperty('disabled', false))
    fireEvent.click(screen.getByRole('button', { name: '全部安装' }))
    // Then the card says there is nothing to do and installs nothing
    await waitFor(() => expect(screen.getByText('所有皮肤均已安装').textContent).toBe('所有皮肤均已安装'))
    expect(run.installedIds).toEqual([])
  })

  it('operator on a remote browser cannot bulk install because no local gateway answers', async () => {
    // Given the card has no loopback gateway
    mount([], { gateway: null })
    // When the bulk install button is inspected without a local gateway
    await waitFor(() => expect(screen.getByRole('button', { name: '全部安装' })).toHaveProperty('disabled', true))
    // Then the bulk action is offered but disabled
    const button = screen.getByRole('button', { name: '全部安装' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
  })
})
