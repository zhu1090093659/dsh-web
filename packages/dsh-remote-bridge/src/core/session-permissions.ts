// Require the live Session object for reads and writes; never offer the derived custom state as a preset.

import { errorCodeOf, failureText } from './gateway-errors.ts'
import { CODE_INTERNAL, CODE_INVALID_ARGS, CODE_UNKNOWN_METHOD } from './protocol.ts'
import type { LiveSessionFace, SessionStoreFace } from './session-meta.ts'

export const CUSTOM_PRESET = 'custom'

export const CODE_SESSION_NOT_FOUND = 'session/not-found'

export interface PresetOptionFace {
  readonly value: string
  readonly name: string
  readonly description?: string
}

export interface PermissionPresetsFace {
  catalog(): { readonly options: readonly PresetOptionFace[] } | undefined
  current(session: LiveSessionFace): string
  set(session: LiveSessionFace, name: string): void
  optionOf(name: string): PresetOptionFace
}

export interface SandboxPolicyFace {
  readonly defaultMode?: string
  overrideOf(session: LiveSessionFace): string | undefined
}

export interface ApprovalPolicyFace {
  readonly config?: { readonly policy?: string }
  overrideOf(session: LiveSessionFace): string | undefined
}

export interface PermissionFaces {
  readonly sessions?: SessionStoreFace | undefined
  readonly presets?: PermissionPresetsFace | undefined
  readonly sandbox?: SandboxPolicyFace | undefined
  readonly approval?: ApprovalPolicyFace | undefined
}

export interface PermissionOption {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface PermissionCurrent {
  readonly id: string
  readonly name: string
  readonly sandbox?: string
  readonly approval?: string
}

export interface PermissionsAnswer {
  readonly current: PermissionCurrent
  readonly options: readonly PermissionOption[]
  readonly custom: boolean
}

export interface PermissionRefusal {
  readonly code: string
  readonly msg: string
}

interface LivePresets {
  readonly presets: PermissionPresetsFace
  readonly session: LiveSessionFace
}

function knobOf(read: () => string | undefined, fallback: string | undefined): string | undefined {
  try {
    return read() ?? fallback
  } catch {
    // Omit unreadable knobs instead of fabricating a mode.
    return fallback
  }
}

export class SessionPermissions {
  readonly #faces: () => PermissionFaces
  readonly #log: (message: string) => void

  constructor(faces: () => PermissionFaces, log: (message: string) => void) {
    this.#faces = faces
    this.#log = log
  }

  // Report the service's folded current value instead of the deployment default.
  describe(sessionId: string): PermissionsAnswer | PermissionRefusal {
    const live = this.#live(sessionId)
    if ('code' in live) return live
    return this.#answer(live.presets, live.session)
  }

  // Validate the preset before calling the service because switching appends durable events.
  set(sessionId: string, id: string): PermissionsAnswer | PermissionRefusal {
    const live = this.#live(sessionId)
    if ('code' in live) return live
    const before = this.#answer(live.presets, live.session)
    if ('code' in before) return before
    if (!before.options.some(option => option.id === id)) {
      return { code: CODE_INVALID_ARGS, msg: `session.setPermission requires an id this host offers, not "${id}"` }
    }
    try {
      live.presets.set(live.session, id)
    } catch (error) {
      this.#log(`the permission of one session could not be switched: ${failureText(error)}`)
      return { code: errorCodeOf(error, CODE_INTERNAL), msg: failureText(error) }
    }
    return this.#answer(live.presets, live.session)
  }


  #live(sessionId: string): LivePresets | PermissionRefusal {
    const faces = this.#faces()
    const presets = faces.presets
    if (presets === undefined || typeof presets.catalog !== 'function' || typeof presets.current !== 'function') {
      return { code: CODE_UNKNOWN_METHOD, msg: 'this host does not compose permissionPresets' }
    }
    const session = faces.sessions?.get(sessionId)
    if (session === undefined) {
      return { code: CODE_SESSION_NOT_FOUND, msg: `session ${sessionId} is not live in this host process` }
    }
    return { presets, session }
  }


  #answer(presets: PermissionPresetsFace, session: LiveSessionFace): PermissionsAnswer | PermissionRefusal {
    let current: string
    try {
      current = presets.current(session)
    } catch (error) {
      this.#log(`the permission preset of one session could not be read: ${failureText(error)}`)
      return { code: errorCodeOf(error, CODE_INTERNAL), msg: failureText(error) }
    }
    const custom = current === CUSTOM_PRESET
    const name = this.#labelOf(presets, current)
    const head: PermissionCurrent = custom
      ? { id: current, name, ...this.#knobs(session) }
      : { id: current, name }
    return { current: head, options: this.#options(presets), custom }
  }

  // Drop custom from selectable presets because it is derived state, not a switch target.





  #options(presets: PermissionPresetsFace): PermissionOption[] {
    let catalog: ReturnType<PermissionPresetsFace['catalog']>
    try {
      catalog = presets.catalog()
    } catch (error) {
      this.#log(`the permission catalog could not be read: ${failureText(error)}`)
      return []
    }
    const options: PermissionOption[] = []
    for (const option of catalog?.options ?? []) {
      if (option === undefined || typeof option.value !== 'string' || option.value === '' || option.value === CUSTOM_PRESET) continue
      const name = typeof option.name === 'string' && option.name !== '' ? option.name : option.value
      options.push({ id: option.value, name, ...(option.description === undefined ? {} : { description: option.description }) })
    }
    return options
  }


  #labelOf(presets: PermissionPresetsFace, name: string): string {
    try {
      const option = presets.optionOf(name)
      if (typeof option?.name === 'string' && option.name !== '') return option.name
    } catch {


    }
    return name
  }


  #knobs(session: LiveSessionFace): { readonly sandbox?: string; readonly approval?: string } {
    const faces = this.#faces()
    const sandbox = knobOf(() => faces.sandbox?.overrideOf(session), faces.sandbox?.defaultMode)
    const approval = knobOf(() => faces.approval?.overrideOf(session), faces.approval?.config?.policy ?? 'ask')
    return { ...(sandbox === undefined ? {} : { sandbox }), ...(approval === undefined ? {} : { approval }) }
  }
}
