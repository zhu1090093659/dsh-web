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

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function assertSshLaunchCommand(env: Readonly<Record<string, string>> | undefined, argv: readonly string[]): void {
  if (argv.length === 0 || argv[0]!.trim() === '') throw new Error('the harness adapter returned no command')
  if (argv[0]!.startsWith('-')) throw new Error('the harness adapter returned an option-like command name')
  for (const key of Object.keys(env ?? {})) {
    if (!ENV_KEY_RE.test(key)) throw new Error('the env key "' + key + '" is not a variable name')
  }
}
