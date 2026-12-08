/** Inject timers so polling stays observable and cancellable without patching globals. */

export interface HostTimerFace {
  timeout(callback: () => void, delay: number): () => void
  interval(callback: () => void, delay: number): () => void
}
