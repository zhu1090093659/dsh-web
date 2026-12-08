// A skill line is prompt text, not a registry command; commands/execute must not receive it.

export interface CommandItem {
  readonly name: string
  readonly description: string
  readonly kind: 'command' | 'skill'
  readonly line: string
}

function lineOf(name: string): string {
  return `/${name} `
}










function namedRow(row: unknown): { readonly name: string; readonly description: string } | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const { name, description } = row as { name?: unknown; description?: unknown }
  if (typeof name !== 'string' || name === '' || typeof description !== 'string') return undefined
  return { name, description }
}










export function commandItems(commands: readonly unknown[], skills: readonly unknown[]): readonly CommandItem[] {
  const items: CommandItem[] = []
  for (const [kind, rows] of [['command', commands], ['skill', skills]] as const) {
    for (const row of rows) {
      const named = namedRow(row)
      if (named === undefined) continue
      items.push({ name: named.name, description: named.description, kind, line: lineOf(named.name) })
    }
  }
  return items
}
















export function commandsUnavailable(code: string): boolean {
  return ['invocation-unavailable', 'definition-unavailable'].some(bare => code === bare || code === `gateway/${bare}`)
}
