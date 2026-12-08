import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { PairPanel } from './PairPanel.tsx'
import type { PairTokenOutcome } from './pair-token.ts'
import { usePairPanel } from './usePairPanel.ts'
import { PART_ENTRY, PLUGIN_ATTR } from './semantic.ts'
import { QrIcon } from './icons.tsx'
import css from './panel.module.css'

export type PairEntryProps = PropsLocale<'remote-bridge'> & {
  wide: boolean
  read: () => Promise<PairTokenOutcome>
  copy: (text: string) => Promise<boolean>
}

export function PairEntry({ wide, read, copy, t }: PairEntryProps) {
  const { panelId, showing, openPanel, panelProps } = usePairPanel({ read, copy, t })

  return (
    <>
      <button
        type="button"
        className={css.trigger}
        data-dsh-plugin={PLUGIN_ATTR}
        data-dsh-part={PART_ENTRY}
        data-wide={wide ? 'wide' : 'rail'}
        aria-label={t('entry.label')}
        aria-expanded={showing}
        aria-controls={showing ? panelId : undefined}
        title={t('entry.label')}
        onClick={openPanel}
      >
        <QrIcon />
      </button>
      {showing && <PairPanel {...panelProps} />}
    </>
  )
}
