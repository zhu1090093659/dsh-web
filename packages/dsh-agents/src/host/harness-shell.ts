/** Every remote value becomes one single-quoted POSIX word. */

export function harnessShellQuote(value: string): string {
  if (value.includes('\u0000')) throw new RangeError('a shell word cannot carry a NUL byte')
  return `'${value.split("'").join("'\\''")}'`
}

export function harnessShellJoin(words: readonly string[]): string {
  return words.map(harnessShellQuote).join(' ')
}

export function harnessShellWriteFile(path: string, content: string): string {
  return `printf '%s' ${harnessShellQuote(content)} > ${harnessShellQuote(path)}`
}
