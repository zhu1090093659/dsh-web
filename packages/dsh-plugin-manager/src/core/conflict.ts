
import type { LayerState } from './patch-diff.ts'

export interface ControlChange {
  id: string
  name: string
  from: LayerState
  to: LayerState
}
