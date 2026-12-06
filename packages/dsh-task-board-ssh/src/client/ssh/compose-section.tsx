/**
 * The seat renders only while the extension and host half are mounted, defaults to no
 * target, and never reports invalid input the board could store but this build cannot read.
 */
import { useEffect, useId, useMemo, useState } from 'react'
import { SSH_EXTENSION_ID } from '../../core/action.ts'
import { composeDraftPayload, parseSshLedgerPayload } from '../../core/ledger.ts'
import type { SshTarget } from '../../core/target.ts'
import { t } from '../locales.ts'
import type { SshComposeSectionProps } from '../seat-props.ts'
import { draftOf, targetSummaryParts, validateDraft, type SshDraftField, type SshTargetDraft } from './model.ts'
import { useHostHalfStatus, usePublishedSummary } from './summary.ts'
import { refusalText, SshTargetFields } from './target-form.tsx'
import css from '../ssh.module.css'

const PLUGIN_ATTR = 'task-board-ssh'

function initialTargetFrom(integrations: Readonly<Record<string, unknown>> | undefined): SshTarget | undefined {
  const raw = integrations?.[SSH_EXTENSION_ID]
  if (raw === undefined) return undefined
  const parsed = parseSshLedgerPayload(raw)
  return parsed.ok ? parsed.value.target : undefined
}

export function SshComposeSection({ contribute, initialIntegrations, submitAttempt = 0 }: SshComposeSectionProps) {
  const summary = usePublishedSummary()
  const hostHalf = useHostHalfStatus()
  const [initialTarget] = useState<SshTarget | undefined>(() => initialTargetFrom(initialIntegrations))
  const [chosen, setChosen] = useState(() => initialTarget !== undefined)
  // Only reader edits are stored; until then the draft follows duplicate targets and
  // late published defaults.
  const [edited, setEdited] = useState<SshTargetDraft | undefined>(() => (
    initialTarget === undefined ? undefined : draftOf(initialTarget)
  ))
  const [touched, setTouched] = useState<ReadonlySet<SshDraftField>>(() => new Set())
  const defaults = summary?.defaults
  const draft = useMemo(() => edited ?? draftOf(initialTarget, defaults), [edited, initialTarget, defaults])
  const validation = useMemo(() => validateDraft(draft), [draft])
  const fieldsId = `${useId()}-fields`
  const mounted = hostHalf === 'mounted' && summary !== undefined
  const live = chosen && mounted

  const visibleErrors = useMemo(() => {
    if (submitAttempt > 0) return validation.errors
    const filtered: typeof validation.errors = {}
    for (const [field, issue] of Object.entries(validation.errors) as Array<[SshDraftField, (typeof validation.errors)[SshDraftField]]>) {
      if (issue !== undefined && touched.has(field)) filtered[field] = issue
    }
    return filtered
  }, [validation.errors, touched, submitAttempt])

  // Report payload and metadata together so collapsing preserves a preview and an
  // incomplete target cannot silently fall back to local execution.
  useEffect(() => {
    if (!live) {
      contribute(SSH_EXTENSION_ID, undefined)
      return
    }
    if (validation.target === undefined) {
      const firstEntry = (Object.entries(validation.errors) as Array<[SshDraftField, (typeof validation.errors)[SshDraftField]]>)
        .find(([, issue]) => issue !== undefined)
      const blocker = firstEntry !== undefined && firstEntry[1] !== undefined
        ? refusalText(firstEntry[0], firstEntry[1])
        : t('detail.error.host')
      contribute(SSH_EXTENSION_ID, undefined, { summary: t('compose.remote'), error: blocker })
      return
    }
    const payload = composeDraftPayload(validation.target, Date.now())
    if (payload === undefined) {
      contribute(SSH_EXTENSION_ID, undefined, { summary: t('compose.remote'), error: t('detail.rejected') })
      return
    }
    const parts = targetSummaryParts(validation.target)
    const label = validation.target.mode === 'proxy'
      ? `${parts.host} · ${t('detail.mode.proxy')}`
      : `${parts.host} · ${t(`detail.agent.${parts.agent}`)}`
    contribute(SSH_EXTENSION_ID, { ...payload }, { summary: label })
  }, [live, validation, contribute])

  if (!mounted) return null

  return (
    <div className={css.compose} data-dsh-plugin={PLUGIN_ATTR} data-dsh-part="compose">
      <label className={css.composeToggle}>
        <input
          type="checkbox"
          checked={chosen}
          aria-controls={live ? fieldsId : undefined}
          onChange={event => { setChosen(event.target.checked) }}
        />
        <span>{t('compose.remote')}</span>
      </label>
      {live && (
        <div className={css.composeFields} id={fieldsId}>
          <SshTargetFields
            draft={draft}
            errors={visibleErrors}
            hosts={summary?.hosts ?? []}
            modeHint={t(draft.mode === 'direct' ? 'detail.modeHintDirect' : 'detail.modeHintProxy')}
            onTouch={field => {
              setTouched(current => {
                if (current.has(field)) return current
                const next = new Set(current)
                next.add(field)
                return next
              })
            }}
            onChange={patch => {
              setEdited({ ...draft, ...patch })
              setTouched(current => {
                const next = new Set(current)
                for (const key of Object.keys(patch)) next.add(key as SshDraftField)
                return next
              })
            }}
          />
        </div>
      )}
    </div>
  )
}
