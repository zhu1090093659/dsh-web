/** A bare model keeps the session provider; only provider/model pins replace it. */

export interface ModelRoute {
  provider?: string
  model: string
}

/** Reject a half-parsed route instead of selecting a different model. */
export function parseModelPin(model: string | undefined): ModelRoute | undefined {
  const raw = model?.trim()
  if (raw === undefined || raw === '') return undefined
  const slash = raw.indexOf('/')
  if (slash < 0) return { model: raw }
  const provider = raw.slice(0, slash).trim()
  const modelId = raw.slice(slash + 1).trim()
  if (provider === '' || modelId === '') return undefined
  return { provider, model: modelId }
}
