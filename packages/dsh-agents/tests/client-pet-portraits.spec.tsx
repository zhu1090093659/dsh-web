// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PetPortrait, assignPetPortraits, parsePetCatalog, petPoseForState, resolvePetTrack } from '../src/client/pet-portraits.tsx'
import type { TeamLiveMember } from '../src/client/team-live-model.ts'
import { mount, unmountAll } from './render.tsx'

afterEach(() => { unmountAll(); vi.useRealTimers() })

const animatedWhale = parsePetCatalog([{
  id: 'whale', displayName: '鲸鱼娘', renderer: 'sprite2d', atlasUrl: '/api/pet/assets/whale/atlas.png', cell: { width: 192, height: 208 }, columns: 8, atlasRows: 9,
  tracks: {
    idle: { frames: [0, 1], durations: [100, 120], loop: true },
    running: { frames: [0, 1], durations: [60, 70], loop: true },
    waiting: { frames: [0, 1], durations: [80, 90], loop: true },
    failed: { frames: [0], durations: [70], loop: false, fallback: 'idle' },
    jumping: { frames: [0], durations: [80], loop: false, fallback: 'idle' },
  },
}])[0]!

const rawCatalog = [
  { id: 'whale', displayName: '鲸鱼娘', renderer: 'sprite2d', atlasUrl: '/api/pet/assets/whale/atlas.png', cell: { width: 192, height: 208 }, columns: 8, atlasRows: 9 },
  { id: 'jyn', displayName: '女仆鲸鱼娘', renderer: 'frames2d', frames2d: { tracks: { idle: { frames: ['/api/pet/assets/jyn/idle-0.png', '/ignored.png'] } } } },
  { id: 'paper-doll', displayName: '纸片人', renderer: 'sprite2d', atlasUrl: '/api/pet/assets/paper-doll/atlas.png' },
  { id: 'live', displayName: 'Live model', renderer: 'live2d', atlasUrl: '/api/pet/live/model.json' },
  { id: 'Bad Id', displayName: 'Ignored', renderer: 'sprite2d' },
  { id: 'whale', displayName: 'Duplicate', renderer: 'sprite2d' },
]

function member(partial: Partial<TeamLiveMember> & Pick<TeamLiveMember, 'key' | 'name' | 'role'>): TeamLiveMember {
  return { runtime: 'dsh', state: 'idle', status: '', action: '', createdAt: 1, canOpenSession: false, isLeadPreset: false, ...partial }
}

describe('optional pet portraits', () => {
  it('operator reading the catalog sees sprite atlases and frame sets parsed without malformed entries', () => {
    // Given a catalog mixing sprite atlases, frame sets, unsupported renderers and malformed entries, When parsePetCatalog reads it, Then only valid supported portraits and their images survive.
    const pets = parsePetCatalog(rawCatalog)
    expect(pets.map(pet => pet.id)).toEqual(['whale', 'jyn', 'paper-doll', 'live'])
    expect(pets[0]?.image).toEqual({ kind: 'atlas', url: '/api/pet/assets/whale/atlas.png', columns: 8, rows: 9, cellWidth: 192, cellHeight: 208 })
    expect(pets[1]?.image).toEqual({ kind: 'frame', url: '/api/pet/assets/jyn/idle-0.png' })
    expect(pets[2]?.image).toMatchObject({ kind: 'atlas', columns: 8, rows: 9, cellWidth: 192, cellHeight: 208 })
    expect(pets[3]?.image).toBeUndefined()
    expect(parsePetCatalog({ not: 'a catalog' })).toEqual([])
  })

  it('operator assigning portraits sees explicit choices kept, unassigned members filled distinctly and assignments stable across child sessions', () => {
    // Given members with explicit, missing and unknown pet assignments, When portraits are assigned twice across a changed Lead session key, Then explicit choices survive, unassigned members get distinct supported pets and reruns stay stable.
    const pets = parsePetCatalog(rawCatalog)
    const memberDefinition = (id: string, name: string, petId?: string) => ({ id, teamId: 'team-1', name, createdAt: 1, updatedAt: 1, ...(petId === undefined ? {} : { petId }) })
    const members = [
      member({ key: 'lead:lead-1', name: 'Lead', role: 'lead' }),
      member({ key: 'session:child-1', name: 'Reviewer', role: 'member', definition: memberDefinition('member-review', 'Reviewer', 'jyn'), petId: 'jyn' }),
      member({ key: 'session:child-2', name: 'Writer', role: 'member', definition: memberDefinition('member-writer', 'Writer') }),
    ]
    const assigned = assignPetPortraits(members, 'team-1', pets)
    expect(assigned.get('session:child-1')?.id).toBe('jyn')
    const auto = [assigned.get('lead:lead-1')?.id, assigned.get('session:child-2')?.id]
    expect(auto).toHaveLength(2)
    expect(new Set(auto).size).toBe(2)
    expect(auto).not.toContain('jyn')
    expect(auto.every(id => id === 'whale' || id === 'paper-doll')).toBe(true)
    expect(auto).not.toContain('live')
    // A later run keeps the Lead and the same member definitions on the same pets.
    const rerun = assignPetPortraits([member({ key: 'lead:lead-2', name: 'Lead', role: 'lead' }), ...members.slice(1)], 'team-1', pets)
    expect(rerun.get('lead:lead-2')?.id).toBe(auto[0])
    expect(rerun.get('session:child-2')?.id).toBe(auto[1])
    // An uninstalled explicit id leaves no image so the caller can keep initials.
    expect(assignPetPortraits([member({ key: 'session:x', name: 'X', role: 'member', petId: 'missing' })], 'team-1', pets).get('session:x')).toBeUndefined()
  })

  it('operator viewing member states sees only real states mapped to pet poses, with settled idle shown as done', () => {
    // Given recorded member states and an animated catalog, When states map to poses and tracks, Then only real states resolve and settled idle uses done.
    expect(petPoseForState('running')).toBe('working')
    expect(petPoseForState('waiting')).toBe('waiting')
    expect(petPoseForState('failed')).toBe('failed')
    expect(petPoseForState('idle')).toBe('idle')
    expect(petPoseForState('idle', true)).toBe('done')
    expect(petPoseForState('closed')).toBe('done')
    expect(petPoseForState('unknown')).toBe('idle')
    expect(resolvePetTrack(animatedWhale, 'working')?.name).toBe('running')
    expect(resolvePetTrack(animatedWhale, 'waiting')?.name).toBe('waiting')
    expect(resolvePetTrack(animatedWhale, 'failed')?.name).toBe('failed')
    expect(resolvePetTrack(animatedWhale, 'done')?.name).toBe('jumping')
    expect(resolvePetTrack(animatedWhale, 'idle')?.name).toBe('idle')
    expect(animatedWhale.tracks?.running).toEqual({ kind: 'atlas', frames: [8, 9], durations: [60, 70], loop: true })
    expect(animatedWhale.tracks?.waiting?.frames).toEqual([16, 17])
    expect(animatedWhale.tracks?.failed?.frames).toEqual([24])
    expect(animatedWhale.tracks?.jumping?.frames).toEqual([32])
    expect(animatedWhale.tracks?.jumping?.fallback).toBe('idle')
  })

  it('operator watching portraits sees idle and working animate frame by frame and one-shot poses move to their looping fallback', () => {
    // Given animated portraits under fake timers, When frame durations elapse and a one-shot pose finishes, Then idle and working advance frame by frame while the one-shot pose returns to its looping fallback.
    vi.useFakeTimers()
    const view = mount(<PetPortrait pet={animatedWhale} />)
    const portrait = (): Element => view.container.querySelector('[data-pet-id="whale"]')!
    const atlas = (): Element => portrait().querySelector('span')!
    expect(portrait().getAttribute('data-pet-pose')).toBe('idle')
    expect(portrait().getAttribute('data-pet-track')).toBe('idle')
    expect(portrait().getAttribute('data-pet-frame')).toBe('0')
    expect(portrait().getAttribute('data-pet-animating')).toBe('true')
    expect(atlas().getAttribute('style')).toContain('background-position: 0% 0%')
    act(() => { vi.advanceTimersByTime(100) })
    expect(portrait().getAttribute('data-pet-frame')).toBe('1')
    expect(atlas().getAttribute('style')).toContain('14.285714285714285%')
    act(() => { vi.advanceTimersByTime(120) })
    expect(portrait().getAttribute('data-pet-frame')).toBe('0')
    unmountAll()
    const done = mount(<PetPortrait pet={animatedWhale} pose="done" />)
    const donePortrait = (): Element => done.container.querySelector('[data-pet-id="whale"]')!
    expect(donePortrait().getAttribute('data-pet-track')).toBe('jumping')
    expect(donePortrait().getAttribute('data-pet-animating')).toBe('true')
    act(() => { vi.advanceTimersByTime(80) })
    expect(donePortrait().getAttribute('data-pet-track')).toBe('idle')
    expect(donePortrait().getAttribute('data-pet-animating')).toBe('true')
    act(() => { vi.advanceTimersByTime(100) })
    expect(donePortrait().getAttribute('data-pet-frame')).toBe('1')
  })

  it('operator requesting reduced motion sees a portrait stop on its pose representative frame', () => {
    // Given reduced motion requested, When a working portrait mounts and time advances, Then it stays on the representative frame without scheduling animation.
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: vi.fn(() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })) })
    vi.useFakeTimers()
    try {
      const view = mount(<PetPortrait pet={animatedWhale} pose="working" />)
      const portrait = view.container.querySelector('[data-pet-id="whale"]')
      expect(portrait?.getAttribute('data-pet-track')).toBe('running')
      expect(portrait?.getAttribute('data-pet-animating')).toBe('false')
      act(() => { vi.advanceTimersByTime(1000) })
      expect(portrait?.getAttribute('data-pet-frame')).toBe('0')
      expect(portrait?.getAttribute('data-pet-pose')).toBe('working')
    } finally {
      unmountAll()
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia })
    }
  })

  it('operator viewing several portraits sees them share one motion timer that stops while the page is hidden', () => {
    // Given three portraits sharing one motion timer, When frames elapse and the page becomes hidden then visible again, Then animation pauses while hidden and resumes for each portrait.
    vi.useFakeTimers()
    const view = mount(<div><PetPortrait pet={animatedWhale} /><PetPortrait pet={animatedWhale} pose="working" /><PetPortrait pet={animatedWhale} pose="waiting" /></div>)
    const frames = (): Array<string | null> => [...view.container.querySelectorAll('[data-pet-id="whale"]')].map(node => node.getAttribute('data-pet-frame'))
    expect(vi.getTimerCount()).toBe(1)
    expect(frames()).toEqual(['0', '0', '0'])
    act(() => { vi.advanceTimersByTime(60) })
    expect(frames()).toEqual(['0', '1', '0'])
    let visibility: 'hidden' | 'visible' = 'hidden'
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    try {
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(vi.getTimerCount()).toBe(0)
      act(() => { vi.advanceTimersByTime(1000) })
      expect(frames()).toEqual(['0', '1', '0'])
      visibility = 'visible'
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
        vi.advanceTimersByTime(1)
      })
      expect(vi.getTimerCount()).toBe(1)
      expect(frames()[0]).toBe('1')
      expect(frames()[2]).toBe('1')
    } finally {
      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    }
  })

  it('operator scrolling portraits outside the pane sees off-screen portraits pause while visible ones continue animating', () => {
    // Given two portraits and intersection callbacks, When the first scrolls outside the pane and time advances, Then only the off-screen portrait pauses on its current frame.
    const callbacks = new Map<Element, (entries: Array<{ target: Element; isIntersecting: boolean }>) => void>()
    const observed: Element[] = []
    const originalObserver = globalThis.IntersectionObserver
    class FakeIntersectionObserver {
      private readonly callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void
      constructor(callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) { this.callback = callback }
      observe(element: Element): void { observed.push(element); callbacks.set(element, this.callback) }
      disconnect(): void {}
    }
    Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, writable: true, value: FakeIntersectionObserver })
    vi.useFakeTimers()
    try {
      const view = mount(<div><PetPortrait pet={animatedWhale} /><PetPortrait pet={animatedWhale} pose="working" /></div>)
      expect(observed).toHaveLength(2)
      act(() => { callbacks.get(observed[0]!)?.([{ target: observed[0]!, isIntersecting: false }]) })
      const portraits = [...view.container.querySelectorAll('[data-pet-id="whale"]')]
      expect(portraits[0]?.getAttribute('data-pet-animating')).toBe('false')
      expect(portraits[1]?.getAttribute('data-pet-animating')).toBe('true')
      expect(vi.getTimerCount()).toBe(1)
      act(() => { vi.advanceTimersByTime(100) })
      expect(portraits[0]?.getAttribute('data-pet-frame')).toBe('0')
      expect(portraits[1]?.getAttribute('data-pet-frame')).toBe('1')
    } finally {
      unmountAll()
      Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, writable: true, value: originalObserver })
    }
  })

  it('operator rendering portraits sees atlas and frame entries as still images while unsupported renderers fall back cleanly', () => {
    // Given parsed atlas, frame-set and unsupported renderer entries, When portraits mount, Then atlas and frame render as still images while the unsupported renderer falls back without a portrait.
    const pets = parsePetCatalog(rawCatalog)
    const whale = pets[0]!
    const jyn = pets[1]!
    const live = pets[3]!
    const view = mount(<div><PetPortrait pet={whale} /><PetPortrait pet={jyn} large /><PetPortrait pet={live} /></div>)
    const atlas = view.container.querySelector('[data-pet-id="whale"] > span')
    expect(atlas?.getAttribute('style')).toContain('url("/api/pet/assets/whale/atlas.png")')
    expect(atlas?.getAttribute('style')).toContain('800%')
    expect(atlas?.getAttribute('style')).toContain('900%')
    expect(view.container.querySelector('[data-pet-id="jyn"] img')?.getAttribute('src')).toBe('/api/pet/assets/jyn/idle-0.png')
    expect(view.container.querySelector('[data-pet-id="live"]')).toBeNull()
  })
})
