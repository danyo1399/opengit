/**
 * Global tracking of actively running and attention-needing coding agents
 * (terminal sessions and built-in Agent Chat runs) across all repositories,
 * worktrees, and workspaces.
 */
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import { sessionCheckoutPath, type AgentChatEvent, type AgentSessionSummary } from '@shared/agentChat'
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
import { navigateToAgentTerminal } from '@renderer/state/actions/terminal'
import { useApp } from '@renderer/state/appStore'
import {
  canonicalCheckoutRepoKey,
  useMultiRepoCheckouts,
  type MultiRepoCheckoutTarget,
} from '@renderer/state/checkoutStore'
import { repoContextLabel } from '@renderer/state/notificationsStore'
import type { RepoState, TerminalTab } from '@renderer/state/repoStore'
import { isSameOrSubpath, pathKey, samePath } from '@renderer/util/paths'

export interface RunningChatEntry {
  id: string
  cwd: string
  /** Owning repository/worktree checkout root (equals `cwd` for repo-root sessions). */
  checkoutPath: string
  title: string
  modelName?: string
  waitingApproval: boolean
  detail: string
  updatedAt: number
}

export interface RunningChatsState {
  sessions: Record<string, RunningChatEntry>
  hydrate: (summaries: readonly AgentSessionSummary[]) => void
  observeEvent: (checkoutPath: string, sessionId: string, event: AgentChatEvent, executionCwd?: string) => void
  syncSessions: (checkoutPath: string, summaries: readonly AgentSessionSummary[]) => void
  clearForCwd: (cwd: string) => void
  clear: () => void
}

function sameChatEntry(a: RunningChatEntry | undefined, b: RunningChatEntry): boolean {
  if (!a) return false
  return (
    a.id === b.id &&
    a.cwd === b.cwd &&
    a.checkoutPath === b.checkoutPath &&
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
          checkoutPath: sessionCheckoutPath(summary),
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

  observeEvent: (checkoutPath, sessionId, event, executionCwd) => {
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
        cwd: executionCwd ?? checkoutPath,
        checkoutPath,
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

  syncSessions: (checkoutPath, summaries) => {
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
        checkoutPath: sessionCheckoutPath(summary),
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
      if (samePath(entry.checkoutPath, checkoutPath) && !busyIds.has(id)) {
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
      if (isSameOrSubpath(entry.checkoutPath, cwd) || isSameOrSubpath(entry.cwd, cwd)) {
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
  hasWorkingTerminal: boolean
  checkoutPaths: string[]
}

interface TerminalSnapshot {
  entries: TerminalSnapshotEntry[]
  inspectTargets: InspectableRepoTarget[]
  inspectSignature: string
}

const EMPTY_SNAPSHOT: TerminalSnapshot = { entries: [], inspectTargets: [], inspectSignature: '' }

function canonicalRepoKey(repoPath: string, info: RepoInfo | null): string {
  return canonicalCheckoutRepoKey(repoPath, info)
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
  const adoptedTerminals = useApp((state) => state.adoptedTerminals ?? [])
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
    const workingByRepo = new Map<string, boolean>()
    const pathsByRepo = new Map<string, Set<string>>()

    const addRepoPath = (repoKey: string, candidate: string | undefined) => {
      if (!candidate) return
      let set = pathsByRepo.get(repoKey)
      if (!set) {
        set = new Set()
        pathsByRepo.set(repoKey, set)
      }
      set.add(pathKey(candidate))
    }

    for (const [repoPath, store] of Object.entries(repoStores)) {
      const state = store.getState()
      const repoKey = canonicalRepoKey(repoPath, state.info)
      seqByRepo.set(repoKey, (seqByRepo.get(repoKey) ?? 0) + state.worktreeChangeSeq)
      addRepoPath(repoKey, repoPath)
      addRepoPath(repoKey, state.info?.mainWorktreePath)
      for (const wt of state.worktrees) addRepoPath(repoKey, wt.path)

      for (const tab of state.terminals) {
        if (!isTerminalAgentRunning(tab) && !isTerminalAgentInspectable(tab)) continue
        entries.push({ tab, repoPath, info: state.info })
        if (isTerminalAgentRunning(tab)) {
          workingByRepo.set(repoKey, true)
        }
        if (isTerminalAgentInspectable(tab) && !inspectRepoPaths.has(repoKey)) {
          inspectRepoPaths.set(repoKey, state.info?.mainWorktreePath ?? repoPath)
        }
      }
    }

    for (const entry of adoptedTerminals) {
      const { tab, repoPath } = entry
      if (!isTerminalAgentRunning(tab) && !isTerminalAgentInspectable(tab)) continue
      const repoKey = canonicalRepoKey(repoPath, null)
      addRepoPath(repoKey, repoPath)
      addRepoPath(repoKey, tab.cwd)
      entries.push({ tab, repoPath, info: null })
      if (isTerminalAgentRunning(tab)) {
        workingByRepo.set(repoKey, true)
      }
      if (isTerminalAgentInspectable(tab) && !inspectRepoPaths.has(repoKey)) {
        inspectRepoPaths.set(repoKey, repoPath)
      }
    }

    const inspectTargets: InspectableRepoTarget[] = [...inspectRepoPaths.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([repoKey, fetchPath]) => ({
        repoKey,
        fetchPath,
        seq: seqByRepo.get(repoKey) ?? 0,
        hasWorkingTerminal: workingByRepo.get(repoKey) ?? false,
        checkoutPaths: [...(pathsByRepo.get(repoKey) ?? [])].sort(),
      }))
    const inspectSignature = inspectTargets
      .map((target) => `${target.repoKey}\0${target.seq}\0${target.hasWorkingTerminal ? 1 : 0}\0${target.checkoutPaths.join('\x01')}`)
      .join('\n')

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
  }, [repoStores, adoptedTerminals])

  const { entries: agentTerminals, inspectTargets } = useSyncExternalStore(subscribe, snapshot, snapshot)
  const checkoutTargets = useMemo<MultiRepoCheckoutTarget[]>(() => {
    if (inspectTargets.length === 0) return []
    const activeChats = Object.values(chatSessions).filter((entry) => !entry.waitingApproval)
    return inspectTargets.map((target) => ({
      repoKey: target.repoKey,
      fetchPath: target.fetchPath,
      seq: target.seq,
      working:
        target.hasWorkingTerminal ||
        activeChats.some((chat) =>
          target.checkoutPaths.some(
            (candidate) => isSameOrSubpath(chat.checkoutPath, candidate) || isSameOrSubpath(chat.cwd, candidate),
          ),
        ),
    }))
  }, [inspectTargets, chatSessions])

  const checkoutsByRepo = useMultiRepoCheckouts(checkoutTargets, { refreshKey })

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
      if (!entry.waitingApproval) runningCwds.push(entry.checkoutPath)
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
          ...(tab.agent.cliAgentId ? { cliAgentId: tab.agent.cliAgentId } : {}),
          agentName,
        },
        title: terminalAgentRunningTitle(agentName, sessionName),
        agentName,
        ...(sessionName ? { sessionName } : {}),
        detail: terminalAgentRunningDetail(tab.agent.status, tab.agent.task, tab.agent.startupState, tab.agent.pendingTurn),
        cwd,
        repoPath: canonicalRepoPath,
        context: repoContextLabel(repoPath, cwd),
        workspaceName: findWorkspaceName(workspaces, [info?.mainWorktreePath, repoPath, cwd]),
        updatedAt: tab.agent.status?.at ?? tab.agent.savedAt ?? 0,
      }

      if (isRunningAgentSession(tab)) {
        items.push({
          ...baseItem,
          state: terminalAgentRunningState(tab.agent.status, tab.agent.startupState, tab.agent.pendingTurn),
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
      const matched = findStoreForPath(repoStores, entry.checkoutPath)
      const canonicalRepoPath = matched?.info?.mainWorktreePath ?? matched?.repoPath ?? entry.checkoutPath
      const title = entry.title && entry.title !== 'New session' ? entry.title : 'Agent chat'
      items.push({
        id: `chat:${entry.id}`,
        source: { kind: 'agent-chat', repoPath: entry.checkoutPath, sessionId: entry.id },
        title,
        agentName: entry.modelName ? `Agent Chat · ${entry.modelName}` : 'Agent Chat',
        state: entry.waitingApproval ? 'waiting' : 'working',
        ...(entry.waitingApproval ? { attentionReason: 'waiting-approval' as const } : {}),
        detail: entry.detail,
        cwd: entry.cwd,
        repoPath: canonicalRepoPath,
        context: repoContextLabel(matched?.repoPath ?? entry.checkoutPath, entry.cwd),
        workspaceName: findWorkspaceName(workspaces, [matched?.info?.mainWorktreePath, matched?.repoPath, entry.checkoutPath]),
        updatedAt: entry.updatedAt,
      })
    }

    return sortRunningAgents(items)
  }, [agentTerminals, chatSessions, checkoutsByRepo, workspaces, repoStores])
}

/** Open the repository tab and terminal/chat panel for a running agent item. */
export async function navigateToRunningAgent(item: RunningAgentItem): Promise<void> {
  if (item.source.kind === 'agent-terminal') {
    await navigateToAgentTerminal(item.source)
    return
  }

  const app = useApp.getState()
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
