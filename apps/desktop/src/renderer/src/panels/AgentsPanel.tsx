/**
 * The Agents view of the left panel: the repository's
 * worktrees as cards, each with what its agent is doing, and the buttons that
 * start a session. A session runs in this tab's terminal panel, in its worktree's
 * folder, so the work goes on where it can be watched beside the graph.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from 'react'
import { Bell, EllipsisVertical, Folder, GitBranch, House, ListFilter, Lock, MessageSquare, Plug, Plus, Search, X, Zap } from 'lucide-react'
import type { AgentInfo, CheckoutSummary } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { deleteBranch } from '@renderer/state/actions/branch'
import { defaultAgent, quickAgentSession, startAgentIn, startAgentSession } from '@renderer/state/actions/agents'
import { closeTerminal } from '@renderer/state/actions/terminal'
import { removeWorktree } from '@renderer/state/actions/worktrees'
import { useApp } from '@renderer/state/appStore'
import { useRepo, useRepoStore, type TerminalTab } from '@renderer/state/repoStore'
import { openMenuAt, toast, type MenuItem } from '@renderer/state/uiStore'
import { aheadBehind, baseName } from '@renderer/util/format'
import { agentStatusText } from '@shared/agentStatus'
import { cx } from '@renderer/util/cx'
import { Button, IconButton } from '@renderer/ui/Button'
import { AgentPluginsPopover } from './AgentPlugins'

type Filter = 'all' | 'sessions' | 'changes' | 'current'

const FILTERS: readonly (readonly [Filter, string])[] = [
  ['all', 'All worktrees'],
  ['sessions', 'With an agent running'],
  ['changes', 'With changes'],
  ['current', 'This checkout'],
]

/** A session in a checkout's folder, with the tab that holds it: this one, or the checkout's own. */
export interface AgentSession {
  tab: TerminalTab
  /** The repository tab whose terminal panel the session is in. */
  repoPath: string
  /** The folder the agent works in. */
  cwd: string
}

/**
 * Every agent session of every open repository tab, by the folder it works in.
 * Subscribed to each tab's state at once, so that a session starting, ending or
 * telling what it does anywhere shows here at once.
 */
export function useAgentSessions(): Record<string, AgentSession[]> {
  const repoStores = useApp((state) => state.repoStores)
  const last = useRef<Record<string, AgentSession[]>>({})
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stop = Object.values(repoStores).map((store) => store.subscribe(onChange))
      return () => stop.forEach((off) => off())
    },
    [repoStores],
  )
  const snapshot = useCallback(() => {
    const next: Record<string, AgentSession[]> = {}
    for (const [repoPath, store] of Object.entries(repoStores)) {
      for (const tab of store.getState().terminals) {
        if (!tab.agent) continue
        const cwd = tab.cwd ?? repoPath
        next[cwd] = [...(next[cwd] ?? []), { tab, repoPath, cwd }]
      }
    }
    // The same sessions must be the same object, or the store would never settle.
    const previous = last.current
    const unchanged =
      Object.keys(next).length === Object.keys(previous).length &&
      Object.entries(next).every(([cwd, sessions]) => {
        const before = previous[cwd]
        return before !== undefined && before.length === sessions.length && sessions.every((session, index) => before[index].tab === session.tab)
      })
    if (unchanged) return previous
    last.current = next
    return next
  }, [repoStores])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** An agent waits for the user somewhere: the Agents tab shows a dot. */
export function useAgentWaiting(): boolean {
  const sessions = useAgentSessions()
  return Object.values(sessions).some((list) => list.some(({ tab }) => tab.exitCode === null && tab.agent?.status?.activity === 'waiting'))
}

/** What a card says of one agent session, as one line. */
function sessionState(tab: TerminalTab): { text: string; activity: string } {
  if (tab.exitCode !== null) return { text: tab.exitCode === 0 ? 'Ended' : `Exited (${tab.exitCode})`, activity: 'ended' }
  const status = tab.agent?.status
  if (!status) return { text: 'Running', activity: 'running' }
  if (status.activity === 'waiting') return { text: status.detail || 'Waiting for input', activity: 'waiting' }
  return { text: agentStatusText(status) || 'Working', activity: status.activity }
}

/** The tip of a session's row: what it last told, or why it tells nothing. */
function sessionTip(tab: TerminalTab, folder: string): string {
  const name = tab.agent?.name ?? 'Agent'
  if (tab.agent?.status?.detail) return tab.agent.status.detail
  // Started without settings of its own that make it tell, and nothing heard since: only a plugin can make it.
  if (tab.exitCode === null && !tab.agent?.status && !tab.agent?.live)
    return `${name} in ${folder}. It has not said what it is doing; an agent with a plugin (the plug button above) can, once that is installed.`
  return `${name} in ${folder}`
}

/** One agent session of a card: which agent it is and what it is doing. Clicking it shows its terminal. */
function SessionRow({ tab, folder, onSelect }: { tab: TerminalTab; folder: string; onSelect: () => void }) {
  const state = sessionState(tab)
  return (
    <div
      className={cx('og-wtcard__status', `og-wtcard__status--${state.activity}`)}
      data-testid="agent-session"
      data-running={tab.exitCode === null}
      data-activity={tab.exitCode === null ? (tab.agent?.status?.activity ?? 'unknown') : undefined}
      data-tip={sessionTip(tab, folder)}
      onClick={(event) => {
        event.stopPropagation()
        onSelect()
      }}
    >
      <span className="og-wtcard__dot" aria-hidden />
      <span className="og-wtcard__agent">{tab.agent?.name ?? 'Agent'}</span>
      <span className="og-truncate" data-testid="agent-session-state">
        {state.text}
      </span>
    </div>
  )
}

/** One worktree: its branch and folder, and what the agent at work there is doing. */
function WorktreeCard({
  checkout,
  sessions,
  selected,
  agents,
  onSelect,
  onSelectSession,
  onStart,
  onOpen,
  onRemove,
  onLock,
}: {
  checkout: CheckoutSummary
  sessions: readonly AgentSession[]
  selected: boolean
  agents: readonly AgentInfo[]
  onSelect: () => void
  onSelectSession: (session: AgentSession) => void
  onStart: (agent: string) => void
  onOpen: () => void
  onRemove: (deleteBranchToo: boolean) => void
  onLock: (locked: boolean) => void
}) {
  const name = checkout.branch ?? checkout.name
  const folder = baseName(checkout.path) || checkout.path
  // Any of its agents waiting for the user puts the bell on the card.
  const waiting = sessions.some(({ tab }) => tab.exitCode === null && tab.agent?.status?.activity === 'waiting')
  const installed = agents.filter((agent) => agent.available)
  const items: MenuItem[] = [
    {
      label: 'Start Agent Session',
      disabled: installed.length === 0,
      submenu: installed.map((agent) => ({ label: agent.name, onSelect: () => onStart(agent.id) })),
    },
    ...(checkout.isMain
      ? []
      : [
          { label: 'Open in a new tab', onSelect: onOpen },
          { type: 'separator' as const },
          { label: 'Remove this worktree', danger: true, onSelect: () => onRemove(false) },
          // Offered once the branch has a name to delete.
          ...(checkout.branch ? [{ label: 'Remove worktree and delete branch', danger: true, onSelect: () => onRemove(true) }] : []),
          { type: 'separator' as const },
          { label: checkout.locked ? 'Unlock this worktree' : 'Lock this worktree', onSelect: () => onLock(!checkout.locked) },
        ]),
  ]
  const menu = (event: ReactMouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    openMenuAt(event.clientX, event.clientY, items)
  }
  const changes = [checkout.changed > 0 ? `${checkout.changed} changed` : '', aheadBehind(checkout.ahead, checkout.behind)].filter(Boolean).join(' · ')
  return (
    <div
      className={cx('og-wtcard', selected && 'og-wtcard--selected')}
      data-testid="agent-card"
      data-checkout={checkout.path}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={onSelect}
      onDoubleClick={checkout.isMain ? undefined : onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onSelect()
      }}
      onContextMenu={menu}
    >
      <div className="og-wtcard__head">
        {checkout.isMain && <House className="og-wtcard__icon" aria-label="Main checkout" />}
        {waiting && <Bell className="og-wtcard__icon og-wtcard__icon--waiting" aria-label="Waiting for you" />}
        <GitBranch className="og-wtcard__icon" aria-hidden />
        <span className="og-wtcard__name og-truncate" data-tip={name}>
          {name}
        </span>
        {checkout.locked && <Lock className="og-wtcard__icon og-faint" aria-label="Locked" />}
        {checkout.missing && <span className="og-badge og-badge--warning">Folder missing</span>}
        <IconButton
          icon={EllipsisVertical}
          label="Worktree actions"
          size="sm"
          className="og-wtcard__menu"
          onClick={(event) => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            openMenuAt(rect.left, rect.bottom + 2, items)
          }}
        />
      </div>
      <div className="og-wtcard__folder">
        <Folder className="og-wtcard__icon" aria-hidden />
        <span className="og-truncate" data-tip={checkout.path}>
          {folder}
        </span>
        {changes && (
          <span className="og-wtcard__changes" data-testid="agent-card-changes">
            {changes}
          </span>
        )}
      </div>
      {sessions.length > 0 && (
        <div className="og-wtcard__sessions">
          {sessions.map((session) => (
            <SessionRow key={session.tab.id} tab={session.tab} folder={folder} onSelect={() => onSelectSession(session)} />
          ))}
        </div>
      )}
    </div>
  )
}

/** `query` filters the cards by branch and folder name. */
export function AgentsPanel() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const activeTerminal = useRepo((state) => state.activeTerminal)
  const terminalOpen = useRepo((state) => state.terminalOpen)
  // This checkout's own changes and commits: when they change, the others are looked at again.
  const status = useRepo((state) => state.status)
  const head = useRepo((state) => state.commits[0]?.sha)
  const tabs = useApp((state) => state.tabs)
  const [checkouts, setCheckouts] = useState<CheckoutSummary[] | null>(null)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [searching, setSearching] = useState(false)
  const [plugins, setPlugins] = useState(false)
  const [query, setQuery] = useState('')
  const sessions = useAgentSessions()
  // The default agent follows the settings: a session started with another makes that one the default.
  const settingsAgent = useApp((state) => state.settings.agents.defaultAgent)

  const load = useCallback(async () => {
    try {
      setCheckouts(await api.git.checkouts(repoPath))
      setError('')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }, [repoPath])
  useEffect(() => void load(), [load, status, head, tabs, sessions])
  // A worktree reports nothing by itself: look again from time to time, and more often while an agent works in one.
  const working = Object.values(sessions).some((list) => list.some(({ tab }) => tab.exitCode === null))
  useEffect(() => {
    const timer = window.setInterval(() => void load(), working ? 2000 : 5000)
    return () => window.clearInterval(timer)
  }, [load, working])
  useEffect(() => {
    void api.app.listAgents().then(setAgents, () => setAgents([]))
  }, [])

  // The main checkout is known to this tab by the path it was opened with, which is not always the real path git reports.
  const keyOf = (checkout: CheckoutSummary) => (checkout.isMain ? repoPath : checkout.path)
  const sessionsFor = (checkout: CheckoutSummary) => sessions[keyOf(checkout)] ?? []
  const starter = defaultAgent(agents)
  void settingsAgent

  // The card selected is the one whose session is on show in the terminal panel; else this tab's own checkout.
  const shownSession = terminalOpen ? Object.values(sessions).flat().find(({ tab, repoPath: holder }) => holder === repoPath && tab.id === activeTerminal) : undefined
  const isSelected = (checkout: CheckoutSummary) => (shownSession ? shownSession.cwd === keyOf(checkout) : checkout.isMain)

  /** Show a session's terminal, in the tab that holds it. */
  const showSession = (session: AgentSession) => {
    if (session.repoPath !== repoPath) void useApp.getState().openRepo(session.repoPath)
    useApp.getState().repoStores[session.repoPath]?.setState({ activeTerminal: session.tab.id, terminalOpen: true })
  }
  /** Show the checkout's latest session where it runs; a checkout without one is shown as this tab's. */
  const select = (checkout: CheckoutSummary) => {
    const session = sessionsFor(checkout).at(-1)
    if (session) showSession(session)
    else if (checkout.isMain) store.setState({ terminalOpen: false })
  }
  const remove = async (checkout: CheckoutSummary, deleteBranchToo: boolean) => {
    if (!checkout.branch) return
    // The agents at work there go first: their shells hold the folder.
    for (const { tab, repoPath: holder } of sessionsFor(checkout)) {
      const holderStore = useApp.getState().repoStores[holder]
      if (holderStore) closeTerminal(holderStore, tab.id)
    }
    await removeWorktree(store, {
      path: checkout.path,
      name: checkout.name,
      branch: checkout.branch,
      sha: checkout.sha,
      isMain: false,
      isBare: false,
      locked: checkout.locked,
      prunable: checkout.missing,
    })
    const left = await api.git.worktrees(repoPath)
    if (deleteBranchToo && !left.some((worktree) => worktree.path === checkout.path)) await deleteBranch(store, checkout.branch)
    await load()
  }
  const lock = async (checkout: CheckoutSummary, locked: boolean) => {
    try {
      await api.git.setWorktreeLocked(repoPath, checkout.path, locked)
      await load()
    } catch (cause) {
      toast('error', locked ? 'The worktree could not be locked' : 'The worktree could not be unlocked', errorMessage(cause))
    }
  }

  const wanted = (checkout: CheckoutSummary) => {
    if (filter === 'current') return checkout.isMain
    if (filter === 'sessions') return sessionsFor(checkout).some(({ tab }) => tab.exitCode === null)
    if (filter === 'changes') return checkout.changed + checkout.ahead + checkout.behind > 0
    return true
  }
  const text = query.trim().toLowerCase()
  const shown = (checkouts ?? []).filter(
    (checkout) => wanted(checkout) && (!text || checkout.branch?.toLowerCase().includes(text) || baseName(checkout.path).toLowerCase().includes(text)),
  )

  return (
    <div className="og-agents" data-testid="agents-view">
      <div className="og-agents__header">
        <span className="og-agents__title">Worktrees</span>
        {checkouts && (
          <span className="og-agents__count" data-testid="agent-card-count">
            {shown.length === checkouts.length ? checkouts.length : `${shown.length}/${checkouts.length}`}
          </span>
        )}
        <span className="og-agents__spacer" />
        <IconButton
          icon={Plug}
          label="Agent plugins"
          tip="Agent plugins: let agents tell opengit what they are doing"
          size="sm"
          className={cx(plugins && 'og-btn--on')}
          aria-expanded={plugins}
          onClick={() => setPlugins(!plugins)}
          data-testid="agent-plugins"
        />
        <IconButton
          icon={MessageSquare}
          label="Chat with pi"
          tip="Chat with pi, the built-in agent, about this checkout"
          size="sm"
          onClick={() => store.getState().openView({ kind: 'agentChat' })}
          data-testid="open-agent-chat"
        />
        <IconButton
          icon={Search}
          label="Search worktrees"
          size="sm"
          className={cx(searching && 'og-btn--on')}
          onClick={() => {
            if (searching) setQuery('')
            setSearching(!searching)
          }}
          data-testid="agents-search"
        />
        <IconButton
          icon={ListFilter}
          label="Filter worktrees"
          tip={FILTERS.find(([value]) => value === filter)?.[1]}
          size="sm"
          className={cx(filter !== 'all' && 'og-btn--on')}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            openMenuAt(
              rect.left,
              rect.bottom + 2,
              FILTERS.map(([value, label]) => ({ label, checked: filter === value, onSelect: () => setFilter(value) })),
            )
          }}
          data-testid="agents-filter"
        />
      </div>
      {plugins && <AgentPluginsPopover onClose={() => setPlugins(false)} />}
      {searching && (
        <div className="og-agents__search">
          <input
            className="og-input"
            autoFocus
            placeholder="Filter worktrees…"
            aria-label="Worktree name"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setQuery('')
                setSearching(false)
              }
            }}
          />
          {query && <IconButton icon={X} label="Clear" size="sm" onClick={() => setQuery('')} />}
        </div>
      )}
      <div className="og-agents__start">
        <Button className="og-agents__start-button" icon={Plus} onClick={() => void startAgentSession(store)} data-testid="start-agent-session">
          <span className="og-truncate">{starter ? `Start ${starter.name}` : 'Start an Agent Session'}</span>
        </Button>
        <IconButton
          icon={Zap}
          label="Quick start"
          tip={starter ? `Start ${starter.name} at once, in a new worktree off the branch checked out` : 'Start an agent at once, in a new worktree'}
          className="og-agents__quick"
          onClick={() => void quickAgentSession(store)}
          data-testid="quick-agent-session"
        />
      </div>
      <div className="og-agents__cards">
        {error && <div className="og-side__note">{error}</div>}
        {!error && !checkouts && <div className="og-side__note">Looking at the worktrees…</div>}
        {checkouts && shown.length === 0 && <div className="og-side__note">No worktree matches.</div>}
        {shown.map((checkout) => (
          <WorktreeCard
            key={checkout.path}
            checkout={checkout}
            sessions={sessionsFor(checkout)}
            selected={isSelected(checkout)}
            agents={agents}
            onSelect={() => select(checkout)}
            onSelectSession={showSession}
            onStart={(agent) => void startAgentIn(store, keyOf(checkout), agent)}
            onOpen={() => void useApp.getState().openRepo(checkout.path)}
            onRemove={(also) => void remove(checkout, also)}
            onLock={(locked) => void lock(checkout, locked)}
          />
        ))}
      </div>
    </div>
  )
}
