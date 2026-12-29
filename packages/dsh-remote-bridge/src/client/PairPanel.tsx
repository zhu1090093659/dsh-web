import { memo, useLayoutEffect, useRef } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import {
  Button, IconCheckOutlineRegular, IconCloseOutlineRegular, IconCopyOutlineRegular,
  IconRefreshOutlineRegular, IconWarningOutlineRegular, Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { isLanOrigin, type PairOriginSource } from '../core/pair-address.ts'
import {
  EXPIRED_ATTR, PART_COPY, PART_NOTICE, PART_PANEL, PART_QR, PART_REFRESH, PLUGIN_ATTR, QR_VALUE_ATTR,
} from './semantic.ts'
import { HelpHint } from './HelpHint.tsx'
import css from './panel.module.css'

const EXIT_NAME_VAR = '--pair-exit-name'

export const COMMUNITY_INVITE_URL = 'https://discord.gg/JdKTTdpUH'
export const ANDROID_DOWNLOAD_URL = 'https://github.com/zhu1090093659/whale/releases'

export type PairPanelState =
  | { kind: 'reading' }
  | {
    kind: 'ready'
    token: string
    issuedAt: number
    expiresAt: number
    origin: string | null
    originSource: PairOriginSource | null
    pairingUrl: string | null
  }
  | { kind: 'forbidden' }
  | { kind: 'failed'; status: number }
  | { kind: 'unreachable' }

export type PairCopyState = 'idle' | 'copied' | 'failed'

export interface PairPanelProps {
  t: PropsLocale<'remote-bridge'>['t']
  state: PairPanelState
  now: number
  host: string
  copy: PairCopyState
  showing: boolean
  closing: boolean
  id: string
  onClose(): void
  onExited(): void
  onRefresh(): void
  onCopy(payload: string): void
}

const PairQrCode = memo(function PairQrCode({ value, label }: { value: string; label: string }) {
  return <QRCodeSVG value={value} size={184} level="M" marginSize={1} aria-label={label} />
})

function payloadOf(state: PairPanelState): string {
  return state.kind === 'ready' ? (state.pairingUrl ?? state.token) : ''
}

export function PairPanel({
  t, state, now, host, copy, showing, closing, id, onClose, onExited, onRefresh, onCopy,
}: PairPanelProps) {
  const panel = useRef<HTMLDivElement | null>(null)
  const ready = state.kind === 'ready'
  const remainingMs = ready ? Math.max(0, state.expiresAt - now) : 0
  const expired = ready && remainingMs <= 0
  const seconds = Math.ceil(remainingMs / 1000)
  const windowMs = ready ? Math.max(1, state.expiresAt - state.issuedAt) : 1
  const percent = Math.min(100, Math.max(0, Math.round((remainingMs / windowMs) * 100)))
  const payload = payloadOf(state)
  const canCopy = !expired && payload !== ''
  const primaryLabel = state.kind === 'failed' || state.kind === 'unreachable' ? t('action.retry') : t('pair.refresh')
  const located = ready && state.pairingUrl !== null
  // Never print a hostname the host did not classify as public.
  const onLan = located && isLanOrigin(state.origin, state.originSource)

  useLayoutEffect(() => {
    const element = panel.current
    if (element === null) return
    if (!closing) {
      element.style.removeProperty(EXIT_NAME_VAR)
      return
    }
    const dialog = element.parentElement
    const enter = dialog === null ? '' : window.getComputedStyle(dialog).animationName
    if (enter !== '' && enter !== 'none') element.style.setProperty(EXIT_NAME_VAR, enter)
  }, [closing])

  return (
    <Modal open={showing} onClose={onClose} title={t('title')} headless className={css.dialog}>
      <div
        ref={panel}
        id={id}
        className={css.panel}
        data-dsh-plugin={PLUGIN_ATTR}
        data-dsh-part={PART_PANEL}
        data-closing={closing || undefined}
        onAnimationEnd={(event) => {
          if (closing && event.target === event.currentTarget) onExited()
        }}
        onTransitionEnd={(event) => {
          if (closing && event.target === event.currentTarget && event.propertyName === 'opacity') onExited()
        }}
      >
        <header className={css.header}>
          <div className={css.heading}>
            <div className={css.titleRow}>
              <h2 className={css.title}>{t('title')}</h2>
              <HelpHint content={t('subtitle') + '\n\n' + t('pair.usedHint')} label={`? ${t('title')}`} maxWidth={320} />
            </div>
          </div>
          <Button
            className={css.close}
            variant="ghost"
            size="sm"
            aria-label={t('action.close')}
            icon={<IconCloseOutlineRegular />}
            onClick={onClose}
          />
        </header>

        <div className={css.body}>
          {(state.kind === 'forbidden' || state.kind === 'failed' || state.kind === 'unreachable') && (
            <div className={css.notice} data-dsh-part={PART_NOTICE} data-tone="alert" role="alert">
              <span className={css.noticeIcon} aria-hidden="true"><IconWarningOutlineRegular /></span>
              <div className={css.noticeCopy}>
                <p className={css.noticeTitle}>
                  {state.kind === 'forbidden' && t('forbidden.title')}
                  {state.kind === 'failed' && t('failed.title')}
                  {state.kind === 'unreachable' && t('unreachable.title')}
                </p>
                <p className={css.noticeText}>
                  {state.kind === 'forbidden' && t('forbidden.body')}
                  {state.kind === 'failed' && t('failed.body', { status: String(state.status) })}
                  {state.kind === 'unreachable' && t('unreachable.body')}
                </p>
              </div>
            </div>
          )}

          {(state.kind === 'reading' || ready) && (
            <>
              <div className={css.qrCard}>
                <div
                  className={css.qrSlot}
                  data-dsh-part={PART_QR}
                  {...{ [QR_VALUE_ATTR]: payload }}
                  {...{ [EXPIRED_ATTR]: expired || undefined }}
                >
                  {ready ? (
                    <PairQrCode value={payload} label={t('pair.qrLabel')} />
                  ) : (
                    <span className={css.skeleton} aria-hidden="true" />
                  )}
                </div>
                <div className={css.status}>
                  {!ready && <p className={css.statusText}>{t('state.reading')}</p>}
                  {ready && expired && <p className={css.statusText} role="status">{t('pair.expired')}</p>}
                  {ready && !expired && (
                    <>
                      <p className={css.statusText}>{t('pair.countdown', { s: String(seconds) })}</p>
                      <span className={css.bar} aria-hidden="true">
                        <span className={css.barFill} style={{ width: `${String(percent)}%` }} />
                      </span>
                    </>
                  )}
                </div>
              </div>

              <p className={css.address} data-tone={located ? 'plain' : 'warning'}>
                {ready && located && !onLan && t('origin.public')}
                {ready && onLan && t('origin.lan', { origin: state.origin ?? '' })}
                {ready && !located && t('origin.missing', { host })}
              </p>
            </>
          )}

          {/* Every state, including a refusal, keeps both the Android download
              and the iOS beta community reachable: a reader who cannot pair
              still needs a way to get the app. */}
          <a
            className={css.invite}
            href={ANDROID_DOWNLOAD_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('android.download')}
          </a>
          <a
            className={css.invite}
            href={COMMUNITY_INVITE_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('community.invite')}
          </a>
        </div>

        {/* The row exists only while it holds an action: a refusal offers
            nothing to press, and copy itself needs a code to hand out. An
            actionless row would still spend the panel's own gap. */}
        {state.kind !== 'forbidden' && (
          <footer className={css.actions}>
            {ready && (
              <Button
                variant="outline"
                size="sm"
                data-dsh-part={PART_COPY}
                disabled={!canCopy}
                icon={copy === 'copied' ? <IconCheckOutlineRegular /> : <IconCopyOutlineRegular />}
                onClick={() => { onCopy(payload) }}
              >
                <span className={css.labels}>
                  <span className={css.label} data-visible={copy === 'idle'} aria-hidden={copy !== 'idle'}>
                    {t('action.copy')}
                  </span>
                  <span className={css.label} data-visible={copy === 'copied'} aria-hidden={copy !== 'copied'}>
                    {t('action.copied')}
                  </span>
                  <span className={css.label} data-visible={copy === 'failed'} aria-hidden={copy !== 'failed'}>
                    {t('action.copyFailed')}
                  </span>
                </span>
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              data-dsh-part={PART_REFRESH}
              disabled={state.kind === 'reading'}
              icon={<IconRefreshOutlineRegular />}
              onClick={onRefresh}
            >
              {primaryLabel}
            </Button>
          </footer>
        )}

        {/* Renaming the button under the pointer is not announced: a control's
            label is reported when focus lands on it, not when it changes. The
            outcome is said once from this region instead, and said as nothing
            while there is no outcome to report. */}
        <div className={css.announce} role="status">
          {copy === 'copied' && t('action.copied')}
          {copy === 'failed' && t('action.copyFailed')}
        </div>
      </div>
    </Modal>
  )
}
