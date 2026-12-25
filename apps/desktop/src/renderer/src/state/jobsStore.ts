/**
 * Renderer state for the Background jobs view.
 * Loads initially via `jobs.list` and stays live via `jobs:changed` broadcasts.
 */
import { create } from 'zustand'
import type { JobsChangedPayload, JobSummary } from '@shared/jobs'
import { api, errorMessage } from '@renderer/api/client'
import { toast } from './uiStore'

export type JobFilterChip = 'all' | 'queued' | 'running' | 'failed'

export interface JobsState {
  jobs: JobSummary[]
  loaded: boolean
  loading: boolean
  error: string | null
  busyIds: Record<string, 'cancelling' | 'retrying' | undefined>
  /** Monotonic revision incremented on every `jobs:changed` push so stale RPC replies never overwrite newer live transitions. */
  revision: number
  load: () => Promise<void>
  receive: (payload: JobsChangedPayload) => void
  cancel: (id: string) => Promise<void>
  retry: (id: string) => Promise<void>
}

export const useJobs = create<JobsState>()((set, get) => ({
  jobs: [],
  loaded: false,
  loading: false,
  error: null,
  busyIds: {},
  revision: 0,

  load: async () => {
    const revBefore = get().revision
    set({ loading: true, error: null })
    try {
      const jobs = await api.jobs.list()
      set((state) =>
        state.revision === revBefore
          ? { jobs, loaded: true, loading: false, error: null }
          : { loaded: true, loading: false, error: null },
      )
    } catch (error) {
      set({ loaded: true, loading: false, error: errorMessage(error) })
    }
  },

  receive: (payload) => {
    set((state) => ({ jobs: payload.jobs, loaded: true, error: null, revision: state.revision + 1 }))
  },

  cancel: async (id) => {
    if (get().busyIds[id]) return
    const revBefore = get().revision
    set((state) => ({ busyIds: { ...state.busyIds, [id]: 'cancelling' } }))
    try {
      const updated = await api.jobs.cancel(id)
      if (updated && get().revision === revBefore) {
        set((state) => ({
          jobs: state.jobs.map((job) => (job.id === updated.id ? updated : job)),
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
          jobs: state.jobs.map((job) => (job.id === updated.id ? updated : job)),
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
