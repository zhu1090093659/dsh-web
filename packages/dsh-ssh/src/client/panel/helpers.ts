




import { en, t, zh, type SshKey } from '../locales.ts'


export type TranslateValues = Record<string, string | number>

/** Pick the dictionary from the document language at call time. */
export function dictionary(): Record<string, string> {

  const lang = (typeof document !== 'undefined' && document.documentElement.lang !== '' ? document.documentElement.lang : 'zh').toLowerCase()
  return lang.startsWith('zh') ? { ...zh } : { ...en }
}

/** Runtime SDK translator; the document-language dictionary remains the unwired fallback. */
let runtimeT: ((key: SshKey, values?: TranslateValues) => string) | undefined

/** Wire the SDK translator, or restore the document-language fallback with undefined. */
export function setRuntimeTranslate(t: ((key: SshKey, values?: TranslateValues) => string) | undefined): void {
  runtimeT = t
}


export function tt(key: SshKey, values?: TranslateValues): string {
  if (runtimeT !== undefined) return runtimeT(key, values)
  return t(dictionary(), key, values)
}


export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Last-resort terminal font stack when neither settings nor CSS names one. */
export const TERMINAL_FONT_FALLBACK = 'Menlo, Consolas, "Liberation Mono", monospace'

/** Live terminal-font setting source; changes apply without a remount. */
export interface TerminalFontSource {
  /** Current family, or undefined while unset or unloaded. */
  get(): string | undefined

  subscribe(listener: () => void): () => void
}

/**
 * xterm reads fonts from its options, so resolve the first non-empty value from
 * the plugin setting, the dedicated CSS hook, the official code-font token,
 * then the built-in fallback.
 */
export function resolveTerminalFontFamily(override?: string): string {
  const trimmed = override?.trim()
  if (trimmed !== undefined && trimmed !== '') return trimmed
  if (typeof getComputedStyle === 'function' && typeof document !== 'undefined') {
    const target = document.body ?? document.documentElement
    const style = getComputedStyle(target)
    for (const name of ['--dsh-ssh-terminal-font', '--ds-font-family-code']) {
      const value = style.getPropertyValue(name).trim()
      if (value !== '') return value
    }
  }
  return TERMINAL_FONT_FALLBACK
}
