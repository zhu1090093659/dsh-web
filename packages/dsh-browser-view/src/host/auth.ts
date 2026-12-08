/**
 * Retry once with a process launch token only for this Host's own loopback
 * authentication page. Every failure degrades silently to the original page.
 */

import { isLoopbackHostname } from './loopback.ts'

const AUTH_CHALLENGE_TEXT = /dsh web authentication required/i

/**
 * Post-#8266 Hosts can refuse route admission before the token exchange and
 * answer the site root with this generic body.
 */
const ADMISSION_REJECTION_TEXT = /^\s*unauthorized\s*$/i

export const DOCUMENT_TEXT_EXPRESSION = "document.body ? document.body.innerText : ''"

/**
 * The remote-connection sign-in copy is localized, so recognize its heading
 * plus one sign-in method. This shape is generic and requires the caller to
 * prove the page came from this Host's own root.
 */
export const LOGIN_PAGE_EXPRESSION
  = "document.querySelector('h1#title') !== null && document.querySelector('form#token-form, dsh-device-pairing') !== null"

export interface AuthenticatedUrlSource {
  authenticatedUrl(baseUrl: string): string
}

export function isAuthChallengeText(text: string): boolean {
  return AUTH_CHALLENGE_TEXT.test(text)
}

/**
 * Any local service can return `unauthorized`; trust it only for this Host's
 * own listener.
 */
export function isAdmissionRejectionText(text: string): boolean {
  return ADMISSION_REJECTION_TEXT.test(text)
}

/**
 * Same listener means loopback authority, protocol, and port all match.
 */
export function isSameLoopbackOrigin(url: string, origin: string): boolean {
  let target: URL
  let own: URL
  try {
    target = new URL(url)
    own = new URL(origin)
  } catch {
    return false
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false
  if (target.protocol !== own.protocol) return false
  if (!isLoopbackHostname(target.hostname) || !isLoopbackHostname(own.hostname)) return false
  if (target.port !== own.port) return false
  return target.hostname === own.hostname || target.hostname === 'localhost'
}

/**
 * The token exchange redirects only GET /, so a refusal elsewhere cannot be
 * cleared by a ticketed retry.
 */
export function isHostRootUrl(url: string): boolean {
  try {
    return new URL(url).pathname === '/'
  } catch {
    return false
  }
}

/**
 * A remote page can imitate any challenge text, so only loopback navigation
 * targets are eligible for a token retry.
 */
export function isLoopbackTarget(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return isLoopbackHostname(parsed.hostname)
}
