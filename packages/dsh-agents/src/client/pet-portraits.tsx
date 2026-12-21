import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { TeamLiveMember } from './team-live-model.ts'
import css from './pet-portraits.module.css'

export const PET_CATALOG_PATH = '/api/pet/pets'
export const PET_ID_MAX_LENGTH = 80

export type PetPortraitImage =
  | { kind: 'frame'; url: string }
  | { kind: 'atlas'; url: string; columns: number; rows: number; cellWidth: number; cellHeight: number }

export interface PetPortraitDefinition {
  id: string
  name: string
  renderer: string
  image?: PetPortraitImage
}

export type PetCatalogState =
  | { status: 'loading'; pets: readonly PetPortraitDefinition[] }
  | { status: 'ready'; pets: readonly PetPortraitDefinition[] }
  | { status: 'unavailable'; pets: readonly PetPortraitDefinition[] }

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Read only the fields needed for a still portrait; pet gameplay and live animation remain owned by dsh-pet. */
export function parsePetCatalog(value: unknown): readonly PetPortraitDefinition[] {
  if (!Array.isArray(value)) return []
  const pets: PetPortraitDefinition[] = []
  for (const candidate of value) {
    const raw = objectOf(candidate)
    if (raw === undefined) continue
    const id = nonEmpty(raw.id)
    const renderer = nonEmpty(raw.renderer)
    if (id === undefined || renderer === undefined || !/^[a-z0-9][a-z0-9-]*$/.test(id) || id.length > PET_ID_MAX_LENGTH) continue
    if (pets.some(pet => pet.id === id)) continue
    const name = nonEmpty(raw.displayName) ?? id
    let image: PetPortraitImage | undefined
    const atlas = nonEmpty(raw.atlasUrl)
    if (renderer === 'sprite2d' && atlas !== undefined) {
      const cell = objectOf(raw.cell)
      image = {
        kind: 'atlas',
        url: atlas,
        columns: Math.round(positiveNumber(raw.columns, 8)),
        rows: Math.round(positiveNumber(raw.atlasRows, 9)),
        cellWidth: positiveNumber(cell?.width, 192),
        cellHeight: positiveNumber(cell?.height, 208),
      }
    } else if (renderer === 'frames2d') {
      const tracks = objectOf(raw.frames2d)?.tracks
      const idle = objectOf(objectOf(tracks)?.idle)
      const frames = idle?.frames
      const frame = Array.isArray(frames) ? nonEmpty(frames[0]) : undefined
      const url = frame ?? atlas
      if (url !== undefined) image = { kind: 'frame', url }
    }
    pets.push({ id, name, renderer, ...(image === undefined ? {} : { image }) })
  }
  return pets
}

async function fetchPetCatalog(signal: AbortSignal): Promise<readonly PetPortraitDefinition[]> {
  const response = await fetch(PET_CATALOG_PATH, { signal })
  if (!response.ok) throw new Error('pet catalog unavailable: ' + response.status)
  return parsePetCatalog(await response.json() as unknown)
}

/** Optional discovery: absence or a failed request simply leaves the initials fallback in place. */
export function usePetCatalog(enabled = true): PetCatalogState {
  const [state, setState] = useState<PetCatalogState>({ status: 'loading', pets: [] })
  useEffect(() => {
    if (!enabled) {
      setState({ status: 'unavailable', pets: [] })
      return
    }
    const controller = new AbortController()
    let active = true
    setState(previous => previous.status === 'ready' ? previous : { status: 'loading', pets: [] })
    void fetchPetCatalog(controller.signal).then(pets => {
      if (active) setState({ status: 'ready', pets })
    }, () => {
      if (active && !controller.signal.aborted) setState({ status: 'unavailable', pets: [] })
    })
    return () => { active = false; controller.abort() }
  }, [enabled])
  return state
}

export function PetPortrait({ pet, large = false }: { pet: PetPortraitDefinition; large?: boolean }): ReactNode {
  if (pet.image === undefined) return null
  if (pet.image.kind === 'frame') {
    return (
      <span className={css.portrait + (large ? ' ' + css.large : '')} data-pet-renderer={pet.renderer} data-pet-id={pet.id} aria-hidden="true">
        <img className={css.frame} src={pet.image.url} alt="" draggable={false} />
      </span>
    )
  }
  return (
    <span className={css.portrait + (large ? ' ' + css.large : '')} data-pet-renderer={pet.renderer} data-pet-id={pet.id} aria-hidden="true">
      <span
        className={css.atlas}
        style={{
          aspectRatio: pet.image.cellWidth + ' / ' + pet.image.cellHeight,
          backgroundImage: 'url(' + JSON.stringify(pet.image.url) + ')',
          backgroundSize: (pet.image.columns * 100) + '% ' + (pet.image.rows * 100) + '%',
        }}
      />
    </span>
  )
}

function portraitIdentity(member: TeamLiveMember, teamId: string): string {
  return member.role === 'lead' ? 'lead:' + teamId : member.definition?.id ?? member.key
}

function petIndex(identity: string, length: number): number {
  let hash = 2166136261
  for (const character of identity) {
    hash ^= character.codePointAt(0) ?? 0
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % length
}

/**
 * Explicit catalog ids always win. Unassigned agents receive a deterministic, distinct still
 * portrait when available; the map is keyed by the live member key, never by a child session id.
 */
export function assignPetPortraits(
  members: readonly TeamLiveMember[],
  teamId: string,
  catalog: readonly PetPortraitDefinition[],
): ReadonlyMap<string, PetPortraitDefinition> {
  const byId = new Map(catalog.map(pet => [pet.id, pet]))
  const portraits = new Map<string, PetPortraitDefinition>()
  const used = new Set<string>()
  for (const member of members) {
    if (member.petId === undefined) continue
    const chosen = byId.get(member.petId)
    if (chosen !== undefined) {
      portraits.set(member.key, chosen)
      used.add(chosen.id)
    }
  }
  const available = catalog.filter(pet => pet.image !== undefined)
  if (available.length === 0) return portraits
  for (const member of members) {
    if (member.petId !== undefined) continue
    const identity = portraitIdentity(member, teamId)
    const start = petIndex(identity, available.length)
    const free = available.filter(pet => !used.has(pet.id))
    const pool = free.length === 0 ? available : free
    const offset = free.length === 0 ? start % pool.length : start % pool.length
    const chosen = pool[offset]
    if (chosen === undefined) continue
    portraits.set(member.key, chosen)
    used.add(chosen.id)
  }
  return portraits
}
