/**
 * Stages edits until they can be written: picks immediately, typed text after a pause.
 * Host read-back decides success; failed picks revert while typed drafts remain editable.
 */

import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

export type FieldWrite =
  | { kind: 'set'; value: unknown }
  | { kind: 'clear' }

export interface FieldSpec {
  field: string
  /** `pick` writes immediately; `type` writes after typing pauses or the field blurs. */
  entry: 'pick' | 'type'
  /**
   * Host-redacted fields cannot be read back, so a staged secret is judged by mutation settlement.
   * Other writes in the same atomic batch are still judged by read-back.
   */
  secret?: boolean
  format: (value: unknown) => string
  /** Returns undefined for an unacceptable draft, which stays visible and unwritten. */
  parse: (text: string) => FieldWrite | undefined
}

export interface FieldState {
  text: string
  /** True when the effective value comes from the user layer. */
  overridden: boolean
  invalid: boolean
}

export interface CardShell {
  available: boolean
  /** False when the Host does not serve this namespace; the card explains the gap instead of rendering its form. */
  exposed: boolean
  writable: boolean
  dirty: boolean
  invalid: boolean
  saving: boolean
  failed: boolean
  /** Host rejection reason for the last failed save, when one was provided. */
  failedReason?: string
}

export interface CardActions {
  edit: (field: string, text: string) => void
  /** Clears one field so it re-inherits the composition layer. */
  resetField: (field: string) => void
  save: () => void
  discard: () => void
}

export const TYPE_PAUSE_MS = 600

interface StagedEdit {
  text: string
  /** True when the edit clears the field regardless of its displayed text. */
  clear: boolean
}

interface PlannedWrite {
  field: string
  op: BatchedWrite
  /** Reads back the settled snapshot; undefined for an unacceptable draft, which blocks the save. */
  judge: (() => boolean) | undefined
}

export interface BatchedWrite {
  field: string
  op: 'set' | 'unset'
  value?: unknown
}

/** Mirrors the Host schema constraints for numeric drafts. */
export interface NumberConstraints {
  integer?: boolean
  min?: number
  max?: number
}

/** Empty text clears the field; other text must be a finite number within the constraints. */
export function numberField(field: string, constraints: NumberConstraints = {}): FieldSpec {
  const { integer = false, min, max } = constraints
  return {
    field,
    entry: 'type',
    format: value => typeof value === 'number' ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed)) return undefined
      if (integer && !Number.isInteger(parsed)) return undefined
      if (min !== undefined && parsed < min) return undefined
      if (max !== undefined && parsed > max) return undefined
      return { kind: 'set', value: parsed }
    },
  }
}

/** Empty text clears the field; `entry` is `pick` for values arriving whole from a picker. */
export function textField(field: string, entry: FieldSpec['entry'] = 'type'): FieldSpec {
  return {
    field,
    entry,
    format: value => typeof value === 'string' ? value : '',
    parse: (text) => {
      const trimmed = text.trim()
      return trimmed === '' ? { kind: 'clear' } : { kind: 'set', value: trimmed }
    },
  }
}

export function secretField(field: string): FieldSpec {
  return { ...textField(field), secret: true }
}

export function booleanField(field: string): FieldSpec {
  return {
    field,
    entry: 'pick',
    format: value => typeof value === 'boolean' ? String(value) : '',
    parse: (text) => {
      const trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      if (trimmed === 'true') return { kind: 'set', value: true }
      if (trimmed === 'false') return { kind: 'set', value: false }
      return undefined
    },
  }
}

/** Accepts only listed choices; empty text clears the field. */
export function choiceField(field: string, choices: readonly string[]): FieldSpec {
  return {
    field,
    entry: 'pick',
    format: value => typeof value === 'string' && choices.includes(value) ? value : '',
    parse: (text) => {
      if (text === '') return { kind: 'clear' }
      return choices.includes(text) ? { kind: 'set', value: text } : undefined
    },
  }
}

/**
 * Applies staged edits and treats the Host as the authority on acceptance.
 * A failed write restores picks and clears to stored values while keeping typed drafts editable.
 */
export class CardForm<T> {
  private readonly specs: Map<string, FieldSpec>
  private readonly staged = new Map<string, StagedEdit>()
  private readonly listeners = new Set<() => void>()
  private readonly disposeForm: () => void
  private disposed = false
  private typePause: ReturnType<typeof setTimeout> | undefined
  private saving = false
  private saveQueued = false
  private failed = false
  private failedReason: string | undefined

  constructor(
    private readonly scope: ConfigForm<T>,
    specs: FieldSpec[],
  ) {
    this.specs = new Map(specs.map(spec => [spec.field, spec]))
    this.disposeForm = scope.subscribe(() => { this.publish() })
  }

  /** Releases the form subscription and store listeners; later calls are no-ops. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.typePause)
    this.disposeForm()
    this.listeners.clear()
  }

  bind<S>(project: () => S): SnapshotStore<S> {
    const store = createSnapshotStore(project())
    this.listeners.add(() => { store.set(project()) })
    return store
  }

  shell(): CardShell {
    const snapshot = this.scope.getSnapshot()
    const plan = this.plan()
    return {
      available: snapshot.status !== 'loading',
      exposed: snapshot.status === 'ready',
      writable: snapshot.writable,
      dirty: plan.length > 0,
      invalid: plan.some(item => item.judge === undefined),
      saving: this.saving,
      failed: this.failed,
      ...this.failedReason === undefined ? {} : { failedReason: this.failedReason },
    }
  }

  field(field: string): FieldState {
    const spec = this.specOf(field)
    const staged = this.staged.get(field)
    if (staged === undefined) {
      return { text: spec.format(this.sectionValue(field)), overridden: this.stored(field), invalid: false }
    }
    const write = staged.clear ? { kind: 'clear' as const } : spec.parse(staged.text)
    return {
      text: staged.text,
      overridden: write?.kind === 'set',
      invalid: write === undefined,
    }
  }

  actions(): CardActions {
    return {
      edit: (field, text) => { this.stage(field, { text, clear: false }) },
      resetField: (field) => {
        this.stage(field, { text: this.specOf(field).format(this.baseValue(field)), clear: true })
      },
      save: () => { this.applyNow() },
      discard: () => {
        clearTimeout(this.typePause)
        if (this.staged.size === 0 && !this.failed) return
        this.staged.clear()
        this.failed = false
        this.failedReason = undefined
        this.publish()
      },
    }
  }

  /** Serializes Host transactions; an edit requested mid-flight runs once against the settled state. */
  async requestSave(): Promise<void> {
    if (this.saving) {
      this.saveQueued = true
      return
    }
    await this.save()
    if (!this.saveQueued) return
    this.saveQueued = false
    await this.requestSave()
  }

  /**
   * Applies valid drafts in one atomic mutation, then judges both the contract answer and settled read-back.
   * Invalid drafts stay visible without blocking valid writes.
   * A false answer may mean refusal or skip; a rejecting transport carries its message.
   * One missed write fails the batch, restores picks and clears, and keeps typed drafts.
   */
  async save(): Promise<void> {
    const plan = this.plan()
    const valid = plan.filter((item): item is PlannedWrite & { judge: () => boolean } => item.judge !== undefined)
    if (valid.length === 0 || this.saving) return
    // Snapshot staged entries so an edit replacing the same key during the write survives settlement.
    const pending = new Map<string, StagedEdit | undefined>()
    for (const item of valid) pending.set(item.field, this.staged.get(item.field))
    this.saving = true
    this.failed = false
    this.failedReason = undefined
    this.publish()
    const ops: Array<{ op: 'set'; path: string[]; value: string | number | boolean } | { op: 'unset'; path: string[] }> = valid.map(item => item.op.op === 'set'
      ? { op: 'set', path: [item.field], value: (item.op as { value: string | number | boolean }).value }
      : { op: 'unset', path: [item.field] })
    let failedReason: string | undefined
    let accepted = false
    try {
      accepted = await this.scope.mutate(ops)
    } catch (error) {
      failedReason = error instanceof Error ? error.message : String(error)
    }
    // A false answer can mean refusal or skip, so read back every planned write.
    const landed = accepted && failedReason === undefined && valid.every(item => item.judge())
    for (const [field, before] of pending) {
      if (this.staged.get(field) !== before) continue
      if (landed || before === undefined || before.clear || this.specOf(field).entry === 'pick') this.staged.delete(field)
    }
    this.saving = false
    this.failed = !landed
    // Only a rejecting transport supplies a server reason; refusals use generic failure copy.
    this.failedReason = failedReason
    this.publish()
  }

  /**
   * Invalid drafts stay visible without a write; edits matching the effective section produce no write.
   */
  private plan(): PlannedWrite[] {
    const plan: PlannedWrite[] = []
    for (const [field, staged] of this.staged) {
      const spec = this.specOf(field)
      if (staged.clear) {
        if (this.stored(field)) plan.push({ field, op: { field, op: 'unset' }, judge: () => this.landedUnset(field) })
        continue
      }
      if (staged.text === spec.format(this.sectionValue(field))) continue
      const write = spec.parse(staged.text)
      if (write === undefined) plan.push({ field, op: { field, op: 'unset' }, judge: undefined })
      else if (write.kind === 'clear') plan.push({ field, op: { field, op: 'unset' }, judge: () => this.landedUnset(field) })
      else plan.push({ field, op: { field, op: 'set', value: write.value }, judge: () => this.landedSet(field, write.value) })
    }
    return plan
  }

  private landedSet(field: string, value: unknown): boolean {
    // Host-redacted secrets never appear in a snapshot, so settlement is their only success signal.
    if (this.specOf(field).secret) return true
    return jsonValuesEqual(this.userLayer()?.[field], value)
  }

  private landedUnset(field: string): boolean {
    return !this.stored(field)
  }

  private stage(field: string, edit: StagedEdit): void {
    this.staged.set(field, edit)
    this.failed = false
    this.failedReason = undefined
    this.publish()
    if (edit.clear || this.specOf(field).entry === 'pick') {
      this.applyNow()
      return
    }
    clearTimeout(this.typePause)
    this.typePause = setTimeout(() => { this.applyNow() }, TYPE_PAUSE_MS)
  }

  private applyNow(): void {
    clearTimeout(this.typePause)
    this.typePause = undefined
    if (this.disposed) return
    void this.requestSave()
  }

  private specOf(field: string): FieldSpec {
    const spec = this.specs.get(field)
    // A missing field is a wiring error; fail instead of rendering an inert control.
    if (spec === undefined) throw new Error(`settings card has no field ${field}`)
    return spec
  }

  private snapshotOf(): ConfigFormSnapshot<T> {
    return this.scope.getSnapshot()
  }

  private sectionValue(field: string): unknown {
    return (this.snapshotOf().value as Record<string, unknown> | undefined)?.[field]
  }

  private baseValue(field: string): unknown {
    return (this.snapshotOf().base as Record<string, unknown> | undefined)?.[field]
  }

  private userLayer(): Record<string, unknown> | undefined {
    return this.snapshotOf().user as Record<string, unknown> | undefined
  }

  private stored(field: string): boolean {
    const user = this.userLayer()
    return user !== undefined && Object.hasOwn(user, field)
  }

  private publish(): void {
    for (const listener of this.listeners) listener()
  }
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => jsonValuesEqual(item, right[index]))
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keysA = Object.keys(a).filter(key => a[key] !== undefined)
  const keysB = Object.keys(b).filter(key => b[key] !== undefined)
  if (keysA.length !== keysB.length) return false
  return keysA.every(key => Object.hasOwn(b, key) && jsonValuesEqual(a[key], b[key]))
}