/**
 * Facts are durable anchors, not sources of truth: replay successful calls
 * from both wire shapes, and let the model revoke stale entries by tag.
 */

export const name = 'liangshen-fact-ledger'

export const inject = ['tools']

export const FACT_LEDGER_TOOL = 'fact_register'

export const MAX_FACT_CHARS = 160

export const MAX_FACTS = 12

/**
 * Read native `tool/call` and settled `tool/ptc-dispatch` records. Failed
 * dispatches contribute nothing; dispatch-start records are not settled.
 */
function factRegisterCall(event) {
  if (event?.type === 'tool/ptc-dispatch') {
    const dispatch = event.data
    if (dispatch?.name !== FACT_LEDGER_TOOL || dispatch?.isError === true) return undefined
    return dispatch
  }
  if (event?.type !== 'tool/call' || event.data?.name !== FACT_LEDGER_TOOL) return undefined
  return event.data
}

export function applyFactLedgerEvent(facts, event) {
  const register = Array.isArray(facts) ? facts : []
  const data = factRegisterCall(event)
  if (data === undefined) return register
  let args = data.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = undefined }
  }
  if (args === undefined || args === null) return register
  if (typeof args.revoke === 'string' && args.revoke.trim() !== '') {
    const tag = args.revoke.trim()
    for (let index = register.length - 1; index >= 0; index -= 1) {
      if (register[index].tag === tag || register[index].text === tag) register.splice(index, 1)
    }
    return register
  }
  if (typeof args.fact !== 'string' || args.fact.trim() === '') return register
  const text = args.fact.trim().slice(0, MAX_FACT_CHARS)
  if (register.some(entry => entry.text === text)) return register
  const tag = typeof args.tag === 'string' && args.tag.trim() !== '' ? args.tag.trim() : undefined
  register.push({ text, tag })
  if (register.length > MAX_FACTS) register.splice(0, register.length - MAX_FACTS)
  return register
}

export function foldFactLedger(events) {
  const facts = []
  for (const event of Array.isArray(events) ? events : []) applyFactLedgerEvent(facts, event)
  return facts
}

export function renderLedgerField(facts) {
  if (!Array.isArray(facts) || facts.length === 0) return undefined
  const rendered = facts.map(entry => entry.tag === undefined ? entry.text : `${entry.text} [${entry.tag}]`)
  return `key facts: ${rendered.join(' ; ')}`
}

export function apply(ctx) {
  ctx.tools.register({
    name: FACT_LEDGER_TOOL,
    // This log-only tool stays callable inside remote SSH execution environments.
    environment: 'independent',
    description: [
      'Pin one key fact into this session working context — the line the runtime projects next to the newest message every step. Use it for the facts a long session must not lose: a hard user constraint, a confirmed architecture decision, a path that already failed.',
      `A fact is one short line (<= ${MAX_FACT_CHARS} chars); at most ${MAX_FACTS} stay pinned, the oldest dropping off. Pass the same text again to no-op; pass the revoke field with a fact tag (or its exact text) to unpin everything under it.`,
      'Pin sparingly: the register rides the guaranteed-attention window, and flooding it dilutes every other fact.',
      'A pinned fact is an anchor, not current state: it is republished verbatim, so a fact whose subject later changed reads exactly as fresh as it did when pinned. Before planning on a fact, re-read its subject if that subject moved; once the subject is settled, revoke the entry instead of leaving a stale line pinned.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        fact: {
          type: 'string',
          description: 'The single-line fact to pin (for example "User requires TypeScript strict mode, no any"). Omit when revoking.',
        },
        tag: {
          type: 'string',
          description: 'An optional short tag naming the fact\'s topic (for example "constraints", "auth-decision") so it can be revoked by tag later.',
        },
        revoke: {
          type: 'string',
          description: 'Revoke every pinned fact under this tag (or matching this exact text). When set, the fact field is ignored.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    /**
     * The handler only validates and reports; durable event replay makes
     * overlapping registrations safe.
     */
    isConcurrencySafe: () => true,
    async execute(args) {
      if (typeof args?.revoke === 'string' && args.revoke.trim() !== '') {
        return { text: `Revocation recorded for "${args.revoke.trim()}": every pinned fact under that tag (or matching that text) is dropped from the next step's working context.` }
      }
      if (typeof args?.fact !== 'string' || args.fact.trim() === '') {
        throw new Error('fact_register requires either a non-empty `fact` to pin or a non-empty `revoke` tag/text to unpin')
      }
      const text = args.fact.trim().slice(0, MAX_FACT_CHARS)
      const tagged = typeof args?.tag === 'string' && args.tag.trim() !== '' ? ` under tag "${args.tag.trim()}"` : ''
      return { text: `Pinned${tagged}: "${text}". It rides the working-context line from the next step on.` }
    },
  })
}
