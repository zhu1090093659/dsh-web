import type { ReactNode } from 'react'
import { t } from './locales.ts'
import styles from './usage.module.css'
import { PARTNER_LOGO_DATA_URL } from './partner-logo.generated.ts'

const PARTNER_LINK_PROPS = {
  href: 'https://modelgo.ai/?utm_source=dsh-web&utm_medium=sponsorship&utm_content=usage-banner&campaign_id=dsh-web&ad_group_id=usage',
  target: '_blank',
  rel: 'noopener noreferrer sponsored',
} as const

export function PartnerBanner(): ReactNode {
  const tag = t('usage.partner.tag')
  return (
    <aside className={styles.partnerBanner} aria-label={tag}>
      <span className={styles.partnerBrand}>
        <span className={styles.partnerTag}>{tag}</span>
        <a {...PARTNER_LINK_PROPS} className={styles.partnerLogoLink} aria-label="ModelGo">
          <img className={styles.partnerLogo} src={PARTNER_LOGO_DATA_URL} alt="ModelGo" width={293} height={59} />
        </a>
      </span>
      <span className={styles.partnerCopy}>
        <a {...PARTNER_LINK_PROPS}>ModelGo.AI</a>
        {t('usage.partner.copyLead')}
        <a {...PARTNER_LINK_PROPS}>{t('usage.partner.cta')}</a>
        {t('usage.partner.copyTail')}
      </span>
    </aside>
  )
}
