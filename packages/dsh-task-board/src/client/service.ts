import type { BoardController } from '../core/controller.ts'
import type {
  TaskBoardClientFace,
  TaskBoardClientMirror,
  TaskBoardExtensionActionRequest,
  TaskBoardGroupingSelector,
  TaskBoardVisibilityPredicate,
} from '../core/extension.ts'
import type { TaskRecord } from '../core/tasks.ts'

interface PendingGroupingRegistration {
  selector: TaskBoardGroupingSelector
  active: boolean
  dispose?: () => void
}

export class TaskBoardClientService implements TaskBoardClientFace {
  private controller: BoardController | undefined
  private enabled = false
  private unsubscribeController: (() => void) | undefined
  /** Predicates registered before the controller exists, replayed on attach. */
  private readonly pendingVisibility: TaskBoardVisibilityPredicate[] = []
  /** Source selectors registered before the controller exists, replayed on attach. */
  private readonly pendingGrouping: PendingGroupingRegistration[] = []
  private readonly listeners = new Set<(mirror: TaskBoardClientMirror) => void>()

  attach(controller: BoardController): void {
    if (this.controller === controller) return
    this.detach()
    this.controller = controller
    this.unsubscribeController = controller.subscribe(() => { this.notify() })
    for (const predicate of this.pendingVisibility.splice(0)) controller.registerVisibility(predicate)
    for (const registration of this.pendingGrouping.splice(0)) {
      if (registration.active) registration.dispose = controller.registerGrouping(registration.selector)
    }
    this.notify()
  }

  detach(): void {
    if (this.controller === undefined) return
    this.unsubscribeController?.()
    this.unsubscribeController = undefined
    this.controller = undefined
    this.notify()
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    this.notify()
  }

  dispatch(request: TaskBoardExtensionActionRequest): Promise<boolean> {
    if (this.controller === undefined) return Promise.resolve(false)
    return this.controller.dispatchExtension(request)
  }

  registerVisibility(predicate: TaskBoardVisibilityPredicate): () => void {
    if (this.controller !== undefined) return this.controller.registerVisibility(predicate)
    this.pendingVisibility.push(predicate)
    return () => {
      const index = this.pendingVisibility.indexOf(predicate)
      if (index !== -1) this.pendingVisibility.splice(index, 1)
    }
  }

  registerGrouping(selector: TaskBoardGroupingSelector): () => void {
    if (this.controller !== undefined) return this.controller.registerGrouping(selector)
    const registration: PendingGroupingRegistration = { selector, active: true }
    this.pendingGrouping.push(registration)
    return () => {
      registration.active = false
      registration.dispose?.()
      const index = this.pendingGrouping.indexOf(registration)
      if (index !== -1) this.pendingGrouping.splice(index, 1)
    }
  }

  subscribe(callback: (mirror: TaskBoardClientMirror) => void): () => void {
    this.listeners.add(callback)
    return () => { this.listeners.delete(callback) }
  }

  snapshot(): TaskBoardClientMirror {
    const state = this.controller?.getSnapshot()
    return {
      enabled: this.enabled,
      tasks: (state?.tasks ?? []) as readonly TaskRecord[],
      extensions: state?.extensions ?? {},
      hydrated: state?.host !== undefined,
      ...(state?.executionOptions.workspaces === undefined ? {} : { workspaces: state.executionOptions.workspaces }),
      ...(state?.transportError === undefined ? {} : { lastError: state.transportError }),
    }
  }

  private notify(): void {
    const mirror = this.snapshot()
    for (const listener of [...this.listeners]) {
      try {
        listener(mirror)
      } catch (error) {
        console.error('[dsh-task-board] extension mirror callback failed', error)
      }
    }
  }
}
