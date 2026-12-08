import type {} from '@deepseek-ai/dsh-client-remote-connection/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { PairPanel } from './PairPanel.tsx'
import type { PairTokenOutcome } from './pair-token.ts'
import { usePairPanel } from './usePairPanel.ts'
import { PLUGIN_ATTR } from './semantic.ts'
import { QrIcon } from './icons.tsx'
import css from './panel.module.css'

export type RemoteConnectionExtensionCardProps =
  & Partial<PropsRuntime<'settings.remoteConnection.extensions'>>
  & PropsLocale<'remote-bridge'>
  & {
    read: () => Promise<PairTokenOutcome>
    copy: (text: string) => Promise<boolean>
  }

export function RemoteConnectionExtension({ read, copy, t }: RemoteConnectionExtensionCardProps) {
  const { panelId, showing, openPanel, panelProps } = usePairPanel({ read, copy, t })

  return (
    <section
      className={css.extensionCard}
      data-dsh-plugin={PLUGIN_ATTR}
      data-dsh-part="remote-connection-extension"
    >
      <div className={css.extensionBody}>
        <div className={css.extensionHeader}>
          <span className={css.extensionIcon} aria-hidden="true"><QrIcon /></span>
          <h4 className={css.extensionTitle}>{t('title')}</h4>
        </div>
        <p className={css.extensionSubtitle}>{t('subtitle')}</p>
      </div>
      <div className={css.extensionActions}>
        <Button
          variant="outline"
          size="sm"
          aria-expanded={showing}
          aria-controls={showing ? panelId : undefined}
          onClick={openPanel}
        >
          {t('entry.label')}
        </Button>
      </div>
      {showing && <PairPanel {...panelProps} />}
    </section>
  )
}
