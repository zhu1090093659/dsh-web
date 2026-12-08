const DISALLOWED_ELEMENTS = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed'])

const SUSPICIOUS_CONTENT = /<script|javascript:/i

function isEventHandler(name: string): boolean {
  return /^on/i.test(name)
}

// data: is blocked because it can navigate to attacker-authored HTML; mermaid never needs it.
const EXECUTABLE_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:'])

// URL parsing applies browser control and whitespace normalization that prefix checks miss.
function isExecutableUrl(value: string): boolean {
  if (!value.includes(':')) {
    return false
  }
  try {
    return EXECUTABLE_SCHEMES.has(new URL(value, 'https://diagram.invalid/').protocol)
  } catch {
    return false
  }
}

// Sanitize third-party markup in a detached template before it can reach the page.
export function sanitizeSvg(svg: string): string {
  const template = document.createElement('template')
  template.innerHTML = svg
  const root = template.content

  for (const element of Array.from(root.querySelectorAll('*'))) {
    if (DISALLOWED_ELEMENTS.has(element.tagName.toLowerCase())) {
      element.remove()
      continue
    }
    for (const attribute of Array.from(element.attributes)) {
      if (isEventHandler(attribute.name) || isExecutableUrl(attribute.value)) {
        element.removeAttribute(attribute.name)
      }
    }
  }

  const cleaned = template.innerHTML
  // Reject cleaned markup that still carries an executable token so the caller falls back.
  if (SUSPICIOUS_CONTENT.test(cleaned)) {
    throw new Error('diagrams: rendered SVG still carries executable content after sanitizing')
  }
  return cleaned
}
