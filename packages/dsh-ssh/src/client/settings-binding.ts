/**
 * Resolve this plugin's profile entry through the family binder when present;
 * otherwise identify it on the shared forms surface by the field its own
 * Config schema declares.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConfigForm, ConfigFormSnapshot, ConfigForms } from '@deepseek-ai/dsh-client-ui-settings/client'


export interface ConfigFormSpec<T> {

  namespace: string
  /** Narrow beyond the Host schema; undefined keeps the Host-resolved section. */
  decode?: (section: unknown) => T | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional family binder; absence falls back to ctx.configForms. */
    webUiSettings?: { bind<S>(spec: ConfigFormSpec<S>): ConfigForm<S> }
  }
}


export interface SettingsReader<T> {
  /** Current snapshot, referentially stable until the next change. */
  getSnapshot(): ConfigFormSnapshot<T>

  subscribe(listener: () => void): () => void
}


export interface SettingsBinding<T> extends SettingsReader<T> {

  dispose(): void
}

/** Nothing is readable or writable until the Host answers with this entry. */
const PENDING_SNAPSHOT: ConfigFormSnapshot<never> = {
  status: 'loading',
  value: undefined,
  base: undefined,
  user: undefined,
  revision: undefined,
  writable: false,
}


function carriesField(section: unknown, field: string): boolean {
  return typeof section === 'object' && section !== null && Object.hasOwn(section, field)
}

/**
 * The shared surface carries no package identity, so recognize the entry by its
 * declared field. Re-resolve on every mirror change and report loading until a
 * form is bound.
 */
class SharedFormsReader<T> implements SettingsReader<T> {
  private readonly listeners = new Set<() => void>()
  private readonly unsubscribeMirror: () => void
  private unsubscribeForm: (() => void) | undefined
  private form: ConfigForm<T> | undefined
  private snapshot: ConfigFormSnapshot<T> = PENDING_SNAPSHOT as ConfigFormSnapshot<T>





  constructor(private readonly forms: ConfigForms, private readonly field: string) {
    this.unsubscribeMirror = forms.describe().subscribe(() => {
      this.bind()
      this.publish()
    })
    this.bind()
  }

  getSnapshot(): ConfigFormSnapshot<T> {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }


  dispose(): void {
    this.unsubscribeMirror()
    this.unsubscribeForm?.()
    this.unsubscribeForm = undefined
    this.listeners.clear()
  }


  private bind(): void {
    if (this.form !== undefined) return
    const namespaces = this.forms.describe().getSnapshot().view?.namespaces
    const entry = namespaces?.find(candidate => carriesField(candidate.value, this.field))
    if (entry === undefined) return
    const form = this.forms.get<T>(entry.ns)
    // A missing form leaves the reader unbound so a later mirror answer can retry without failing boot.
    if (form === undefined) return
    this.form = form
    this.snapshot = form.getSnapshot()
    this.unsubscribeForm = form.subscribe(() => {
      this.snapshot = form.getSnapshot()
      this.publish()
    })
  }

  private publish(): void {
    for (const listener of this.listeners) listener()
  }
}








export function bindSettingsReader<T>(ctx: ClientContext, namespace: string, field: string): SettingsBinding<T> {
  const family = ctx.get('webUiSettings')
  if (family !== undefined) {
    const form = family.bind<T>({ namespace })
    return {
      getSnapshot: () => form.getSnapshot(),
      subscribe: listener => form.subscribe(listener),
      dispose: () => {},
    }
  }
  return new SharedFormsReader<T>(ctx.configForms, field)
}
