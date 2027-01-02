/**
 * What the graph shows of the repository's linked worktrees: each one with
 * uncommitted changes gets a WIP row of its own (along with any active agent
 * status). Checkout summaries are sourced from the shared `checkoutCoordinator`
 * so the graph, left panel, Agents panel, and global agents indicator all share
 * a single refresh path per canonical repository.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { StoreApi } from 'zustand'
import type { CheckoutSummary } from '@shared/types'
import { agentStatusText } from '@shared/agentStatus'
import { selectWorktreeWip } from '@shared/worktreeStatus'
import { useApp } from '@renderer/state/appStore'
import {
  refreshCheckoutsForRepo,
  resolveCheckoutRepoKey,
  useRepoCheckouts,
} from '@renderer/state/checkoutStore'
import type { RepoState } from '@renderer/state/repoStore'
import { pathKey } from '@renderer/util/paths'

const EMPTY_CHECKOUTS: CheckoutSummary[] = []

/** Trigger an immediate checkout summary refresh for `repoPath` if any view is subscribed. */
export function refreshCheckouts(repoPath: string): void {
  void refreshCheckoutsForRepo(repoPath)
}

/**
 * Every checkout of the repository with its dirty counts and ahead/behind status.
 * Shares the unified per-repository checkout coordinator with all other views.
 */
export function useCheckouts(repoPath: string, enabled: boolean, changeKey?: unknown): CheckoutSummary[] {
  const info = useApp((state) => state.repoStores[repoPath]?.getState().info ?? null)
  const repoKey = resolveCheckoutRepoKey(repoPath, info)
  const fetchPath = info?.mainWorktreePath ?? repoPath
  const { checkouts, schedule } = useRepoCheckouts({
    repoKey,
    fetchPath,
    enabled,
  })
  const changeBaselineRef = useRef<{ repoKey: string; changeKey: unknown } | null>(null)

  useEffect(() => {
    if (!enabled) {
      changeBaselineRef.current = null
      return
    }
    const previous = changeBaselineRef.current
    changeBaselineRef.current = { repoKey, changeKey }
    if (previous && previous.repoKey === repoKey && previous.changeKey !== changeKey) {
      schedule()
    }
  }, [repoKey, enabled, changeKey, schedule])

  return enabled ? (checkouts ?? EMPTY_CHECKOUTS) : EMPTY_CHECKOUTS
}

/** An agent at work in a checkout, and where its terminal is. */
export interface WorktreeSession {
  /** The repository view whose terminal panel holds the agent's shell. */
  store: StoreApi<RepoState>
  terminalId: string
  /** What it last told of what it is doing; empty while it has told nothing. */
  status: string
  waiting: boolean
}

export interface WorktreeWip {
  checkout: CheckoutSummary
  session?: WorktreeSession
}

/**
 * The running agents of every open repository view, by the folder each works in:
 * its terminal's own folder, or else the folder of the view that holds it.
 */
function agentSessions(stores: Record<string, StoreApi<RepoState>>): Map<string, WorktreeSession> {
  const sessions = new Map<string, WorktreeSession>()
  for (const [storePath, store] of Object.entries(stores)) {
    for (const tab of store.getState().terminals) {
      if (!tab.agent || tab.exitCode !== null) continue
      const folder = pathKey(tab.cwd ?? storePath)
      // The first one found stands for the checkout; one waiting for the user wins over one at work.
      const startupState = tab.agent.startupState
      const waiting = tab.agent.status?.activity === 'waiting'
      if (sessions.has(folder) && !waiting) continue
      const status = waiting
        ? agentStatusText(tab.agent.status!) || 'Waiting for input'
        : tab.agent.pendingTurn
          ? tab.agent.status?.activity === 'working'
            ? agentStatusText(tab.agent.status) || 'Task in progress'
            : 'Task in progress'
          : startupState === 'unverified'
            ? 'Startup unverified — readiness not confirmed'
            : startupState === 'starting' || startupState === 'booting'
              ? 'Starting agent…'
              : tab.agent.status
                ? agentStatusText(tab.agent.status)
                : 'Agent running'
      sessions.set(folder, { store, terminalId: tab.id, status, waiting })
    }
  }
  return sessions
}

/** What the sessions say, as one string: the rows are worked out again only when it changes. */
const signature = (sessions: Map<string, WorktreeSession>) =>
  [...sessions].map(([folder, session]) => `${folder}\u0000${session.terminalId}\u0000${session.status}\u0000${session.waiting}`).join('\n')

/** The other checkouts to show WIP rows for, in the order git lists them; none while the setting is off. */
export function useWorktreeWip(repoPath: string, enabled: boolean, changeKey: unknown): WorktreeWip[] {
  const repoStores = useApp((state) => state.repoStores)
  const checkouts = useCheckouts(repoPath, enabled, changeKey)
  const [sessions, setSessions] = useState<Map<string, WorktreeSession>>(() => new Map())

  useEffect(() => {
    if (!enabled) return
    let last = ''
    const update = () => {
      const next = agentSessions(repoStores)
      const key = signature(next)
      if (key === last) return
      last = key
      setSessions(next)
    }
    update()
    const stop = Object.values(repoStores).map((store) => store.subscribe(update))
    return () => stop.forEach((off) => off())
  }, [repoStores, enabled])

  return useMemo(
    () => (enabled ? selectWorktreeWip(checkouts, repoPath, sessions, pathKey) : []),
    [enabled, checkouts, repoPath, sessions],
  )
}
