import type { ReactNode } from 'react'
import { t } from './locales.ts'
import { permissionLabel } from './permissions.ts'
import { SessionRow } from './SessionRow.tsx'
import type { SessionRowFact } from './SessionRow.tsx'
import type { StatusTone } from './runs.ts'
import type { HarnessProfile, TeamDefinition, MemberDefinition } from '../protocol.ts'
import type { SquadTeammateRow, SquadTeamSnapshot } from './team-source.ts'
import css from './agents.module.css'

interface RowStatus {
  label: string
  tone: StatusTone
}

const MODE_KEY = {
  'one-shot': 'squad.mode.oneShot',
  'continuable': 'squad.mode.continuable',
  'external': 'squad.mode.external',
  'unknown': 'squad.mode.unknown',
} as const

/** Prefer live Host activity; fall back to the child start mode when activity is unknown. */
function statusOf(row: SquadTeammateRow): RowStatus {
  if (row.running === true) return { label: t('squad.status.running'), tone: 'active' }
  if (row.running === false) return { label: t('squad.status.idle'), tone: 'pending' }
  return { label: t(MODE_KEY[row.mode]), tone: 'pending' }
}

/** Match a catalog child to its definition by the member-name label the Lead was told to pass. */
function definitionFor(team: TeamDefinition, row: SquadTeammateRow): MemberDefinition | undefined {
  const key = row.label ?? row.name
  return key === undefined ? undefined : team.members.find(member => member.name === key)
}

function titleOf(row: SquadTeammateRow, definition: MemberDefinition | undefined): string {
  return definition?.name ?? row.label ?? row.name ?? row.id.slice(0, 8)
}

function factsOf(preset: string | undefined, permission: MemberDefinition['permission'], model: string | undefined): SessionRowFact[] {
  return [
    { label: t('member.preset'), value: preset === undefined || preset === '' ? t('member.inherit') : preset },
    { label: t('member.permission'), value: permissionLabel(permission) },
    { label: t('member.model'), value: model === undefined || model === '' ? t('member.inherit') : model },
  ]
}

function harnessFacts(harnessId: string, harnesses: readonly HarnessProfile[] | undefined): SessionRowFact[] {
  return [{ label: t('member.harness'), value: harnesses?.find(profile => profile.id === harnessId)?.name ?? harnessId }]
}

export interface SquadTeamSectionProps {
  team: TeamDefinition
  snapshot: SquadTeamSnapshot | undefined
  harnesses?: readonly HarnessProfile[]
  harnessLeadName?: string
  openSession?: (sessionId: string) => void
}

export function SquadTeamSection({ team, snapshot, harnesses, harnessLeadName, openSession }: SquadTeamSectionProps): ReactNode {
  const header = <h4 className={css.membersTitle}>{t('squad.liveTitle')}</h4>
  if (snapshot === undefined) {
    if (harnessLeadName !== undefined) {
      return (
        <section className={css.section} data-dsh-part="squad-team" aria-label={t('squad.liveTitle')}>
          {header}
          <p className={css.runStatus} role="status" data-dsh-part="squad-team-state">{t('squad.liveHarnessLead', { harness: harnessLeadName })}</p>
        </section>
      )
    }
    return (
      <section className={css.section} data-dsh-part="squad-team" aria-label={t('squad.liveTitle')}>
        {header}
        <div className={css.empty}>
          <p className={css.emptyTitle}>{t('squad.liveNoRun')}</p>
          <p className={css.emptyHint}>{t('squad.liveNoRunHint')}</p>
        </div>
      </section>
    )
  }
  if (snapshot.state === 'unavailable') {
    return (
      <section className={css.section} data-dsh-part="squad-team" aria-label={t('squad.liveTitle')}>
        {header}
        <p className={css.runStatus} role="status" data-dsh-part="squad-team-state">{t('squad.liveUnavailable')}</p>
      </section>
    )
  }
  if (snapshot.state === 'pending') {
    return (
      <section className={css.section} data-dsh-part="squad-team" aria-label={t('squad.liveTitle')}>
        {header}
        <p className={css.runStatus} role="status" data-dsh-part="squad-team-state">{t('squad.livePending')}</p>
      </section>
    )
  }
  const leadStatus: RowStatus = snapshot.leadRunning === undefined
    ? { label: t('squad.lead'), tone: 'active' }
    : snapshot.leadRunning
      ? { label: t('squad.status.running'), tone: 'active' }
      : { label: t('squad.status.idle'), tone: 'pending' }
  return (
    <section className={css.section} data-dsh-part="squad-team" aria-label={t('squad.liveTitle')}>
      {header}
      <ul className={css.teamGrid}>
        <li className={css.memberItem}>
          <SessionRow
            variant="lead"
            title={team.name}
            badge={t('squad.lead')}
            status={leadStatus}
            facts={team.leadHarness === undefined ? factsOf(team.leadPreset, undefined, undefined) : harnessFacts(team.leadHarness, harnesses)}
            onOpenSession={openSession === undefined ? undefined : () => { openSession(snapshot.leadSessionId) }}
            openLabel={t('member.openSession')}
          />
        </li>
        {snapshot.rows.map(row => {
          const definition = definitionFor(team, row)
          return (
            <li key={row.id} className={css.memberItem}>
              <SessionRow
                variant="teammate"
                title={titleOf(row, definition)}
                badge={t('squad.teammate')}
                status={statusOf(row)}
                facts={definition?.harness === undefined
                  ? factsOf(definition?.preset, definition?.permission, definition?.model)
                  : harnessFacts(definition.harness, harnesses)}
                {...(row.mode === 'external' ? { openable: false } : { onOpenSession: openSession === undefined ? undefined : () => { openSession(row.id) } })}
                openLabel={t('member.openSession')}
              />
            </li>
          )
        })}
      </ul>
    </section>
  )
}
