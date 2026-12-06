
export function dshLines(options: { sessionId: string; text?: string; error?: string }): string[] {
  const lines = [JSON.stringify({ type: 'session', sessionId: options.sessionId })]
  if (options.error !== undefined) {
    lines.push(JSON.stringify({ type: 'final', sessionId: options.sessionId, reason: { kind: 'failed', error: { message: options.error } } }))
  } else {
    lines.push(JSON.stringify({ type: 'final', sessionId: options.sessionId, reason: { kind: 'completed' }, text: options.text ?? '' }))
  }
  return lines
}

export function dshOutput(options: { sessionId: string; text?: string; error?: string }): string {
  return dshLines(options).join('\n') + '\n'
}

/**
 * A prompt that prints adapter events lets the shipped launcher run end to end without a model account.
 */
export function printingPrompt(lines: readonly string[]): string {
  for (const line of lines) {
    if (line.includes("'")) throw new Error('a printed line cannot carry a single quote')
  }
  return "printf '%s\\n' " + lines.map(line => "'" + line + "'").join(' ')
}

export function waitingLoop(flagPath: string, spins = 600): string {
  return "i=0\nwhile [ ! -f '" + flagPath + "' ] && [ $i -lt " + String(spins) + ' ]; do i=$((i+1)); sleep 0.02; done'
}
