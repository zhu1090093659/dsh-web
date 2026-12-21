import { useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import type { TeamLiveMember, TeamMemberState } from './team-live-model.ts'
import css from './pet-portraits.module.css'

export const PET_CATALOG_PATH = '/api/pet/pets'
export const PET_ID_MAX_LENGTH = 80

export type PetPortraitImage =
  | { kind: 'frame'; url: string }
  | { kind: 'atlas'; url: string; columns: number; rows: number; cellWidth: number; cellHeight: number }

export type PetTrack =
  | { kind: 'atlas'; frames: number[]; durations: number[]; loop: boolean; fallback?: string }
  | { kind: 'frames'; frames: string[]; durations: number[]; loop: boolean; fallback?: string }

export interface PetPortraitDefinition {
  id: string
  name: string
  renderer: string
  image?: PetPortraitImage
  tracks?: Readonly<Record<string, PetTrack>>
}

export type PetCatalogState =
  | { status: 'loading'; pets: readonly PetPortraitDefinition[] }
  | { status: 'ready'; pets: readonly PetPortraitDefinition[] }
  | { status: 'unavailable'; pets: readonly PetPortraitDefinition[] }

export type PetPose = 'idle' | 'working' | 'waiting' | 'done' | 'failed'

const POSE_TRACKS: Readonly<Record<PetPose, readonly string[]>> = {
  working: ['running', 'work', 'running-right', 'review', 'waving', 'jumping', 'idle'],
  waiting: ['waiting', 'shy', 'idle'],
  done: ['work-success', 'jumping', 'waving', 'idle'],
  failed: ['failed', 'work-fail', 'idle'],
  idle: ['idle'],
}

const DEFAULT_FRAME_DURATION = 350

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function durationsOf(value: unknown, count: number): number[] {
  const raw = Array.isArray(value) ? value : []
  return Array.from({ length: count }, (_entry, index) => Math.round(positiveNumber(raw[index], DEFAULT_FRAME_DURATION)))
}

function atlasTracks(value: unknown, columns: number): Record<string, PetTrack> {
  const tracks: Record<string, PetTrack> = {}
  let row = 0
  for (const [name, candidate] of Object.entries(objectOf(value) ?? {})) {
    const currentRow = row
    row += 1
    const raw = objectOf(candidate)
    if (raw === undefined || !Array.isArray(raw.frames)) continue
    const frames = raw.frames
      .filter((frame): frame is number => typeof frame === 'number' && Number.isInteger(frame) && frame >= 0)
      .map(frame => currentRow * columns + frame)
    if (frames.length === 0) continue
    const fallback = nonEmpty(raw.fallback)
    tracks[name] = { kind: 'atlas', frames, durations: durationsOf(raw.durations, frames.length), loop: raw.loop !== false, ...(fallback === undefined ? {} : { fallback }) }
  }
  return tracks
}

function imageTracks(value: unknown): Record<string, PetTrack> {
  const tracks: Record<string, PetTrack> = {}
  for (const [name, candidate] of Object.entries(objectOf(value) ?? {})) {
    const raw = objectOf(candidate)
    if (raw === undefined || !Array.isArray(raw.frames)) continue
    const frames = raw.frames.map(frame => nonEmpty(frame)).filter((frame): frame is string => frame !== undefined)
    if (frames.length === 0) continue
    const fallback = nonEmpty(raw.fallback)
    tracks[name] = { kind: 'frames', frames, durations: durationsOf(raw.durations, frames.length), loop: raw.loop !== false, ...(fallback === undefined ? {} : { fallback }) }
  }
  return tracks
}

/** Read only portrait and pose-track metadata; feeding, mood and other gameplay stay owned by dsh-pet. */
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
    let tracks: Record<string, PetTrack> = {}
    const atlas = nonEmpty(raw.atlasUrl)
    if (renderer === 'sprite2d' && atlas !== undefined) {
      const cell = objectOf(raw.cell)
      const columns = Math.round(positiveNumber(raw.columns, 8))
      image = {
        kind: 'atlas',
        url: atlas,
        columns,
        rows: Math.round(positiveNumber(raw.atlasRows, 9)),
        cellWidth: positiveNumber(cell?.width, 192),
        cellHeight: positiveNumber(cell?.height, 208),
      }
      tracks = atlasTracks(raw.tracks, columns)
    } else if (renderer === 'frames2d') {
      const rawTracks = objectOf(objectOf(raw.frames2d)?.tracks)
      const idle = objectOf(rawTracks?.idle)
      const frames = idle?.frames
      const frame = Array.isArray(frames) ? frames.map(entry => nonEmpty(entry)).find(entry => entry !== undefined) : undefined
      const url = frame ?? atlas
      if (url !== undefined) image = { kind: 'frame', url }
      tracks = imageTracks(rawTracks)
    }
    const trackKeys = Object.keys(tracks)
    pets.push({ id, name, renderer, ...(image === undefined ? {} : { image }), ...(trackKeys.length === 0 ? {} : { tracks }) })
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

/** Pose follows real squad state only; a settled idle member may show a success animation. */
export function petPoseForState(state: TeamMemberState, completed = false): PetPose {
  switch (state) {
    case 'running': return 'working'
    case 'waiting': return 'waiting'
    case 'failed': return 'failed'
    case 'closed': return 'done'
    case 'idle': return completed ? 'done' : 'idle'
    default: return 'idle'
  }
}

interface ResolvedTrack {
  name: string
  track: PetTrack
}

export function resolvePetTrack(pet: PetPortraitDefinition, pose: PetPose): ResolvedTrack | undefined {
  const tracks = pet.tracks
  if (tracks === undefined) return undefined
  for (const name of POSE_TRACKS[pose]) {
    const track = tracks[name]
    if (track !== undefined && track.frames.length > 0) return { name, track }
  }
  for (const [name, track] of Object.entries(tracks)) {
    if (track.frames.length > 0) return { name, track }
  }
  return undefined
}

function fallbackTrack(pet: PetPortraitDefinition, current: ResolvedTrack): ResolvedTrack | undefined {
  const tracks = pet.tracks
  if (tracks === undefined) return undefined
  const names: string[] = []
  if (current.track.fallback !== undefined && current.track.fallback !== current.name) names.push(current.track.fallback)
  if (current.name !== 'idle') names.push('idle')
  for (const name of names) {
    const track = tracks[name]
    if (track !== undefined && track.frames.length > 0) return { name, track: track.loop ? track : { ...track, loop: true } }
  }
  return undefined
}

interface MotionTask {
  at: number
  run: () => void
}

const motionTasks = new Map<symbol, MotionTask>()
let motionTimer: ReturnType<typeof setTimeout> | undefined
let visibilityListening = false

function documentHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

/** One timer serves every visible portrait and is suspended while the page is hidden. */
function armMotion(): void {
  if (motionTimer !== undefined) {
    clearTimeout(motionTimer)
    motionTimer = undefined
  }
  if (motionTasks.size === 0 || documentHidden()) return
  let next = Infinity
  for (const task of motionTasks.values()) {
    if (task.at < next) next = task.at
  }
  if (!Number.isFinite(next)) return
  motionTimer = setTimeout(runMotion, Math.max(0, next - Date.now()))
}

function runMotion(): void {
  motionTimer = undefined
  if (documentHidden()) return
  const now = Date.now()
  const due = [...motionTasks.entries()].filter(([, task]) => task.at <= now).sort((left, right) => left[1].at - right[1].at)
  for (const [id, task] of due) {
    if (motionTasks.get(id) !== task) continue
    motionTasks.delete(id)
    task.run()
  }
  armMotion()
}

function scheduleMotion(id: symbol, delay: number, run: () => void): void {
  if (!visibilityListening && typeof document !== 'undefined') {
    visibilityListening = true
    document.addEventListener('visibilitychange', armMotion)
  }
  motionTasks.set(id, { at: Date.now() + Math.max(0, delay), run })
  armMotion()
}

function cancelMotion(id: symbol): void {
  if (motionTasks.delete(id)) armMotion()
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = (): void => { setReduced(query.matches) }
    update()
    query.addEventListener('change', update)
    return () => { query.removeEventListener('change', update) }
  }, [])
  return reduced
}

function usePetVisibility(ref: RefObject<HTMLSpanElement | null>, enabled: boolean): boolean {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    if (!enabled || typeof IntersectionObserver === 'undefined') return
    const element = ref.current
    if (element === null) return
    const observer = new IntersectionObserver(entries => {
      const entry = entries[entries.length - 1]
      if (entry !== undefined) setVisible(entry.isIntersecting)
    }, { rootMargin: '48px' })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [enabled, ref])
  return visible
}

function usePetFrame(pet: PetPortraitDefinition, pose: PetPose, animated: boolean, reducedMotion: boolean, visible: boolean): { index: number; trackName: string } {
  const primary = resolvePetTrack(pet, pose)
  const [frame, setFrame] = useState({ index: 0, trackName: primary?.name ?? 'idle' })
  useEffect(() => {
    let phase = primary
    let index = 0
    setFrame({ index: 0, trackName: phase?.name ?? 'idle' })
    if (!animated || reducedMotion || !visible || phase === undefined || (phase.track.frames.length === 1 && phase.track.loop)) return
    const id = Symbol('pet-motion')
    const advance = (): void => {
      if (phase === undefined) return
      if (index + 1 < phase.track.frames.length) {
        index += 1
      } else if (phase.track.loop) {
        index = 0
      } else {
        const resumed = fallbackTrack(pet, phase)
        phase = resumed
        index = 0
      }
      if (phase === undefined) return
      setFrame({ index, trackName: phase.name })
      scheduleMotion(id, phase.track.durations[index] ?? DEFAULT_FRAME_DURATION, advance)
    }
    scheduleMotion(id, phase.track.durations[0] ?? DEFAULT_FRAME_DURATION, advance)
    return () => { cancelMotion(id) }
  }, [animated, reducedMotion, visible, pet, pose, primary?.name])
  return frame
}

export function PetPortrait({ pet, pose = 'idle', large = false, animate = true }: { pet: PetPortraitDefinition; pose?: PetPose; large?: boolean; animate?: boolean }): ReactNode {
  const reducedMotion = useReducedMotion()
  const rootRef = useRef<HTMLSpanElement>(null)
  const visible = usePetVisibility(rootRef, pet.image !== undefined)
  const frame = usePetFrame(pet, pose, animate, reducedMotion, visible)
  const active = pet.tracks?.[frame.trackName]
  if (pet.image === undefined) return null
  const common = {
    ref: rootRef,
    className: css.portrait + (large ? ' ' + css.large : ''),
    'data-pet-renderer': pet.renderer,
    'data-pet-id': pet.id,
    'data-pet-pose': pose,
    'data-pet-track': frame.trackName,
    'data-pet-frame': frame.index,
    'data-pet-animating': animate && !reducedMotion && visible && active !== undefined,
    'aria-hidden': true,
  }
  if (pet.image.kind === 'frame') {
    const frameUrl = active?.kind === 'frames' ? active.frames[frame.index] ?? pet.image.url : pet.image.url
    return <span {...common}><img className={css.frame} src={frameUrl} alt="" draggable={false} /></span>
  }
  const atlasIndex = active?.kind === 'atlas' ? active.frames[frame.index] ?? active.frames[0] ?? 0 : 0
  const column = atlasIndex % pet.image.columns
  const row = Math.floor(atlasIndex / pet.image.columns) % pet.image.rows
  const positionX = pet.image.columns > 1 ? (column / (pet.image.columns - 1)) * 100 : 0
  const positionY = pet.image.rows > 1 ? (row / (pet.image.rows - 1)) * 100 : 0
  return (
    <span {...common}>
      <span
        className={css.atlas}
        style={{
          aspectRatio: pet.image.cellWidth + ' / ' + pet.image.cellHeight,
          backgroundImage: 'url(' + JSON.stringify(pet.image.url) + ')',
          backgroundSize: (pet.image.columns * 100) + '% ' + (pet.image.rows * 100) + '%',
          backgroundPosition: positionX + '% ' + positionY + '%',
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
 * Explicit catalog ids always win. Unassigned agents receive a deterministic, distinct portrait
 * when available; the map is keyed by the live member key, never by a child session id.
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
    const chosen = pool[start % pool.length]
    if (chosen === undefined) continue
    portraits.set(member.key, chosen)
    used.add(chosen.id)
  }
  return portraits
}
