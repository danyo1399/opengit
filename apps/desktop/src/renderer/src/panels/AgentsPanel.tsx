/**
 * The Agents view of the left panel: the repository's
 * worktrees as cards, each with what its agent is doing, and the buttons that
 * start a session. A session runs in this tab's terminal panel, in its worktree's
 * folder, so the work goes on where it can be watched beside the graph.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from 'react'
import { Bell, Check, ChevronDown, ChevronRight, EllipsisVertical, Folder, GitBranch, GitMerge, History, House, ListFilter, Lock, MessageSquare, MessageSquarePlus, Pin, PinOff, Plug, Plus, Regex, Search, X, Zap } from 'lucide-react'
import type { Worktree } from '@opengit/core'
import type { AgentInfo, CheckoutSummary, PullRequest, SavedAgentSession } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { defaultAgent, quickAgentSession, renameAgentSession, renameSavedAgentSession, resumeAgentSession, startAgentIn, startAgentSession } from '@renderer/state/actions/agents'
import { addWorktreeToChat } from '@renderer/state/actions/chatContext'
import { openProposal, pushAndCreatePullRequest } from '@renderer/state/actions/github'
import { closeTerminal, focusAgentTerminal } from '@renderer/state/actions/terminal'
import { openInTerminal } from '@renderer/state/actions/repository'
import { findWorktreeInCommitGraph, removeWorktree, removeWorktreeAndDeleteBranch, resolveWorktreeSha } from '@renderer/state/actions/worktrees'
import { useApp } from '@renderer/state/appStore'
import { useForge, type Proposals } from '@renderer/state/forge'
import { useRepoPullRequests } from '@renderer/state/graphGitHub'
import { useRepo, useRepoStore, type TerminalTab } from '@renderer/state/repoStore'
import {
  checkoutStatusKey,
  checkoutWorktreesKey,
  hasWorkingAgentForRepo,
  ignoredArtifactPatternsKey,
} from '@renderer/state/checkoutRefreshScheduler'
import { canonicalCheckoutRepoKey, useRepoCheckouts } from '@renderer/state/checkoutStore'
import { useRunningChats } from '@renderer/state/runningAgentsStore'
import { openMenuAt, toast, type MenuItem } from '@renderer/state/uiStore'
import { baseName } from '@renderer/util/format'
import { isAttentionAgentSession, isRunningAgentSession, isSettled, isStoppedAgentSession, needsAttention, visibleUntrackedCount, worktreeBadges, worktreeGroup, worktreeSettledIndicator, type WorktreeSettledIndicator, type WorktreeStatusContext } from '@shared/worktreeStatus'
import {
  isWorktreePinned,
  NO_PINNED_WORKTREES,
  orderPinnedWorktrees,
  prunePinnedWorktrees,
  withoutPinnedWorktree,
  withPinnedWorktree,
} from '@renderer/state/pinnedWorktrees'
import { isSameOrSubpath, pathKey, samePath } from '@renderer/util/paths'
import {
  loadAgentsGroupCollapsed,
  saveAgentsGroupCollapsed,
  type AgentsGroupCollapsed,
} from '@renderer/util/sidebarLayout'
import { agentStatusText } from '@shared/agentStatus'
import { cx } from '@renderer/util/cx'
import { sessionTip } from '@renderer/util/agentSession'
import { compileFilterExpression } from '@renderer/util/fileFilter'
import { AgentIcon, resolveAgentIconId } from '@renderer/ui/AgentIcon'
import { Button, IconButton } from '@renderer/ui/Button'
import { PullRequestPill } from '@renderer/ui/PullRequestPill'
import { AgentPluginsPopover } from './AgentPlugins'

type Filter = 'all' | 'attention' | 'sessions' | 'changes' | 'current'

const WORKTREE_FILTER_KEY = 'opengit.worktree-filter'
const SHOW_IGNORED_ARTIFACTS_KEY = 'opengit.worktree-show-ignored-artifacts'

const FILTERS: readonly (readonly [Filter, string])[] = [
  ['all', 'All worktrees'],
  ['attention', 'Needs attention'],
  ['sessions', 'With an agent session'],
  ['changes', 'With changes'],
  ['current', 'This checkout'],
]

function loadWorktreeFilter(): Filter {
  try {
    const saved = localStorage.getItem(WORKTREE_FILTER_KEY)
    return FILTERS.some(([value]) => value === saved) ? (saved as Filter) : 'all'
  } catch {
    return 'all'
  }
}

function saveWorktreeFilter(filter: Filter): void {
  try {
    localStorage.setItem(WORKTREE_FILTER_KEY, filter)
  } catch {
    // Remembering the filter is a convenience only.
  }
}

function loadShowIgnoredArtifacts(): boolean {
  try {
    return localStorage.getItem(SHOW_IGNORED_ARTIFACTS_KEY) === 'true'
  } catch {
    return false
  }
}

function saveShowIgnoredArtifacts(show: boolean): void {
  try {
    localStorage.setItem(SHOW_IGNORED_ARTIFACTS_KEY, String(show))
  } catch {
    // Remembering the toggle is a convenience only.
  }
}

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
        const key = pathKey(cwd)
        next[key] = [...(next[key] ?? []), { tab, repoPath, cwd }]
      }
    }
    // The same sessions must be the same object, or the store would never settle.
    const previous = last.current
    const unchanged =
      Object.keys(next).length === Object.keys(previous).length &&
      Object.entries(next).every(([cwd, sessions]) => {
        const before = previous[cwd]
        return (
          before !== undefined &&
          before.length === sessions.length &&
          sessions.every((session, index) => before[index].tab === session.tab && before[index].repoPath === session.repoPath)
        )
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
  return Object.values(sessions).some((list) =>
    list.some(({ tab }) => {
      const startupState = tab.agent?.startupState
      if (startupState === 'starting' || startupState === 'booting' || startupState === 'unverified') return false
      return tab.exitCode === null && tab.agent?.status?.activity === 'waiting'
    }),
  )
}

/** What a card says of one agent session, as one line. */
function sessionState(tab: TerminalTab): { text: string; activity: string } {
  if (tab.exitCode !== null) return { text: tab.exitCode === 0 ? 'Ended' : `Exited (${tab.exitCode})`, activity: 'ended' }
  const startupState = tab.agent?.startupState
  if (tab.agent?.pendingTurn && tab.agent.status?.activity !== 'waiting') {
    return { text: 'Task in progress', activity: 'working' }
  }
  if (startupState === 'unverified') return { text: 'Startup unverified — readiness not confirmed', activity: 'unverified' }
  if (startupState === 'starting' || startupState === 'booting') return { text: 'Starting agent…', activity: 'starting' }
  const status = tab.agent?.status
  if (!status) return { text: 'Running', activity: 'running' }
  if (status.activity === 'waiting') return { text: status.detail || 'Waiting for input', activity: 'waiting' }
  return { text: agentStatusText(status) || 'Working', activity: status.activity }
}

/** One agent session of a card: which agent it is and what it is doing. Clicking it shows its terminal. */
function SessionRow({
  tab,
  folder,
  onSelect,
  onRename,
  onClose,
}: {
  tab: TerminalTab
  folder: string
  onSelect: () => void
  onRename: () => void
  onClose: () => void
}) {
  const state = sessionState(tab)
  const sessionName = tab.agent?.sessionName
  return (
    <div
      className={cx('og-wtcard__status', `og-wtcard__status--${state.activity}`, sessionName && 'og-wtcard__status--named')}
      data-testid="agent-session"
      data-agent-id={resolveAgentIconId(tab.agent?.id, tab.agent?.name)}
      data-running={tab.exitCode === null}
      data-activity={
        tab.exitCode === null
          ? tab.agent?.pendingTurn && tab.agent.status?.activity !== 'waiting'
            ? 'working'
            : tab.agent?.startupState && tab.agent.startupState !== 'ready'
              ? tab.agent.startupState
              : (tab.agent?.status?.activity ?? 'unknown')
          : undefined
      }
      data-tip={sessionTip(tab, folder)}
      onClick={(event) => {
        event.stopPropagation()
        onSelect()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        openMenuAt(event.clientX, event.clientY, [
          ...(tab.agent?.cliAgentId
            ? [
                {
                  label: 'Inspect CLI session',
                  onSelect: () => useApp.getState().showCliSessions(tab.agent!.cliAgentId!),
                },
              ]
            : []),
          { label: 'Rename session…', onSelect: onRename },
          { type: 'separator' },
          { label: 'Close session', danger: true, onSelect: onClose },
        ])
      }}
    >
      <span className="og-wtcard__dot" aria-hidden />
      <AgentIcon agentId={tab.agent?.id} agentName={tab.agent?.name} className="og-wtcard__agent-icon" />
      <div className="og-wtcard__session-body">
        {sessionName && (
          <span className="og-wtcard__session-title og-truncate" data-testid="agent-session-name">
            {sessionName}
          </span>
        )}
        <span className="og-wtcard__session-state og-truncate" data-testid="agent-session-state">
          {state.text}
        </span>
      </div>
    </div>
  )
}

/** A session remembered from an earlier run. Clicking it spawns a terminal and resumes it. */
function PausedSessionRow({
  saved,
  folder,
  onResume,
  onRename,
  onDismiss,
}: {
  saved: SavedAgentSession
  folder: string
  onResume: () => void
  onRename: () => void
  onDismiss: () => void
}) {
  const sessionName = saved.sessionName
  const label = !sessionName && saved.task ? `Paused · ${saved.task}` : 'Paused'
  const tipLabel = sessionName ? `${sessionName} (${saved.agentName})` : saved.agentName
  return (
    <div
      className={cx('og-wtcard__status og-wtcard__status--paused', sessionName && 'og-wtcard__status--named')}
      data-testid="agent-session-paused"
      data-agent-id={saved.agentId}
      data-session-id={saved.sessionId}
      data-tip={`${tipLabel} in ${folder} — paused from an earlier run. Click to resume.`}
      onClick={(event) => {
        event.stopPropagation()
        onResume()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        openMenuAt(event.clientX, event.clientY, [
          { label: `Resume ${saved.agentName}`, onSelect: onResume },
          { label: 'Rename session…', onSelect: onRename },
          { type: 'separator' },
          { label: 'Dismiss saved session', danger: true, onSelect: onDismiss },
        ])
      }}
    >
      <span className="og-wtcard__dot" aria-hidden />
      <AgentIcon agentId={saved.agentId} agentName={saved.agentName} className="og-wtcard__agent-icon" />
      <div className="og-wtcard__session-body">
        {sessionName && (
          <span className="og-wtcard__session-title og-truncate" data-testid="agent-session-name">
            {sessionName}
          </span>
        )}
        <span className="og-wtcard__session-state og-truncate" data-testid="agent-session-state">
          {label}
        </span>
      </div>
      <button
        type="button"
        className="og-wtcard__dismiss"
        aria-label={`Dismiss saved ${saved.agentName} session`}
        data-testid="dismiss-paused-session"
        data-tip="Dismiss saved session"
        onClick={(event) => {
          event.stopPropagation()
          onDismiss()
        }}
      >
        <X className="og-btn__icon" aria-hidden />
      </button>
    </div>
  )
}

/** One worktree: its branch and folder, and what the agent at work there is doing. */
function WorktreeCard({
  checkout,
  sessions,
  paused,
  pullRequest,
  forge,
  selected,
  pinned,
  settled,
  settledIndicator,
  showIgnoredArtifacts,
  isCurrent,
  agents,
  onSelect,
  onSelectSession,
  onRenameSession,
  onCloseSession,
  onResume,
  onRenamePaused,
  onDismissPaused,
  onStart,
  onOpen,
  onFindInGraph,
  canFindInGraph,
  onOpenTerminal,
  onOpenPullRequest,
  onCreatePullRequest,
  onTogglePin,
  onAddToChat,
  onRemove,
  onLock,
}: {
  checkout: CheckoutSummary
  sessions: readonly AgentSession[]
  paused: readonly SavedAgentSession[]
  pullRequest?: PullRequest
  forge?: Proposals | null
  selected: boolean
  pinned: boolean
  settled: boolean
  settledIndicator: WorktreeSettledIndicator | null
  showIgnoredArtifacts: boolean
  isCurrent: boolean
  agents: readonly AgentInfo[]
  onSelect: () => void
  onSelectSession: (session: AgentSession) => void
  onRenameSession: (session: AgentSession) => void
  onCloseSession: (session: AgentSession) => void
  onResume: (saved: SavedAgentSession) => void
  onRenamePaused: (saved: SavedAgentSession) => void
  onDismissPaused: (saved: SavedAgentSession) => void
  onStart: (agent: string) => void
  onOpen: () => void
  onFindInGraph: () => void
  canFindInGraph: boolean
  onOpenTerminal: () => void
  onOpenPullRequest: (pullRequest: PullRequest) => void
  onCreatePullRequest: () => void
  onTogglePin: () => void
  onAddToChat: () => void
  onRemove: (deleteBranchToo: boolean) => void
  onLock: (locked: boolean) => void
}) {
  const name = checkout.branch ?? checkout.name
  const folder = baseName(checkout.path) || checkout.path
  // Any of its agents waiting for the user puts the bell on the card.
  const waiting = sessions.some(({ tab }) => tab.exitCode === null && tab.agent?.status?.activity === 'waiting')
  const installed = agents.filter((agent) => agent.available)
  const items: MenuItem[] = [
    ...(pullRequest
      ? [
          { label: `Open ${forge?.words.one ?? 'pull request'} #${pullRequest.number}`, onSelect: () => onOpenPullRequest(pullRequest) },
          { type: 'separator' as const },
        ]
      : forge && checkout.branch && !checkout.isMain
        ? [
            { label: `Push ${checkout.branch} and start a ${forge.words.one}…`, onSelect: onCreatePullRequest },
            { type: 'separator' as const },
          ]
        : []),
    {
      label: 'Start Agent Session',
      disabled: installed.length === 0,
      submenu: installed.map((agent) => ({ label: agent.name, onSelect: () => onStart(agent.id) })),
    },
    ...(isCurrent ? [] : [{ label: 'Open worktree', onSelect: onOpen }]),
    { label: 'Find in commit graph', disabled: !canFindInGraph, onSelect: onFindInGraph },
    { label: 'Open in terminal', onSelect: onOpenTerminal },
    { type: 'separator' as const },
    ...(checkout.isMain
      ? []
      : [
          {
            label: pinned ? 'Unpin from top' : 'Pin to top',
            icon: pinned ? <PinOff /> : <Pin />,
            onSelect: onTogglePin,
          },
        ]),
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: onAddToChat },
    ...(checkout.isMain
      ? []
      : [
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
  const badges = worktreeBadges(checkout, { showIgnoredArtifacts })
  return (
    <div
      className={cx('og-wtcard', selected && 'og-wtcard--selected', pinned && 'og-wtcard--pinned', settled && 'og-wtcard--settled')}
      data-testid="agent-card"
      data-checkout={checkout.path}
      data-pinned={pinned ? 'true' : undefined}
      data-settled={settled ? 'true' : undefined}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={onSelect}
      onDoubleClick={isCurrent ? undefined : onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onSelect()
      }}
      onContextMenu={menu}
    >
      <div className="og-wtcard__head">
        {checkout.isMain && <House className="og-wtcard__icon" aria-label="Main checkout" />}
        {waiting && <Bell className="og-wtcard__icon og-wtcard__icon--waiting" aria-label="Waiting for you" />}
        {settledIndicator?.kind === 'merged' ? (
          <GitMerge className="og-wtcard__icon og-wtcard__icon--merged" aria-hidden />
        ) : (
          <GitBranch className="og-wtcard__icon" aria-hidden />
        )}
        <span className="og-wtcard__name og-truncate" data-tip={name}>
          {name}
        </span>
        {checkout.locked && <Lock className="og-wtcard__icon og-faint" aria-label="Locked" />}
        {checkout.missing && <span className="og-badge og-badge--warning">Folder missing</span>}
        {checkout.isMain ? (
          <span
            className="og-wtcard__pin og-wtcard__pin--pinned og-wtcard__pin--fixed"
            data-tip="Main repository is always pinned"
            aria-label="Pinned to top"
            data-testid="agent-card-pin-fixed"
          >
            <Pin className="og-wtcard__pin-icon" aria-hidden />
          </span>
        ) : (
          <IconButton
            icon={Pin}
            label={pinned ? 'Unpin from top' : 'Pin to top'}
            size="sm"
            className={cx('og-wtcard__pin', pinned && 'og-wtcard__pin--pinned')}
            data-testid="agent-card-pin"
            onClick={(event) => {
              event.stopPropagation()
              onTogglePin()
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.stopPropagation()
            }}
          />
        )}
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
      </div>
      {(settledIndicator || badges.length > 0) && (
        <div className="og-wtcard__badges" data-testid={badges.length > 0 ? 'agent-card-changes' : undefined}>
          {settledIndicator && (
            <span
              className={cx('og-wtcard__badge', `og-wtcard__badge--${settledIndicator.kind}`)}
              data-testid={`worktree-settled-${settledIndicator.kind}`}
              data-tip={settledIndicator.tip}
            >
              {settledIndicator.kind === 'merged' ? (
                <GitMerge className="og-wtcard__badge-icon" aria-hidden />
              ) : settledIndicator.kind === 'unchanged' ? (
                <GitBranch className="og-wtcard__badge-icon" aria-hidden />
              ) : (
                <Check className="og-wtcard__badge-icon" aria-hidden />
              )}
              <span className="og-truncate">{settledIndicator.label}</span>
            </span>
          )}
          {badges.map((badge) => (
            <span
              key={badge.kind}
              className={cx('og-wtcard__badge', `og-wtcard__badge--${badge.kind}`)}
              data-testid={`worktree-badge-${badge.kind}`}
              data-tip={badge.tip}
            >
              {badge.label}
            </span>
          ))}
        </div>
      )}
      {pullRequest && (
        <div
          className="og-wtcard__pr"
          data-testid="worktree-card-pr"
          onClick={(event) => {
            event.stopPropagation()
            onOpenPullRequest(pullRequest)
          }}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <PullRequestPill
            pullRequest={pullRequest}
            testId={`worktree-pr-${pullRequest.number}`}
            onClick={() => onOpenPullRequest(pullRequest)}
          />
          <span className="og-wtcard__pr-title og-truncate" data-tip={pullRequest.title}>
            {pullRequest.title}
          </span>
        </div>
      )}
      {(sessions.length > 0 || paused.length > 0) && (
        <div className="og-wtcard__sessions">
          {sessions.map((session) => (
            <SessionRow
              key={session.tab.id}
              tab={session.tab}
              folder={folder}
              onSelect={() => onSelectSession(session)}
              onRename={() => onRenameSession(session)}
              onClose={() => onCloseSession(session)}
            />
          ))}
          {paused.map((saved) => (
            <PausedSessionRow
              key={saved.id}
              saved={saved}
              folder={folder}
              onResume={() => onResume(saved)}
              onRename={() => onRenamePaused(saved)}
              onDismiss={() => onDismissPaused(saved)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/** Target `scrollTop` that reveals `card` inside `container` when it is outside the visible bounds; `null` if already visible. */
function scrollTopForCard(
  container: { top: number; bottom: number; clientHeight: number; scrollTop: number; scrollHeight: number },
  card: { top: number; bottom: number; height: number },
): number | null {
  if (container.clientHeight <= 0) return null
  if (card.top >= container.top && card.bottom <= container.bottom) return null
  const cardTopInScroll = card.top - container.top + container.scrollTop
  const offset = card.height < container.clientHeight ? (container.clientHeight - card.height) / 2 : 0
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight)
  return Math.max(0, Math.min(cardTopInScroll - offset, maxScroll))
}

/** `query` filters the cards by branch and folder name. */
export function AgentsPanel() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const info = useRepo((state) => state.info)
  const loaded = useRepo((state) => state.loaded)
  const repoKey = pathKey(info?.commonDir ?? repoPath)
  const activeTerminal = useRepo((state) => state.activeTerminal)
  const terminalOpen = useRepo((state) => state.terminalOpen)
  const chatOpen = useRepo((state) => state.chatOpen)
  // This checkout's own changes and commits: when they change, the others are looked at again.
  const status = useRepo((state) => state.status)
  const head = useRepo((state) => state.commits[0]?.sha)
  const worktrees = useRepo((state) => state.worktrees)
  const branches = useRepo((state) => state.branches)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  // The selected filter is kept across worktree switches, tabs and restarts.
  const [filter, chooseFilter] = useState<Filter>(loadWorktreeFilter)
  const setFilter = (next: Filter) => {
    saveWorktreeFilter(next)
    chooseFilter(next)
  }
  const [showIgnoredArtifacts, chooseShowIgnoredArtifacts] = useState<boolean>(loadShowIgnoredArtifacts)
  const setShowIgnoredArtifacts = (next: boolean) => {
    saveShowIgnoredArtifacts(next)
    chooseShowIgnoredArtifacts(next)
  }
  const [collapsedGroups, setCollapsedGroups] = useState<AgentsGroupCollapsed>(() => loadAgentsGroupCollapsed(repoKey))
  const toggleCollapsedGroup = (group: keyof AgentsGroupCollapsed) => {
    setCollapsedGroups((current) => {
      const next = { ...current, [group]: !current[group] }
      saveAgentsGroupCollapsed(repoKey, next)
      return next
    })
  }
  const [searching, setSearching] = useState(false)
  const [plugins, setPlugins] = useState(false)
  const [query, setQuery] = useState('')
  const [regexMode, setRegexMode] = useState(false)
  const pinnedWorktrees = useApp((state) => state.repoPins.worktrees[repoKey] ?? NO_PINNED_WORKTREES)
  const cardsRef = useRef<HTMLDivElement>(null)
  const prevSelectedKey = useRef<string | null>(null)
  const userScrolled = useRef(false)
  const expectedScrollTop = useRef(0)
  const sessions = useAgentSessions()
  const runningChats = useRunningChats((state) => state.sessions)
  const savedAgentSessions = useApp((state) => state.savedAgentSessions)
  const { byBranch: pullRequests } = useRepoPullRequests({ alwaysMerged: true })
  const forge = useForge(repoPath)
  // The default agent follows the settings: a session started with another makes that one the default.
  const settingsAgent = useApp((state) => state.settings.agents.defaultAgent)
  const ignoredArtifactPatterns = useApp((state) => state.settings.agents.ignoredArtifactPatterns)

  const checkoutRepoKey = canonicalCheckoutRepoKey(repoPath, info)
  const checkoutFetchPath = info?.mainWorktreePath ?? repoPath
  const { checkouts, error, schedule: scheduleCheckouts, refreshNow: refreshCheckoutsNow, setWorking: setCheckoutsWorking } =
    useRepoCheckouts({
      repoKey: checkoutRepoKey,
      fetchPath: checkoutFetchPath,
    })

  const statusKey = useMemo(() => checkoutStatusKey(status), [status])
  const worktreesKey = useMemo(() => checkoutWorktreesKey(worktrees), [worktrees])
  const ignoredPatternsKey = useMemo(() => ignoredArtifactPatternsKey(ignoredArtifactPatterns), [ignoredArtifactPatterns])
  const checkoutPaths = useMemo(() => {
    const seen = new Set<string>()
    const paths: string[] = []
    for (const candidate of [repoPath, ...worktrees.map((wt) => wt.path), ...(checkouts?.map((c) => c.path) ?? [])]) {
      const key = pathKey(candidate)
      if (seen.has(key)) continue
      seen.add(key)
      paths.push(candidate)
    }
    return paths
  }, [repoPath, worktrees, checkouts])
  // A worktree reports nothing by itself: look again from time to time, and more often while an agent works in this repository.
  const working = useMemo(
    () => hasWorkingAgentForRepo({ checkoutPaths, sessions, runningChats }),
    [checkoutPaths, sessions, runningChats],
  )
  const reactiveBaselineRef = useRef<{ repoKey: string; statusKey: string; head: string | undefined } | null>(null)
  const structuralBaselineRef = useRef<{ repoKey: string; worktreesKey: string; ignoredPatternsKey: string } | null>(null)

  useEffect(() => {
    setCheckoutsWorking(working)
  }, [working, setCheckoutsWorking])

  useEffect(() => {
    if (!loaded) {
      reactiveBaselineRef.current = null
      return
    }
    const previous = reactiveBaselineRef.current
    reactiveBaselineRef.current = { repoKey: checkoutRepoKey, statusKey, head }
    if (previous && previous.repoKey === checkoutRepoKey && (previous.statusKey !== statusKey || previous.head !== head)) {
      scheduleCheckouts()
    }
  }, [checkoutRepoKey, loaded, statusKey, head, scheduleCheckouts])

  useEffect(() => {
    if (!loaded) {
      structuralBaselineRef.current = null
      return
    }
    const previous = structuralBaselineRef.current
    structuralBaselineRef.current = { repoKey: checkoutRepoKey, worktreesKey, ignoredPatternsKey }
    if (
      previous &&
      previous.repoKey === checkoutRepoKey &&
      (previous.worktreesKey !== worktreesKey || previous.ignoredPatternsKey !== ignoredPatternsKey)
    ) {
      void refreshCheckoutsNow({ force: true })
    }
  }, [checkoutRepoKey, loaded, worktreesKey, ignoredPatternsKey, refreshCheckoutsNow])
  useEffect(() => {
    void api.app.listAgents().then(setAgents, () => setAgents([]))
  }, [])
  useEffect(() => {
    setCollapsedGroups(loadAgentsGroupCollapsed(repoKey))
  }, [repoKey])
  useEffect(() => {
    if (!checkouts) return
    const pruned = prunePinnedWorktrees(pinnedWorktrees, checkouts)
    if (pruned !== pinnedWorktrees) {
      void useApp.getState().setRepoPinnedWorktrees(repoKey, pruned)
    }
  }, [checkouts, pinnedWorktrees, repoKey])

  const isCurrent = (checkout: CheckoutSummary) => samePath(checkout.path, repoPath)
  // This tab's own checkout is addressed by the path the tab opened with, which matches `tab.cwd` when omitted.
  const targetPathOf = (checkout: CheckoutSummary) => (isCurrent(checkout) ? repoPath : checkout.path)
  const sessionsFor = (checkout: CheckoutSummary) => sessions[pathKey(checkout.path)] ?? []
  const hasRunningAgent = (checkout: CheckoutSummary) =>
    sessionsFor(checkout).some(({ tab }) => isRunningAgentSession(tab)) ||
    Object.values(runningChats).some((chat) => isSameOrSubpath(chat.cwd, checkout.path) && !chat.waitingApproval)
  const hasAttentionAgent = (checkout: CheckoutSummary) =>
    sessionsFor(checkout).some(({ tab }) => isAttentionAgentSession(tab)) ||
    Object.values(runningChats).some((chat) => isSameOrSubpath(chat.cwd, checkout.path) && chat.waitingApproval)
  const hasStoppedAgent = (checkout: CheckoutSummary) => sessionsFor(checkout).some(({ tab }) => isStoppedAgentSession(tab))
  const statusContext = (checkout: CheckoutSummary): WorktreeStatusContext => ({
    hasRunningAgent: hasRunningAgent(checkout),
    hasAttentionAgent: hasAttentionAgent(checkout),
    hasStoppedAgent: hasStoppedAgent(checkout),
    hasMergedPullRequest: (checkout.branch ? pullRequests.get(checkout.branch)?.state : undefined) === 'merged',
  })
  const pausedFor = (checkout: CheckoutSummary): SavedAgentSession[] => {
    if (checkout.missing) return []
    const live = sessionsFor(checkout)
    return savedAgentSessions.filter(
      (saved) =>
        samePath(saved.cwd, checkout.path) &&
        !live.some(({ tab }) => tab.agent?.id === saved.agentId && tab.agent?.sessionId === saved.sessionId),
    )
  }
  const starter = defaultAgent(agents)
  void settingsAgent

  // The card selected is the one whose session is on show in the terminal panel; else this tab's own checkout.
  const shownSession = terminalOpen
    ? Object.values(sessions)
        .flat()
        .find(({ tab, repoPath: holder, cwd }) => samePath(holder, repoPath) && samePath(cwd, repoPath) && tab.id === activeTerminal)
    : undefined
  const isSelected = (checkout: CheckoutSummary) => (shownSession ? samePath(shownSession.cwd, checkout.path) : isCurrent(checkout))
  const selectedPath = shownSession ? shownSession.cwd : repoPath
  const selectedKey = pathKey(selectedPath)

  /** Open the session's worktree checkout and show its terminal there. */
  const showSession = (session: AgentSession, missing = false) => {
    void focusAgentTerminal(session.tab.id, { preferredCwd: session.cwd, skipOpenCwd: missing })
  }
  /** Open the checkout and show its latest session, or switch to the checkout itself. */
  const select = (checkout: CheckoutSummary) => {
    const session = sessionsFor(checkout).at(-1)
    if (session) showSession(session, checkout.missing)
    else if (isCurrent(checkout)) store.setState({ terminalOpen: false })
    else if (!checkout.missing) void useApp.getState().openRepo(checkout.path)
  }
  const remove = async (checkout: CheckoutSummary, deleteBranchToo: boolean) => {
    const mainPath = store.getState().worktrees.find((item) => item.isMain)?.path ?? store.getState().info?.mainWorktreePath ?? repoPath
    const removingCurrent = samePath(checkout.path, repoPath)
    const worktree: Worktree = {
      path: checkout.path,
      name: checkout.name,
      // A detached HEAD has no branch, and is removed all the same.
      ...(checkout.branch ? { branch: checkout.branch } : {}),
      sha: checkout.sha,
      isMain: false,
      isBare: false,
      locked: checkout.locked,
      prunable: checkout.missing,
    }
    const removed =
      deleteBranchToo && checkout.branch
        ? await removeWorktreeAndDeleteBranch(store, worktree, checkout.branch)
        : await removeWorktree(store, worktree)
    const targetRepo = removingCurrent ? mainPath : repoPath
    const left = await api.git.worktrees(targetRepo)
    const gone = removed || !left.some((item) => samePath(item.path, checkout.path))
    if (gone) {
      useApp.getState().dismissSavedAgentSessionsForCwd(checkout.path)
      void api.chat
        .deleteForCwd(checkout.path, {
          mainCwd: mainPath,
          ...(checkout.branch ? { branch: checkout.branch } : {}),
          worktreeName: checkout.name,
        })
        .catch(() => undefined)
      useRunningChats.getState().clearForCwd(checkout.path)
      if (isWorktreePinned(pinnedWorktrees, checkout.path)) {
        const next = withoutPinnedWorktree(pinnedWorktrees, checkout.path)
        void useApp.getState().setRepoPinnedWorktrees(repoKey, next)
      }
    }
    if (!removingCurrent) await refreshCheckoutsNow({ force: true })
  }
  const lock = async (checkout: CheckoutSummary, locked: boolean) => {
    try {
      await api.git.setWorktreeLocked(repoPath, checkout.path, locked)
      await refreshCheckoutsNow({ force: true })
    } catch (cause) {
      toast('error', locked ? 'The worktree could not be locked' : 'The worktree could not be unlocked', errorMessage(cause))
    }
  }

  const togglePin = (checkout: CheckoutSummary) => {
    if (checkout.isMain) return
    const next = isWorktreePinned(pinnedWorktrees, checkout.path)
      ? withoutPinnedWorktree(pinnedWorktrees, checkout.path)
      : withPinnedWorktree(pinnedWorktrees, checkout.path)
    void useApp.getState().setRepoPinnedWorktrees(repoKey, next)
  }

  const attentionCount = (checkouts ?? []).filter((checkout) => needsAttention(checkout, statusContext(checkout))).length
  const totalIgnored = (checkouts ?? []).reduce((sum, checkout) => sum + checkout.ignoredUntrackedCount, 0)

  const wanted = (checkout: CheckoutSummary) => {
    if (filter === 'current') return isCurrent(checkout)
    if (filter === 'attention') return needsAttention(checkout, statusContext(checkout))
    if (filter === 'sessions') return sessionsFor(checkout).length > 0 || pausedFor(checkout).length > 0
    if (filter === 'changes') {
      return checkout.trackedChanged + visibleUntrackedCount(checkout, showIgnoredArtifacts) + checkout.unpushed + checkout.ahead + checkout.behind > 0
    }
    return true
  }
  const compiledFilter = useMemo(() => compileFilterExpression(query, { regex: regexMode }), [query, regexMode])
  const ordered = orderPinnedWorktrees(checkouts ?? [], pinnedWorktrees)
  const shown = ordered.filter(
    (checkout) =>
      wanted(checkout) &&
      (!compiledFilter.active ||
        compiledFilter.matches(
          checkout.branch ?? undefined,
          baseName(checkout.path),
          ...sessionsFor(checkout).flatMap(({ tab }) => [tab.agent?.sessionName, tab.agent?.name]),
          ...pausedFor(checkout).flatMap((saved) => [saved.sessionName, saved.agentName]),
        )),
  )
  const pinnedShown = shown.filter((checkout) => isWorktreePinned(pinnedWorktrees, checkout))
  const unpinnedShown = shown.filter((checkout) => !isWorktreePinned(pinnedWorktrees, checkout))
  const groupOf = (checkout: CheckoutSummary) => worktreeGroup(checkout, statusContext(checkout))
  const attentionUnpinned = unpinnedShown.filter((checkout) => groupOf(checkout) === 'attention')
  const runningUnpinned = unpinnedShown.filter((checkout) => groupOf(checkout) === 'running')
  const settledUnpinned = unpinnedShown.filter((checkout) => groupOf(checkout) === 'settled')
  const showSmartGroups = filter !== 'attention' && unpinnedShown.length > 0

  const selectedCheckout = checkouts?.find((checkout) => samePath(checkout.path, selectedPath))
  const selectedGroup: keyof AgentsGroupCollapsed | null =
    selectedCheckout !== undefined && !isWorktreePinned(pinnedWorktrees, selectedCheckout) ? groupOf(selectedCheckout) : null

  useLayoutEffect(() => {
    if (prevSelectedKey.current !== selectedKey) {
      const changed = prevSelectedKey.current !== null
      prevSelectedKey.current = selectedKey
      userScrolled.current = false
      if (changed && selectedGroup && collapsedGroups[selectedGroup]) {
        setCollapsedGroups((current) => {
          if (!current[selectedGroup]) return current
          const next = { ...current, [selectedGroup]: false }
          saveAgentsGroupCollapsed(repoKey, next)
          return next
        })
        return
      }
    }
    if (userScrolled.current) return
    const container = cardsRef.current
    if (!container || container.clientHeight === 0) return
    const card = container.querySelector<HTMLElement>('.og-wtcard--selected')
    if (!card) return
    const containerRect = container.getBoundingClientRect()
    const cardRect = card.getBoundingClientRect()
    const nextTop = scrollTopForCard(
      {
        top: containerRect.top,
        bottom: containerRect.bottom,
        clientHeight: container.clientHeight,
        scrollTop: container.scrollTop,
        scrollHeight: container.scrollHeight,
      },
      {
        top: cardRect.top,
        bottom: cardRect.bottom,
        height: cardRect.height,
      },
    )
    if (nextTop !== null) {
      container.scrollTop = nextTop
    }
    expectedScrollTop.current = container.scrollTop
  }, [selectedKey, checkouts, pullRequests, filter, query, collapsedGroups, pinnedWorktrees, selectedGroup, repoKey])

  const renderCard = (checkout: CheckoutSummary) => {
    const context = statusContext(checkout)
    return (
      <WorktreeCard
        key={checkout.path}
        checkout={checkout}
        sessions={sessionsFor(checkout)}
        paused={pausedFor(checkout)}
        pullRequest={checkout.branch ? pullRequests.get(checkout.branch) : undefined}
        forge={forge}
        selected={isSelected(checkout)}
        pinned={isWorktreePinned(pinnedWorktrees, checkout)}
        settled={isSettled(checkout, context)}
        settledIndicator={worktreeSettledIndicator(checkout, context)}
      showIgnoredArtifacts={showIgnoredArtifacts}
      isCurrent={isCurrent(checkout)}
      agents={agents}
      onSelect={() => select(checkout)}
      onSelectSession={(session) => showSession(session, checkout.missing)}
      onRenameSession={(session) => {
        const holderStore = useApp.getState().repoStores[session.repoPath]
        if (holderStore) void renameAgentSession(holderStore, session.tab.id)
      }}
      onCloseSession={(session) => {
        const holderStore = useApp.getState().repoStores[session.repoPath]
        if (holderStore) closeTerminal(holderStore, session.tab.id)
      }}
      onResume={(saved) => void resumeAgentSession(store, saved)}
      onRenamePaused={(saved) => void renameSavedAgentSession(saved)}
      onDismissPaused={(saved) => useApp.getState().dismissSavedAgentSession(saved.id)}
      onStart={(agent) => void startAgentIn(store, targetPathOf(checkout), agent)}
      onOpen={() => void useApp.getState().openRepo(checkout.path)}
      canFindInGraph={resolveWorktreeSha({ worktrees, branches }, checkout) !== ''}
      onFindInGraph={() => void findWorktreeInCommitGraph(store, checkout)}
      onOpenTerminal={() => openInTerminal(targetPathOf(checkout))}
      onOpenPullRequest={(pr) => openProposal(store, pr, forge)}
      onCreatePullRequest={() => {
        if (checkout.branch) void pushAndCreatePullRequest(store, checkout.branch)
      }}
      onTogglePin={() => togglePin(checkout)}
      onAddToChat={() =>
        addWorktreeToChat(store, {
          path: targetPathOf(checkout),
          name: checkout.name,
          ...(checkout.branch ? { branch: checkout.branch } : {}),
          sha: checkout.sha,
          isMain: checkout.isMain,
        })
      }
      onRemove={(also) => void remove(checkout, also)}
      onLock={(locked) => void lock(checkout, locked)}
    />
    )
  }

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
          icon={History}
          label="CLI Sessions"
          tip="CLI Sessions: browse all recorded CLI agent sessions and transcripts"
          size="sm"
          onClick={() => useApp.getState().showCliSessions()}
          data-testid="agents-cli-sessions"
        />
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
          label="Agent chat"
          tip="Open agent chat for this checkout"
          size="sm"
          active={chatOpen}
          onClick={() => store.getState().toggleChat()}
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
          tip={filter === 'attention' ? `Needs attention (${attentionCount})` : FILTERS.find(([value]) => value === filter)?.[1]}
          size="sm"
          className={cx(filter !== 'all' && 'og-btn--on')}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            openMenuAt(rect.left, rect.bottom + 2, [
              ...FILTERS.map(([value, label]) => ({
                label: value === 'attention' ? `${label} (${attentionCount})` : label,
                checked: filter === value,
                onSelect: () => setFilter(value),
              })),
              { type: 'separator' },
              {
                label: 'Show ignored artifacts',
                checked: showIgnoredArtifacts,
                onSelect: () => setShowIgnoredArtifacts(!showIgnoredArtifacts),
              },
              {
                label: 'Configure ignored patterns…',
                onSelect: () => useApp.getState().showPreferences('agents'),
              },
            ])
          }}
          data-testid="agents-filter"
        />
      </div>
      {plugins && <AgentPluginsPopover onClose={() => setPlugins(false)} />}
      {searching && (
        <>
          <div className="og-agents__search">
            <input
              className={cx('og-input', compiledFilter.error && 'og-input--invalid')}
              autoFocus
              placeholder={regexMode ? 'Regex filter…' : 'Filter worktrees…'}
              aria-label="Worktree name"
              aria-invalid={Boolean(compiledFilter.error) || undefined}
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
            <button
              type="button"
              className={cx('og-wip__filter-toggle', regexMode && 'og-wip__filter-toggle--active')}
              data-testid="agents-filter-regex"
              aria-label="Use regular expression"
              aria-pressed={regexMode}
              data-tip="Use regular expression (glob like feat/* and /regex/i also work)"
              onClick={() => setRegexMode((value) => !value)}
            >
              <Regex aria-hidden />
            </button>
          </div>
          {compiledFilter.error && (
            <div className="og-agents__search-error" role="status" data-testid="agents-filter-error">
              Invalid regular expression: {compiledFilter.error}
            </div>
          )}
        </>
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
      <div className="og-agents__filterbar">
        <button
          type="button"
          className={cx(
            'og-agents__chip',
            filter === 'attention' && 'og-agents__chip--active',
            attentionCount > 0 && 'og-agents__chip--has-items',
          )}
          aria-pressed={filter === 'attention'}
          data-testid="agents-attention-filter"
          onClick={() => setFilter(filter === 'attention' ? 'all' : 'attention')}
        >
          Needs attention ({attentionCount})
        </button>
        {(totalIgnored > 0 || showIgnoredArtifacts) && (
          <button
            type="button"
            className={cx('og-agents__chip og-agents__chip--muted', showIgnoredArtifacts && 'og-agents__chip--active')}
            aria-pressed={showIgnoredArtifacts}
            data-testid="agents-show-ignored"
            data-tip="Include ignored artifact directories in untracked file counts"
            onClick={() => setShowIgnoredArtifacts(!showIgnoredArtifacts)}
          >
            Show ignored artifacts
          </button>
        )}
      </div>
      <div
        ref={cardsRef}
        className="og-agents__cards"
        data-testid="agents-cards"
        onScroll={(event) => {
          if (Math.abs(event.currentTarget.scrollTop - expectedScrollTop.current) > 1) {
            userScrolled.current = true
          }
        }}
      >
        {error && <div className="og-side__note">{error}</div>}
        {!error && !checkouts && <div className="og-side__note">Looking at the worktrees…</div>}
        {checkouts && shown.length === 0 && <div className="og-side__note">No worktree matches.</div>}
        {pinnedShown.map(renderCard)}
        {pinnedShown.length > 0 && unpinnedShown.length > 0 && <div className="og-agents__pin-divider" role="separator" />}
        {showSmartGroups ? (
          <>
            {attentionUnpinned.length > 0 && (
              <>
                <button
                  type="button"
                  className="og-agents__group-header og-agents__group-header--attention"
                  aria-expanded={!collapsedGroups.attention}
                  data-testid="agents-attention-group"
                  onClick={() => toggleCollapsedGroup('attention')}
                >
                  {collapsedGroups.attention ? (
                    <ChevronRight className="og-agents__group-chevron" aria-hidden />
                  ) : (
                    <ChevronDown className="og-agents__group-chevron" aria-hidden />
                  )}
                  <span>Needs attention ({attentionUnpinned.length})</span>
                </button>
                {!collapsedGroups.attention && attentionUnpinned.map(renderCard)}
              </>
            )}
            {runningUnpinned.length > 0 && (
              <>
                <button
                  type="button"
                  className="og-agents__group-header og-agents__group-header--running"
                  aria-expanded={!collapsedGroups.running}
                  data-testid="agents-running-group"
                  onClick={() => toggleCollapsedGroup('running')}
                >
                  {collapsedGroups.running ? (
                    <ChevronRight className="og-agents__group-chevron" aria-hidden />
                  ) : (
                    <ChevronDown className="og-agents__group-chevron" aria-hidden />
                  )}
                  <span>Running ({runningUnpinned.length})</span>
                </button>
                {!collapsedGroups.running && runningUnpinned.map(renderCard)}
              </>
            )}
            {settledUnpinned.length > 0 && (
              <>
                <button
                  type="button"
                  className="og-agents__group-header og-agents__group-header--settled"
                  aria-expanded={!collapsedGroups.settled}
                  data-testid="agents-settled-group"
                  onClick={() => toggleCollapsedGroup('settled')}
                >
                  {collapsedGroups.settled ? (
                    <ChevronRight className="og-agents__group-chevron" aria-hidden />
                  ) : (
                    <ChevronDown className="og-agents__group-chevron" aria-hidden />
                  )}
                  <span>Settled ({settledUnpinned.length})</span>
                </button>
                {!collapsedGroups.settled && settledUnpinned.map(renderCard)}
              </>
            )}
          </>
        ) : (
          unpinnedShown.map(renderCard)
        )}
      </div>
    </div>
  )
}
