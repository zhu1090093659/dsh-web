
export const SERVICE_UNAVAILABLE_ATTEMPTS = 5
export const SERVICE_UNAVAILABLE_BACKOFF_MS = 2_000

function codeIsOneOf(error: unknown, bare: string): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === bare || code === `gateway/${bare}`
}





export function isServiceUnavailable(error: unknown): boolean {
  return codeIsOneOf(error, 'service-unavailable')
}





export function isInvocationUnavailable(error: unknown): boolean {
  return codeIsOneOf(error, 'invocation-unavailable')
}


export function isDefinitionWithdrawn(error: unknown): boolean {
  return codeIsOneOf(error, 'definition-unavailable')
}


export function isArgumentsInvalid(error: unknown): boolean {
  return codeIsOneOf(error, 'arguments-invalid')
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}


export function failureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > 300 ? `${message.slice(0, 297)}...` : message
}







export function errorCodeOf(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && code !== '' ? code : fallback
}








export async function withServiceUnavailableRetry<T>(
  run: () => Promise<T>,
  options: { attempts?: number; backoffMs?: number } = {},
): Promise<T> {
  const attempts = options.attempts ?? SERVICE_UNAVAILABLE_ATTEMPTS
  const backoffMs = options.backoffMs ?? SERVICE_UNAVAILABLE_BACKOFF_MS
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (!isServiceUnavailable(error) || attempt >= attempts) throw error
      await delay(backoffMs)
    }
  }
}
