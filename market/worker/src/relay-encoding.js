/**
 * Wire-encoding normalization for the relay hop.
 *
 * The tunneled host may return gzip bytes under no content-encoding, and the
 * bridge can carry an already-gzipped body with its header. Either way the edge
 * may compress again and the phone decodes one layer too few (issues #2030 and
 * #2052). This hop therefore guarantees that bytes it hands on are not
 * compressed: gzip magic is decompressed one layer at a time with
 * cache-control: no-transform; plain bodies pass through byte-identical; an
 * unsupported coding passes through untouched. Connectors request identity so
 * bridged bodies arrive uncompressed in the first place.
 */

const GZIP_MAGIC = [0x1f, 0x8b]

const LENGTH_HEADER = 'content-length'

const ENCODING_HEADER = 'content-encoding'

const NO_CODING = new Set(['', 'identity'])

const GZIP_CODING = 'gzip'

// Two layers cover the origin's own gzip and the double-compressed shape from
// #2052; a third is passed through.
const MAX_GZIP_LAYERS = 2

function startsWithGzip(chunk) {
  if (chunk === undefined || chunk.byteLength < GZIP_MAGIC.length) return false
  const head = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
  return head[0] === GZIP_MAGIC[0] && head[1] === GZIP_MAGIC[1]
}

// Replay the first chunk, then drain the origin reader while keeping cancellation
// attached to the source.
function replayStream(reader, first) {
  let drained = false
  return new ReadableStream({
    async pull(controller) {
      if (!drained) {
        drained = true
        controller.enqueue(first)
        return
      }
      const next = await reader.read()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

// Open one gzip layer: return a reader for the decoded bytes and its first chunk.
async function decodeGzipLayer(reader, first) {
  const decoded = replayStream(reader, first).pipeThrough(new DecompressionStream(GZIP_CODING)).getReader()
  return { reader: decoded, first: await decoded.read() }
}

function isBinaryOrGzipDownload(response) {
  const contentType = (response.headers.get('content-type') ?? '').trim()
  if (/^application\/(?:(?:x-)?gzip|octet-stream)(?:\s*;|$)/i.test(contentType)) return true
  const disposition = (response.headers.get('content-disposition') ?? '').trim()
  return /^attachment(?:\s*;|$)/i.test(disposition)
}

async function readAtLeastTwoBytes(reader, firstChunk) {
  let bytes = firstChunk instanceof Uint8Array ? firstChunk : new Uint8Array(firstChunk)
  while (bytes.byteLength < GZIP_MAGIC.length) {
    if (bytes.byteLength === 1 && bytes[0] !== GZIP_MAGIC[0]) break
    const next = await reader.read()
    if (next.done) break
    const chunk = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value)
    if (chunk.byteLength === 0) continue
    const merged = new Uint8Array(bytes.byteLength + chunk.byteLength)
    merged.set(bytes, 0)
    merged.set(chunk, bytes.byteLength)
    bytes = merged
  }
  return bytes
}

// Identity headers: drop encoding and compressed length, and append no-transform without erasing origin directives.
function identityHeaders(source) {
  const headers = new Headers(source.headers)
  headers.delete(ENCODING_HEADER)
  headers.delete(LENGTH_HEADER)
  const existing = (headers.get('cache-control') ?? '').trim()
  if (existing === '') {
    headers.set('cache-control', 'no-transform')
  } else if (!/(?:^|,)\s*no-transform(?:\s*,|$)/i.test(existing)) {
    headers.set('cache-control', `${existing}, no-transform`)
  }
  return headers
}

// Normalize a proxied response so its declared encoding matches its bytes.
export async function normalizeWireEncoding(response) {
  // A 101 upgrade, a 204/304 and a HEAD answer carry no body to judge, and a
  // rebuilt status text is the one thing a socket-backed 101 cannot survive.
  if (response.body === null) return response
  const declared = (response.headers.get(ENCODING_HEADER) ?? '').trim().toLowerCase()
  // A coding this hop cannot decode, and a list of them, travel as they arrived.
  if (!NO_CODING.has(declared) && declared !== GZIP_CODING) return response
  const skipMagicSniff = isBinaryOrGzipDownload(response)
  const maxLayers = declared === GZIP_CODING
    ? (skipMagicSniff ? 1 : MAX_GZIP_LAYERS)
    : (skipMagicSniff ? 0 : MAX_GZIP_LAYERS)
  if (maxLayers === 0) return response

  let reader = response.body.getReader()
  let first
  try {
    first = await reader.read()
  } catch (error) {
    await reader.cancel().catch(() => {})
    console.warn(JSON.stringify({ relay: 'encoding-read-failed', message: error instanceof Error ? error.message : String(error) }))
    return new Response('relay: the instance stream failed before its first byte', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
  if (first.done) return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })

  let bytes
  try {
    bytes = await readAtLeastTwoBytes(reader, first.value)
  } catch (error) {
    await reader.cancel().catch(() => {})
    console.warn(JSON.stringify({ relay: 'encoding-read-failed', message: error instanceof Error ? error.message : String(error) }))
    return new Response('relay: the instance stream failed before its first byte', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
  let layers = 0
  while (layers < maxLayers && startsWithGzip(bytes)) {
    let opened
    try {
      opened = await decodeGzipLayer(reader, bytes)
    } catch (error) {
      // The declaration said gzip and the bytes were not: there is no honest
      // layer count to state, so the answer says the hop could not read it
      // instead of handing the phone a body it cannot decode either.
      console.warn(JSON.stringify({ relay: 'encoding-decode-failed', message: error instanceof Error ? error.message : String(error) }))
      return new Response('relay: the instance answered a body this hop could not decode', {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    layers += 1
    reader = opened.reader
    if (opened.first.done) {
      return new Response(null, { status: response.status, statusText: response.statusText, headers: identityHeaders(response) })
    }
    try {
      bytes = layers < maxLayers ? await readAtLeastTwoBytes(reader, opened.first.value) : opened.first.value
    } catch (error) {
      await reader.cancel().catch(() => {})
      console.warn(JSON.stringify({ relay: 'encoding-decode-failed', message: error instanceof Error ? error.message : String(error) }))
      return new Response('relay: the instance answered a body this hop could not decode', {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
  }

  // Nothing was compressed. Every header travels exactly as the origin sent it.
  if (layers === 0) {
    return new Response(replayStream(reader, bytes), { status: response.status, statusText: response.statusText, headers: response.headers })
  }
  // Deeper than this hop peels. The origin's own declaration still describes
  // one decodable layer, so it stays in force rather than being dropped here.
  if (startsWithGzip(bytes)) {
    console.warn(JSON.stringify({ relay: 'encoding-layers', layers: MAX_GZIP_LAYERS }))
    return new Response(replayStream(reader, bytes), { status: response.status, statusText: response.statusText, headers: response.headers })
  }
  return new Response(replayStream(reader, bytes), { status: response.status, statusText: response.statusText, headers: identityHeaders(response) })
}
