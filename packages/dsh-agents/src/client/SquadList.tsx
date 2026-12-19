import type { ReactNode } from 'react'
import { t } from './locales.ts'
import type { AgentsWorkspaceOption, TeamDefinition } from '../protocol.ts'
import css from './agents.module.css'

export interface SquadListProps {
  teams: readonly TeamDefinition[]
  workspaces?: readonly AgentsWorkspaceOption[]
  busy?: boolean
  generating?: boolean
  onGenerate?: () => void
  onOpen: (teamId: string) => void
  onNew: () => void
}

const PREVIEW_MEMBERS = 6

function leadLabelOf(team: TeamDefinition): string {
  if (team.leadHarness !== undefined && team.leadHarness !== '') return t('form.leadRuntimeHarness') + ' · ' + team.leadHarness
  if (team.leadPreset !== undefined && team.leadPreset !== '') return t('form.leadRuntimeDsh') + ' · ' + team.leadPreset
  return t('member.inherit')
}

export function SquadList({ teams, workspaces, busy = false, generating = false, onGenerate, onOpen, onNew }: SquadListProps): ReactNode {
  return (
    <section className={css.section} data-dsh-part="squad-list">
      <div className={css.sectionHead}>
        <h3 className={css.sectionTitle}>{t('agents.title')}</h3>
        <div className={css.runActions}>
          <button
            type="button"
            className={css.secondary}
            disabled={busy || generating || onGenerate === undefined}
            title={onGenerate === undefined ? t('squad.design.unavailable') : undefined}
            onClick={onGenerate}
          >
            {generating ? t('squad.design.starting') : t('squad.design.action')}
          </button>
          <button type="button" className={css.primary} disabled={generating} onClick={onNew}>{t('list.new')}</button>
        </div>
      </div>
      {teams.length === 0 ? (
        <div className={css.empty} data-dsh-part="squad-empty">
          <p className={css.emptyTitle}>{t('list.empty')}</p>
          <p className={css.emptyHint}>{t('list.emptyHint')}</p>
        </div>
      ) : (
        <ul className={css.squadGrid}>
          {teams.map(team => {
            const initial = team.name.trim().slice(0, 1).toUpperCase() || '#'
            const hasDescription = team.description !== undefined && team.description !== ''
            const workspaceOption = team.workspaceId === undefined ? undefined : workspaces?.find(option => option.id === team.workspaceId)
            const workspace = team.workspaceId === undefined || team.workspaceId === '' ? t('detail.noWorkspace') : workspaceOption?.title ?? team.workspaceId
            const overflow = team.members.length - PREVIEW_MEMBERS
            return (
              <li key={team.id} className={css.squadItem}>
                <button
                  type="button"
                  className={css.squadCard}
                  aria-label={t('list.open', { name: team.name })}
                  onClick={() => { onOpen(team.id) }}
                >
                  <span className={css.squadCardTop}>
                    <span className={css.squadIdentity}>
                      <span className={css.squadMonogram} aria-hidden="true">{initial}</span>
                      <span className={css.squadHeading}>
                        <span className={css.squadName}>{team.name}</span>
                        <span className={css.squadCount}>{t('list.memberCount', { count: String(team.members.length) })}</span>
                      </span>
                    </span>
                    <span className={css.squadChevron} aria-hidden="true" />
                  </span>
                  <span className={hasDescription ? css.squadDescription : css.squadDescription + ' ' + css.squadDescriptionMuted}>
                    {hasDescription ? team.description : t('list.noDescription')}
                  </span>
                  {team.members.length === 0 ? null : (
                    <span className={css.squadMembers}>
                      {team.members.slice(0, PREVIEW_MEMBERS).map(member => (
                        <span key={member.id} className={css.squadMemberChip}>{member.name}</span>
                      ))}
                      {overflow > 0 ? <span className={css.squadMemberMore}>+{overflow}</span> : null}
                    </span>
                  )}
                  <span className={css.squadMeta}>
                    <span className={css.squadMetaItem}>
                      <span className={css.squadMetaLabel}>{t('list.workspace')}</span>
                      <span className={css.squadMetaValue} title={workspaceOption?.path ?? workspace}>{workspace}</span>
                    </span>
                    <span className={css.squadMetaItem}>
                      <span className={css.squadMetaLabel}>{t('form.leadRuntime')}</span>
                      <span className={css.squadMetaValue} title={leadLabelOf(team)}>{leadLabelOf(team)}</span>
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
