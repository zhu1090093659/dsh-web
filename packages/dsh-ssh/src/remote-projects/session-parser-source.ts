import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

let cached: string | undefined

export function getSessionParserSource(): string {
  if (cached !== undefined) return cached
  const requireFromHere = createRequire(import.meta.url)
  const ts = requireFromHere('typescript') as {
    ScriptTarget: { ES2018: number }
    ModuleKind: { CommonJS: number }
    transpileModule(source: string, options: { compilerOptions: Record<string, number | boolean>; fileName: string }): { outputText: string }
  }
  const result = ts.transpileModule(readFileSync(new URL('./session-parser.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2018, module: ts.ModuleKind.CommonJS, removeComments: true },
    fileName: 'session-parser.ts',
  })
  cached = result.outputText
  return cached
}
