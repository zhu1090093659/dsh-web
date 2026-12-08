

import { isDeepSeekProviderRoute } from '../core/adapters.ts'
import { totalTokens } from '../core/ledger.ts'
import type { UsageWindowSummary } from '../core/types.ts'
import { VOUCHER_ART_DATA_URL } from './voucher-art.generated.ts'


export interface VoucherData {

  tokens: number

  calls: number

  cost: number

  from: string
  to: string
}


export const TOKENS_PER_WHALE_YUAN = 1_000_000


export function faceValue(tokens: number): number {
  return Math.max(1, Math.round(tokens / TOKENS_PER_WHALE_YUAN))
}


export function formatDay(ms: number): string {
  const date = new Date(ms)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}


export function voucherData(window: UsageWindowSummary | undefined): VoucherData | undefined {
  if (window === undefined) return undefined
  let tokens = 0
  let calls = 0
  let cost = 0
  for (const row of window.providers) {
    tokens += totalTokens(row.totals)
    calls += row.totals.calls
    if (isDeepSeekProviderRoute(row.provider)) cost += row.totals.cost
  }
  if (tokens <= 0) return undefined
  return { tokens, calls, cost, from: window.from, to: window.to }
}


export function formatDenomination(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US')
}


export function voucherSerial(face: number): string {
  return String(Math.max(0, Math.round(face)) % 1_000_000_000).padStart(9, '0')
}


export interface VoucherArt {
  image: CanvasImageSource
  width: number
  height: number
}

let artPromise: Promise<VoucherArt> | undefined


export function loadVoucherArt(): Promise<VoucherArt> {
  artPromise ??= new Promise<VoucherArt>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve({ image, width: image.naturalWidth, height: image.naturalHeight })
    image.onerror = () => {
      artPromise = undefined
      reject(new Error('voucher art decode failed'))
    }
    image.src = VOUCHER_ART_DATA_URL
  })
  return artPromise
}


const INK = '#2b2f38'
const SEAL_RED = '#9a3b2c'
const DENOMINATION_FONT = "Georgia, 'Times New Roman', serif"


export function drawVoucher(canvas: HTMLCanvasElement, art: VoucherArt, data: VoucherData): void {
  canvas.width = art.width
  canvas.height = art.height
  const ctx = canvas.getContext('2d')
  if (ctx === null) throw new Error('canvas 2d context unavailable')
  ctx.drawImage(art.image, 0, 0, art.width, art.height)

  const face = faceValue(data.tokens)
  const centerX = Math.round(art.width * 0.67)
  const denomination = formatDenomination(face)


  let size = Math.round(art.height * 0.115)
  const minSize = Math.round(art.height * 0.055)
  const maxWidth = art.width * 0.28
  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  while (size > minSize) {
    ctx.font = `700 ${size}px ${DENOMINATION_FONT}`
    if (ctx.measureText(denomination).width <= maxWidth) break
    size -= 2
  }
  ctx.fillStyle = INK
  ctx.fillText(denomination, centerX, Math.round(art.height * 0.75))

  ctx.font = `600 ${Math.round(art.height * 0.032)}px ${DENOMINATION_FONT}`
  ctx.fillText('whale yuan', centerX, Math.round(art.height * 0.8))

  ctx.fillStyle = SEAL_RED
  ctx.font = `500 ${Math.round(art.height * 0.026)}px ${DENOMINATION_FONT}`
  ctx.fillText(`NO.${voucherSerial(face)} ${data.from} - ${data.to}`, centerX, Math.round(art.height * 0.845))
}
