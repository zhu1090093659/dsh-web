// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { PetPortrait, assignPetPortraits, parsePetCatalog } from '../src/client/pet-portraits.tsx'
import type { TeamLiveMember } from '../src/client/team-live-model.ts'
import { mount, unmountAll } from './render.tsx'

afterEach(() => { unmountAll() })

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
  it('reads still portraits from both sprite atlases and frame sets without accepting malformed entries', () => {
    const pets = parsePetCatalog(rawCatalog)
    expect(pets.map(pet => pet.id)).toEqual(['whale', 'jyn', 'paper-doll', 'live'])
    expect(pets[0]?.image).toEqual({ kind: 'atlas', url: '/api/pet/assets/whale/atlas.png', columns: 8, rows: 9, cellWidth: 192, cellHeight: 208 })
    expect(pets[1]?.image).toEqual({ kind: 'frame', url: '/api/pet/assets/jyn/idle-0.png' })
    expect(pets[2]?.image).toMatchObject({ kind: 'atlas', columns: 8, rows: 9, cellWidth: 192, cellHeight: 208 })
    expect(pets[3]?.image).toBeUndefined()
    expect(parsePetCatalog({ not: 'a catalog' })).toEqual([])
  })

  it('keeps explicit assignments, fills unassigned members distinctly and stays stable across child sessions', () => {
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

  it('renders atlas and frame portraits as still images while unsupported renderers fall back cleanly', () => {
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
