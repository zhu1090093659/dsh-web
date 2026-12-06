import type { CdpEventListener, CdpTransport } from '../../src/core/cdp.ts'

export interface RecordedCall {
  method: string
  params: Record<string, unknown>
  sessionId: string | undefined
}

export type FakeResponse = unknown | ((params: Record<string, unknown>) => unknown)

export class FakeTransport implements CdpTransport {
  readonly calls: RecordedCall[] = []
  readonly responses = new Map<string, FakeResponse>()
  readonly listeners = new Map<string, Set<CdpEventListener>>()
  closed = false
  onSend: ((call: RecordedCall) => void) | undefined

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    const call: RecordedCall = { method, params, sessionId }
    this.calls.push(call)
    this.onSend?.(call)
    const response = this.responses.get(method)
    const value = typeof response === 'function'
      ? (response as (params: Record<string, unknown>) => unknown)(params)
      : response
    return (value ?? {}) as T
  }

  on(method: string, handler: CdpEventListener): () => void {
    let set = this.listeners.get(method)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(handler)
    return () => { set?.delete(handler) }
  }

  close(): void {
    this.closed = true
  }

  emit(method: string, params: Record<string, unknown> = {}, sessionId?: string): void {
    for (const handler of [...this.listeners.get(method) ?? []]) handler(params, sessionId)
  }

  callsOf(method: string): RecordedCall[] {
    return this.calls.filter(call => call.method === method)
  }

  lastCall(method: string): RecordedCall | undefined {
    return this.callsOf(method).at(-1)
  }
}
