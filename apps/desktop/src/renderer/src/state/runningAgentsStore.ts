/**
 * Global tracking of actively running and attention-needing coding agents
 * (terminal sessions and built-in Agent Chat runs) across all repositories,
 * worktrees, and workspaces.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import type { AgentChatEvent, AgentSessionSummary } from '@shared/agentChat'
import {
  chatRunningDetailFromEvent,
  isTerminalAgentInspectable,
  isTerminalAgentRunning,
  sortRunningAgents,
  terminalAgentAttentionReason,
  terminalAgentRunningDetail,
  terminalAgentRunningState,
  terminalAgentRunningTitle,
  type RunningAgentItem,
} from '@shared/runningAgents'
import type { CheckoutSummary, RepoInfo, Workspace } from '@shared/types'
import { isRunningAgentSession } from '@shared/worktreeStatus'
import { api } from '@renderer/api/client'
import { focusAgentTerminal } from '@renderer/state/actions/terminal'
import { useApp } from '@renderer/state/appStore'
import { repoContextLabel } from '@renderer/state/notificationsStore'
import type { RepoState, TerminalTab } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { isSameOrSubpath, pathKey, samePath } from '@renderer/util/paths'

export interface RunningChatEntry {
  id: string
  cwd: string
  title: string
  modelName?: string
  waitingApproval: boolean
  detail: string
  updatedAt: number
}

export interface RunningChatsState {
  sessions: Record<string, RunningChatEntry>
  hydrate: (summaries: readonly AgentSessionSummary[]) => void
  observeEvent: (cwd: string, sessionId: string, event: AgentChatEvent) => void
  syncSessions: (cwd: string, summaries: readonly AgentSessionSummary[]) => void
  clearForCwd: (cwd: string) => void
  clear: () => void
}

function sameChatEntry(a: RunningChatEntry | undefined, b: RunningChatEntry): boolean {
  if (!a) return false
  return (
    a.id === b.id &&
    a.cwd === b.cwd &&
    a.title === b.title &&
    a.modelName === b.modelName &&
    a.waitingApproval === b.waitingApproval &&
    a.detail === b.detail &&
    a.updatedAt === b.updatedAt
  )
}

export const useRunningChats = create<RunningChatsState>()((set, get) => ({
  sessions: {},

  hydrate: (summaries) => {
    const busy = summaries.filter((item) => item.busy)
    if (busy.length === 0) return
    set((state) => {
      const next = { ...state.sessions }
      let changed = false
      for (const summary of busy) {
        const existing = next[summary.id]
        const entry: RunningChatEntry = {
          id: summary.id,
          cwd: summary.cwd,
          title: summary.title || existing?.title || 'Agent chat',
          ...(summary.model?.name ? { modelName: summary.model.name } : existing?.modelName ? { modelName: existing.modelName } : {}),
          waitingApproval: summary.waitingApproval,
          detail: existing?.detail || (summary.waitingApproval ? 'Waiting for approval' : 'Working…'),
          updatedAt: summary.updatedAt,
        }
        if (!sameChatEntry(existing, entry)) {
          next[summary.id] = entry
          changed = true
        }
      }
      return changed ? { sessions: next } : state
    })
  },

  observeEvent: (cwd, sessionId, event) => {
    const sessions = get().sessions
    if (event.type === 'settled') {
      if (!(sessionId in sessions)) return
      const next = { ...sessions }
      delete next[sessionId]
      set({ sessions: next })
      return
    }

    const parsed = chatRunningDetailFromEvent(event)
    if (!parsed) return

    const existing = sessions[sessionId]
    if (event.type === 'user') {
      const nextEntry: RunningChatEntry = {
        id: sessionId,
        cwd,
        title: existing?.title || 'Agent chat',
        ...(existing?.modelName ? { modelName: existing.modelName } : {}),
        waitingApproval: false,
        detail: parsed.detail ?? 'Starting…',
        updatedAt: event.at ?? Date.now(),
      }
      if (sameChatEntry(existing, nextEntry)) return
      set({ sessions: { ...sessions, [sessionId]: nextEntry } })
      return
    }

    if (!existing) return
    const nextDetail = parsed.detail ?? existing.detail
    const nextWaiting = parsed.waitingApproval ?? existing.waitingApproval
    // Token deltas keep detail as "Responding…" / "Thinking…": skip store writes when nothing visible changed.
    if (nextDetail === existing.detail && nextWaiting === existing.waitingApproval) return
    set({
      sessions: {
        ...sessions,
        [sessionId]: {
          ...existing,
          detail: nextDetail,
          waitingApproval: nextWaiting,
          updatedAt: event.at ?? (nextWaiting !== existing.waitingApproval ? Date.now() : existing.updatedAt),
        },
      },
    })
  },

  syncSessions: (cwd, summaries) => {
    const current = get().sessions
    const next: Record<string, RunningChatEntry> = { ...current }
    const busyIds = new Set<string>()
    let changed = false

    for (const summary of summaries) {
      if (!summary.busy) continue
      busyIds.add(summary.id)
      const existing = next[summary.id]
      const entry: RunningChatEntry = {
        id: summary.id,
        cwd: summary.cwd,
        title: summary.title || existing?.title || 'Agent chat',
        ...(summary.model?.name ? { modelName: summary.model.name } : {}),
        waitingApproval: summary.waitingApproval,
        detail: existing?.detail || (summary.waitingApproval ? 'Waiting for approval' : 'Working…'),
        updatedAt: summary.updatedAt,
      }
      if (!sameChatEntry(existing, entry)) {
        next[summary.id] = entry
        changed = true
      }
    }

    for (const [id, entry] of Object.entries(next)) {
      if (samePath(entry.cwd, cwd) && !busyIds.has(id)) {
        delete next[id]
        changed = true
      }
    }

    if (changed) set({ sessions: next })
  },

  clearForCwd: (cwd) => {
    const current = get().sessions
    let changed = false
    const next: Record<string, RunningChatEntry> = {}
    for (const [id, entry] of Object.entries(current)) {
      if (isSameOrSubpath(entry.cwd, cwd)) {
        changed = true
        continue
      }
      next[id] = entry
    }
    if (changed) set({ sessions: next })
  },

  clear: () => set({ sessions: {} }),
}))

interface TerminalSnapshotEntry {
  tab: TerminalTab
  repoPath: string
  info: RepoInfo | null
}

interface InspectableRepoTarget {
  repoKey: string
  fetchPath: string
  seq: number
}

interface TerminalSnapshot {
  entries: TerminalSnapshotEntry[]
  inspectTargets: InspectableRepoTarget[]
  inspectSignature: string
}

const EMPTY_SNAPSHOT: TerminalSnapshot = { entries: [], inspectTargets: [], inspectSignature: '' }
const CHECKOUT_POLL_MS = 5_000

function canonicalRepoKey(repoPath: string, info: RepoInfo | null): string {
  return pathKey(info?.commonDir ?? info?.mainWorktreePath ?? repoPath)
}

function findCheckoutForCwd(checkouts: readonly CheckoutSummary[], cwd: string): CheckoutSummary | undefined {
  let best: CheckoutSummary | undefined
  for (const checkout of checkouts) {
    if (checkout.missing) continue
    if (samePath(checkout.path, cwd)) return checkout
    if (isSameOrSubpath(cwd, checkout.path) && (!best || checkout.path.length > best.path.length)) {
      best = checkout
    }
  }
  return best
}

function findWorkspaceName(workspaces: readonly Workspace[], candidates: readonly (string | undefined)[]): string | undefined {
  const paths = candidates.filter((value): value is string => Boolean(value))
  if (paths.length === 0) return undefined
  return workspaces.find((ws) => ws.repoPaths.some((repoPath) => paths.some((candidate) => samePath(repoPath, candidate))))?.name
}

function findStoreForPath(
  repoStores: Record<string, StoreApi<RepoState>>,
  targetPath: string,
): { repoPath: string; info: RepoInfo | null } | undefined {
  for (const [storePath, store] of Object.entries(repoStores)) {
    const state = store.getState()
    if (samePath(storePath, targetPath) || state.worktrees.some((wt) => samePath(wt.path, targetPath))) {
      return { repoPath: storePath, info: state.info }
    }
  }
  return undefined
}

/**
 * All currently running and attention-needing coding agents across every open
 * repository tab and every active built-in Agent Chat session.
 */
export function useRunningAgents(options: { refreshKey?: number } = {}): RunningAgentItem[] {
  const refreshKey = options.refreshKey ?? 0
  const repoStores = useApp((state) => state.repoStores)
  const workspaces = useApp((state) => state.workspaces)
  const chatSessions = useRunningChats((state) => state.sessions)

  const last = useRef<TerminalSnapshot>(EMPTY_SNAPSHOT)
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stop = Object.values(repoStores).map((store) => store.subscribe(onChange))
      return () => stop.forEach((off) => off())
    },
    [repoStores],
  )
  const snapshot = useCallback((): TerminalSnapshot => {
    const entries: TerminalSnapshotEntry[] = []
    const inspectRepoPaths = new Map<string, string>()
    const seqByRepo = new Map<string, number>()

    for (const [repoPath, store] of Object.entries(repoStores)) {
      const state = store.getState()
      const repoKey = canonicalRepoKey(repoPath, state.info)
      seqByRepo.set(repoKey, (seqByRepo.get(repoKey) ?? 0) + state.worktreeChangeSeq)

      for (const tab of state.terminals) {
        if (!isTerminalAgentRunning(tab) && !isTerminalAgentInspectable(tab)) continue
        entries.push({ tab, repoPath, info: state.info })
        if (isTerminalAgentInspectable(tab) && !inspectRepoPaths.has(repoKey)) {
          inspectRepoPaths.set(repoKey, state.info?.mainWorktreePath ?? repoPath)
        }
      }
    }

    const inspectTargets: InspectableRepoTarget[] = [...inspectRepoPaths.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([repoKey, fetchPath]) => ({
        repoKey,
        fetchPath,
        seq: seqByRepo.get(repoKey) ?? 0,
      }))
    const inspectSignature = inspectTargets.map((target) => `${target.repoKey}\0${target.seq}`).join('\n')

    const previous = last.current
    if (
      previous.inspectSignature === inspectSignature &&
      previous.entries.length === entries.length &&
      entries.every((entry, index) => {
        const prev = previous.entries[index]
        return prev.tab === entry.tab && prev.repoPath === entry.repoPath && prev.info === entry.info
      })
    ) {
      return previous
    }
    const next: TerminalSnapshot = { entries, inspectTargets, inspectSignature }
    last.current = next
    return next
  }, [repoStores])

  const { entries: agentTerminals, inspectTargets, inspectSignature } = useSyncExternalStore(subscribe, snapshot, snapshot)
  const targetsRef = useRef<InspectableRepoTarget[]>(inspectTargets)
  targetsRef.current = inspectTargets

  const [checkoutsByRepo, setCheckoutsByRepo] = useState<Readonly<Record<string, readonly CheckoutSummary[]>>>({})
  const hasInspectTargets = inspectTargets.length > 0

  useEffect(() => {
    const targets = targetsRef.current
    if (targets.length === 0) {
      setCheckoutsByRepo((prev) => (Object.keys(prev).length === 0 ? prev : {}))
      return
    }
    if (!api.git?.checkouts) return

    let cancelled = false
    const activeKeys = new Set(targets.map((target) => target.repoKey))

    const refresh = async () => {
      const results = await Promise.all(
        targets.map(async (target) => {
          try {
            const list = await api.git.checkouts(target.fetchPath)
            return [target.repoKey, list] as const
          } catch {
            return null
          }
        }),
      )
      if (cancelled) return
      setCheckoutsByRepo((prev) => {
        const next: Record<string, readonly CheckoutSummary[]> = {}
        for (const [key, list] of Object.entries(prev)) {
          if (activeKeys.has(key)) next[key] = list
        }
        for (const entry of results) {
          if (entry) next[entry[0]] = entry[1]
        }
        return next
      })
    }

    void refresh()
    const timer = window.setInterval(() => void refresh(), CHECKOUT_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [inspectSignature, hasInspectTargets, refreshKey])

  return useMemo(() => {
    const items: RunningAgentItem[] = []
    const seenTerminalIds = new Set<string>()
    const dedupedTerminals: TerminalSnapshotEntry[] = []

    for (const entry of agentTerminals) {
      if (seenTerminalIds.has(entry.tab.id) || !entry.tab.agent) continue
      seenTerminalIds.add(entry.tab.id)
      dedupedTerminals.push(entry)
    }

    const runningCwds: string[] = []
    for (const { tab, repoPath } of dedupedTerminals) {
      if (isRunningAgentSession(tab)) runningCwds.push(tab.cwd ?? repoPath)
    }
    for (const entry of Object.values(chatSessions)) {
      if (!entry.waitingApproval) runningCwds.push(entry.cwd)
    }

    for (const { tab, repoPath, info } of dedupedTerminals) {
      if (!tab.agent) continue
      const cwd = tab.cwd ?? repoPath
      const canonicalRepoPath = info?.mainWorktreePath ?? repoPath
      const agentName = tab.agent.name || 'Agent'
      const sessionName = tab.agent.sessionName
      const baseItem = {
        id: `terminal:${tab.id}`,
        source: {
          kind: 'agent-terminal' as const,
          repoPath,
          terminalId: tab.id,
          cwd,
          ...(tab.agent.id ? { agentId: tab.agent.id } : {}),
          agentName,
        },
        title: terminalAgentRunningTitle(agentName, sessionName),
        agentName,
        ...(sessionName ? { sessionName } : {}),
        detail: terminalAgentRunningDetail(tab.agent.status, tab.agent.task),
        cwd,
        repoPath: canonicalRepoPath,
        context: repoContextLabel(repoPath, cwd),
        workspaceName: findWorkspaceName(workspaces, [info?.mainWorktreePath, repoPath, cwd]),
        updatedAt: tab.agent.status?.at ?? tab.agent.savedAt ?? 0,
      }

      if (isRunningAgentSession(tab)) {
        items.push({
          ...baseItem,
          state: terminalAgentRunningState(tab.agent.status),
        })
        continue
      }

      const repoKey = canonicalRepoKey(repoPath, info)
      const repoCheckouts = checkoutsByRepo[repoKey]
      const checkout = repoCheckouts ? findCheckoutForCwd(repoCheckouts, cwd) : undefined
      const hasRunningAgent = checkout ? runningCwds.some((runCwd) => isSameOrSubpath(runCwd, checkout.path)) : false
      const reason = terminalAgentAttentionReason(tab, checkout, { hasRunningAgent })
      if (!reason) continue

      const activity = tab.agent.status?.activity
      items.push({
        ...baseItem,
        state: activity === 'waiting' ? 'waiting' : activity === 'ready' ? 'ready' : 'stopped',
        attentionReason: reason,
      })
    }

    for (const entry of Object.values(chatSessions)) {
      const matched = findStoreForPath(repoStores, entry.cwd)
      const canonicalRepoPath = matched?.info?.mainWorktreePath ?? matched?.repoPath ?? entry.cwd
      const title = entry.title && entry.title !== 'New session' ? entry.title : 'Agent chat'
      items.push({
        id: `chat:${entry.id}`,
        source: { kind: 'agent-chat', repoPath: entry.cwd, sessionId: entry.id },
        title,
        agentName: entry.modelName ? `Agent Chat · ${entry.modelName}` : 'Agent Chat',
        state: entry.waitingApproval ? 'waiting' : 'working',
        ...(entry.waitingApproval ? { attentionReason: 'waiting-approval' as const } : {}),
        detail: entry.detail,
        cwd: entry.cwd,
        repoPath: canonicalRepoPath,
        context: repoContextLabel(matched?.repoPath ?? entry.cwd, entry.cwd),
        workspaceName: findWorkspaceName(workspaces, [matched?.info?.mainWorktreePath, matched?.repoPath, entry.cwd]),
        updatedAt: entry.updatedAt,
      })
    }

    return sortRunningAgents(items)
  }, [agentTerminals, chatSessions, checkoutsByRepo, workspaces, repoStores])
}

/** Open the repository tab and terminal/chat panel for a running agent item. */
export async function navigateToRunningAgent(item: RunningAgentItem): Promise<void> {
  const app = useApp.getState()
  if (item.source.kind === 'agent-terminal') {
    const shown = await focusAgentTerminal(item.source.terminalId, { preferredCwd: item.source.cwd })
    if (!shown) {
      const fallbackPath = item.source.cwd ?? item.source.repoPath
      const existing = app.tabs.find((tab) => tab.kind === 'repo' && samePath(tab.repoPath, fallbackPath))
      if (existing && existing.kind === 'repo') app.activateTab(existing.id)
      else await app.openRepo(fallbackPath)
      toast('info', 'Agent terminal was closed')
    }
    return
  }

  let targetRepoPath = item.source.repoPath
  const existing = app.tabs.find((tab) => tab.kind === 'repo' && samePath(tab.repoPath, targetRepoPath))
  if (existing && existing.kind === 'repo') {
    targetRepoPath = existing.repoPath
    app.activateTab(existing.id)
  } else {
    const opened = await app.openRepo(targetRepoPath)
    if (!opened) return
    if (opened.kind === 'repo') targetRepoPath = opened.repoPath
  }

  const store = Object.entries(useApp.getState().repoStores).find(([storePath]) => samePath(storePath, targetRepoPath))?.[1]
  if (!store) return
  store.getState().openChatSession(item.source.sessionId)
}
