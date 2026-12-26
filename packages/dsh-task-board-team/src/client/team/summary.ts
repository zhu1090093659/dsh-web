/** A store lets seats that receive only owner props read one live summary and re-render on updates. */
import { useSyncExternalStore } from 'react'
import type { TeamExtensionSummary } from '../../host/service.ts'

const EMPTY: TeamExtensionSummary | undefined = undefined

let current: TeamExtensionSummary | undefined = EMPTY
const listeners = new Set<() => void>()

export function acceptPublishedSummaries(extensions: Readonly<Record<string, unknown>> | undefined): void {
  const entry = extensions?.['task-board-team']
  const next = readSummary(entry)
  if (next === undefined && current === undefined) return
  current = next
  for (const listener of [...listeners]) listener()
}

export function clearSummary(): void {
  if (current === undefined) return
  current = undefined
  for (const listener of [...listeners]) listener()
}

export function getSummary(): TeamExtensionSummary | undefined {
  return current
}

export function cardViewOf(taskId: string): TeamExtensionSummary['cards'][string] | undefined {
  return current?.cards[taskId]
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useTeamSummary(): TeamExtensionSummary | undefined {
  return useSyncExternalStore(subscribe, getSummary, getSummary)
}

/** Read fields this revision understands and ignore unknown sections so version skew cannot break rendering. */
export function readSummary(raw: unknown): TeamExtensionSummary | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as Partial<TeamExtensionSummary>
  if (typeof value.connection !== 'object' || value.connection === null) return undefined
  const connection = value.connection as TeamExtensionSummary['connection']
  return {
    connection: {
      state: readState(connection.state),
      ...(typeof connection.hostId === 'string' ? { hostId: connection.hostId } : {}),
      ...(typeof connection.lastHeartbeatAt === 'number' ? { lastHeartbeatAt: connection.lastHeartbeatAt } : {}),
      reconnects: typeof connection.reconnects === 'number' ? connection.reconnects : 0,
      ...(typeof connection.lastError === 'string' ? { lastError: connection.lastError } : {}),
    },
    capabilities: {
      followUp: value.capabilities?.followUp === true,
      rework: value.capabilities?.rework === true,
      run: value.capabilities?.run === true,
    },
    agents: Array.isArray(value.agents)
      ? value.agents.flatMap(agent => typeof agent?.memberId === 'string' && typeof agent?.name === 'string'
        ? [{
            memberId: agent.memberId,
            name: agent.name,
            ...(typeof agent.preset === 'string' ? { preset: agent.preset } : {}),
            ...(typeof agent.hubAgentId === 'string' ? { hubAgentId: agent.hubAgentId } : {}),
          }]
        : [])
      : [],
    problems: Array.isArray(value.problems) ? value.problems.filter((line): line is string => typeof line === 'string') : [],
    presetPin: value.presetPin === 'supported' || value.presetPin === 'missing' ? value.presetPin : 'unknown',
    cards: typeof value.cards === 'object' && value.cards !== null ? value.cards : {},
    ...(readConfigurationField(value.configuration) === undefined
      ? {}
      : { configuration: readConfigurationField(value.configuration) as NonNullable<TeamExtensionSummary['configuration']> }),
    pendingQuestions: Array.isArray(value.pendingQuestions)
      ? value.pendingQuestions.flatMap(question => typeof question?.taskId === 'string'
        ? [{
            id: typeof question.id === 'string' ? question.id : '',
            askId: typeof question.askId === 'string' ? question.askId : (typeof question.id === 'string' ? question.id : ''),
            version: typeof question.version === 'number' && Number.isFinite(question.version) ? question.version : 1,
            ...(question.ask !== undefined && typeof question.ask === 'object' && question.ask !== null ? { ask: question.ask } : {}),
            taskId: question.taskId,
            issueId: typeof question.issueId === 'string' ? question.issueId : '',
            question: typeof question.question === 'string' ? question.question : '',
            askedAt: typeof question.askedAt === 'number' ? question.askedAt : 0,
            ...(typeof question.hubQuestionId === 'string' ? { hubQuestionId: question.hubQuestionId } : {}),
          }]
        : [])
      : [],
  }
}

function readConfigurationField(raw: unknown): TeamExtensionSummary['configuration'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as Record<string, unknown>
  const configuration: NonNullable<TeamExtensionSummary['configuration']> = {
    ...(typeof value.hubUrl === 'string' ? { hubUrl: value.hubUrl } : {}),
    ...(typeof value.teamId === 'string' ? { teamId: value.teamId } : {}),
    ...(typeof value.hostname === 'string' ? { hostname: value.hostname } : {}),
    ...(typeof value.tokenConfigured === 'boolean' ? { tokenConfigured: value.tokenConfigured } : {}),
    ...(typeof value.questionWaitMinutes === 'number' ? { questionWaitMinutes: value.questionWaitMinutes } : {}),
  }
  return Object.keys(configuration).length === 0 ? undefined : configuration
}

function readState(raw: unknown): TeamExtensionSummary['connection']['state'] {
  switch (raw) {
    case 'idle':
    case 'connecting':
    case 'online':
    case 'reconnecting':
    case 'error':
      return raw
    default:
      return 'idle'
  }
}