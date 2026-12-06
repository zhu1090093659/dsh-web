/**
 * Contains unhandled async failures at the plugin boundary because the Host exits the process on any unhandled rejection.
 */

function formatFailure(label: string, error: unknown): Error {
  return new Error(`[${label}] unhandled async failure: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
}

/** Consumes and logs a rejection while returning the original promise for optional chaining. */
export function runGuarded<T>(promise: PromiseLike<T>, label: string, log: (error: unknown) => void = console.error): PromiseLike<T> {
  void Promise.resolve(promise).catch(error => {
    log(formatFailure(label, error))
  })
  return promise
}

/**
 * Logs and swallows sync throws and async rejections from each invocation.
 * The wrapper returns undefined instead of the handler's promise so no rejection escapes.
 */
export function guardedHandler<A extends unknown[]>(
  label: string,
  handler: (...args: A) => unknown,
  log: (error: unknown) => void = console.error,
): (...args: A) => unknown {
  return (...args: A) => {
    try {
      const result = handler(...args)
      if (isPromiseLike(result)) {
        void Promise.resolve(result).catch(error => {
          log(formatFailure(label, error))
        })
        return undefined
      }
      return result
    } catch (error) {
      log(formatFailure(label, error))
      return undefined
    }
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function'
}