import { useState } from 'react'
import type { ReactNode } from 'react'
import { t } from './locales.ts'
import { latestRunFor, newestSquadRun } from './runs.ts'
import { MemberCard } from './MemberCard.tsx'
import type { MemberNotice } from './MemberCard.tsx'
import { SquadRunPanel } from './SquadRunPanel.tsx'
import type { SquadNotice, SquadRunRequest } from './SquadRunPanel.tsx'
import { SquadTeamSection } from './SquadTeam.tsx'
import { RunHistory } from './RunHistory.tsx'
import type { HarnessRunLiveFeed } from './RunHistory.tsx'
import type { SquadTeamSnapshot } from './team-source.ts'
import type { AgentsWorkspaceOption, HarnessProfile, RunRecord, TeamDefinition } from '../protocol.ts'
import css from './agents.module.css'

export interface SquadActions {
  back(): void
  editTeam(): void
  deleteTeam(): void
  addMember(): void
  editMember(memberId: string): void
  deleteMember(memberId: string): void
  run(memberId: string): void
  runSquad(request: SquadRunRequest): void
  openSession?: (sessionId: string) => void
}

export interface SquadDetailProps {
  team: TeamDefinition
  runs: readonly RunRecord[]
  busy: boolean
  notice: MemberNotice | undefined
  squadNotice: SquadNotice | undefined
  presets: readonly string[]
  workspaces?: readonly AgentsWorkspaceOption[]
  teamView: SquadTeamSnapshot | undefined
  harnesses?: readonly HarnessProfile[]
  harnessLive?: HarnessRunLiveFeed
  actions: SquadActions
}

export function SquadDetail({ team, runs, busy, notice, squadNotice, presets, workspaces, teamView, harnesses, harnessLive, actions }: SquadDetailProps): ReactNode {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const description = team.description ?? ''
  const workspaceOption = team.workspaceId === undefined ? undefined : workspaces?.find(option => option.id === team.workspaceId)
  const workspaceName = team.workspaceId === undefined || team.workspaceId === '' ? t('detail.noWorkspace') : workspaceOption?.title ?? team.workspaceId
  const latestSquad = newestSquadRun(runs, team.id)
  const leadHarnessName = latestSquad?.harness === undefined
    ? undefined
    : harnesses?.find(profile => profile.id === latestSquad.harness)?.name ?? latestSquad.harness
  return (
    <section className={css.section} data-dsh-part="squad-detail">
      <div className={css.detailHead}>
        <button type="button" className={css.secondary} onClick={actions.back}>{t('detail.back')}</button>
        <div className={css.detailTitle}>
          <h3 className={css.sectionTitle}>{team.name}</h3>
          <p className={css.detailWorkspace} title={workspaceOption?.path ?? workspaceName}>{team.workspaceId === undefined || team.workspaceId === '' ? workspaceName : t('detail.workspace', { name: workspaceName })}</p>
        </div>
        <button type="button" className={css.secondary} disabled={busy} onClick={actions.editTeam}>{t('detail.editTeam')}</button>
      </div>
      {description === '' ? null : <p className={css.detailDescription} data-dsh-part="squad-description">{description}</p>}

      <SquadRunPanel
        team={team}
        presets={presets}
        harnesses={harnesses}
        busy={busy}
        notice={squadNotice}
        onRun={actions.runSquad}
      />

      <div className={css.sectionHead}>
        <h4 className={css.membersTitle}>{t('detail.members')}</h4>
        <button type="button" className={css.secondary} onClick={actions.addMember}>{t('detail.addMember')}</button>
      </div>
      {team.members.length === 0 ? (
        <div className={css.empty} data-dsh-part="member-empty">
          <p className={css.emptyTitle}>{t('detail.membersEmpty')}</p>
          <p className={css.emptyHint}>{t('detail.membersEmptyHint')}</p>
        </div>
      ) : (
        <ul className={css.memberGrid}>
          {team.members.map(member => (
            <li key={member.id} className={css.memberItem}>
              <MemberCard
                member={member}
                run={latestRunFor(runs, team.id, member.id)}
                busy={busy}
                notice={notice !== undefined && notice.memberId === member.id ? notice : undefined}
                harnesses={harnesses}
                onRun={() => { actions.run(member.id) }}
                onOpenSession={actions.openSession}
                onEdit={() => { actions.editMember(member.id) }}
                onDelete={() => { actions.deleteMember(member.id) }}
              />
            </li>
          ))}
        </ul>
      )}

      <SquadTeamSection
        team={team}
        snapshot={teamView}
        harnesses={harnesses}
        {...(leadHarnessName === undefined ? {} : { harnessLeadName: leadHarnessName })}
        openSession={actions.openSession}
      />
      <RunHistory team={team} runs={runs} harnesses={harnesses} harnessLive={harnessLive} openSession={actions.openSession} />

      <div className={css.dangerZone}>
        {confirmingDelete ? (
          <>
            <button type="button" className={css.danger} disabled={busy} onClick={() => { setConfirmingDelete(false); actions.deleteTeam() }}>
              {t('detail.deleteTeamConfirm')}
            </button>
            <button type="button" className={css.secondary} onClick={() => { setConfirmingDelete(false) }}>{t('detail.cancel')}</button>
          </>
        ) : (
          <button type="button" className={css.secondary} disabled={busy} onClick={() => { setConfirmingDelete(true) }}>{t('detail.deleteTeam')}</button>
        )}
      </div>
    </section>
  )
}
