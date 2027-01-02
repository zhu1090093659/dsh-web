import { memo, useLayoutEffect, useRef, useState } from 'react'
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
import type { StandaloneProviderKind, StandalonePublicState } from './standalone-api.ts'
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
    relayProvider?: 'standalone-v1'
    standaloneOrigin?: string
    standaloneReady?: boolean
  }
  | { kind: 'forbidden' }
  | { kind: 'failed'; status: number }
  | { kind: 'unreachable' }

export type PairCopyState = 'idle' | 'copied' | 'failed'

export interface StandalonePanelView {
  readonly selectedProvider: StandaloneProviderKind
  readonly loopbackPage?: boolean
  readonly status?: StandalonePublicState
  readonly busy: boolean
  readonly originDraft: string
  readonly inviteDraft: string
  readonly errorCode?: string
  readonly errorDetail?: string
  readonly releaseNotice: boolean
  readonly confirmSwitchOpen: boolean
  readonly confirmUnbindOpen: boolean
  readonly switchAcknowledged: boolean
  readonly unbindAcknowledged: boolean
  onSelectProvider(next: StandaloneProviderKind): void
  onOriginChange(value: string): void
  onInviteChange(value: string): void
  onStage(): void
  onConfirm(): void
  onCancel(): void
  onUnbind(): void
  onRequestConfirmSwitch(): void
  onCancelConfirmSwitch(): void
  onRequestUnbind(): void
  onCancelUnbind(): void
  onSwitchAcknowledgedChange(value: boolean): void
  onUnbindAcknowledgedChange(value: boolean): void
  onRefreshStatus(): void
}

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
  standalone?: StandalonePanelView
}

function useFallbackStandalone(): StandalonePanelView {
  const [selectedProvider, setSelectedProvider] = useState<StandaloneProviderKind>('official')
  const [originDraft, setOriginDraft] = useState('')
  const [inviteDraft, setInviteDraft] = useState('')
  const [confirmSwitchOpen, setConfirmSwitchOpen] = useState(false)
  const [confirmUnbindOpen, setConfirmUnbindOpen] = useState(false)
  const [switchAcknowledged, setSwitchAcknowledged] = useState(false)
  const [unbindAcknowledged, setUnbindAcknowledged] = useState(false)
  return {
    selectedProvider,
    loopbackPage: true,
    busy: false,
    originDraft,
    inviteDraft,
    releaseNotice: false,
    confirmSwitchOpen,
    confirmUnbindOpen,
    switchAcknowledged,
    unbindAcknowledged,
    onSelectProvider: setSelectedProvider,
    onOriginChange: setOriginDraft,
    onInviteChange: setInviteDraft,
    onStage: () => {},
    onConfirm: () => setConfirmSwitchOpen(false),
    onCancel: () => { setInviteDraft(''); setSelectedProvider('official') },
    onUnbind: () => { setSelectedProvider('official'); setConfirmUnbindOpen(false) },
    onRequestConfirmSwitch: () => setConfirmSwitchOpen(true),
    onCancelConfirmSwitch: () => setConfirmSwitchOpen(false),
    onRequestUnbind: () => setConfirmUnbindOpen(true),
    onCancelUnbind: () => setConfirmUnbindOpen(false),
    onSwitchAcknowledgedChange: setSwitchAcknowledged,
    onUnbindAcknowledgedChange: setUnbindAcknowledged,
    onRefreshStatus: () => {},
  }
}

function phaseLabel(view: StandalonePanelView, t: PairPanelProps['t']): string {
  const status = view.status
  if (status === undefined) return view.selectedProvider === 'official' ? t('relay.phase.official') : t('relay.phase.reconnecting')
  switch (status.phase) {
    case 'idle': return status.provider === 'standalone-v1' ? t('relay.phase.reconnecting') : t('relay.phase.official')
    case 'verifying': return t('relay.phase.verifying')
    case 'claiming': return t('relay.phase.claiming')
    case 'attaching': return t('relay.phase.attaching')
    case 'staged': return t('relay.phase.staged')
    case 'connected': return t('relay.phase.connected')
    case 'reconnecting': return t('relay.phase.reconnecting')
    case 'expired': return t('relay.phase.expired')
    case 'failed': return t('relay.phase.failed')
    default: return t('relay.phase.reconnecting')
  }
}

function errorLabel(view: StandalonePanelView, t: PairPanelProps['t']): string | undefined {
  const code = view.errorCode ?? view.status?.error
  const detail = view.errorDetail ?? view.status?.detail
  if (view.releaseNotice || code === 'release-unconfirmed') {
    return view.status?.releasePending === true && view.status.provider === 'official'
      ? t('relay.unbindUnconfirmed')
      : t('relay.previousReleaseUnconfirmed')
  }
  if (code === undefined) return undefined
  switch (code) {
    case 'invalidOrigin': return t('relay.error.invalidOrigin')
    case 'invalidInvite': return t('relay.error.invalidInvite')
    case 'pinOrigin': return t('relay.error.pinOrigin')
    case 'originMismatch':
    case 'origin-mismatch': return t('relay.error.originMismatch')
    case 'healthz': return t('relay.error.healthz')
    case 'claim': return t('relay.error.claim', { reason: detail ?? 'error' })
    case 'attachTimeout': return t('relay.error.attachTimeout')
    case 'notStaged': return t('relay.error.notStaged')
    case 'write-pending': return t('relay.writePendingHint')
    case 'forbidden': return t('relay.error.forbidden')
    case 'unreachable': return t('relay.error.unreachable')
    default: return t('relay.error.generic', { code: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/.test(code) ? code : 'error' })
  }
}

const PairQrCode = memo(function PairQrCode({ value, label }: { value: string; label: string }) {
  return <QRCodeSVG value={value} size={184} level="M" marginSize={1} aria-label={label} />
})

function payloadOf(state: PairPanelState): string {
  if (state.kind !== 'ready') return ''
  if (state.relayProvider === 'standalone-v1') return state.pairingUrl ?? ''
  return state.pairingUrl ?? state.token
}

export function PairPanel({
  t, state, now, host, copy, showing, closing, id, onClose, onExited, onRefresh, onCopy, standalone,
}: PairPanelProps) {
  const panel = useRef<HTMLDivElement | null>(null)
  const fallbackStandalone = useFallbackStandalone()
  const view = standalone ?? fallbackStandalone
  const ready = state.kind === 'ready'
  const remainingMs = ready ? Math.max(0, state.expiresAt - now) : 0
  const expired = ready && remainingMs <= 0
  const seconds = Math.ceil(remainingMs / 1000)
  const windowMs = ready ? Math.max(1, state.expiresAt - state.issuedAt) : 1
  const percent = Math.min(100, Math.max(0, Math.round((remainingMs / windowMs) * 100)))
  const payload = payloadOf(state)
  const standaloneCode = ready && state.relayProvider === 'standalone-v1'
  const standaloneQrBlocked = standaloneCode && (state.pairingUrl === null || state.pairingUrl === undefined)
  const effectiveExpired = expired && !standaloneQrBlocked
  const canCopy = !effectiveExpired && payload !== ''
  const primaryLabel = state.kind === 'failed' || state.kind === 'unreachable' || standaloneQrBlocked ? t('action.retry') : t('pair.refresh')
  const located = ready && state.pairingUrl !== null && state.pairingUrl !== undefined
  const onLan = located && !standaloneCode && isLanOrigin(state.origin, state.originSource)
  const originInputId = id + '-standalone-origin'
  const inviteInputId = id + '-standalone-invite'
  const status = view.status
  const errorMessage = errorLabel(view, t)
  const canConfirmStaged = status?.staged !== undefined && status.staged.attached && status.staged.leaseValid
  const confirmOpen = view.confirmSwitchOpen || view.confirmUnbindOpen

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
          <section className={css.relayBox} data-provider={view.selectedProvider} aria-label={t('relay.sectionTitle')}>
            <div className={css.relayLabelRow}>
              <span className={css.metaLabel}>{t('relay.providerLabel')}</span>
              <HelpHint content={t('relay.help')} label={`? ${t('relay.providerLabel')}`} maxWidth={320} />
            </div>
            <div className={css.providerButtons} role="group" aria-label={t('relay.providerLabel')}>
              <Button
                variant={view.selectedProvider === 'official' ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={view.selectedProvider === 'official'}
                disabled={view.busy}
                onClick={() => { view.onSelectProvider('official') }}
              >
                {t('relay.providerOfficial')}
              </Button>
              <Button
                variant={view.selectedProvider === 'standalone-v1' ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={view.selectedProvider === 'standalone-v1'}
                disabled={view.busy}
                onClick={() => { view.onSelectProvider('standalone-v1') }}
              >
                {t('relay.providerStandalone')}
              </Button>
            </div>

            {view.selectedProvider === 'official' && (status?.provider === 'standalone-v1' || status?.releasePending === true) && !confirmOpen && (
              <div className={css.relayDraft}>
                <p className={css.hint}>{t('relay.unbindBody')}</p>
                <div className={css.relayActions}>
                  <Button variant="outline" size="sm" disabled={view.busy} onClick={view.onRequestUnbind}>
                    {t('relay.action.unbind')}
                  </Button>
                </div>
              </div>
            )}

            {view.selectedProvider === 'official' && view.releaseNotice && errorMessage !== undefined && (<p className={css.relayError} data-error-code={view.status?.releasePending ? "release-unconfirmed" : "previous-release-unconfirmed"}>{errorMessage}</p>)}

            {view.selectedProvider === 'official' && view.confirmUnbindOpen && (
              <div className={css.confirmBox} data-confirm="unbind">
                <p className={css.confirmTitle}>{t('relay.unbindTitle')}</p>
                <p className={css.hint}>{t('relay.unbindBody')}</p>
                <label className={css.checkRow}>
                  <input type="checkbox" checked={view.unbindAcknowledged} disabled={view.busy} onChange={(event) => { view.onUnbindAcknowledgedChange(event.currentTarget.checked) }} />
                  <span>{t('relay.acknowledgeUnbind')}</span>
                </label>
                <div className={css.relayActions}>
                  <Button variant="primary" size="sm" disabled={view.busy || !view.unbindAcknowledged} onClick={view.onUnbind}>
                    {t('relay.action.confirmUnbind')}
                  </Button>
                  <Button variant="outline" size="sm" disabled={view.busy} onClick={view.onCancelUnbind}>
                    {t('relay.action.cancel')}
                  </Button>
                </div>
              </div>
            )}

            {view.selectedProvider === 'standalone-v1' && view.loopbackPage === false && (
              <div className={css.relayDraft}>
                <p className={css.hint}>{t('relay.localOnlyHint')}</p>
              </div>
            )}

            {view.selectedProvider === 'standalone-v1' && view.loopbackPage !== false && (
              <div className={css.relayDraft}>
                <div className={css.relayLabelRow}>
                  <label className={css.metaLabel} htmlFor={originInputId}>{t('relay.originLabel')}</label>
                  <HelpHint content={t('relay.error.invalidOrigin')} label={`? ${t('relay.originLabel')}`} maxWidth={320} />
                </div>
                <input
                  id={originInputId}
                  type="text"
                  className={css.textInput}
                  value={view.originDraft}
                  placeholder={t('relay.originPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={view.busy}
                  onChange={(event) => { view.onOriginChange(event.currentTarget.value) }}
                />

                <div className={css.relayLabelRow}>
                  <label className={css.metaLabel} htmlFor={inviteInputId}>{t('relay.inviteLabel')}</label>
                  <HelpHint content={t('relay.inviteHelp')} label={`? ${t('relay.inviteLabel')}`} maxWidth={320} />
                </div>
                <input
                  id={inviteInputId}
                  type="password"
                  className={css.textInput}
                  value={view.inviteDraft}
                  placeholder={t('relay.invitePlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={view.busy}
                  onChange={(event) => { view.onInviteChange(event.currentTarget.value) }}
                />

                <div className={css.relayStatus} data-phase={status?.phase ?? 'unknown'}>
                  <div className={css.statusRow}>
                    <span className={css.metaLabel}>{t('relay.stateLabel')}</span>
                    <span className={css.phaseText}>{phaseLabel(view, t)}</span>
                  </div>
                  {status?.active !== undefined && (
                    <div className={css.statusRow}>
                      <span className={css.metaLabel}>{t('relay.currentLabel')}</span>
                      <span className={css.originValue}>{status.active.publicOrigin}</span>
                    </div>
                  )}
                  {status?.staged !== undefined && status.staged.attached && !confirmOpen && (
                    <p className={css.hint}>{t('relay.stagedBody')}</p>
                  )}
                  {errorMessage !== undefined && (
                    <p className={css.relayError} data-error-code={view.errorCode ?? status?.error}>{errorMessage}</p>
                  )}
                </div>

                {!confirmOpen && (
                  <div className={css.relayActions}>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={view.busy || view.originDraft.trim() === '' || view.inviteDraft.trim() === ''}
                      onClick={view.onStage}
                    >
                      {t('relay.action.stage')}
                    </Button>
                    {canConfirmStaged && (
                      <Button variant="outline" size="sm" disabled={view.busy} onClick={view.onRequestConfirmSwitch}>
                        {t('relay.action.confirm')}
                      </Button>
                    )}
                    <Button variant="outline" size="sm" disabled={view.busy} onClick={view.onCancel}>
                      {t('relay.action.cancel')}
                    </Button>
                    {(status?.provider === 'standalone-v1' || status?.releasePending) && (
                      <Button variant="outline" size="sm" disabled={view.busy} onClick={view.onRequestUnbind}>
                        {t('relay.action.unbind')}
                      </Button>
                    )}
                  </div>
                )}

                {view.confirmSwitchOpen && (
                  <div className={css.confirmBox} data-confirm="switch">
                    <p className={css.confirmTitle}>{t('relay.confirmSwitchTitle')}</p>
                    <p className={css.hint}>{t('relay.confirmSwitchBody')}</p>
                    <label className={css.checkRow}>
                      <input type="checkbox" checked={view.switchAcknowledged} disabled={view.busy} onChange={(event) => { view.onSwitchAcknowledgedChange(event.currentTarget.checked) }} />
                      <span>{t('relay.acknowledgeSwitch')}</span>
                    </label>
                    <div className={css.relayActions}>
                      <Button variant="primary" size="sm" disabled={view.busy || !view.switchAcknowledged} onClick={view.onConfirm}>
                        {t('relay.action.confirm')}
                      </Button>
                      <Button variant="outline" size="sm" disabled={view.busy} onClick={view.onCancelConfirmSwitch}>
                        {t('relay.action.cancel')}
                      </Button>
                    </div>
                  </div>
                )}

                {view.confirmUnbindOpen && (
                  <div className={css.confirmBox} data-confirm="unbind">
                    <p className={css.confirmTitle}>{t('relay.unbindTitle')}</p>
                    <p className={css.hint}>{t('relay.unbindBody')}</p>
                    <label className={css.checkRow}>
                      <input type="checkbox" checked={view.unbindAcknowledged} disabled={view.busy} onChange={(event) => { view.onUnbindAcknowledgedChange(event.currentTarget.checked) }} />
                      <span>{t('relay.acknowledgeUnbind')}</span>
                    </label>
                    <div className={css.relayActions}>
                      <Button variant="primary" size="sm" disabled={view.busy || !view.unbindAcknowledged} onClick={view.onUnbind}>
                        {t('relay.action.confirmUnbind')}
                      </Button>
                      <Button variant="outline" size="sm" disabled={view.busy} onClick={view.onCancelUnbind}>
                        {t('relay.action.cancel')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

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
                  {...{ [EXPIRED_ATTR]: expired || standaloneQrBlocked || undefined }}
                >
                  {ready && !standaloneQrBlocked ? (
                    <PairQrCode value={payload} label={t('pair.qrLabel')} />
                  ) : (
                    <span className={css.skeleton} aria-hidden="true" />
                  )}
                </div>
                <div className={css.status}>
                  {!ready && <p className={css.statusText}>{t('state.reading')}</p>}
                  {ready && !standaloneQrBlocked && expired && <p className={css.statusText}>{t('pair.expired')}</p>}
                  {ready && !standaloneQrBlocked && !expired && (
                    <>
                      <p className={css.statusText}>{t('pair.countdown', { s: String(seconds) })}</p>
                      <span className={css.bar} aria-hidden="true">
                        <span className={css.barFill} style={{ width: `${String(percent)}%` }} />
                      </span>
                    </>
                  )}
                  {standaloneQrBlocked && <p className={css.statusText}>{t('relay.phase.reconnecting')}</p>}
                </div>
              </div>

              <p className={css.address} data-tone={standaloneQrBlocked || !located ? 'warning' : 'plain'}>
                {standaloneQrBlocked && t('relay.qrNotReady')}
                {ready && !standaloneQrBlocked && located && !onLan && standaloneCode && t('relay.originStandalone')}
                {ready && !standaloneQrBlocked && located && !onLan && !standaloneCode && t('origin.public')}
                {ready && onLan && t('origin.lan', { origin: state.origin ?? '' })}
                {ready && !located && !standaloneQrBlocked && t('origin.missing', { host })}
              </p>
            </>
          )}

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

        <div className={css.announce} role="status">
          {copy === 'copied' && t('action.copied')}
          {copy === 'failed' && t('action.copyFailed')}
        </div>
      </div>
    </Modal>
  )
}
