// Prefer a live relay or tunnel origin, then configured base, then LAN; never infer an origin from stale relay identity files.

export interface PairOriginFacts {
  readonly origin: string
  readonly source: 'realtime' | 'env' | 'lan'
}

export interface PairOriginLanTarget {
  readonly address: string
  readonly port: number
}

export interface DiscoverPairOriginOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly realtime?: () => string | undefined
  readonly lan?: () => PairOriginLanTarget | undefined
}

function originOf(base: string): string {
  return base.replace(/\/+$/, '')
}

export function discoverPairOrigin(options: DiscoverPairOriginOptions = {}): PairOriginFacts | undefined {
  const env = options.env ?? process.env
  const realtime = options.realtime?.()
  if (realtime !== undefined && realtime.trim() !== '') {
    return { origin: originOf(realtime.trim()), source: 'realtime' }
  }

  const configured = env.DSH_REMOTE_PUBLIC_BASE_URL?.trim()
  if (configured !== undefined && configured !== '') return { origin: originOf(configured), source: 'env' }

  const lan = options.lan?.()
  if (lan !== undefined && lan.address.trim() !== '' && Number.isFinite(lan.port)) {
    return { origin: `http://${lan.address.trim()}:${String(lan.port)}`, source: 'lan' }
  }
  return undefined
}
