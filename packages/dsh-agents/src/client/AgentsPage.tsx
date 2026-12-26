import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { failureOf } from './host-api.ts'
import type { AgentsFailure, AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'
import { effortsOf, modelsOf } from './model-options.ts'
import { newestSquadRun } from './runs.ts'
import { teamDraftOf, TeamForm, MemberForm } from './Forms.tsx'
import { HelpHint } from './HelpHint.tsx'
import { SquadList } from './SquadList.tsx'
import { squadDesignerRequest } from './squad-designer.ts'
import { SquadDetail } from './SquadDetail.tsx'
import { HarnessPanel } from './HarnessPanel.tsx'
import { PendingAsks } from './PendingAsks.tsx'
import type { HarnessRunLiveFeed } from './RunHistory.tsx'
import { useHarnessLive } from './harness-live.ts'
import type { MemberNotice } from './MemberCard.tsx'
import type { SquadNotice, SquadRunRequest } from './SquadRunPanel.tsx'
import type { SquadTeamSnapshot, SquadTeamSource } from './team-source.ts'
import type { AgentsStateView, AgentsWorkspaceOption, HarnessLiveSessionView, MemberDefinition, MemberDraft, TeamDefinition, TeamDraft } from '../protocol.ts'
import type { UnifiedAsk } from '../core/ask.ts'
import css from './agents.module.css'

export const AGENTS_POLL_INTERVAL_MS = 5000

type Load =
  | { phase: 'loading' }
  | { phase: 'error'; failure: AgentsFailure; message: string }
  | { phase: 'ready'; state: AgentsStateView; stale?: { failure: AgentsFailure; message: string } }

type Form =
  | { kind: 'team'; team: TeamDefinition | undefined }
  | { kind: 'member'; teamId: string; member: MemberDefinition | undefined }

type AgentsTab = 'squads' | 'harness'

export interface AgentsPageProps {
  transport: AgentsTransport
  openSession?: (sessionId: string) => void
  teamSource?: SquadTeamSource
  /** Open the live-squad right-sidebar page after launching a DSH Lead. */
  openTeamLive?: (sessionId: string) => void
}

function presetsOf(state: AgentsStateView): readonly string[] {
  return Array.isArray(state.presets) ? state.presets : []
}

function workspacesOf(state: AgentsStateView): readonly AgentsWorkspaceOption[] {
  return Array.isArray(state.workspaces) ? state.workspaces : []
}

export function AgentsPage({ transport, openSession, teamSource, openTeamLive }: AgentsPageProps): ReactNode {
  const [load, setLoad] = useState<Load>({ phase: 'loading' })
  const [selectedTeamId, setSelectedTeamId] = useState<string | undefined>(undefined)
  const [tab, setTab] = useState<AgentsTab>('squads')
  const [form, setForm] = useState<Form | undefined>(undefined)
  const [notice, setNotice] = useState<MemberNotice | undefined>(undefined)
  const [squadNotice, setSquadNotice] = useState<SquadNotice | undefined>(undefined)
  const [teamView, setTeamView] = useState<SquadTeamSnapshot | undefined>(undefined)
  const [pageError, setPageError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [openingDesigner, setOpeningDesigner] = useState(false)
  const [asks, setAsks] = useState<readonly UnifiedAsk[]>([])
  const mounted = useRef(true)
  const harnessLive = useHarnessLive(transport, {})
  const harnessByRunId = new Map<string, HarnessLiveSessionView>()
  for (const session of harnessLive.sessions) {
    if (session.runId === undefined) continue
    const existing = harnessByRunId.get(session.runId)
    if (existing === undefined || session.updatedAt >= existing.updatedAt) harnessByRunId.set(session.runId, session)
  }
  const harnessFeed: HarnessRunLiveFeed = {
    byRunId: harnessByRunId,
    actions: harnessLive,
    ...(harnessLive.error === undefined ? {} : { error: harnessLive.error }),
  }

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const state = await transport.state(signal)
      if (!mounted.current) return
      setLoad({ phase: 'ready', state })
    } catch (error) {
      if (!mounted.current) return
      // A cancelled read says nothing about the Host.
      if (signal !== undefined && signal.aborted) return
      const described = failureOf(error)
      setLoad(previous => previous.phase === 'ready'
        ? { phase: 'ready', state: previous.state, stale: described }
        : { phase: 'error', failure: described.failure, message: described.message })
    }
  }, [transport])

  const refreshAsks = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const list = await transport.listAsks(signal)
      if (mounted.current) setAsks(list)
    } catch {
      // Ask polling is best-effort: a missing or failing route leaves the last list intact.
    }
  }, [transport])

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void refresh(controller.signal)
    void refreshAsks(controller.signal)
    const timer = globalThis.setInterval(() => {
      void refresh(controller.signal)
      void refreshAsks(controller.signal)
    }, AGENTS_POLL_INTERVAL_MS)
    return () => {
      mounted.current = false
      globalThis.clearInterval(timer)
      controller.abort()
    }
  }, [refresh, refreshAsks])

  const selectedTeam = load.phase === 'ready' ? load.state.teams.find(team => team.id === selectedTeamId) : undefined
  const leadRun = selectedTeam === undefined || load.phase !== 'ready' ? undefined : newestSquadRun(load.state.runs, selectedTeam.id)
  const leadSessionId = leadRun?.sessionId

  useEffect(() => {
    if (leadSessionId === undefined) {
      setTeamView(undefined)
      return
    }
    if (teamSource === undefined) {
      setTeamView({ state: 'unavailable' })
      return
    }
    return teamSource.watch(leadSessionId, (snapshot) => {
      if (mounted.current) setTeamView(snapshot)
    })
  }, [teamSource, leadSessionId])

  const perform = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setPageError(undefined)
    try {
      await action()
    } catch (error) {
      if (mounted.current) setPageError(failureOf(error).message)
      if (mounted.current) setBusy(false)
      return
    }
    if (mounted.current) setBusy(false)
    await refresh()
  }

  const runMember = (teamId: string, memberId: string): void => {
    void (async () => {
      setBusy(true)
      setNotice(undefined)
      setPageError(undefined)
      try {
        const run = await transport.run(teamId, memberId)
        if (!mounted.current) return
        setNotice({
          memberId,
          kind: 'ok',
          message: run.sessionId === undefined
            ? t('member.harnessRunStarted', { harness: run.harness ?? '' })
            : t('member.runStarted', { session: run.sessionId }),
        })
        await refresh()
      } catch (error) {
        if (!mounted.current) return
        setNotice({ memberId, kind: 'failed', message: failureOf(error).message })
      } finally {
        if (mounted.current) setBusy(false)
      }
    })()
  }

  /** Save a changed Lead preset before launching so the run matches the configured squad. */
  const runSquad = (team: TeamDefinition, request: SquadRunRequest): void => {
    void (async () => {
      setBusy(true)
      setSquadNotice(undefined)
      setPageError(undefined)
      try {
        if (request.leadPreset !== team.leadPreset || request.leadHarness !== team.leadHarness) {
          await transport.createTeam(teamDraftOf(team, { leadPreset: request.leadPreset, leadHarness: request.leadHarness }))
        }
        const run = await transport.runSquad({
          teamId: team.id,
          ...(request.goal === undefined ? {} : { goal: request.goal }),
        })
        if (!mounted.current) return
        const harnessName = run.harness === undefined
          ? ''
          : (load.phase === 'ready' ? load.state.harnesses?.find(profile => profile.id === run.harness)?.name : undefined) ?? run.harness
        setSquadNotice({
          kind: 'ok',
          message: run.sessionId === undefined
            ? t('squad.harnessLeadStarted', { harness: harnessName })
            : t('squad.runStarted', { session: run.sessionId }),
        })
        if (run.sessionId !== undefined && openSession !== undefined) {
          openSession(run.sessionId)
          openTeamLive?.(run.sessionId)
        }
        await refresh()
      } catch (error) {
        if (!mounted.current) return
        setSquadNotice({ kind: 'failed', message: failureOf(error).message })
      } finally {
        if (mounted.current) setBusy(false)
      }
    })()
  }

  const submitTeam = (draft: TeamDraft): void => {
    void perform(async () => {
      const team = await transport.createTeam(draft)
      setForm(undefined)
      setSelectedTeamId(team.id)
    })
  }

  const submitMember = (teamId: string, draft: MemberDraft): void => {
    void perform(async () => {
      await transport.saveMember(teamId, draft)
      setForm(undefined)
    })
  }

  /** Open a normal chat seeded with the guided squad-design brief; the assistant edits the ledger through its squad tools only after confirmation. */
  const openSquadDesigner = (): void => {
    if (openingDesigner) return
    if (openSession === undefined) {
      setPageError(t('squad.design.unavailable'))
      return
    }
    setOpeningDesigner(true)
    setPageError(undefined)
    void (async () => {
      try {
        const { sessionId } = await transport.openSquadDesigner(squadDesignerRequest())
        if (mounted.current) openSession(sessionId)
      } catch (error) {
        if (mounted.current) setPageError(failureOf(error).message)
      } finally {
        if (mounted.current) setOpeningDesigner(false)
      }
    })()
  }

  const body = ((): ReactNode => {
    if (form !== undefined && form.kind === 'team') {
      // Pickers keep the last good snapshot so a failed poll cannot change the form mid-edit.
      const catalog = load.phase === 'ready' ? load.state : undefined
      return (
        <TeamForm
          team={form.team}
          busy={busy}
          presets={catalog === undefined ? [] : presetsOf(catalog)}
          workspaces={catalog === undefined ? [] : workspacesOf(catalog)}
          harnesses={catalog === undefined ? [] : catalog.harnesses ?? []}
          onDescribe={async (draft) => await transport.describe(draft)}
          onSubmit={submitTeam}
          onCancel={() => { setForm(undefined) }}
        />
      )
    }
    if (form !== undefined && form.kind === 'member') {
      const catalog = load.phase === 'ready' ? load.state : undefined
      return (
        <MemberForm
          transport={transport}
          teamId={form.teamId}
          member={form.member}
          busy={busy}
          harnesses={catalog === undefined ? [] : catalog.harnesses ?? []}
          models={catalog === undefined ? undefined : modelsOf(catalog)}
          efforts={catalog === undefined ? undefined : effortsOf(catalog)}
          onSubmit={submitMember}
          onCancel={() => { setForm(undefined) }}
        />
      )
    }
    if (load.phase === 'loading') {
      return <p className={css.state} role="status" data-dsh-part="agents-loading">{t('agents.loading')}</p>
    }
    if (load.phase === 'error') {
      return (
        <div className={css.state} role="alert" data-dsh-part="agents-error">
          <p className={css.emptyTitle}>{t('error.title')}</p>
          <p className={css.emptyHint}>{load.message}</p>
          <button type="button" className={css.primary} onClick={() => { void refresh() }}>{t('agents.retry')}</button>
        </div>
      )
    }
    if (tab === 'harness') {
      return <HarnessPanel state={load.state} transport={transport} refresh={refresh} />
    }
    if (selectedTeam !== undefined) {
      return (
        <SquadDetail
          team={selectedTeam}
          runs={load.state.runs}
          busy={busy}
          notice={notice}
          squadNotice={squadNotice}
          presets={presetsOf(load.state)}
          workspaces={load.state.workspaces}
          teamView={teamView}
          harnesses={load.state.harnesses ?? []}
          harnessLive={harnessFeed}
          actions={{
            back: () => { setSelectedTeamId(undefined); setNotice(undefined); setSquadNotice(undefined) },
            editTeam: () => { setForm({ kind: 'team', team: selectedTeam }) },
            deleteTeam: () => {
              void perform(async () => {
                await transport.deleteTeam(selectedTeam.id)
                setForm(undefined)
                setSelectedTeamId(undefined)
              })
            },
            addMember: () => { setForm({ kind: 'member', teamId: selectedTeam.id, member: undefined }) },
            editMember: (memberId: string) => {
              const member = selectedTeam.members.find(candidate => candidate.id === memberId)
              setForm({ kind: 'member', teamId: selectedTeam.id, member })
            },
            deleteMember: (memberId: string) => {
              void perform(async () => { await transport.deleteMember(selectedTeam.id, memberId) })
            },
            run: (memberId: string) => { runMember(selectedTeam.id, memberId) },
            runSquad: (request: SquadRunRequest) => { runSquad(selectedTeam, request) },
            openSession,
          }}
        />
      )
    }
    return (
      <SquadList
        teams={load.state.teams}
        workspaces={load.state.workspaces}
        busy={busy}
        generating={openingDesigner}
        onGenerate={openSession === undefined ? undefined : openSquadDesigner}
        onOpen={(teamId: string) => { setSelectedTeamId(teamId); setNotice(undefined); setSquadNotice(undefined) }}
        onNew={() => { setForm({ kind: 'team', team: undefined }) }}
      />
    )
  })()

  return (
    <div className={css.page} data-dsh-plugin="agents" data-dsh-agents-view="">
      <header className={css.header}>
        <div className={css.headerTitle}>
          <div className={css.titleHelpRow}>
            <h2 className={css.title}>{t('agents.title')}</h2>
            <HelpHint content={t('agents.subtitle')} label={'? ' + t('agents.title')} maxWidth={320} />
          </div>
        </div>
        <button type="button" className={css.secondary} aria-label={t('agents.refresh')} title={t('agents.refresh')} onClick={() => { void refresh() }}>
          {t('agents.refresh')}
        </button>
      </header>
      <PendingAsks transport={transport} asks={asks} onChanged={refreshAsks} />
      {load.phase === 'ready' && form === undefined ? (
        <div className={css.tabs} role="tablist" aria-label={t('agents.tabsLabel')} data-dsh-part="agents-tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'squads'}
            className={tab === 'squads' ? css.tab + ' ' + css.tabActive : css.tab}
            onClick={() => { setTab('squads') }}
          >
            {t('agents.tab.squads')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'harness'}
            className={tab === 'harness' ? css.tab + ' ' + css.tabActive : css.tab}
            onClick={() => { setTab('harness') }}
          >
            {t('agents.tab.harness')}
          </button>
        </div>
      ) : null}
      {load.phase === 'ready' && load.stale !== undefined ? (
        <p className={css.noticeError + ' ' + css.banner} role="status" data-dsh-part="agents-stale">{load.stale.message}</p>
      ) : null}
      {pageError === undefined ? null : <p className={css.noticeError + ' ' + css.banner} role="alert" data-dsh-part="agents-page-error">{pageError}</p>}
      <div className={css.body}>{body}</div>
    </div>
  )
}