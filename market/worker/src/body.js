/**
 * Bounded JSON body reader for the edge API. Every unauthenticated POST
 * handler caps its body: the Content-Length fast path rejects before
 * reading, and the post-read length check bounds parsing cost when the
 * header is absent or lies (the isolate still buffers the body in memory,
 * so the cap limits parse/CPU, not isolate buffering).
 */

const UTF8_ENCODER = new TextEncoder()

/** Parse a JSON body within maxBytes; failure is 'payload-too-large' or 'invalid-json'. */
export async function readJsonCapped(request, maxBytes) {
  const declared = Number(request.headers.get('content-length') || '')
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, error: 'payload-too-large' }
  let text
  try { text = await request.text() } catch { return { ok: false, error: 'invalid-json' } }
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes, so skip encoding when strictly below maxBytes/3.
  if (text.length > maxBytes) return { ok: false, error: 'payload-too-large' }
  if (text.length * 3 > maxBytes && UTF8_ENCODER.encode(text).byteLength > maxBytes) {
    return { ok: false, error: 'payload-too-large' }
  }
  try { return { ok: true, value: JSON.parse(text) } } catch { return { ok: false, error: 'invalid-json' } }
}
