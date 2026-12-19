import type { ReactNode } from 'react'
import { t } from './locales.ts'
import { runKindOf, runStatusLabel, runStatusTone, runTimeIso, runTimeLabel, squadRunsOf } from './runs.ts'
import { SessionRow } from './SessionRow.tsx'
import { HarnessLiveTranscript, harnessStatusLabel } from './HarnessLiveTranscript.tsx'
import type { HarnessLiveActions } from './harness-live.ts'
import type { HarnessLiveSessionView, HarnessProfile, RunRecord, TeamDefinition } from '../protocol.ts'
import css from './agents.module.css'

export interface HarnessRunLiveFeed {
  readonly byRunId: ReadonlyMap<string, HarnessLiveSessionView>
  readonly actions: HarnessLiveActions
  readonly error?: string
}

export interface RunHistoryProps {
  team: TeamDefinition
  runs: readonly RunRecord[]
  harnesses?: readonly HarnessProfile[]
  harnessLive?: HarnessRunLiveFeed
  openSession?: (sessionId: string) => void
}

export function RunHistory({ team, runs, harnesses, harnessLive, openSession }: RunHistoryProps): ReactNode {
  const rows = squadRunsOf(runs, team.id)
  return (
    <section className={css.section} data-dsh-part="squad-history" aria-label={t('squad.historyTitle')}>
      <h4 className={css.membersTitle}>{t('squad.historyTitle')}</h4>
      {rows.length === 0 ? (
        <p className={css.emptyHint}>{t('squad.historyEmpty')}</p>
      ) : (
        <ul className={css.runGrid}>
          {rows.map(run => {
            const squad = runKindOf(run) === 'squad'
            const member = squad ? undefined : team.members.find(candidate => candidate.id === run.memberId)
            const harnessId = run.harness ?? member?.harness
            const harnessLabel = harnessId === undefined
              ? undefined
              : harnesses?.find(profile => profile.id === harnessId)?.name ?? harnessId
            const harnessRun = run.harness !== undefined || (!squad && run.sessionId === undefined)
            const goalLine = squad && run.goal !== undefined ? t('squad.goalLine', { goal: run.goal }) : undefined
            const detail = harnessRun
              ? (squad && goalLine !== undefined
                ? (harnessLabel === undefined ? goalLine : harnessLabel + ' · ' + goalLine)
                : harnessLabel)
              : goalLine
            const live = run.harness === undefined ? undefined : harnessLive?.byRunId.get(run.id)
            return (
              <li key={run.id} className={css.memberItem}>
                <SessionRow
                  variant={squad ? 'squad-run' : 'member-run'}
                  title={squad ? t('squad.lead') : member === undefined ? t('squad.memberGone') : member.name}
                  badge={harnessRun ? t('squad.kind.harness') : squad ? t('squad.kind.squad') : t('squad.kind.member')}
                  status={{ label: runStatusLabel(run), tone: runStatusTone(run) }}
                  detail={detail}
                  time={{ iso: runTimeIso(run), label: runTimeLabel(run) }}
                  openable={run.sessionId === undefined ? false : undefined}
                  onOpenSession={openSession === undefined || run.sessionId === undefined ? undefined : () => { openSession(run.sessionId as string) }}
                  openLabel={t('member.openSession')}
                />
                {live !== undefined && live.runId === run.id && harnessLive !== undefined ? (
                  <details className={css.runLive} data-dsh-part="harness-run-live" open>
                    <summary>{t('harness.activity.text', { name: live.profileName, state: harnessStatusLabel(live.status) })}</summary>
                    <HarnessLiveTranscript session={live} actions={harnessLive.actions} error={harnessLive.error} />
                  </details>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
