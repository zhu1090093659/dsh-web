import { Component, createContext, useContext } from 'react'
import type { ReactNode } from 'react'
import {
  TASK_BOARD_CARD_DECORATION,
  TASK_BOARD_COMPOSE_SECTION,
  TASK_BOARD_DETAIL_SECTION,
  TASK_BOARD_SETTINGS_SECTION,
  type TaskBoardCardDecorationProps,
  type TaskBoardComposeSectionProps,
  type TaskBoardDetailSectionProps,
  type TaskBoardSettingsSectionProps,
} from '../core/extension.ts'

export interface TaskBoardSeats {
  detailSection: (props: TaskBoardDetailSectionProps) => ReactNode
  settingsSection: (props: TaskBoardSettingsSectionProps) => ReactNode
  cardDecoration: (props: TaskBoardCardDecorationProps) => ReactNode
  composeSection: (props: TaskBoardComposeSectionProps) => ReactNode
}

export const EMPTY_TASK_BOARD_SEATS: TaskBoardSeats = {
  detailSection: () => null,
  settingsSection: () => null,
  cardDecoration: () => null,
  composeSection: () => null,
}

export type SlotRenderBinding = (key: string, owner: Record<string, unknown>) => ReactNode

export function seatsFromRenderSlot(renderSlot: SlotRenderBinding | undefined): TaskBoardSeats {
  if (renderSlot === undefined) return EMPTY_TASK_BOARD_SEATS
  return {
    detailSection: props => renderSlot(TASK_BOARD_DETAIL_SECTION, props as unknown as Record<string, unknown>),
    settingsSection: props => renderSlot(TASK_BOARD_SETTINGS_SECTION, props as unknown as Record<string, unknown>),
    cardDecoration: props => renderSlot(TASK_BOARD_CARD_DECORATION, props as unknown as Record<string, unknown>),
    composeSection: props => renderSlot(TASK_BOARD_COMPOSE_SECTION, props as unknown as Record<string, unknown>),
  }
}

export class TaskBoardSeatBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: unknown): void {
    console.error('[dsh-task-board] a provider seat failed to render', error)
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

const TaskBoardSeatsContext = createContext<TaskBoardSeats>(EMPTY_TASK_BOARD_SEATS)

export const TaskBoardSeatsProvider = TaskBoardSeatsContext.Provider

export function useTaskBoardSeats(): TaskBoardSeats {
  return useContext(TaskBoardSeatsContext)
}
