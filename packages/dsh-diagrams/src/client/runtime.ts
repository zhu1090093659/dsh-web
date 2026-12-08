export interface MermaidRuntime {
  initialize: (config: Record<string, unknown>) => void
  render: (id: string, text: string) => Promise<{ svg: string }>
}

// The vendor bundle is third-party output; accept only the two methods this package calls.
export function runtimeIfLoaded(): MermaidRuntime | null {
  const candidate = (globalThis as Record<string, unknown>).mermaid
  if (typeof candidate !== 'object' || candidate === null) return null
  const checked = candidate as Record<string, unknown>
  if (typeof checked.initialize !== 'function' || typeof checked.render !== 'function') return null
  return checked as unknown as MermaidRuntime
}

let pending: Promise<MermaidRuntime> | undefined

export function loadRuntime(url: string): Promise<MermaidRuntime> {
  const loaded = runtimeIfLoaded()
  if (loaded !== null) return Promise.resolve(loaded)
  if (pending !== undefined) return pending
  pending = new Promise<MermaidRuntime>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.async = true
    script.addEventListener('load', () => {
      const runtime = runtimeIfLoaded()
      if (runtime === null) {
        pending = undefined
        reject(new Error('diagrams: the vendor script loaded but left no mermaid global'))
        return
      }
      resolve(runtime)
    })
    script.addEventListener('error', () => {
      pending = undefined
      reject(new Error(`diagrams: failed to load ${url}`))
    })
    document.head.appendChild(script)
  })
  return pending
}
