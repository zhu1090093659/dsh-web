/**
 * Runs side effects outside the caller's AsyncLocalStorage context so an HMR watcher refresh cannot re-enter its exclusive transaction.
 * Timers and promises inherit the current store; only a module-scoped AsyncResource with a root trigger starts clean.
 */

import { AsyncResource } from 'node:async_hooks'

/**
 * Module scope keeps this resource outside every transaction; work scheduled through it inherits the root context.
 */
const DETACHED = new AsyncResource('dsh-web:detached-work', { triggerAsyncId: 0 })

/**
 * Runs work synchronously in the root async context; work that must defer can schedule its own timer inside.
 */
export function runDetached<T>(work: () => T): T {
  return DETACHED.runInAsyncScope(work)
}