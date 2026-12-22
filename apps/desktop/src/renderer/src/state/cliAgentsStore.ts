/**
 * Renderer subscription store for the `opengit.sqlite` event stream and
 * `cli_agents` projection.
 *
 * Tracks the global high watermark (`lastSeq`) last applied in the renderer.
 * Contiguous `events:batch` broadcasts apply incrementally; gaps detected via
 * `batch.fromSeq > lastSeq` trigger watermark reconciliation through
 * `eventsAfter(lastSeq)`. No polling timers are used.
 */
import { createStore, useStore, type StoreApi } from 'zustand'
import {
  applyCliAgentEvent,
  type CliAgentRecord,
  type CliAgentsSnapshot,
  type EventBatch,
  type OpengitDatabaseDegradedInfo,
  type StoredEvent,
} from '@shared/cliAgents'
import { api } from '@renderer/api/client'

const RECONCILE_PAGE_SIZE = 500

export interface CliAgentsStoreDeps {
  snapshot: () => Promise<CliAgentsSnapshot>
  eventsAfter: (seq: number, options?: { kind?: string; streamId?: string; limit?: number }) => Promise<StoredEvent[]>
}

export interface CliAgentsState {
  agents: Record<string, CliAgentRecord>
  /** Global high watermark (`events.seq`) last folded into `agents`. */
  lastSeq: number
  hydrated: boolean
  degraded: OpengitDatabaseDegradedInfo | null
  hydrate: () => Promise<void>
  receiveBatch: (batch: EventBatch) => void
  reconcile: () => Promise<void>
  reset: () => void
}

function foldEventsIntoMap(
  current: Record<string, CliAgentRecord>,
  events: readonly StoredEvent[],
  lastSeq: number,
): { agents: Record<string, CliAgentRecord>; lastSeq: number; changed: boolean } {
  let nextAgents = current
  let nextSeq = lastSeq
  let changed = false

  for (const event of events) {
    if (event.seq <= nextSeq) continue
    const before = nextAgents[event.streamId]
    const after = applyCliAgentEvent(before, event)
    if (after !== undefined && after !== before) {
      if (!changed) nextAgents = { ...nextAgents }
      nextAgents[event.streamId] = after
      changed = true
    }
    nextSeq = event.seq
  }

  return { agents: nextAgents, lastSeq: nextSeq, changed }
}

function indexAgents(records: readonly CliAgentRecord[]): Record<string, CliAgentRecord> {
  const indexed: Record<string, CliAgentRecord> = {}
  for (const record of records) indexed[record.id] = record
  return indexed
}

/**
 * Build a standalone watermark-reconciling `cli_agents` store.
 * Exported separately so unit tests can exercise buffering, gap detection,
 * disconnect recovery, and reload semantics without Electron globals.
 */
export function createCliAgentsStore(deps: CliAgentsStoreDeps): StoreApi<CliAgentsState> {
  let buffer: EventBatch[] = []
  let hydrating = false
  let reconcilePromise: Promise<void> | null = null

  function drainBuffer(store: StoreApi<CliAgentsState>): void {
    while (buffer.length > 0 && !hydrating && !reconcilePromise) {
      const pending = buffer.shift()!
      applyBatch(store, pending)
    }
  }

  function applyBatch(store: StoreApi<CliAgentsState>, batch: EventBatch): void {
    if (batch.events.length === 0) return
    const state = store.getState()
    if (!state.hydrated || hydrating || reconcilePromise) {
      buffer.push(batch)
      return
    }
    const batchLastSeq = batch.events[batch.events.length - 1].seq
    if (batchLastSeq <= state.lastSeq) return
    if (batch.fromSeq > state.lastSeq) {
      // Gap detected: buffer this batch and reconcile missed events from the main process.
      buffer.push(batch)
      void store.getState().reconcile()
      return
    }
    const folded = foldEventsIntoMap(state.agents, batch.events, state.lastSeq)
    if (folded.lastSeq !== state.lastSeq || folded.changed) {
      store.setState({
        agents: folded.agents,
        lastSeq: folded.lastSeq,
      })
    }
  }

  const store: StoreApi<CliAgentsState> = createStore<CliAgentsState>()((set, get) => ({
    agents: {},
    lastSeq: 0,
    hydrated: false,
    degraded: null,

    async hydrate() {
      if (hydrating) return
      hydrating = true
      try {
        const snapshot = await deps.snapshot()
        set({
          agents: indexAgents(snapshot.agents),
          lastSeq: snapshot.watermark,
          hydrated: true,
          degraded: snapshot.degraded ?? null,
        })
      } catch {
        set((state) => ({ hydrated: state.hydrated || true }))
      } finally {
        hydrating = false
      }
      drainBuffer(store)
    },

    receiveBatch(batch) {
      applyBatch(store, batch)
    },

    async reconcile() {
      if (reconcilePromise) return reconcilePromise
      reconcilePromise = (async () => {
        try {
          for (;;) {
            const fromSeq = get().lastSeq
            const missed = await deps.eventsAfter(fromSeq, { limit: RECONCILE_PAGE_SIZE })
            if (missed.length === 0) break
            const state = get()
            const folded = foldEventsIntoMap(state.agents, missed, state.lastSeq)
            if (folded.lastSeq === state.lastSeq) break
            set({
              agents: folded.agents,
              lastSeq: folded.lastSeq,
            })
            if (missed.length < RECONCILE_PAGE_SIZE) break
          }
        } catch {
          // Next gap or explicit reconcile will retry.
        } finally {
          reconcilePromise = null
        }
        drainBuffer(store)
      })()
      return reconcilePromise
    },

    reset() {
      buffer = []
      hydrating = false
      reconcilePromise = null
      set({
        agents: {},
        lastSeq: 0,
        hydrated: false,
        degraded: null,
      })
    },
  }))

  return store
}

export const cliAgentsStore = createCliAgentsStore({
  snapshot: () => api.cliAgents.snapshot(),
  eventsAfter: (seq, options) => api.events.eventsAfter(seq, options),
})

/** Hook wrapper around `cliAgentsStore`. Also exposes `.getState()` / `.setState()` / `.subscribe()`. */
export function useCliAgents<T>(selector: (state: CliAgentsState) => T): T {
  return useStore(cliAgentsStore, selector)
}
useCliAgents.getState = cliAgentsStore.getState
useCliAgents.setState = cliAgentsStore.setState
useCliAgents.subscribe = cliAgentsStore.subscribe
