

import { defineStore } from '@deepseek-ai/dsh-client-store'
import type { EngineStoreHandle, EngineStoreInstance } from '@deepseek-ai/dsh-client-store'
import type { UsageOverviewView } from '../core/types.ts'


export interface UsageUiState {

  snapshot: UsageOverviewView | null

  status: 'loading' | 'ready' | 'error'

  error: string | null
}


export type UsageUiActions = {

  setSnapshot: (draft: UsageUiState, snapshot: UsageOverviewView) => void

  setState: (draft: UsageUiState, status: UsageUiState['status'], error: string | null) => void
}


export function createUsageStore(): EngineStoreHandle<UsageUiState, UsageUiActions> {
  return defineStore({
    init: (): UsageUiState => ({
      snapshot: null,
      status: 'loading',
      error: null,
    }),
    actions: {
      setSnapshot: (draft, snapshot) => {
        draft.snapshot = snapshot
        draft.status = 'ready'
        draft.error = null
      },
      setState: (draft, status, error) => {
        draft.status = status
        draft.error = error
      },
    },
  })
}

export type UsageStoreInstance = EngineStoreInstance<UsageUiState, UsageUiActions>
