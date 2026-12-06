import { describe, expect, it, vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { CardForm, booleanField, choiceField, numberField, secretField, textField } from '../client/settings/settings-form.ts'
// The shared test environment has no client-store runtime, so bind() uses this minimal factory.
vi.mock('@deepseek-ai/dsh-client-store', () => {
  const createSnapshotStore = (initial: unknown) => {
    let value = initial
    return {
      getSnapshot: () => value,
      set: (next: unknown) => { value = next },
      subscribe: () => () => {},
    }
  }
  return { createSnapshotStore }
})

/**
 * In-memory form double that follows the Host contract: refusal applies nothing and resolves false; acceptance publishes the folded view before resolving true.
 * Secret fields stay in a sidecar and never appear in snapshots.
 */
class FakeForm<T extends Record<string, unknown>> implements ConfigForm<T> {
  value: T
  base: T
  user: Partial<T> = {}
  writable = true
  status: 'ready' | 'loading' = 'ready'
  revision = 1
  redacted = new Set<string>()
  /** Secret values withheld from every snapshot. */
  heldSecrets = new Set<string>()
  refuseMutate = false
  /** Answers true without storing, so only read-back can detect the missed write. */
  dropWrites = false
  private listeners = new Set<() => void>()
  set = vi.fn(async (field: string, value: unknown) => this.write([{ op: 'set', path: [field], value }]))
  unset = vi.fn(async (field: string) => this.write([{ op: 'unset', path: [field] }]))
  mutate = vi.fn(async (ops: ReadonlyArray<{ op: string; path: Array<string | number>; value?: unknown }>) => this.write(ops))
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  notify(): void {
    for (const listener of this.listeners) listener()
  }
  getSnapshot(): ConfigFormSnapshot<T> {
    return {
      status: this.status,
      writable: this.writable,
      value: this.value,
      base: this.base,
      user: this.user,
      revision: this.revision,
    }
  }
  constructor(value: T) {
    this.value = value
    this.base = value
  }
  settle(): void {
    this.reflect()
  }
  /**
   * Applies ordered path operations under the Host contract, keeping redacted values in the sidecar and publishing before resolving true.
   */
  private async write(ops: ReadonlyArray<{ op: string; path: Array<string | number>; value?: unknown }>): Promise<boolean> {
    if (this.refuseMutate) {
      this.reflect()
      this.notify()
      return false
    }
    if (this.dropWrites) {
      this.notify()
      return true
    }
    const before = JSON.stringify([this.user, [...this.heldSecrets].sort()])
    for (const item of ops) {
      const field = String(item.path[item.path.length - 1])
      if (this.redacted.has(field)) {
        if (item.op === 'unset') this.heldSecrets.delete(field)
        else this.heldSecrets.add(field)
        continue
      }
      if (item.op === 'unset') delete (this.user as Record<string, unknown>)[field]
      else (this.user as Record<string, unknown>)[field] = item.value
    }
    if (JSON.stringify([this.user, [...this.heldSecrets].sort()]) !== before) this.revision += 1
    this.reflect()
    this.notify()
    return true
  }
  private reflect(): void {
    this.value = { ...this.base, ...this.user }
  }
}

describe('shared settings-form field specs', () => {
  it('numberField formats stored numbers and clears on empty draft', () => {
    const spec = numberField('size')
    expect(spec.format(32)).toBe('32')
    expect(spec.format(undefined)).toBe('')
    expect(spec.parse('')).toEqual({ kind: 'clear' })
    expect(spec.parse(' 64 ')).toEqual({ kind: 'set', value: 64 })
    expect(spec.parse('abc')).toBeUndefined()
  })

  it('numberField honors integer and min constraints', () => {
    const spec = numberField('size', { integer: true, min: 32 })
    expect(spec.parse('32')).toEqual({ kind: 'set', value: 32 })
    expect(spec.parse('32.5')).toBeUndefined()
    expect(spec.parse('31')).toBeUndefined()
  })

  it('booleanField trims drafts and treats the empty string as a clear', () => {
    const spec = booleanField('enabled')
    expect(spec.parse(' true ')).toEqual({ kind: 'set', value: true })
    expect(spec.parse('false')).toEqual({ kind: 'set', value: false })
    expect(spec.parse('')).toEqual({ kind: 'clear' })
    expect(spec.parse('yes')).toBeUndefined()
  })

  it('textField trims drafts and clears on empty input', () => {
    const spec = textField('name')
    expect(spec.parse('  hugo  ')).toEqual({ kind: 'set', value: 'hugo' })
    expect(spec.parse('')).toEqual({ kind: 'clear' })
  })

  it('choiceField accepts only listed choices', () => {
    const spec = choiceField('model', ['a', 'b'])
    expect(spec.format('a')).toBe('a')
    expect(spec.format('zzz')).toBe('')
    expect(spec.parse('b')).toEqual({ kind: 'set', value: 'b' })
    expect(spec.parse('zzz')).toBeUndefined()
    expect(spec.parse('')).toEqual({ kind: 'clear' })
  })
})

describe('CardForm', () => {
  const fields = () => [booleanField('enabled'), numberField('size'), textField('name'), choiceField('model', ['a', 'b'])]

  it('exposes a ready, clean, writable shell over a served namespace', () => {
    const scope = new FakeForm({ enabled: true, size: 32 })
    const form = new CardForm(scope, fields())
    expect(form.shell()).toMatchObject({ available: true, exposed: true, writable: true, dirty: false, invalid: false })
  })

  it('stages edits and writes them on save', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ enabled: true, size: 32 })
    const form = new CardForm(scope, fields())
    const actions = form.actions()
    actions.edit('size', '64')
    actions.edit('name', 'hugo')
    expect(form.shell().dirty).toBe(true)
    expect(form.field('size')).toMatchObject({ text: '64', overridden: true, invalid: false })
    await form.save()
    expect(scope.mutate).toHaveBeenCalledTimes(1)
    expect(scope.mutate).toHaveBeenCalledWith([
      { op: 'set', path: ['size'], value: 64 },
      { op: 'set', path: ['name'], value: 'hugo' },
    ])
    expect(form.shell().dirty).toBe(false)
    expect(form.field('size')).toMatchObject({ text: '64', overridden: true })
  })

  it('blocks the save while a draft is invalid and keeps it staged', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ size: 32 })
    const form = new CardForm(scope, fields())
    form.actions().edit('size', 'not-a-number')
    expect(form.shell().invalid).toBe(true)
    await form.save()
    expect(scope.mutate).not.toHaveBeenCalled()
    expect(form.shell().dirty).toBe(true)
  })

  it('clears only the fields the save actually wrote, preserving in-flight edits', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ enabled: true, size: 32, name: 'old' })
    const form = new CardForm(scope, fields())
    const actions = form.actions()
    actions.edit('name', 'new')
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalMutate = scope.mutate.getMockImplementation()
    scope.mutate.mockImplementation(async (ops) => {
      await gate
      return await originalMutate!(ops)
    })
    const saving = form.save()
    actions.edit('size', '99')
    release!()
    await saving
    expect(form.field('size')).toMatchObject({ text: '99', invalid: false })
    expect(form.shell().dirty).toBe(true)
    await form.save()
    expect(form.shell().dirty).toBe(false)
  })

  it('keeps an in-flight edit to the SAME field being saved', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ enabled: true, size: 32, name: 'old' })
    const form = new CardForm(scope, fields())
    const actions = form.actions()
    actions.edit('name', 'new')
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalMutate = scope.mutate.getMockImplementation()
    scope.mutate.mockImplementation(async (ops) => {
      await gate
      return await originalMutate!(ops)
    })
    const saving = form.save()
    actions.edit('name', 'newer')
    release!()
    await saving
    expect(form.field('name')).toMatchObject({ text: 'newer', invalid: false })
    expect(form.shell().dirty).toBe(true)
    await form.save()
    expect(form.shell().dirty).toBe(false)
  })

  it('reports failure and keeps drafts when the mutation answers false', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ name: 'old' })
    scope.refuseMutate = true
    const form = new CardForm(scope, fields())
    form.actions().edit('name', 'new')
    await form.save()
    expect(scope.mutate).toHaveBeenCalledTimes(1)
    expect(form.shell()).toMatchObject({ failed: true, dirty: true, saving: false })
    expect(form.shell().failedReason).toBeUndefined()
    expect(form.field('name')).toMatchObject({ text: 'new' })
  })

  it('reports failure when an accepted mutation stored nothing (read-back judgment)', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ name: 'old' })
    scope.dropWrites = true
    const form = new CardForm(scope, fields())
    form.actions().edit('name', 'new')
    await form.save()
    expect(form.shell()).toMatchObject({ failed: true, dirty: true, saving: false })
    expect(form.shell().failedReason).toBeUndefined()
    expect(form.field('name')).toMatchObject({ text: 'new' })
  })

  it('reports failure with the rejection message when the transport rejects', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ name: 'old' })
    scope.mutate.mockRejectedValue(new Error('settings-rejected'))
    const form = new CardForm(scope, fields())
    form.actions().edit('name', 'new')
    await form.save()
    expect(form.shell()).toMatchObject({ failed: true, dirty: true, saving: false })
    expect(form.shell().failedReason).toBe('settings-rejected')
    expect(form.field('name')).toMatchObject({ text: 'new' })
  })

  it('fails the whole atomic save when the refused batch also carried an unset', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ size: 32, name: 'old' })
    scope.refuseMutate = true
    const form = new CardForm(scope, fields())
    const actions = form.actions()
    actions.edit('name', 'new')
    actions.edit('size', '')
    await form.save()
    expect(scope.mutate).toHaveBeenCalledWith([
      { op: 'set', path: ['name'], value: 'new' },
      { op: 'unset', path: ['size'] },
    ])
    expect(form.shell()).toMatchObject({ failed: true, dirty: true })
    expect(form.field('name')).toMatchObject({ text: 'new' })
    expect(form.field('size')).toMatchObject({ text: '', overridden: false })
  })

  it('drops the drafts of a save whose set and unset writes all land', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ size: 32, name: 'old' })
    const form = new CardForm(scope, fields())
    const actions = form.actions()
    actions.edit('name', 'new')
    actions.edit('size', '')
    await form.save()
    expect(scope.mutate).toHaveBeenCalledWith([
      { op: 'set', path: ['name'], value: 'new' },
      { op: 'unset', path: ['size'] },
    ])
    expect(form.shell()).toMatchObject({ failed: false, dirty: false })
    expect(form.field('size')).toMatchObject({ text: '32', overridden: false })
  })

  it('clears the failure once a later save lands', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ name: 'old' })
    scope.refuseMutate = true
    const form = new CardForm(scope, fields())
    form.actions().edit('name', 'new')
    await form.save()
    expect(form.shell().failed).toBe(true)
    scope.refuseMutate = false
    await form.save()
    expect(form.shell()).toMatchObject({ failed: false, dirty: false })
  })

  it('resets a field back to its base value', () => {
    const scope = new FakeForm({ enabled: true })
    const form = new CardForm(scope, fields())
    const actions = form.actions()
    actions.edit('enabled', 'false')
    expect(form.field('enabled').text).toBe('false')
    actions.resetField('enabled')
    expect(form.field('enabled')).toMatchObject({ text: 'true', overridden: false })
  })

  it('dispose stops later scope mutations from reaching bound stores', () => {
    const scope = new FakeForm<Record<string, unknown>>({ name: 'before' })
    const form = new CardForm(scope, fields())
    const store = form.bind(() => form.field('name').text)
    expect(store.getSnapshot()).toBe('before')
    form.dispose()
    form.dispose()
    scope.user.name = 'after'
    scope.settle()
    scope.notify()
    expect(store.getSnapshot()).toBe('before')
  })
})

describe('CardForm atomic save', () => {
  const batchFields = () => [numberField('size'), textField('name'), textField('url')]

  it('sends every planned write in one atomic form.mutate call', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ size: 32 })
    const form = new CardForm(scope, batchFields())
    const actions = form.actions()
    actions.edit('size', '64')
    actions.edit('name', 'hugo')
    await form.save()
    expect(scope.mutate).toHaveBeenCalledTimes(1)
    expect(scope.mutate).toHaveBeenCalledWith([
      { op: 'set', path: ['size'], value: 64 },
      { op: 'set', path: ['name'], value: 'hugo' },
    ])
    expect(scope.set).not.toHaveBeenCalled()
    expect(scope.unset).not.toHaveBeenCalled()
    expect(form.shell().dirty).toBe(false)
  })

  it('keeps every draft staged when the mutation answers false', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ name: 'old', url: 'old-url' })
    scope.refuseMutate = true
    const form = new CardForm(scope, batchFields())
    const actions = form.actions()
    actions.edit('name', 'new')
    actions.edit('url', 'new-url')
    await form.save()
    expect(scope.mutate).toHaveBeenCalledTimes(1)
    expect(form.shell()).toMatchObject({ failed: true, dirty: true, saving: false })
    expect(form.shell().failedReason).toBeUndefined()
    expect(form.field('url')).toMatchObject({ text: 'new-url' })
    expect(form.field('name')).toMatchObject({ text: 'new' })
  })

  it('keeps every draft staged when the transport rejects the mutation', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ name: 'old', url: 'old-url' })
    scope.mutate.mockRejectedValue(new Error('rejected by the host validator'))
    const form = new CardForm(scope, batchFields())
    const actions = form.actions()
    actions.edit('name', 'new')
    actions.edit('url', 'new-url')
    await form.save()
    expect(form.shell()).toMatchObject({ failed: true, dirty: true })
    expect(form.shell().failedReason).toBe('rejected by the host validator')
    expect(form.field('url')).toMatchObject({ text: 'new-url' })
  })

  it('treats a redacted secret set as landed when the mutation settles', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ model: 'm' })
    scope.redacted.add('apiKey')
    const form = new CardForm(scope, [textField('model'), secretField('apiKey')])
    form.actions().edit('apiKey', 'sk-secret')
    await form.save()
    expect(scope.mutate).toHaveBeenCalledWith([{ op: 'set', path: ['apiKey'], value: 'sk-secret' }])
    expect(form.shell()).toMatchObject({ failed: false, dirty: false })
    expect((scope.getSnapshot().user as Record<string, unknown>).apiKey).toBeUndefined()
    expect(scope.heldSecrets.has('apiKey')).toBe(true)
  })

  it('clears a field with an unset operation when its draft is empty', async () => {
    const scope = new FakeForm<Record<string, unknown>>({ model: 'm' })
    const form = new CardForm(scope, [textField('model'), secretField('apiKey')])
    form.actions().edit('model', '')
    await form.save()
    expect(scope.mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['model'] }])
    expect(form.shell()).toMatchObject({ failed: false, dirty: false })
  })
})