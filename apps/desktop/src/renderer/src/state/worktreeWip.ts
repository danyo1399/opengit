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
import { pathKey, samePath } from '@renderer/util/paths'

const REFRESH_MS = 5000

/** Shared checkout summaries per repository so the graph and left panel poll once together. */
interface CheckoutChannel {
  checkouts: CheckoutSummary[]
  signature: string
  listeners: Set<(checkouts: CheckoutSummary[]) => void>
  timer: number | null
  inFlight: boolean
}

const channels = new Map<string, CheckoutChannel>()

function refreshChannel(repoPath: string, channel: CheckoutChannel): void {
  if (channel.inFlight) return
  channel.inFlight = true
  void api.git
    .checkouts(repoPath)
    .then(
      (next) => {
        const sig = JSON.stringify(next)
        if (sig === channel.signature) return
        channel.signature = sig
        channel.checkouts = next
        for (const listener of channel.listeners) listener(next)
      },
      () => undefined,
    )
    .finally(() => {
      channel.inFlight = false
    })
}

/** Trigger an immediate checkout summary refresh for `repoPath` if any view is subscribed. */
export function refreshCheckouts(repoPath: string): void {
  const channel = channels.get(repoPath)
  if (channel) refreshChannel(repoPath, channel)
}

/**
 * Every checkout of the repository with its dirty counts and ahead/behind status.
 * Multiple views of the same repository share one polling timer.
 */
export function useCheckouts(repoPath: string, enabled: boolean, changeKey?: unknown): CheckoutSummary[] {
  const [checkouts, setCheckouts] = useState<CheckoutSummary[]>(() => (enabled ? (channels.get(repoPath)?.checkouts ?? []) : []))

  useEffect(() => {
    if (!enabled) {
      setCheckouts([])
      return
    }
    let channel = channels.get(repoPath)
    if (!channel) {
      channel = { checkouts: [], signature: '', listeners: new Set(), timer: null, inFlight: false }
      channels.set(repoPath, channel)
    }
    setCheckouts(channel.checkouts)
    channel.listeners.add(setCheckouts)
    if (channel.timer === null) {
      channel.timer = window.setInterval(() => refreshChannel(repoPath, channel!), REFRESH_MS)
    }
    refreshChannel(repoPath, channel)
    return () => {
      channel!.listeners.delete(setCheckouts)
      if (channel!.listeners.size === 0) {
        if (channel!.timer !== null) window.clearInterval(channel!.timer)
        channels.delete(repoPath)
      }
    }
  }, [repoPath, enabled])

  useEffect(() => {
    if (!enabled) return
    const channel = channels.get(repoPath)
    if (channel) refreshChannel(repoPath, channel)
  }, [repoPath, enabled, changeKey])

  return checkouts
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
    () =>
      enabled
        ? checkouts
            .filter((checkout) => !samePath(checkout.path, repoPath) && !checkout.missing)
            .map((checkout) => ({ checkout, session: sessions.get(pathKey(checkout.path)) }))
            .filter((item) => item.checkout.changed > 0 || item.session)
        : [],
    [enabled, checkouts, repoPath, sessions],
  )
}
