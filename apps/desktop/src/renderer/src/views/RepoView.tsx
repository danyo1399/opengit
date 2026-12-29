import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { StoreApi } from 'zustand'
import { X } from 'lucide-react'
import type { CenterView, RepoState } from '@renderer/state/repoStore'
import { RepoContext, isWorktreeTerminal, useRepo, useRepoStore } from '@renderer/state/repoStore'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { useUi } from '@renderer/state/uiStore'
import { LeftPanel } from '@renderer/panels/LeftPanel'
import { OperationBanner } from '@renderer/panels/OperationBanner'
import { ConflictAlertBanner } from '@renderer/panels/ConflictAlertBanner'
import { CommitPanel } from '@renderer/panels/CommitPanel'
import { MultiCommitPanel } from '@renderer/panels/MultiCommitPanel'
import { RightPanel } from '@renderer/panels/RightPanel'
import { FileExplorerPanel } from '@renderer/panels/FileExplorerPanel'
import { Toolbar } from '@renderer/shell/Toolbar'
import { TerminalPanel } from '@renderer/components/terminal/TerminalPanel'
import { Button, IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { samePath } from '@renderer/util/paths'
import {
  clampPanelWidth,
  computeResizedPanelWidths,
  DEFAULT_PANEL_WIDTHS,
  deriveRepoVisibility,
  getRightPaneResizer,
  pickFillPane,
  pickFirstRightPane,
  type PanelSide,
} from '@renderer/util/repoLayout'
import { BlameView } from './BlameView'
import { BranchCleanupView } from './BranchCleanupView'
import { CompareView } from './CompareView'
import { CreateIssueView } from './CreateIssueView'
import { DiffPage } from './DiffPage'
import { IssueView } from './IssueView'
import { PullRequestView } from './PullRequestView'
import { WorkflowRunView } from './WorkflowRunView'
import { FileHistoryView } from './FileHistoryView'
import { FileView } from './FileView'
import { GraphView } from './GraphView'
import { MergeToolView } from './MergeToolView'
import { RebaseView } from './RebaseView'
import { LeftRail } from '@renderer/panels/LeftRail'
import { SearchView } from './SearchView'
import { TodoScanView } from './TodoScanView'
import { AgentChatView } from './AgentChatView'
import { BotsPane } from '@renderer/components/bots/BotsPane'
import '../styles/panels.css'
import '../styles/views.css'

const WIDTHS_KEY = 'opengit.panel-widths'
/** Views of a file or its changes: while one is open, the left panel folds away to give it the room. */
const FILE_VIEWS: ReadonlySet<string> = new Set(['diff', 'file', 'blame', 'history', 'merge', 'compare', 'branchCleanup', 'todoScan'])

export { clampPanelWidth }

export function readPanelWidths(): Record<PanelSide, number> {
  try {
    const saved = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? 'null') as Partial<Record<PanelSide, unknown>> | null
    return {
      left: typeof saved?.left === 'number' ? clampPanelWidth('left', saved.left) : DEFAULT_PANEL_WIDTHS.left,
      right: typeof saved?.right === 'number' ? clampPanelWidth('right', saved.right) : DEFAULT_PANEL_WIDTHS.right,
      explorer: typeof saved?.explorer === 'number' ? clampPanelWidth('explorer', saved.explorer) : DEFAULT_PANEL_WIDTHS.explorer,
      chat: typeof saved?.chat === 'number' ? clampPanelWidth('chat', saved.chat) : DEFAULT_PANEL_WIDTHS.chat,
      bots: typeof saved?.bots === 'number' ? clampPanelWidth('bots', saved.bots) : DEFAULT_PANEL_WIDTHS.bots,
    }
  } catch {
    return { ...DEFAULT_PANEL_WIDTHS }
  }
}

export function savePanelWidths(widths: Record<PanelSide, number>): void {
  try {
    localStorage.setItem(WIDTHS_KEY, JSON.stringify(widths))
  } catch {
    // Remembering widths is a convenience.
  }
}

/** The drag handle between a side panel and what sits beside it. */
export function Resizer({ side, label, testId, onResize }: { side: 'left' | 'right'; label?: string; testId?: string; onResize: (delta: number) => void }) {
  const lastX = useRef(0)
  const draggingRef = useRef(false)
  const [dragging, setDragging] = useState(false)
  const stop = () => {
    draggingRef.current = false
    setDragging(false)
  }
  return (
    <div
      className={cx('og-resizer', dragging && 'og-resizer--dragging')}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      data-testid={testId}
      onPointerDown={(event) => {
        event.preventDefault()
        lastX.current = event.clientX
        draggingRef.current = true
        setDragging(true)
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (!draggingRef.current) return
        // Dragging right widens the left panel and narrows the right ones.
        onResize((event.clientX - lastX.current) * (side === 'left' ? 1 : -1))
        lastX.current = event.clientX
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
    />
  )
}

/** A header bar with a close button for the views opened over the commit graph. */
export function ViewFrame({
  title,
  onBack,
  actions,
  aside,
  children,
  className,
}: {
  title: ReactNode
  /** Close the view, back to the graph. */
  onBack: () => void
  actions?: ReactNode
  aside?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <div className={cx('og-view', className)}>
      <header className="og-view__header">
        <div className="og-view__title">{title}</div>
        <div className="og-view__actions">{actions}</div>
        <IconButton icon={X} label="Close" tip="Close (Esc)" onClick={onBack} data-testid="close-view" />
      </header>
      <div className="og-view__body">
        {aside}
        <div className="og-view__main">{children}</div>
      </div>
    </div>
  )
}

function Center({ view }: { view: CenterView }) {
  switch (view.kind) {
    case 'graph':
      return <GraphView />
    case 'diff':
      // Keyed by what is diffed: opening another file from the file lists starts with that file selected.
      return (
        <DiffPage
          key={`${JSON.stringify(view.target)}:${view.path ?? ''}:${view.oldPath ?? ''}:${view.line ?? ''}`}
          target={view.target}
          path={view.path}
          oldPath={view.oldPath}
          title={view.title}
          line={view.line}
        />
      )
    case 'file':
      // Another file, or the same one at another commit, starts fresh.
      return <FileView key={`${view.rev ?? ''}:${view.path}`} path={view.path} rev={view.rev} line={view.line} editing={view.editing} />
    case 'blame':
      return <BlameView path={view.path} rev={view.rev} />
    case 'history':
      return <FileHistoryView path={view.path} />
    case 'merge':
      return <MergeToolView path={view.path} />
    case 'rebase':
      return <RebaseView onto={view.onto} steps={view.steps} />
    case 'compare':
      return <CompareView base={view.base} compare={view.compare} />
    case 'branchCleanup':
      return <BranchCleanupView target={view.target} />
    case 'todoScan':
      return <TodoScanView />
    case 'search':
      return <SearchView query={view} />
    case 'issue':
      // Keyed by source and reference: another issue starts with nothing of this one.
      return <IssueView key={`${view.tracker ?? 'forge'}:${view.key ?? view.number}`} number={view.number} issueKey={view.key} tracker={view.tracker} />
    case 'createIssue':
      return <CreateIssueView />
    case 'pullRequest':
      // Keyed by number: another pull request starts with nothing of this one.
      return <PullRequestView key={view.number} number={view.number} />
    case 'workflowRun':
      return <WorkflowRunView key={view.runId} runId={view.runId} initialRun={view.initialRun} />
  }
}

/** Everything shown for one open repository. */
export function RepoView({ store }: { store: StoreApi<RepoState> }) {
  return (
    <RepoContext.Provider value={store}>
      <RepoLayout />
    </RepoContext.Provider>
  )
}

function RepoLayout() {
  const store = useRepoStore()
  const loaded = useRepo((state) => state.loaded)
  const loadError = useRepo((state) => state.loadError)
  const name = useRepo((state) => state.info?.name ?? 'repository')
  const centerView = useRepo((state) => state.view)
  const inspected = useRepo((state) => state.inspected)
  const panelOpen = useRepo((state) => state.panelOpen)
  const explorerOpen = useRepo((state) => state.explorerOpen)
  const chatOpen = useRepo((state) => state.chatOpen)
  const botsOpen = useBots((state) => state.paneOpen)
  const selected = useRepo((state) => state.selected)
  const repoPath = useRepo((state) => state.path)
  const worktrees = useRepo((state) => state.worktrees)
  const terminals = useRepo((state) => state.terminals)
  const hasWorktreeTerminals = useMemo(
    () => terminals.some((tab) => isWorktreeTerminal(tab, repoPath, worktrees)),
    [terminals, repoPath, worktrees],
  )
  const terminalOpen = useRepo((state) => state.terminalOpen)
  const terminalMaximized = useRepo((state) => state.terminalMaximized)
  const graphHidden = useUi((state) => state.graphHidden)
  const graphSearchRequest = useUi((state) => state.graphSearchRequest)
  const { graphSuppressed, centerHidden, terminalIsMaximized } = deriveRepoVisibility({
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
  const fillPane = pickFillPane({ centerHidden, panelOpen, explorerOpen, chatOpen, botsOpen })
  const firstRightPane = pickFirstRightPane({ centerHidden, panelOpen, explorerOpen, chatOpen, botsOpen })
  const [widths, setWidths] = useState(readPanelWidths)
  const columnsRef = useRef<HTMLDivElement>(null)
  // Over the graph the left panel is open unless folded by hand, a choice that is kept. Over a file or
  // a diff it is folded, unless opened by hand; that lasts until the view closes.
  const fileView = centerView !== null && FILE_VIEWS.has(centerView.kind)
  const collapsedByHand = useUi((state) => state.leftPanelCollapsed)
  const setCollapsedByHand = useUi((state) => state.setLeftPanelCollapsed)
  const leftPanelForceExpand = useUi((state) => state.leftPanelForceExpand)
  const clearLeftPanelForceExpand = useUi((state) => state.clearLeftPanelForceExpand)
  const matchesForceExpand =
    leftPanelForceExpand !== null && (!leftPanelForceExpand.repoPath || samePath(leftPanelForceExpand.repoPath, repoPath))
  const [overFileView, setOverFileView] = useState<boolean | null>(() => (matchesForceExpand && fileView ? false : null))
  useEffect(() => {
    if (!fileView) setOverFileView(null)
  }, [fileView])
  useEffect(() => {
    if (!loaded || !matchesForceExpand || !leftPanelForceExpand) return
    if (fileView) setOverFileView(false)
    clearLeftPanelForceExpand(leftPanelForceExpand.id)
  }, [loaded, matchesForceExpand, leftPanelForceExpand, fileView, clearLeftPanelForceExpand])
  useEffect(() => {
    if (!loaded || !graphSearchRequest) return
    if (graphSearchRequest.repoPath && !samePath(graphSearchRequest.repoPath, repoPath)) return
    const state = store.getState()
    if (state.view && state.view.kind !== 'graph') state.closeView()
    if (state.terminalMaximized) store.setState({ terminalMaximized: false })
  }, [loaded, graphSearchRequest, repoPath, store])
  const leftCollapsed = fileView ? (overFileView ?? true) : collapsedByHand
  const setLeftCollapsed = (collapsed: boolean) => {
    if (fileView) {
      setOverFileView(collapsed)
      return
    }
    setCollapsedByHand(collapsed)
  }
  // The shortcut that folds the panel away or opens it again; the count seen at mount is not a request.
  const leftToggles = useUi((state) => state.leftPanelToggles)
  const seenToggles = useRef(leftToggles)
  useEffect(() => {
    if (leftToggles === seenToggles.current) return
    seenToggles.current = leftToggles
    setLeftCollapsed(!leftCollapsed)
  })
  // Focusing the left filter expands the panel if it was folded away.
  const leftFilterRequests = useUi((state) => state.leftFilterRequests)
  const seenFilterRequests = useRef(leftFilterRequests)
  useEffect(() => {
    if (leftFilterRequests === seenFilterRequests.current) return
    seenFilterRequests.current = leftFilterRequests
    if (leftCollapsed) setLeftCollapsed(false)
  })
  const { closeTab, activeTabId } = useApp.getState()

  const resize = (side: PanelSide) => (delta: number) =>
    setWidths((current) => {
      const next = computeResizedPanelWidths({
        side,
        delta,
        current,
        containerWidth: columnsRef.current?.clientWidth,
        leftCollapsed,
        panelOpen,
        explorerOpen,
        chatOpen,
        botsOpen,
        centerHidden,
        fillPane,
      })
      if (next !== current) savePanelWidths(next)
      return next
    })

  if (!loaded) {
    return (
      <div className="og-repo" data-testid="repo-view">
        <Toolbar />
        <div className="og-loading">
          <Spinner />
          Opening {name}…
        </div>
      </div>
    )
  }

  const view = centerView ?? { kind: 'graph' as const }
  const detailsResizer = getRightPaneResizer('right', { centerHidden, fillPane })
  const explorerResizer = getRightPaneResizer('explorer', { centerHidden, fillPane })
  const chatResizer = getRightPaneResizer('chat', { centerHidden, fillPane })
  const botsResizer = getRightPaneResizer('bots', { centerHidden, fillPane })

  return (
    <div className="og-repo" data-testid="repo-view">
      <Toolbar />
      <OperationBanner />
      <ConflictAlertBanner />
      {loadError ? (
        <div className="og-load-error" role="alert">
          <div className="og-empty__title">The repository could not be read</div>
          <div className="selectable og-muted">{loadError}</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button onClick={() => void store.getState().refresh('refs')}>Try again</Button>
            <Button onClick={() => void closeTab(activeTabId ?? '')}>Close tab</Button>
          </div>
        </div>
      ) : (
        <div className="og-repo__columns" ref={columnsRef}>
          {leftCollapsed ? (
            <LeftRail onExpand={() => setLeftCollapsed(false)} />
          ) : (
            <>
              <div className="og-repo__pane" style={{ width: widths.left }}>
                <LeftPanel onCollapse={() => setLeftCollapsed(true)} />
              </div>
              <Resizer side="left" label="Resize left panel" testId="left-resizer" onResize={resize('left')} />
            </>
          )}
          <main
            className={cx(
              'og-repo__center',
              centerHidden && 'og-repo__center--hidden',
              terminalIsMaximized && 'og-repo__center--terminal-max',
            )}
            data-testid="repo-center"
          >
            {!graphSuppressed && <Center view={view} />}
            {/* It stays in place while hidden, so that a shell's output is not lost. */}
            {hasWorktreeTerminals && <TerminalPanel hidden={!terminalOpen} fillCenter={graphSuppressed} />}
          </main>
          {/* Closed until a row of the graph is clicked. */}
          {panelOpen && (
            <>
              {detailsResizer?.placement === 'before' && (
                <Resizer side={detailsResizer.side} label="Resize details panel" testId="details-resizer" onResize={resize(detailsResizer.target)} />
              )}
              <div
                className={cx(
                  'og-repo__pane og-repo__pane--details',
                  fillPane === 'right' && 'og-repo__pane--fill',
                  firstRightPane === 'right' && 'og-repo__pane--adjacent-left',
                )}
                style={fillPane === 'right' ? undefined : { width: widths.right }}
                data-testid="details-panel"
              >
                {/* Keyed by commit: another one starts with its own parent, explanation and files. */}
                {/* Several commits selected show the changes across them. */}
                {inspected && selected.length > 1 ? (
                  <MultiCommitPanel shas={selected} />
                ) : inspected ? (
                  <CommitPanel key={inspected} sha={inspected} />
                ) : (
                  <RightPanel />
                )}
              </div>
              {detailsResizer?.placement === 'after' && (
                <Resizer side={detailsResizer.side} label="Resize details panel" testId="details-resizer" onResize={resize(detailsResizer.target)} />
              )}
            </>
          )}
          {/* File explorer panel, toggled from the top-right Files button. */}
          {explorerOpen && (
            <>
              {explorerResizer?.placement === 'before' && (
                <Resizer side={explorerResizer.side} label="Resize file explorer" testId="explorer-resizer" onResize={resize(explorerResizer.target)} />
              )}
              <div
                className={cx(
                  'og-repo__pane og-repo__pane--explorer',
                  fillPane === 'explorer' && 'og-repo__pane--fill',
                  firstRightPane === 'explorer' && 'og-repo__pane--adjacent-left',
                )}
                style={fillPane === 'explorer' ? undefined : { width: widths.explorer }}
                data-testid="explorer-panel"
              >
                <FileExplorerPanel onClose={() => store.getState().toggleExplorer(false)} />
              </div>
              {explorerResizer?.placement === 'after' && (
                <Resizer side={explorerResizer.side} label="Resize file explorer" testId="explorer-resizer" onResize={resize(explorerResizer.target)} />
              )}
            </>
          )}
          {/* Second right panel: built-in agent chat, toggled from the top-right toolbar. */}
          {chatOpen && (
            <>
              {chatResizer?.placement === 'before' && (
                <Resizer side={chatResizer.side} label="Resize agent chat" testId="chat-resizer" onResize={resize(chatResizer.target)} />
              )}
              <div
                className={cx(
                  'og-repo__pane og-repo__pane--chat',
                  fillPane === 'chat' && 'og-repo__pane--fill',
                  firstRightPane === 'chat' && 'og-repo__pane--adjacent-left',
                )}
                style={fillPane === 'chat' ? undefined : { width: widths.chat }}
                data-testid="chat-panel"
              >
                <AgentChatView onClose={() => store.getState().toggleChat(false)} />
              </div>
              {chatResizer?.placement === 'after' && (
                <Resizer side={chatResizer.side} label="Resize agent chat" testId="chat-resizer" onResize={resize(chatResizer.target)} />
              )}
            </>
          )}
          {/* Profile-scoped persistent AI bots pane, toggled from the top-right toolbar. */}
          {botsOpen && (
            <>
              {botsResizer?.placement === 'before' && (
                <Resizer side={botsResizer.side} label="Resize bots panel" testId="bots-resizer" onResize={resize(botsResizer.target)} />
              )}
              <div
                className={cx(
                  'og-repo__pane og-repo__pane--bots',
                  fillPane === 'bots' && 'og-repo__pane--fill',
                  firstRightPane === 'bots' && 'og-repo__pane--adjacent-left',
                )}
                style={fillPane === 'bots' ? undefined : { width: widths.bots }}
                data-testid="bots-panel"
              >
                <BotsPane onClose={() => useBots.getState().togglePane(false)} />
              </div>
              {botsResizer?.placement === 'after' && (
                <Resizer side={botsResizer.side} label="Resize bots panel" testId="bots-resizer" onResize={resize(botsResizer.target)} />
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
