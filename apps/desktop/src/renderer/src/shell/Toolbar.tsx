import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Bot,
  BotMessageSquare,
  ChevronDown,
  ChevronRight,
  Command,
  Ellipsis,
  Files,
  FolderGit2,
  FolderTree,
  Download,
  GitBranch,
  GitGraph,
  House,
  MessageSquare,
  Plus,
  Redo2,
  Search,
  Terminal,
  Trash2,
  TriangleAlert,
  Undo2,
  Upload,
  X,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { Worktree } from '@opengit/core'
import type { EditorInfo, TerminalInfo } from '@shared/types'
import { resolveRepoDisplayName } from '@shared/settings'
import { CUSTOM_TERMINAL, customTerminalLabel } from '@shared/terminals'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { addTerminal, checkout, createBranch, forcePush, openBranchCleanup, openInEditor, openInTerminal, pull, push, startAgentSession, stashApply, stashDrop, stashSave, terminalCommand } from '@renderer/state/actions'
import { openProposal } from '@renderer/state/actions/github'
import { undoLast, redoLast } from '@renderer/state/actions/history'
import { fetch } from '@renderer/state/actions/remote'
import { openRepositoryContextMenu, openRepositoryDropdown } from '@renderer/state/actions/repoContextMenu'
import { cloneRepository, initRepository, openRepository } from '@renderer/state/actions/repository'
import { addWorktree } from '@renderer/state/actions/worktrees'
import { useForge } from '@renderer/state/forge'
import { useRepoPullRequests } from '@renderer/state/graphGitHub'
import { isWorktreeTerminal, rebasingBranch, useRepo, useRepoStore } from '@renderer/state/repoStore'
import { requestCommitGraphSearch, toggleCommitGraph } from '@renderer/state/actions/graphPane'
import { openDropdown, useUi, type MenuItem } from '@renderer/state/uiStore'
import { deriveRepoVisibility } from '@renderer/util/repoLayout'
import { shouldCollapseToolbarActions } from './toolbarOverflow'
import { Spinner, shortcutLabel } from '@renderer/ui/Misc'
import { PullRequestPill } from '@renderer/ui/PullRequestPill'
import { TargetConflictIndicator } from './TargetConflictIndicator'
import { cx } from '@renderer/util/cx'
import { baseName } from '@renderer/util/format'
import { samePath } from '@renderer/util/paths'
import { platform } from '@renderer/util/platform'
import { openFuzzy } from '@renderer/views/FuzzyFinder'

interface ToolProps {
  icon: LucideIcon
  label: string
  tip?: string
  onClick: () => void
  disabled?: boolean
  /** Pressed toggle state, for buttons that open and close a panel. */
  active?: boolean
  /** Optional subtle corner dot badge (e.g. unread messages or busy background run). */
  badge?: 'unread' | 'busy'
  testId?: string
  /** More options, shown by the button's arrow when `arrow` is set, and on right-click either way. */
  items?: MenuItem[]
  arrow?: boolean
}

/** A toolbar button with its name written above its icon, and its other options on an arrow or a right-click. */
function Tool({ icon: Icon, label, tip, onClick, disabled, active, badge, testId, items, arrow }: ToolProps) {
  const menu = (event: MouseEvent<HTMLElement>) => {
    if (!items || disabled) return
    event.preventDefault()
    openDropdown(event.currentTarget, items)
  }
  return (
    <span className={cx('og-tool', disabled && 'og-tool--disabled')} onContextMenu={menu}>
      <button
        type="button"
        className={cx('og-tool__main', active && 'og-tool__main--active')}
        aria-label={label}
        aria-pressed={active}
        data-tip={tip ?? label}
        data-testid={testId}
        disabled={disabled}
        onClick={onClick}
      >
        <span className="og-tool__label">{label}</span>
        <Icon className="og-tool__icon" aria-hidden />
        {badge && (
          <span
            className={cx('og-tool__badge', badge === 'busy' && 'og-tool__badge--busy')}
            data-testid={testId ? `${testId}-badge` : undefined}
            data-badge={badge}
            aria-hidden
          />
        )}
      </button>
      {arrow && items && (
        <button
          type="button"
          className="og-tool__arrow"
          aria-label={`${label} options`}
          data-tip={`${label} options`}
          disabled={disabled}
          onClick={(event) => openDropdown(event.currentTarget, items)}
        >
          <ChevronDown aria-hidden />
        </button>
      )}
    </span>
  )
}

/** A name with what it names written small above it, opening a menu to change it: the repository, the branch. */
function Picker({
  caption,
  value,
  tip,
  items,
  onOpen,
  onContextMenu,
  testId,
}: {
  caption: string
  value: string
  tip: string
  items?: MenuItem[]
  onOpen?: (anchor: HTMLElement) => void
  onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void
  testId: string
}) {
  return (
    <button
      type="button"
      className="og-picker"
      aria-label={`${caption}: ${value}`}
      data-tip={tip}
      data-testid={testId}
      onClick={(event) => (onOpen ? onOpen(event.currentTarget) : openDropdown(event.currentTarget, items ?? []))}
      onContextMenu={onContextMenu}
    >
      <span className="og-picker__caption">{caption}</span>
      <span className="og-picker__value">
        <span className="og-picker__name">{value}</span>
        <ChevronDown className="og-picker__chevron" aria-hidden />
      </span>
    </button>
  )
}

/** The open linked worktree: clicking it switches worktrees, and its close button returns to the main checkout. */
function WorktreePicker({
  value,
  tip,
  items,
  onClose,
  closeTip,
}: {
  value: string
  tip: string
  items: MenuItem[]
  onClose?: () => void
  closeTip: string
}) {
  return (
    <span className="og-picker-wrap">
      <button
        type="button"
        className={cx('og-picker', onClose && 'og-picker--closable')}
        aria-label={`worktree: ${value}`}
        data-tip={tip}
        data-testid="toolbar-worktree"
        onClick={(event) => openDropdown(event.currentTarget, items)}
      >
        <span className="og-picker__caption">worktree</span>
        <span className="og-picker__value">
          <span className="og-picker__name">{value}</span>
          <ChevronDown className="og-picker__chevron" aria-hidden />
        </span>
      </button>
      {onClose && (
        <button
          type="button"
          className="og-picker__close"
          aria-label={`Close worktree ${value}`}
          data-tip={closeTip}
          data-testid="toolbar-worktree-close"
          onClick={onClose}
        >
          <X aria-hidden />
        </button>
      )}
    </span>
  )
}

interface RightToolSpec {
  id: string
  icon: LucideIcon
  label: string
  tip?: string
  shortcut?: string
  active?: boolean
  badge?: 'unread' | 'busy'
  testId?: string
  onClick: () => void
}

/** Actions for the open repository: which repository, worktree and branch, undo/redo, sync, branches, stash and tools. */
export function Toolbar() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const info = useRepo((state) => state.info)
  const worktrees = useRepo((state) => state.worktrees)
  const undoStack = useRepo((state) => state.undoStack)
  const redoStack = useRepo((state) => state.redoStack)
  const branches = useRepo((state) => state.branches)
  const tags = useRepo((state) => state.tags)
  const stashes = useRepo((state) => state.stashes)
  const remotes = useRepo((state) => state.remotes)
  const operation = useRepo((state) => state.operation)
  const centerView = useRepo((state) => state.view)
  const panelOpen = useRepo((state) => state.panelOpen)
  const explorerOpen = useRepo((state) => state.explorerOpen)
  const chatOpen = useRepo((state) => state.chatOpen)
  const repoTerminals = useRepo((state) => state.terminals)
  const terminalOpen = useRepo((state) => state.terminalOpen)
  const terminalMaximized = useRepo((state) => state.terminalMaximized)
  const botsOpen = useBots((state) => state.paneOpen)
  const graphHidden = useUi((state) => state.graphHidden)
  const hasWorktreeTerminals = repoTerminals.some((tab) => isWorktreeTerminal(tab, repoPath, worktrees))
  const { graphExposed } = deriveRepoVisibility({
    graphHidden,
    centerViewKind: centerView?.kind ?? null,
    panelOpen,
    explorerOpen,
    chatOpen,
    botsOpen,
    hasWorktreeTerminals,
    terminalOpen,
    terminalMaximized,
  })
  const bots = useBots((state) => state.bots)
  const hasBusyBot = bots.some((bot) => bot.busy)
  const unreadBotsCount = bots.reduce(
    (total, bot) => total + (bot.parentBotId === null && bot.unread > 0 ? bot.unread : 0),
    0,
  )
  const hasUnreadBot = unreadBotsCount > 0
  const botsBadge = hasBusyBot ? 'busy' : hasUnreadBot ? 'unread' : undefined
  const head = useRepo((state) => state.status?.head)
  const rebasing = useRepo(rebasingBranch)
  // HEAD off any branch, outside a stopped rebase (which detaches it without leaving its branch).
  const detached = head?.type === 'detached' && !rebasing
  const busy = useApp((state) => state.busy[repoPath])
  const progress = useApp((state) => state.progress[repoPath])
  const recentRepos = useApp((state) => state.recentRepos)
  const repoCommonDirs = useApp((state) => state.repoCommonDirs)
  const settings = useApp((state) => state.settings)
  const showPreferences = useApp((state) => state.showPreferences)
  const [terminals, setTerminals] = useState<TerminalInfo[]>([])
  const [editors, setEditors] = useState<EditorInfo[]>([])
  const [rightCollapsed, setRightCollapsed] = useState(false)
  const endRef = useRef<HTMLDivElement>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const progressRef = useRef<HTMLDivElement>(null)
  const actionsWidthRef = useRef(0)
  const overflowButtonRef = useRef<HTMLButtonElement>(null)
  const overflowAnchorRef = useRef<HTMLElement | null>(null)
  const openMenu = useUi((state) => state.menu)
  const overflowMenuOpen = Boolean(
    rightCollapsed && openMenu && overflowAnchorRef.current && openMenu.anchor === overflowAnchorRef.current,
  )

  const measureRightOverflow = useCallback(() => {
    const endEl = endRef.current
    if (!endEl) return
    const actionsEl = actionsRef.current
    if (actionsEl) {
      const measured = Math.max(actionsEl.scrollWidth, actionsEl.getBoundingClientRect().width)
      if (measured > 0) actionsWidthRef.current = measured
    }
    let progressWidth = 0
    const progressEl = progressRef.current
    if (progressEl) {
      const endStyle = getComputedStyle(endEl)
      const progressStyle = getComputedStyle(progressEl)
      const gap = parseFloat(endStyle.columnGap || endStyle.gap) || 0
      const margin = (parseFloat(progressStyle.marginLeft) || 0) + (parseFloat(progressStyle.marginRight) || 0)
      progressWidth = Math.max(progressEl.scrollWidth, progressEl.getBoundingClientRect().width) + margin + gap
    }
    const availableWidth = endEl.getBoundingClientRect().width || endEl.clientWidth
    const next = shouldCollapseToolbarActions({
      availableWidth,
      actionsWidth: actionsWidthRef.current,
      progressWidth,
    })
    setRightCollapsed((prev) => (prev === next ? prev : next))
  }, [])

  useLayoutEffect(() => {
    measureRightOverflow()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureRightOverflow())
    if (endRef.current) observer.observe(endRef.current)
    if (actionsRef.current) observer.observe(actionsRef.current)
    if (progressRef.current) observer.observe(progressRef.current)
    return () => observer.disconnect()
  }, [measureRightOverflow, rightCollapsed, busy, progress?.phase, progress?.percent])

  useEffect(() => {
    if (rightCollapsed) return
    const anchor = overflowAnchorRef.current
    if (anchor && useUi.getState().menu?.anchor === anchor) {
      useUi.getState().closeMenu()
    }
    overflowAnchorRef.current = null
  }, [rightCollapsed])

  useEffect(() => {
    return () => {
      const anchor = overflowAnchorRef.current
      if (anchor && useUi.getState().menu?.anchor === anchor) {
        useUi.getState().closeMenu()
      }
      overflowAnchorRef.current = null
    }
  }, [])

  useEffect(() => {
    void api.app.listTerminals().then(setTerminals)
    void api.app.listEditors().then(setEditors)
  }, [])

  const p = platform()
  const lastUndo = undoStack.at(-1)
  const lastRedo = redoStack.at(-1)
  // While a merge or rebase is stopped on conflicts, only its own controls apply.
  const locked = Boolean(operation)
  const latest = stashes[0]
  const branchName = rebasing ?? (head?.type === 'detached' ? head.sha.slice(0, 7) : (head?.name ?? ''))
  const { open: openPullRequests, byBranch: pullRequests } = useRepoPullRequests()
  const forge = useForge(repoPath)
  const activeOpenPr = !detached && branchName ? openPullRequests.get(branchName) : undefined
  const activePullRequest = !detached && branchName ? pullRequests.get(branchName) : undefined
  useEffect(() => {
    store.getState().setPullRequestBaseBranch(activeOpenPr?.base.ref ?? null)
  }, [store, activeOpenPr?.base.ref])
  const isLinkedWorktree = Boolean(info?.isLinkedWorktree)
  const mainRepoPath = info?.mainWorktreePath ?? repoPath
  const defaultRepoName = info?.name ?? baseName(mainRepoPath)
  const repoName = resolveRepoDisplayName(settings.repoAliases, {
    repoPath: mainRepoPath,
    commonDir: info?.commonDir,
    commonDirs: repoCommonDirs,
    fallbackName: defaultRepoName,
  })
  const worktreeName = baseName(repoPath)
  // In a linked worktree, hide the branch picker when the checked-out branch already has the worktree's name.
  const showBranchPicker = !isLinkedWorktree || (branchName !== '' && branchName !== worktreeName)

  const otherRecentRepos = recentRepos.filter((repo) => !samePath(repo.path, mainRepoPath) && !samePath(repo.path, repoPath))
  const toolbarRepoTarget = { repoPath: mainRepoPath, commonDir: info?.commonDir, fallbackName: defaultRepoName }
  const toolbarRepoExtraItems: MenuItem[] = [
    ...(otherRecentRepos.length > 0 ? [{ type: 'label' as const, label: 'Recent repositories' }] : []),
    ...otherRecentRepos.slice(0, 10).map((repo) => ({
      label: resolveRepoDisplayName(settings.repoAliases, {
        repoPath: repo.path,
        commonDirs: repoCommonDirs,
        fallbackName: repo.name,
      }),
      tip: repo.path,
      icon: <FolderGit2 />,
      onSelect: () => void useApp.getState().openRepo(repo.path),
    })),
    ...(otherRecentRepos.length > 0 ? [{ type: 'separator' as const }] : []),
    { label: 'Open repository…', shortcut: shortcutLabel('Mod+O', p), onSelect: () => void openRepository() },
    { label: 'Clone repository…', onSelect: () => void cloneRepository() },
    { label: 'Create repository…', onSelect: () => void initRepository() },
  ]
  const toolbarRepoMenuOptions = { store, includeOpen: false, extraItems: toolbarRepoExtraItems }

  const openableWorktrees = worktrees.filter((worktree) => !worktree.isBare)
  const mainWorktree = openableWorktrees.find((worktree) => worktree.isMain)
  const linkedWorktrees = openableWorktrees.filter((worktree) => !worktree.isMain)
  const worktreeLabel = (worktree: Worktree) => (worktree.branch && worktree.branch !== worktree.name ? `${worktree.name} (${worktree.branch})` : worktree.name)
  const worktreeItems: MenuItem[] = [
    ...(mainWorktree
      ? [
          {
            label: worktreeLabel(mainWorktree),
            icon: <House />,
            checked: samePath(mainWorktree.path, repoPath),
            onSelect: samePath(mainWorktree.path, repoPath) ? undefined : () => void useApp.getState().openRepo(mainWorktree.path),
          },
        ]
      : []),
    ...(mainWorktree && linkedWorktrees.length > 0 ? [{ type: 'separator' as const }] : []),
    ...(linkedWorktrees.length > 0 ? [{ type: 'label' as const, label: 'Worktrees' }] : []),
    ...linkedWorktrees.map((worktree) => {
      const current = samePath(worktree.path, repoPath)
      return {
        label: worktreeLabel(worktree),
        icon: <FolderTree />,
        checked: current,
        onSelect: current ? undefined : () => void useApp.getState().openRepo(worktree.path),
      }
    }),
    ...(openableWorktrees.length > 0 ? [{ type: 'separator' as const }] : []),
    { label: 'Add worktree…', icon: <Plus />, onSelect: () => void addWorktree(store) },
  ]

  const leaveWorktree = () => {
    const target = info?.mainWorktreePath
    if (!target) return
    void useApp.getState().openRepo(target)
  }

  const localBranches = branches.filter((branch) => branch.isLocal && !branch.isCurrent)
  const remoteBranches = branches.filter((branch) => branch.isRemote)
  const checkoutItems: MenuItem[] = [
    ...(localBranches.length > 0 ? [{ type: 'label' as const, label: 'Local' }] : []),
    ...localBranches.map((branch) => ({ label: branch.name, disabled: locked, onSelect: () => void checkout(store, branch.name) })),
    ...(remoteBranches.length > 0 ? [{ type: 'label' as const, label: 'Remote' }] : []),
    ...remoteBranches.map((branch) => ({
      label: branch.name,
      disabled: locked,
      onSelect: () => void checkout(store, branch.name, { createLocal: true }),
    })),
    ...(branches.length > 1 ? [{ type: 'separator' as const }] : []),
    { label: 'New branch…', icon: <GitBranch />, disabled: locked, onSelect: () => void createBranch(store) },
    { label: 'Clean up merged branches…', icon: <Trash2 />, disabled: locked, onSelect: () => openBranchCleanup(store) },
  ]

  const pullItems: MenuItem[] = [
    { label: remotes.length > 1 ? 'Fetch all remotes' : `Fetch ${remotes[0]?.name ?? 'remote'}`, shortcut: shortcutLabel('Mod+L', p), onSelect: () => void fetch(store) },
    { label: 'Fetch and prune deleted branches', onSelect: () => void fetch(store, { prune: true }) },
    { type: 'separator' },
    { label: 'Pull (merge)', onSelect: () => void pull(store, { rebase: false }) },
    { label: 'Pull (rebase)', onSelect: () => void pull(store, { rebase: true }) },
  ]

  const pushItems: MenuItem[] = [
    { label: 'Push', onSelect: () => void push(store) },
    { label: 'Force push…', danger: true, onSelect: () => void forcePush(store) },
    { type: 'separator' },
    { label: tags.length > 0 ? `Push ${tags.length === 1 ? tags[0].name : `${tags.length} tags`}` : 'Push tags', disabled: tags.length === 0, onSelect: () => void push(store, { tags: true }) },
  ]

  const stashItems: MenuItem[] = [
    { label: 'Save to stash…', onSelect: () => void stashSave(store) },
    { type: 'separator' },
    latest
      ? { label: `Apply ${latest.branch}: ${latest.message}`, onSelect: () => void stashApply(store, latest.index) }
      : { label: 'Apply latest stash', disabled: true },
    latest
      ? { label: 'Pop latest stash', onSelect: () => void stashApply(store, latest.index, { pop: true }) }
      : { label: 'Pop latest stash', disabled: true },
    latest
      ? { label: 'Drop latest stash', danger: true, onSelect: () => void stashDrop(store, latest.index) }
      : { label: 'Drop latest stash', disabled: true },
  ]

  const customConfigured = Boolean(settings.customTerminal.command.trim())
  const configuredTerminalLabel =
    settings.terminal === CUSTOM_TERMINAL
      ? customTerminalLabel(settings.customTerminal)
      : terminals.find((terminal) => terminal.id === settings.terminal)?.name ?? (settings.terminal || 'System default')

  const terminalItems: MenuItem[] = [
    { label: 'New agent session…', onSelect: () => void startAgentSession(store) },
    { label: 'New terminal', onSelect: () => void addTerminal(store) },
    { type: 'separator' },
    ...terminals.filter((terminal) => terminal.available).map((terminal) => ({
      label: terminal.id ? `Open in ${terminal.name}` : 'Open in default terminal',
      onSelect: () => openInTerminal(repoPath, terminal.id),
    })),
    ...(customConfigured
      ? [{ label: `Open in ${customTerminalLabel(settings.customTerminal)}`, onSelect: () => openInTerminal(repoPath, CUSTOM_TERMINAL) }]
      : []),
    { type: 'separator' },
    ...editors.filter((editor) => editor.available).map((editor) => ({
      label: editor.id ? `Open in ${editor.name}` : 'Open in default editor',
      onSelect: () => openInEditor(repoPath, editor.id),
    })),
    { type: 'separator' },
    { label: 'Configure terminals…', onSelect: () => showPreferences('tools') },
  ]

  const rightTools: RightToolSpec[] = [
    {
      id: 'graph',
      icon: GitGraph,
      label: 'Graph',
      tip: graphExposed
        ? `Hide commit graph (${shortcutLabel('Mod+Alt+G', p)})`
        : `Show commit graph (${shortcutLabel('Mod+Alt+G', p)})`,
      shortcut: shortcutLabel('Mod+Alt+G', p),
      active: graphExposed,
      testId: 'toolbar-graph',
      onClick: () => toggleCommitGraph(store),
    },
    {
      id: 'files',
      icon: Files,
      label: 'Files',
      tip: explorerOpen ? `Close file explorer (${shortcutLabel('Mod+Shift+E', p)})` : `Open file explorer (${shortcutLabel('Mod+Shift+E', p)})`,
      shortcut: shortcutLabel('Mod+Shift+E', p),
      active: explorerOpen,
      testId: 'toolbar-explorer',
      onClick: () => store.getState().toggleExplorer(),
    },
    {
      id: 'chat',
      icon: MessageSquare,
      label: 'Chat',
      tip: chatOpen ? 'Close agent chat' : 'Open agent chat',
      active: chatOpen,
      testId: 'toolbar-chat',
      onClick: () => store.getState().toggleChat(),
    },
    {
      id: 'bots',
      icon: BotMessageSquare,
      label: 'Bots',
      tip: botsOpen
        ? 'Close bots'
        : unreadBotsCount > 0
          ? `Open bots (${unreadBotsCount} unread)`
          : 'Open bots',
      active: botsOpen,
      badge: botsBadge,
      testId: 'toolbar-bots',
      onClick: () => useBots.getState().togglePane(),
    },
    {
      id: 'agent',
      icon: Bot,
      label: 'Agent',
      tip: 'Start an agent session',
      testId: 'toolbar-agent',
      onClick: () => void startAgentSession(store),
    },
    {
      id: 'actions',
      icon: Command,
      label: 'Actions',
      tip: `Actions: run a command or jump to a file (${shortcutLabel('Mod+p', p)})`,
      shortcut: shortcutLabel('Mod+P', p),
      onClick: () => openFuzzy(),
    },
    {
      id: 'search',
      icon: Search,
      label: 'Search',
      tip: `Search the commit history (${shortcutLabel('Mod+F', p)})`,
      shortcut: shortcutLabel('Mod+F', p),
      onClick: () => requestCommitGraphSearch(store),
    },
  ]

  const rightToolMenuItems: MenuItem[] = rightTools.map((tool) => {
    const Icon = tool.icon
    return {
      label: tool.label,
      icon: <Icon />,
      shortcut: tool.shortcut,
      checked: tool.active,
      onSelect: tool.onClick,
    }
  })

  const toggleOverflowMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget
    if (useUi.getState().menu?.anchor === anchor) {
      useUi.getState().closeMenu()
      return
    }
    overflowAnchorRef.current = anchor
    openDropdown(anchor, rightToolMenuItems)
  }

  return (
    <div className="og-toolbar" role="toolbar" aria-label="Repository actions">
      <div className="og-toolbar__start">
        <Picker
          caption="repository"
          value={repoName}
          tip={mainRepoPath}
          onOpen={(anchor) => void openRepositoryDropdown(anchor, toolbarRepoTarget, toolbarRepoMenuOptions)}
          onContextMenu={(event) => void openRepositoryContextMenu(event, toolbarRepoTarget, toolbarRepoMenuOptions)}
          testId="toolbar-repository"
        />
        {isLinkedWorktree && (
          <>
            <ChevronRight className="og-toolbar__crumb" aria-hidden />
            <WorktreePicker
              value={worktreeName}
              tip={repoPath}
              items={worktreeItems}
              onClose={info?.mainWorktreePath ? leaveWorktree : undefined}
              closeTip={`Close worktree and return to ${repoName}`}
            />
          </>
        )}
        {showBranchPicker && (
          <>
            <ChevronRight className="og-toolbar__crumb" aria-hidden />
            <Picker caption="branch" value={branchName} tip="Check out another branch" items={checkoutItems} testId="toolbar-branch" />
          </>
        )}
        <TargetConflictIndicator currentBranch={detached ? '' : branchName} locked={locked} />
        {activePullRequest && (
          <PullRequestPill
            pullRequest={activePullRequest}
            className="og-toolbar__pr"
            testId="toolbar-pr"
            onClick={() => openProposal(store, activePullRequest, forge)}
          />
        )}
        {detached && (
          <span className="og-toolbar__detached" role="status" data-testid="detached-head" data-tip="HEAD is not on a branch. Commits made here can be lost: check out a branch, or create one here.">
            <TriangleAlert aria-hidden />
            Detached HEAD
          </span>
        )}
      </div>

      <div className="og-toolbar__center">
        <Tool
          icon={Undo2}
          label="Undo"
          tip={lastUndo ? `Undo: ${lastUndo.label}\n${lastUndo.description}` : 'Nothing to undo'}
          disabled={!lastUndo}
          onClick={() => void undoLast(store)}
        />
        <Tool icon={Redo2} label="Redo" tip={lastRedo ? `Redo: ${lastRedo.label}` : 'Nothing to redo'} disabled={!lastRedo} onClick={() => void redoLast(store)} />
        <Tool icon={ArrowDownToLine} label="Pull" tip="Pull from the upstream branch" onClick={() => void pull(store)} items={pullItems} arrow disabled={locked} />
        <Tool icon={ArrowUpToLine} label="Push" tip="Push to the upstream branch (right-click for more)" onClick={() => void push(store)} items={pushItems} disabled={locked} />
        <Tool icon={GitBranch} label="Branch" tip={`Create a branch here (${shortcutLabel('Mod+B', p)})`} onClick={() => void createBranch(store)} disabled={locked} />
        <Tool icon={Download} label="Stash" tip="Stash the working tree changes (right-click for more)" onClick={() => void stashSave(store)} items={stashItems} disabled={locked} />
        <Tool
          icon={Upload}
          label="Pop"
          tip={latest ? `Pop the latest stash: ${latest.message}` : 'No stash to pop'}
          onClick={() => latest && void stashApply(store, latest.index, { pop: true })}
          disabled={locked || !latest}
        />
        <span className="og-toolbar__separator" />
        <Tool
          icon={Terminal}
          label="Terminal"
          tip={
            settings.terminalInApp
              ? `Show or hide the terminal (${shortcutLabel('Ctrl+`', p)})`
              : `Open in ${configuredTerminalLabel} (${shortcutLabel('Ctrl+`', p)})`
          }
          onClick={() => terminalCommand(store)}
          items={terminalItems}
          arrow
        />
      </div>

      <div className="og-toolbar__end" ref={endRef}>
        {busy && (
          <div className="og-progress" ref={progressRef} role="status" data-testid="busy-indicator">
            <Spinner />
            <span>{busy}…</span>
            {progress && progress.percent !== null && (
              <>
                <span className="og-progress__detail">
                  {progress.phase} {progress.percent}%
                </span>
                <span className="og-progress__bar">
                  <span className="og-progress__fill" style={{ width: `${progress.percent}%` }} />
                </span>
              </>
            )}
          </div>
        )}
        {rightCollapsed ? (
          <span className="og-tool">
            <button
              ref={overflowButtonRef}
              type="button"
              className={cx('og-tool__main', overflowMenuOpen && 'og-tool__main--active')}
              aria-label="More"
              aria-haspopup="menu"
              aria-expanded={overflowMenuOpen}
              data-tip="More tools"
              data-testid="toolbar-right-overflow"
              onClick={toggleOverflowMenu}
            >
              <span className="og-tool__label">More</span>
              <Ellipsis className="og-tool__icon" aria-hidden />
            </button>
          </span>
        ) : (
          <div className="og-toolbar__end-actions" ref={actionsRef}>
            {rightTools.map((tool) => (
              <Tool
                key={tool.id}
                icon={tool.icon}
                label={tool.label}
                tip={tool.tip}
                active={tool.active}
                badge={tool.badge}
                testId={tool.testId}
                onClick={tool.onClick}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
