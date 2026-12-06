export const WAIT_TIMEOUT_MS = 2_000

const POLL_MS = 5

export async function waitUntil(
  label: string,
  predicate: () => boolean,
  timeoutMs: number = WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out after ' + timeoutMs + ' ms waiting for ' + label)
    await new Promise<void>((resolve) => { setTimeout(resolve, POLL_MS) })
  }
}

export function waitForSignal<T>(
  label: string,
  setup: (settle: (value: T) => void) => void,
  timeoutMs: number = WAIT_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('timed out after ' + timeoutMs + ' ms waiting for ' + label))
    }, timeoutMs)
    setup((value: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    })
  })
}
