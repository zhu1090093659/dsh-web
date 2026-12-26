import { afterEach, describe, expect, it } from 'vitest'
import { t, setRuntimeTranslate, zh, en } from '../src/client/locales.ts'

describe('task-board localized t runtime wiring', () => {
  afterEach(() => { setRuntimeTranslate(undefined) })

  it('prefers the wired SDK translate seat (reads the active locale at call time)', () => {
    setRuntimeTranslate((key) => `RU(${key})`)
    expect(t('entry.label')).toBe('RU(entry.label)')
  })

  it('falls back to the document-language dictionary when unwired', () => {
    const label = t('entry.label')
    expect(label.startsWith('RU(')).toBe(false)
    expect(label.length).toBeGreaterThan(0)
  })

  it('passes template params through to the wired seat', () => {
    setRuntimeTranslate((key, params) => `${key}:${String(params?.count)}`)
    expect(t('board.archiveView', { count: '3' })).toBe('board.archiveView:3')
  })

  it('user sees matching zh and en keys for the four board columns and the home summary card', () => {
    // Given the zh source dictionary and the en dictionary
    const retired = ['board.status.backlog', 'board.status.review', 'status.move.backlog', 'status.move.review'] as const
    const homeKeys = [
      'board.home.scopeCurrent',
      'board.home.scopeCurrentUnavailable',
      'board.home.openBoard',
      'board.home.needsYou',
      'board.home.loading',
      'board.home.error',
      'board.home.retry',
      'board.home.empty',
      'board.home.viewAll',
    ] as const
    // When the key sets and retired entries are compared
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    // Then both languages carry identical keys, retired keys are gone, and home copy keeps matching placeholders
    expect(enKeys).toEqual(zhKeys)
    expect(retired.map(key => Object.hasOwn(zh, key))).toEqual([false, false, false, false])
    expect(retired.map(key => Object.hasOwn(en, key))).toEqual([false, false, false, false])
    expect(homeKeys.every(key => typeof zh[key] === 'string' && typeof en[key] === 'string')).toBe(true)
    expect(zh['board.home.viewAll']).toContain('{count}')
    expect(en['board.home.viewAll']).toContain('{count}')
  })
})
