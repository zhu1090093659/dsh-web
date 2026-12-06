// Mermaid bakes palette colors into SVG, so theme changes require re-rendering instead of CSS recoloring.

export function mermaidTheme(isDark: boolean): 'default' | 'dark' {
  return isDark ? 'dark' : 'default'
}

export function shellIsDark(): boolean {
  return document.body.hasAttribute('data-ds-dark-theme')
}

export function watchTheme(onChange: (isDark: boolean) => void): () => void {
  const observer = new MutationObserver(() => { onChange(shellIsDark()) })
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
  return () => { observer.disconnect() }
}
