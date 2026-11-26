/**
 * What the graph shows of the repository's linked worktrees: each one with
 * uncommitted changes, or with a coding agent at work in it, gets a WIP row of
 * its own. The checkouts are looked at again when this one's
 * changes or HEAD change, and every few seconds, as another checkout reports
 * nothing by itself.
 */
import { useEffect, useMemo, useState } from 'react'
import type { StoreApi } from 'zustand'
import type { CheckoutSummary } from '@shared/types'
import { agentStatusText } from '@shared/agentStatus'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'

const REFRESH_MS = 5000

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

const trimmed = (path: string) => path.replace(/[\\/]+$/, '')

/**
 * The running agents of every open repository view, by the folder each works in:
 * its terminal's own folder, or else the folder of the view that holds it.
 */
function agentSessions(stores: Record<string, StoreApi<RepoState>>): Map<string, WorktreeSession> {
  const sessions = new Map<string, WorktreeSession>()
  for (const [storePath, store] of Object.entries(stores)) {
    for (const tab of store.getState().terminals) {
      if (!tab.agent || tab.exitCode !== null) continue
      const folder = trimmed(tab.cwd ?? storePath)
      // The first one found stands for the checkout; one waiting for the user wins over one at work.
      const waiting = tab.agent.status?.activity === 'waiting'
      if (sessions.has(folder) && !waiting) continue
      sessions.set(folder, { store, terminalId: tab.id, status: tab.agent.status ? agentStatusText(tab.agent.status) : 'Agent running', waiting })
    }
  }
  return sessions
}

/** What the sessions say, as one string: the rows are worked out again only when it changes. */
const signature = (sessions: Map<string, WorktreeSession>) =>
  [...sessions].map(([folder, session]) => `${folder}\u0000${session.terminalId}\u0000${session.status}\u0000${session.waiting}`).join('\n')

/** The linked worktrees to show WIP rows for, in the order git lists them; none while the setting is off. */
export function useWorktreeWip(repoPath: string, enabled: boolean, changeKey: unknown): WorktreeWip[] {
  const repoStores = useApp((state) => state.repoStores)
  const [checkouts, setCheckouts] = useState<CheckoutSummary[]>([])
  const [sessions, setSessions] = useState<Map<string, WorktreeSession>>(() => new Map())

  useEffect(() => {
    if (!enabled) {
      setCheckouts([])
      return
    }
    let current = true
    const load = () =>
      api.git.checkouts(repoPath).then(
        (next) => {
          if (!current) return
          const linked = next.filter((checkout) => !checkout.isMain && !checkout.missing)
          // Unchanged, the same array, so that the graph is not drawn again for nothing.
          setCheckouts((before) => (JSON.stringify(before) === JSON.stringify(linked) ? before : linked))
        },
        () => undefined,
      )
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => {
      current = false
      window.clearInterval(timer)
    }
  }, [repoPath, enabled, changeKey])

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
    () =>
      enabled
        ? checkouts.map((checkout) => ({ checkout, session: sessions.get(trimmed(checkout.path)) })).filter((item) => item.checkout.changed > 0 || item.session)
        : [],
    [enabled, checkouts, sessions],
  )
}
