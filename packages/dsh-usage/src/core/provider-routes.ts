

import { adapterFor } from './adapters.ts'


export interface FoldableRoute {

  id: string

  live: boolean
}


export function foldAliasRoutes<T extends FoldableRoute>(routes: readonly T[]): T[] {
  return routes.filter((route) => {
    if (route.live) return true
    const family = adapterFor(route.id)
    if (family === undefined) return true
    return !routes.some((other) => other.live && adapterFor(other.id) === family)
  })
}
