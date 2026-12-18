// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PairEntry } from '../src/client/PairEntry.tsx'
import type { PairTokenOutcome } from '../src/client/pair-token.ts'
import { zh, type RemoteBridgeKey } from '../src/client/locales.ts'

const t: PropsLocale<'remote-bridge'>['t'] = (key, params) => {
  let text: string = zh[key as RemoteBridgeKey] ?? String(key)
  for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

const css = readFileSync(resolve(process.cwd(), 'src/client/panel.module.css'), 'utf8')

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(css)
  return match?.[1] ?? ''
}

afterEach(() => {
  cleanup()
})

describe('sidebar footer pairing entry', () => {
  it('user opens the pairing QR modal from the wide footer button', async () => {
    // Given a wide sidebar footer trigger whose reader returns one live pairing link
    const payload = 'wss://relay.example.com/ios/v1?token=footer-token-1'
    const read = async (): Promise<PairTokenOutcome> => ({
      kind: 'ok',
      token: 'footer-token-1',
      expiresAt: Date.now() + 30_000,
      origin: 'https://relay.example.com',
      originSource: 'realtime',
      pairingUrl: payload,
    })
    const copy = async () => true
    render(<PairEntry wide read={read} copy={copy} t={t} />)
    const trigger = screen.getByRole('button', { name: zh['entry.label'] })
    // When the user clicks the footer button
    fireEvent.click(trigger)
    // Then the shared pairing modal shows that link inside the QR symbol and not as text
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-part="qr"]')?.getAttribute('data-dsh-qr-value')).toBe(payload)
    })
    expect(trigger.getAttribute('data-wide')).toBe('wide')
    expect(trigger.getAttribute('data-dsh-plugin')).toBe('remote-bridge')
    expect(trigger.getAttribute('data-dsh-part')).toBe('entry')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('[data-dsh-part="panel"]')?.textContent ?? '').not.toContain('footer-token-1')
  })

  it('user gets a labeled closed icon button in the collapsed rail', () => {
    // Given a collapsed rail footer seat
    const read = async (): Promise<PairTokenOutcome> => ({ kind: 'unreachable' })
    const copy = async () => true
    render(<PairEntry wide={false} read={read} copy={copy} t={t} />)
    // When the trigger renders without being clicked
    const trigger = screen.getByRole('button', { name: zh['entry.label'] })
    // Then it stays closed, labeled for hover and assistive technology, and marked as rail
    expect(trigger.getAttribute('data-wide')).toBe('rail')
    expect(trigger.getAttribute('title')).toBe(zh['entry.label'])
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('[data-dsh-part="panel"]')).toBeNull()
  })

  it('operator seats the wide trigger on the trailing edge and stacks it in the rail', () => {
    // Given the stylesheet that positions the footer trigger
    const base = ruleBody('.trigger')
    const wide = ruleBody(".trigger[data-wide='wide']")
    const rail = ruleBody("[class*='footerActions']:has([data-dsh-plugin='remote-bridge'][data-wide='rail'])")
    // When the three seat rules are read by selector
    // Then the wide seat pushes the icon to the trailing edge while the rail centers a vertical stack
    expect(base).toContain('border-radius: 50%')
    expect(wide).toContain('order: 1')
    expect(wide).toContain('margin-inline-start: auto')
    expect(rail).toContain('flex-direction: column')
  })
})
