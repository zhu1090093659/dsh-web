import { en, zh, type SkillExplorerKey } from './locales.ts'

export type TranslateValues = Record<string, string | number>

export function dictionary(): Record<string, string> {
  // Chinese keeps the Chinese table; every other UI language falls back to English.
  const lang = (typeof document !== 'undefined' && document.documentElement.lang !== '' ? document.documentElement.lang : 'zh').toLowerCase()
  return lang.startsWith('zh') ? { ...zh } : { ...en }
}

let runtimeT: ((key: SkillExplorerKey, values?: TranslateValues) => string) | undefined

export function setRuntimeTranslate(t: ((key: SkillExplorerKey, values?: TranslateValues) => string) | undefined): void {
  runtimeT = t
}

export function tt(key: SkillExplorerKey, values?: TranslateValues): string {
  if (runtimeT !== undefined) return runtimeT(key, values)
  let text: string = dictionary()[key] ?? key
  if (values !== undefined) {
    for (const [name, value] of Object.entries(values)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}
