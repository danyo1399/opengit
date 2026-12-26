/**
 * Renderer subscription store for the `opengit.sqlite` event stream and
 * `cli_agents` projection, plus lazy detail transcript state for the
 * global CLI Sessions view.
 *
 * Tracks the global high watermark (`lastSeq`) last applied in the renderer.
 * Contiguous `events:batch` broadcasts apply incrementally to both the list
 * projection and the currently selected session's live transcript; gaps
 * detected via `batch.fromSeq > lastSeq` trigger watermark reconciliation
 * through `eventsAfter(lastSeq)`. No polling timers are used.
 */
import { createStore, useStore, type StoreApi } from 'zustand'
import {
  applyCliAgentEvent,
  normalizeCliAgentRecord,
  storedEventToCliAgentMessage,
  storedEventToTurnCompletion,
  type CliAgentListFilter,
  type CliAgentMessageRecord,
  type CliAgentMessagesOptions,
  type CliAgentMessagesPage,
  type CliAgentRecord,
  type CliAgentsSnapshot,
  type CliAgentTurnCompletionRecord,
  type EventBatch,
  type OpengitDatabaseDegradedInfo,
  type StoredEvent,
} from '@shared/cliAgents'
import { filterCliAgents } from '@shared/cliSessions'
import { api } from '@renderer/api/client'

const RECONCILE_PAGE_SIZE = 500
export const DEFAULT_TRANSCRIPT_PAGE_SIZE = 100

export interface CliAgentsStoreDeps {
  snapshot: (filter?: CliAgentListFilter) => Promise<CliAgentsSnapshot>
  eventsAfter: (seq: number, options?: { kind?: string; streamId?: string; limit?: number }) => Promise<StoredEvent[]>
  get?: (id: string) => Promise<CliAgentRecord | null>
  messages?: (agentId: string, options?: CliAgentMessagesOptions) => Promise<CliAgentMessagesPage>
}

export interface CliAgentDetailState {
  agentId: string | null
  agent: CliAgentRecord | null
  loading: boolean
  loadingOlder: boolean
  error: string | null
  messages: CliAgentMessageRecord[]
  turnCompletions: CliAgentTurnCompletionRecord[]
  hasOlder: boolean
  oldestMessageId: number | null
}

const EMPTY_DETAIL: CliAgentDetailState = {
  agentId: null,
  agent: null,
  loading: false,
  loadingOlder: false,
  error: null,
  messages: [],
  turnCompletions: [],
  hasOlder: false,
  oldestMessageId: null,
}

export interface CliAgentsState {
  agents: Record<string, CliAgentRecord>
  /** Global high watermark (`events.seq`) last folded into `agents`. */
  lastSeq: number
  hydrated: boolean
  degraded: OpengitDatabaseDegradedInfo | null
  /** Lazy-loaded detail & live-appending transcript for the selected CLI session. */
  detail: CliAgentDetailState
  hydrate: () => Promise<void>
  refresh: () => Promise<void>
  selectAgent: (agentId: string | null, options?: { pageSize?: number }) => Promise<void>
  loadOlderMessages: (options?: { pageSize?: number }) => Promise<void>
  receiveBatch: (batch: EventBatch) => void
  reconcile: () => Promise<void>
  reset: () => void
}

function mergeMessages(
  existing: readonly CliAgentMessageRecord[],
  incoming: readonly CliAgentMessageRecord[],
): CliAgentMessageRecord[] {
  if (incoming.length === 0) return existing as CliAgentMessageRecord[]
  const seenSeqs = new Set<number>()
  const seenSourceKeys = new Set<string>()
  const combined: CliAgentMessageRecord[] = []

  const add = (msg: CliAgentMessageRecord) => {
    if (seenSeqs.has(msg.eventSeq)) return
    if (msg.sourceKey && seenSourceKeys.has(msg.sourceKey)) return
    seenSeqs.add(msg.eventSeq)
    if (msg.sourceKey) seenSourceKeys.add(msg.sourceKey)
    combined.push(msg)
  }

  for (const msg of existing) add(msg)
  for (const msg of incoming) add(msg)
  if (combined.length === existing.length) return existing as CliAgentMessageRecord[]
  combined.sort((a, b) => a.eventSeq - b.eventSeq || a.id - b.id)
  return combined
}

function mergeTurnCompletions(
  existing: readonly CliAgentTurnCompletionRecord[],
  incoming: readonly CliAgentTurnCompletionRecord[],
): CliAgentTurnCompletionRecord[] {
  if (incoming.length === 0) return existing as CliAgentTurnCompletionRecord[]
  const seen = new Set<number>()
  const combined: CliAgentTurnCompletionRecord[] = []
  for (const item of existing) {
    if (seen.has(item.eventSeq)) continue
    seen.add(item.eventSeq)
    combined.push(item)
  }
  for (const item of incoming) {
    if (seen.has(item.eventSeq)) continue
    seen.add(item.eventSeq)
    combined.push(item)
  }
  if (combined.length === existing.length) return existing as CliAgentTurnCompletionRecord[]
  combined.sort((a, b) => a.eventSeq - b.eventSeq)
  return combined
}

function foldEventsIntoState(
  currentAgents: Record<string, CliAgentRecord>,
  currentDetail: CliAgentDetailState,
  events: readonly StoredEvent[],
  lastSeq: number,
): {
  agents: Record<string, CliAgentRecord>
  detail: CliAgentDetailState
  lastSeq: number
  changed: boolean
} {
  let nextAgents = currentAgents
  let nextSeq = lastSeq
  let agentsChanged = false
  const appendedMessages: CliAgentMessageRecord[] = []
  const appendedCompletions: CliAgentTurnCompletionRecord[] = []

  let maxMsgId = currentDetail.messages.reduce((max, msg) => (msg.id > max ? msg.id : max), 0)

  for (const event of events) {
    if (event.seq <= nextSeq) continue
    const before = nextAgents[event.streamId]
    const after = applyCliAgentEvent(before, event)
    if (after !== undefined && after !== before) {
      if (!agentsChanged) nextAgents = { ...nextAgents }
      nextAgents[event.streamId] = after
      agentsChanged = true
    }

    if (currentDetail.agentId && event.streamId === currentDetail.agentId) {
      const msg = storedEventToCliAgentMessage(event, maxMsgId + 1)
      if (msg) {
        maxMsgId = msg.id
        appendedMessages.push(msg)
      } else {
        const completion = storedEventToTurnCompletion(event)
        if (completion) appendedCompletions.push(completion)
      }
    }

    nextSeq = event.seq
  }

  let nextDetail = currentDetail
  let detailChanged = false
  if (currentDetail.agentId) {
    const updatedAgent = nextAgents[currentDetail.agentId] ?? currentDetail.agent
    const nextMessages = mergeMessages(currentDetail.messages, appendedMessages)
    const nextCompletions = mergeTurnCompletions(currentDetail.turnCompletions, appendedCompletions)
    if (
      updatedAgent !== currentDetail.agent ||
      nextMessages !== currentDetail.messages ||
      nextCompletions !== currentDetail.turnCompletions
    ) {
      nextDetail = {
        ...currentDetail,
        agent: updatedAgent,
        messages: nextMessages,
        turnCompletions: nextCompletions,
      }
      detailChanged = true
    }
  }

  return {
    agents: nextAgents,
    detail: nextDetail,
    lastSeq: nextSeq,
    changed: agentsChanged || detailChanged,
  }
}

function indexAgents(records: readonly CliAgentRecord[]): Record<string, CliAgentRecord> {
  const indexed: Record<string, CliAgentRecord> = {}
  for (const record of records) indexed[record.id] = normalizeCliAgentRecord(record)
  return indexed
}

/** Pure selector returning filtered CLI sessions sorted by most recent activity descending. */
export function selectCliAgentsList(
  state: Pick<CliAgentsState, 'agents'>,
  filter?: CliAgentListFilter,
): CliAgentRecord[] {
  return filterCliAgents(Object.values(state.agents), filter)
}

/** Pure selector returning the currently selected CLI agent record (preferring live store snapshot). */
export function selectSelectedCliAgent(
  state: Pick<CliAgentsState, 'agents' | 'detail'>,
): CliAgentRecord | null {
  if (!state.detail.agentId) return null
  return state.agents[state.detail.agentId] ?? state.detail.agent
}

/**
 * Build a standalone watermark-reconciling `cli_agents` store.
 * Exported separately so unit tests can exercise buffering, gap detection,
 * disconnect recovery, reload semantics, and live transcript appends without Electron globals.
 */
export function createCliAgentsStore(deps: CliAgentsStoreDeps): StoreApi<CliAgentsState> {
  let buffer: EventBatch[] = []
  let hydrating = false
  let reconcilePromise: Promise<void> | null = null
  let detailRequestSeq = 0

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
    const folded = foldEventsIntoState(state.agents, state.detail, batch.events, state.lastSeq)
    if (folded.lastSeq !== state.lastSeq || folded.changed) {
      store.setState({
        agents: folded.agents,
        detail: folded.detail,
        lastSeq: folded.lastSeq,
      })
    }
  }

  async function runHydrate(store: StoreApi<CliAgentsState>): Promise<void> {
    if (hydrating) return
    hydrating = true
    try {
      const snapshot = await deps.snapshot()
      const indexed = indexAgents(snapshot.agents)
      store.setState((state) => {
        const selectedId = state.detail.agentId
        const nextDetail =
          selectedId && indexed[selectedId]
            ? { ...state.detail, agent: indexed[selectedId] }
            : state.detail
        return {
          agents: indexed,
          lastSeq: snapshot.watermark,
          hydrated: true,
          degraded: snapshot.degraded ?? null,
          detail: nextDetail,
        }
      })
    } catch {
      store.setState((state) => ({ hydrated: state.hydrated || true }))
    } finally {
      hydrating = false
    }
    drainBuffer(store)
  }

  const store: StoreApi<CliAgentsState> = createStore<CliAgentsState>()((set, get) => ({
    agents: {},
    lastSeq: 0,
    hydrated: false,
    degraded: null,
    detail: EMPTY_DETAIL,

    async hydrate() {
      await runHydrate(store)
    },

    async refresh() {
      await runHydrate(store)
    },

    async selectAgent(agentId, options = {}) {
      const reqId = ++detailRequestSeq
      if (!agentId) {
        set({ detail: EMPTY_DETAIL })
        return
      }
      const pageSize = options.pageSize ?? DEFAULT_TRANSCRIPT_PAGE_SIZE
      const existingAgent = get().agents[agentId] ?? null
      set({
        detail: {
          agentId,
          agent: existingAgent,
          loading: true,
          loadingOlder: false,
          error: null,
          messages: [],
          turnCompletions: [],
          hasOlder: false,
          oldestMessageId: null,
        },
      })

      try {
        const [fetchedAgent, page] = await Promise.all([
          deps.get ? deps.get(agentId) : Promise.resolve(existingAgent),
          deps.messages
            ? deps.messages(agentId, { order: 'desc', limit: pageSize })
            : Promise.resolve<CliAgentMessagesPage>({
                messages: [],
                hasMore: false,
                nextAfterId: null,
                nextBeforeId: null,
                turnCompletions: [],
              }),
        ])
        if (detailRequestSeq !== reqId) return

        const chronological = [...page.messages].reverse()
        const oldestMessageId = page.nextBeforeId ?? chronological[0]?.id ?? null

        set((state) => {
          if (state.detail.agentId !== agentId) return state
          const mergedMessages = mergeMessages(chronological, state.detail.messages)
          const mergedCompletions = mergeTurnCompletions(
            page.turnCompletions ?? [],
            state.detail.turnCompletions,
          )
          const storeAgent = state.agents[agentId] ?? null
          const normalizedFetched = fetchedAgent ? normalizeCliAgentRecord(fetchedAgent) : null
          const resolvedAgent =
            storeAgent && normalizedFetched
              ? storeAgent.lastSeq >= normalizedFetched.lastSeq
                ? storeAgent
                : normalizedFetched
              : normalizedFetched ?? storeAgent
          const nextAgents =
            resolvedAgent && (!storeAgent || resolvedAgent.lastSeq > storeAgent.lastSeq)
              ? { ...state.agents, [agentId]: resolvedAgent }
              : state.agents
          return {
            agents: nextAgents,
            detail: {
              ...state.detail,
              agent: resolvedAgent,
              loading: false,
              error: null,
              messages: mergedMessages,
              turnCompletions: mergedCompletions,
              hasOlder: page.hasMore,
              oldestMessageId,
            },
          }
        })
      } catch (error) {
        if (detailRequestSeq !== reqId) return
        set((state) =>
          state.detail.agentId === agentId
            ? {
                detail: {
                  ...state.detail,
                  loading: false,
                  error: error instanceof Error ? error.message : String(error),
                },
              }
            : state,
        )
      }
    },

    async loadOlderMessages(options = {}) {
      const current = get().detail
      if (
        !current.agentId ||
        !current.hasOlder ||
        current.oldestMessageId === null ||
        current.loading ||
        current.loadingOlder ||
        !deps.messages
      ) {
        return
      }
      const agentId = current.agentId
      const beforeId = current.oldestMessageId
      const reqId = detailRequestSeq
      const pageSize = options.pageSize ?? DEFAULT_TRANSCRIPT_PAGE_SIZE

      set((state) =>
        state.detail.agentId === agentId
          ? { detail: { ...state.detail, loadingOlder: true, error: null } }
          : state,
      )

      try {
        const page = await deps.messages(agentId, { beforeId, order: 'desc', limit: pageSize })
        if (detailRequestSeq !== reqId) return
        const chronological = [...page.messages].reverse()
        const nextOldestId =
          page.nextBeforeId ?? chronological[0]?.id ?? beforeId

        set((state) => {
          if (state.detail.agentId !== agentId) return state
          return {
            detail: {
              ...state.detail,
              loadingOlder: false,
              messages: mergeMessages(chronological, state.detail.messages),
              turnCompletions: mergeTurnCompletions(
                page.turnCompletions ?? [],
                state.detail.turnCompletions,
              ),
              hasOlder: page.hasMore,
              oldestMessageId: nextOldestId,
            },
          }
        })
      } catch (error) {
        if (detailRequestSeq !== reqId) return
        set((state) =>
          state.detail.agentId === agentId
            ? {
                detail: {
                  ...state.detail,
                  loadingOlder: false,
                  error: error instanceof Error ? error.message : String(error),
                },
              }
            : state,
        )
      }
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
            const folded = foldEventsIntoState(state.agents, state.detail, missed, state.lastSeq)
            if (folded.lastSeq === state.lastSeq) break
            set({
              agents: folded.agents,
              detail: folded.detail,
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
      detailRequestSeq++
      set({
        agents: {},
        lastSeq: 0,
        hydrated: false,
        degraded: null,
        detail: EMPTY_DETAIL,
      })
    },
  }))

  return store
}

export const cliAgentsStore = createCliAgentsStore({
  snapshot: (filter) => api.cliAgents.snapshot(filter),
  eventsAfter: (seq, options) => api.events.eventsAfter(seq, options),
  get: (id) => api.cliAgents.get(id),
  messages: (agentId, options) => api.cliAgents.messages(agentId, options),
})

/** Hook wrapper around `cliAgentsStore`. Also exposes `.getState()` / `.setState()` / `.subscribe()`. */
export function useCliAgents<T>(selector: (state: CliAgentsState) => T): T {
  return useStore(cliAgentsStore, selector)
}
useCliAgents.getState = cliAgentsStore.getState
useCliAgents.setState = cliAgentsStore.setState
useCliAgents.subscribe = cliAgentsStore.subscribe
