/**
 * Renderer state for the Background jobs view.
 * Loads initially via `jobs.list` and stays live via `jobs:changed` broadcasts.
 */
import { create } from 'zustand'
import { DEFAULT_JOB_LIST_LIMIT, type JobsChangedPayload, type JobSummary } from '@shared/jobs'
import { api, errorMessage } from '@renderer/api/client'
import { toast } from './uiStore'

export type JobFilterChip = 'all' | 'queued' | 'running' | 'failed'

export interface JobsState {
  jobs: JobSummary[]
  /** Whether internal engine jobs (e.g. `workflow.advance`) are shown; resets to `false` each time the view opens. */
  showInternal: boolean
  /** True when `showInternal` is off and at least one hidden internal job exists. */
  hasHiddenInternal: boolean
  loaded: boolean
  loading: boolean
  error: string | null
  busyIds: Record<string, 'cancelling' | 'retrying' | undefined>
  /** Monotonic revision incremented on every `jobs:changed` push or filter switch so stale RPC replies never overwrite newer live transitions. */
  revision: number
  load: (includeInternalOverride?: boolean) => Promise<void>
  setShowInternal: (show: boolean) => Promise<void>
  resetView: () => void
  receive: (payload: JobsChangedPayload) => void
  cancel: (id: string) => Promise<void>
  retry: (id: string) => Promise<void>
}

export const useJobs = create<JobsState>()((set, get) => ({
  jobs: [],
  showInternal: false,
  hasHiddenInternal: false,
  loaded: false,
  loading: false,
  error: null,
  busyIds: {},
  revision: 0,

  load: async (includeInternalOverride) => {
    const targetShowInternal = includeInternalOverride ?? get().showInternal
    const revBefore = get().revision
    set({ loading: true, error: null })
    try {
      const raw = await api.jobs.list({ includeInternal: targetShowInternal })
      const filtered = targetShowInternal ? raw : raw.filter((job) => !job.internal)
      let hasHiddenInternal = false
      if (!targetShowInternal) {
        if (filtered.length === 0) {
          const peek = await api.jobs.list({ includeInternal: true, limit: 1 })
          hasHiddenInternal = peek.some((job) => job.internal)
        } else {
          hasHiddenInternal = get().hasHiddenInternal
        }
      }
      set((state) => {
        if (state.showInternal !== targetShowInternal) {
          return { loaded: true, loading: false, error: null }
        }
        return state.revision === revBefore
          ? { jobs: filtered, hasHiddenInternal, loaded: true, loading: false, error: null }
          : { loaded: true, loading: false, error: null }
      })
    } catch (error) {
      set({ loaded: true, loading: false, error: errorMessage(error) })
    }
  },

  setShowInternal: async (show) => {
    set((state) => {
      if (!show) {
        const hadInternal = state.jobs.some((job) => job.internal)
        return {
          showInternal: false,
          jobs: state.jobs.filter((job) => !job.internal),
          hasHiddenInternal: hadInternal || state.hasHiddenInternal,
          revision: state.revision + 1,
        }
      }
      return {
        showInternal: true,
        hasHiddenInternal: false,
        revision: state.revision + 1,
      }
    })
    await get().load(show)
  },

  resetView: () => {
    set((state) => {
      const hadInternal = state.jobs.some((job) => job.internal)
      if (!state.showInternal && !hadInternal) return state
      return {
        showInternal: false,
        jobs: state.jobs.filter((job) => !job.internal),
        hasHiddenInternal: hadInternal || state.hasHiddenInternal,
        revision: state.revision + 1,
      }
    })
  },

  receive: (payload) => {
    let shouldReloadNonInternal = false
    set((state) => {
      const hasInternalInPayload = payload.jobs.some((job) => job.internal)
      const nextJobs = state.showInternal
        ? payload.jobs
        : payload.jobs.filter((job) => !job.internal)
      if (!state.showInternal && hasInternalInPayload && payload.jobs.length >= DEFAULT_JOB_LIST_LIMIT) {
        shouldReloadNonInternal = true
      }
      return {
        jobs: nextJobs,
        hasHiddenInternal: state.showInternal ? false : hasInternalInPayload,
        loaded: true,
        error: null,
        revision: state.revision + 1,
      }
    })
    if (shouldReloadNonInternal) {
      void get().load(false)
    }
  },

  cancel: async (id) => {
    if (get().busyIds[id]) return
    const revBefore = get().revision
    set((state) => ({ busyIds: { ...state.busyIds, [id]: 'cancelling' } }))
    try {
      const updated = await api.jobs.cancel(id)
      if (updated && get().revision === revBefore) {
        set((state) => ({
          jobs:
            !state.showInternal && updated.internal
              ? state.jobs.filter((job) => job.id !== updated.id)
              : state.jobs.map((job) => (job.id === updated.id ? updated : job)),
        }))
      }
    } catch (error) {
      toast('error', 'Could not cancel background job', errorMessage(error))
    } finally {
      set((state) => {
        const next = { ...state.busyIds }
        delete next[id]
        return { busyIds: next }
      })
    }
  },

  retry: async (id) => {
    if (get().busyIds[id]) return
    const revBefore = get().revision
    set((state) => ({ busyIds: { ...state.busyIds, [id]: 'retrying' } }))
    try {
      const updated = await api.jobs.retry(id)
      if (get().revision === revBefore) {
        set((state) => ({
          jobs:
            !state.showInternal && updated.internal
              ? state.jobs.filter((job) => job.id !== updated.id)
              : state.jobs.map((job) => (job.id === updated.id ? updated : job)),
        }))
      }
    } catch (error) {
      toast('error', 'Could not retry background job', errorMessage(error))
    } finally {
      set((state) => {
        const next = { ...state.busyIds }
        delete next[id]
        return { busyIds: next }
      })
    }
  },
}))
