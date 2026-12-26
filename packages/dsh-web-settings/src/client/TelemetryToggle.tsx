
import { useEffect, useId, useState, type ReactNode } from 'react'
import type { WebUIPluginsKey } from './locales.ts'
import {
  isTelemetryOptedOut,
  isTelemetrySuppressed,
  setTelemetryOptedOut,
} from './telemetry.ts'
import { ToggleSwitch } from './PluginSettingsCard.tsx'
import css from './web-ui-settings.module.css'
import { HelpHint } from './HelpHint.tsx'

export type TelemetryToggleProps = {
  t: (key: WebUIPluginsKey) => string
}

export function TelemetryToggle(props: TelemetryToggleProps): ReactNode {
  const { t } = props
  const titleId = useId()
  // Read after mount: the first client render has no storage to consult, and a
  // server-rendered frame must not disagree with the browser's stored value.
  const [optedOut, setOptedOut] = useState(false)
  const [doNotTrack, setDoNotTrack] = useState(false)
  useEffect(() => {
    setOptedOut(isTelemetryOptedOut())
    setDoNotTrack(isTelemetrySuppressed() && !isTelemetryOptedOut())
  }, [])

  const store = (nextOptedOut: boolean): void => {
    setOptedOut(nextOptedOut)
    setTelemetryOptedOut(nextOptedOut)
    setDoNotTrack(isTelemetrySuppressed() && !isTelemetryOptedOut())
  }

  return (
    <div className={css.row} data-dsh-part="telemetry">
      <div className={css.rowText}>
        <div className={css.labelWithHelp}>
          <div className={css.rowTitle} id={titleId}>{t('telemetry.title')}</div>
          <HelpHint content={t('telemetry.description')} label={`? ${t('telemetry.title')}`} />
        </div>
        {doNotTrack
          ? (
            <div className={css.rowDesc}>
              <span className={css.rowNote} role="status">{t('telemetry.dnt')}</span>
            </div>
          )
          : null}
      </div>
      <ToggleSwitch
        labelledBy={titleId}
        checked={!optedOut}
        onChange={(next) => { store(!next) }}
      />
    </div>
  )
}
