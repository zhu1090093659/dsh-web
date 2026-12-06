export type TestDictionary = Record<string, string>

export function translate(dictionary: TestDictionary): (key: string, params?: Record<string, unknown>) => string {
  return (key: string, params?: Record<string, unknown>): string => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match: string, name: string): string => {
      const value = params[name]
      return value === undefined ? match : String(value)
    })
  }
}
