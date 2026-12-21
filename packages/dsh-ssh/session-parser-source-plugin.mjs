import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const norm = p => p.replace(/\\/g, '/')
const MODULE_FILE = norm(fileURLToPath(new URL('./src/remote-projects/session-parser-source.ts', import.meta.url)))
const PARSER_FILE = fileURLToPath(new URL('./src/remote-projects/session-parser.ts', import.meta.url))

export function sessionParserSourcePlugin() {
  return {
    name: 'dsh-ssh-session-parser-source',
    load(id) {
      const clean = norm(String(id).split('?')[0])
      if (clean !== MODULE_FILE) return null
      if (typeof this.addWatchFile === 'function') this.addWatchFile(PARSER_FILE)
      const result = ts.transpileModule(readFileSync(PARSER_FILE, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2018, module: ts.ModuleKind.CommonJS, removeComments: true },
        fileName: 'session-parser.ts',
      })
      return { code: 'export function getSessionParserSource() {\n  return ' + JSON.stringify(result.outputText) + ';\n}\n' }
    },
  }
}
