/**
 * Every remote value becomes one single-quoted POSIX word; callers compose commands
 * from these helpers instead of interpolating raw text.
 */

/**
 * NUL is refused because no execve argument can carry it.
 */
export function shellQuote(value: string): string {
  if (value.includes('\u0000')) throw new RangeError('a shell word cannot carry a NUL byte')
  return `'${value.split("'").join("'\\''")}'`
}

export function shellJoin(words: readonly string[]): string {
  return words.map(shellQuote).join(' ')
}

export function shellEnsureDir(path: string): string {
  return `mkdir -p ${shellQuote(path)}`
}

/**
 * `printf '%s'` carries exact bytes as one quoted word without heredoc reinterpretation.
 */
export function shellWriteFile(path: string, content: string): string {
  return `printf '%s' ${shellQuote(content)} > ${shellQuote(path)}`
}

export function shellWriteFiles(entries: readonly { path: string; content: string }[]): string {
  return entries.map(entry => shellWriteFile(entry.path, entry.content)).join(' && ')
}

export function shellRemoveDir(path: string): string {
  return `rm -rf ${shellQuote(path)}`
}
