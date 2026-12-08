/**
 * Accumulates raw child-process output and decodes it once at read time.
 * Windows consoles may emit OEM code pages, and per-chunk decoding corrupts characters split across reads.
 */

export interface OutputCapture {
  push(chunk: Uint8Array): void
  /** Decodes the captured bytes; repeated reads return the same text. */
  read(): string
  /** Reports whether earlier bytes were dropped to stay within maxBytes. */
  trimmed(): boolean
}

function replacementCount(text: string): number {
  let count = 0
  for (const character of text) {
    if (character === '\uFFFD') count += 1
  }
  return count
}

/**
 * Uses strict UTF-8 when valid; otherwise selects the candidate with the fewest replacement characters.
 */
export function decodeConsoleBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // Prefer the least-lossy fallback so one bad byte does not rewrite UTF-8 text as legacy-code-page gibberish.
    // Small-ICU builds may expose only the lenient UTF-8 pass.
    let best: string | undefined
    let bestLoss = Number.POSITIVE_INFINITY
    for (const label of ['gbk', 'utf-8']) {
      let text: string
      try {
        text = new TextDecoder(label).decode(bytes)
      } catch {
        continue
      }
      const loss = replacementCount(text)
      if (loss < bestLoss) {
        best = text
        bestLoss = loss
      }
    }
    /* v8 ignore next 3 -- reachable only without the legacy code page AND without the lenient pass */
    if (best === undefined) return Buffer.from(bytes).toString('utf8')
    return best
  }
}

/**
 * Bounds retained bytes by dropping from the front, where failure context is least likely.
 * The cut removes UTF-8 continuation bytes and a dangling legacy lead byte so the seam stays readable.
 */
export function createOutputCapture(maxBytes: number): OutputCapture {
  let buffer = Buffer.alloc(0)
  let trimmed = false
  return {
    push(chunk: Uint8Array): void {
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, Buffer.from(chunk)])
      if (buffer.length <= maxBytes) return
      let start = buffer.length - maxBytes
      while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1
      buffer = Buffer.from(buffer.subarray(start))
      trimmed = true
    },
    read(): string {
      const text = decodeConsoleBytes(buffer)
      return trimmed && text.startsWith('\uFFFD') ? text.slice(1) : text
    },
    trimmed(): boolean {
      return trimmed
    },
  }
}