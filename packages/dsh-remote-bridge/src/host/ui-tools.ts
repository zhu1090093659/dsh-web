// Refuse oversized pages before announcing them so the agent never waits for a card that cannot arrive.

import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { UiPresentReply } from '../core/hub.ts'
import { UI_HTML_MAX_BYTES, uiHtmlFits, uiKey } from '../core/ui.ts'
import type { JsonValue, UiCardView, UiState } from '../core/ui.ts'

export interface UiToolHost {
  present(card: UiCardView, signal?: AbortSignal): Promise<UiPresentReply>
}

export interface UiPresentationMeta {
  readonly key: string
  readonly title?: string
  readonly html: string
  readonly height?: number
  readonly state: UiState
}

export const UI_PRESENT_DESCRIPTION = [
  'Present one whole self-contained HTML page to the clients paired with this host, and wait for the user to act inside it.',
  "The call blocks until the user's FIRST action arrives; that action ({type, payload?}) is this call's result, and the card then stops accepting actions — present again if the page should keep taking them.",
  'Write a complete document starting with <!doctype html> and keep it within 256 KiB of UTF-8. Inline the CSS, the scripts and every image you can (data:), because external subresources must be https:; http:, ws: and file: are refused.',
  'The page cannot navigate: no top-level navigation, no window.open, no target=_blank, no cross-document jump. A link that leaves the card is dead by construction.',
  'Report an action with webkit.messageHandlers.dshui.postMessage({type, payload}) on iOS and postMessage({type, payload}) on desktop. type is your own name for the action (for example "submit", "choose" or "run"); payload is optional JSON within 8 KiB.',
  'Answers "unavailable" when no paired client announced the capability, and "invalid-args" when the page is over the cap — in both cases no frame is sent and nothing is shown.',
].join(' ')

export type UiPresentValue =
  | {
      readonly ok: true
      readonly key: string
      readonly delivered: number
      readonly type: string
      readonly payload?: JsonValue
    }
  | {
      readonly ok: false
      readonly reason: 'timeout' | 'cancelled'
      readonly key: string
      readonly delivered: number
    }
  | { readonly ok: false; readonly reason: 'unavailable' | 'invalid-args' }

function describe(value: unknown): string {
  if (typeof value !== 'object' || value === null) return 'ui_present finished'
  const record = value as { ok?: unknown; reason?: unknown; type?: unknown; delivered?: unknown }
  if (record.ok === true) {
    const delivered = typeof record.delivered === 'number' ? record.delivered : 0
    const type = typeof record.type === 'string' ? record.type : 'an action'
    return `presented to ${delivered} paired client(s); settled by the operator with "${type}"`
  }
  const reason = typeof record.reason === 'string' ? record.reason : 'unknown'
  if (reason === 'timeout' || reason === 'cancelled') {
    const delivered = typeof record.delivered === 'number' ? record.delivered : 0
    return `presented to ${delivered} paired client(s); the card was released without an action (${reason})`
  }
  return `ui_present was refused: ${reason}`
}














function presentationOf(args: { html: string; title?: string; height?: number }, value: unknown): Record<string, JsonValue> {
  if (typeof value !== 'object' || value === null) return {}
  const key = (value as { key?: unknown }).key
  if (typeof key !== 'string') return {}
  const ui: UiPresentationMeta = {
    key,
    ...(args.title === undefined ? {} : { title: args.title }),
    html: args.html,
    ...(args.height === undefined ? {} : { height: args.height }),
    state: 'settled',
  }
  return { ui: { ...ui } }
}






export function createUiPresentTool(host: UiToolHost): ToolDefinition {
  return defineTool({
    name: 'ui_present',
    environment: 'independent',
    description: UI_PRESENT_DESCRIPTION,
    parameters: {
      html: {
        type: 'string',
        required: true,
        description: `The whole page as one document, starting with <!doctype html>. At most ${UI_HTML_MAX_BYTES} bytes of UTF-8; inline what you can, external subresources are https: only.`,
      },
      title: {
        type: 'string',
        description: 'One header line for the card. Omit it and the header shows the state alone.',
      },
      height: {
        type: 'integer',
        description: 'Your suggested initial height in points. The client still measures the page and its own measurement wins.',
      },
    },
    output: {
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', const: true },
              key: { type: 'string', required: true, description: 'The card identity: "<sessionId>/<callId>".' },
              delivered: { type: 'integer', required: true, description: 'How many paired connections took the page.' },
              type: { type: 'string', required: true, description: 'The action name the page reported.' },
              payload: { type: 'json', description: 'The action payload, carried verbatim, within 8 KiB.' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', const: false },
              reason: { type: 'string', required: true, enum: ['timeout', 'cancelled'] },
              key: { type: 'string', required: true, description: 'The card that was presented and then released.' },
              delivered: { type: 'integer', required: true, description: 'How many paired connections took the page.' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', const: false },
              reason: { type: 'string', required: true, enum: ['unavailable', 'invalid-args'] },
            },
          },
        ],
      },
      render: (_args, value) => [{ type: 'text', text: describe(value) }],
      presentationMeta: (args, value) => presentationOf(args, value),
    },
    async execute(args, exec): Promise<UiPresentValue> {


      if (!uiHtmlFits(args.html)) return { ok: false, reason: 'invalid-args' }
      const sessionId = exec.agent?.id
      // A card needs a session identity; without one nothing is presented.

      if (sessionId === undefined) return { ok: false, reason: 'unavailable' }
      const key = uiKey(String(sessionId), String(exec.callId))
      const reply: UiPresentReply = await host.present({
        sessionId: String(sessionId),
        callId: String(exec.callId),
        html: args.html,
        ...(args.title === undefined ? {} : { title: args.title }),
        ...(args.height === undefined ? {} : { height: args.height }),
      }, exec.signal)
      if (reply.ok) {
        return {
          ok: true,
          key,
          delivered: reply.delivered,
          type: reply.type,
          ...(reply.payload === undefined ? {} : { payload: reply.payload }),
        }
      }
      // Carry card identity when the page reached a screen, even if the wait ended in refusal.


      switch (reply.reason) {
        case 'timeout':
        case 'cancelled':
          return { ok: false, reason: reply.reason, key, delivered: reply.delivered }
        case 'invalid-args':
          return { ok: false, reason: 'invalid-args' }
        default:
          return { ok: false, reason: 'unavailable' }
      }
    },
  })
}
