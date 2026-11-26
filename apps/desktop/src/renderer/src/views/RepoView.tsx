import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { StoreApi } from 'zustand'
import { X } from 'lucide-react'
import type { CenterView, RepoState } from '@renderer/state/repoStore'
import { RepoContext, useRepo, useRepoStore } from '@renderer/state/repoStore'
import { useApp } from '@renderer/state/appStore'
import { useUi } from '@renderer/state/uiStore'
import { useRepoLifecycle } from '@renderer/state/repoLifecycle'
import { LeftPanel } from '@renderer/panels/LeftPanel'
import { OperationBanner } from '@renderer/panels/OperationBanner'
import { CommitPanel } from '@renderer/panels/CommitPanel'
import { MultiCommitPanel } from '@renderer/panels/MultiCommitPanel'
import { RightPanel } from '@renderer/panels/RightPanel'
import { Toolbar } from '@renderer/shell/Toolbar'
import { TerminalPanel } from '@renderer/components/terminal/TerminalPanel'
import { Button, IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { BlameView } from './BlameView'
import { DiffPage } from './DiffPage'
import { IssueView } from './IssueView'
import { PullRequestView } from './PullRequestView'
import { FileHistoryView } from './FileHistoryView'
import { FileView } from './FileView'
import { GraphView } from './GraphView'
import { MergeToolView } from './MergeToolView'
import { RebaseView } from './RebaseView'
import { LeftRail } from '@renderer/panels/LeftRail'
import { SearchView } from './SearchView'
import { PiAgentView } from './PiAgentView'
import '../styles/panels.css'
import '../styles/views.css'

const WIDTHS_KEY = 'opengit.panel-widths'
const LEFT_COLLAPSED_KEY = 'opengit.left-collapsed'
/** Views of a file or its changes: while one is open, the left panel folds away to give it the room. */
const FILE_VIEWS: ReadonlySet<string> = new Set(['diff', 'file', 'blame', 'history', 'merge'])
const DEFAULT_WIDTHS = { left: 260, right: 320 }
const MIN_WIDTH = 180
const MAX_WIDTH = 640

function readWidths(): { left: number; right: number } {
  try {
    const saved = JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? 'null') as { left?: unknown; right?: unknown } | null
    return {
      left: typeof saved?.left === 'number' ? saved.left : DEFAULT_WIDTHS.left,
      right: typeof saved?.right === 'number' ? saved.right : DEFAULT_WIDTHS.right,
    }
  } catch {
    return DEFAULT_WIDTHS
  }
}

/** The drag handle between a side panel and the centre. */
function Resizer({ side, onResize }: { side: 'left' | 'right'; onResize: (delta: number) => void }) {
  const lastX = useRef(0)
  const [dragging, setDragging] = useState(false)
  return (
    <div
      className={cx('og-resizer', dragging && 'og-resizer--dragging')}
      role="separator"
      aria-orientation="vertical"
      onPointerDown={(event) => {
        event.preventDefault()
        lastX.current = event.clientX
        setDragging(true)
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (!dragging) return
        // Dragging right widens the left panel and narrows the right one.
        onResize((event.clientX - lastX.current) * (side === 'left' ? 1 : -1))
        lastX.current = event.clientX
      }}
      onPointerUp={() => setDragging(false)}
      onPointerCancel={() => setDragging(false)}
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
      return <DiffPage key={`${JSON.stringify(view.target)}:${view.path ?? ''}`} target={view.target} path={view.path} title={view.title} />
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
    case 'search':
      return <SearchView query={view} />
    case 'issue':
      return <IssueView number={view.number} issueKey={view.key} tracker={view.tracker} />
    case 'pullRequest':
      // Keyed by number: another pull request starts with nothing of this one.
      return <PullRequestView key={view.number} number={view.number} />
    case 'agentChat':
      return <PiAgentView />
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
  useRepoLifecycle(store)
  const loaded = useRepo((state) => state.loaded)
  const loadError = useRepo((state) => state.loadError)
  const name = useRepo((state) => state.info?.name ?? 'repository')
  const centerView = useRepo((state) => state.view)
  const inspected = useRepo((state) => state.inspected)
  const panelOpen = useRepo((state) => state.panelOpen)
  const selected = useRepo((state) => state.selected)
  const terminals = useRepo((state) => state.terminals)
  const terminalOpen = useRepo((state) => state.terminalOpen)
  const [widths, setWidths] = useState(readWidths)
  // Over the graph the left panel is open unless folded by hand, a choice that is kept. Over a file or
  // a diff it is folded, unless opened by hand; that lasts until the view closes.
  const fileView = centerView !== null && FILE_VIEWS.has(centerView.kind)
  const [collapsedByHand, setCollapsedByHand] = useState(() => {
    try {
      return localStorage.getItem(LEFT_COLLAPSED_KEY) === 'true'
    } catch {
      return false
    }
  })
  const [overFileView, setOverFileView] = useState<boolean | null>(null)
  useEffect(() => {
    if (!fileView) setOverFileView(null)
  }, [fileView])
  const leftCollapsed = fileView ? (overFileView ?? true) : collapsedByHand
  const setLeftCollapsed = (collapsed: boolean) => {
    if (fileView) {
      setOverFileView(collapsed)
      return
    }
    setCollapsedByHand(collapsed)
    try {
      localStorage.setItem(LEFT_COLLAPSED_KEY, String(collapsed))
    } catch {
      // Not kept: the next session starts with the panel open.
    }
  }
  // The shortcut that folds the panel away or opens it again; the count seen at mount is not a request.
  const leftToggles = useUi((state) => state.leftPanelToggles)
  const seenToggles = useRef(leftToggles)
  useEffect(() => {
    if (leftToggles === seenToggles.current) return
    seenToggles.current = leftToggles
    setLeftCollapsed(!leftCollapsed)
  })
  const { closeTab, activeTabId } = useApp.getState()

  const resize = (side: 'left' | 'right') => (delta: number) =>
    setWidths((current) => {
      const next = { ...current, [side]: Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, current[side] + delta)) }
      localStorage.setItem(WIDTHS_KEY, JSON.stringify(next))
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

  return (
    <div className="og-repo" data-testid="repo-view">
      <Toolbar />
      <OperationBanner />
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
        <div className="og-repo__columns">
          {leftCollapsed ? (
            <LeftRail onExpand={() => setLeftCollapsed(false)} />
          ) : (
            <>
              <div className="og-repo__pane" style={{ width: widths.left }}>
                <LeftPanel onCollapse={() => setLeftCollapsed(true)} />
              </div>
              <Resizer side="left" onResize={resize('left')} />
            </>
          )}
          <main className="og-repo__center">
            <Center view={view} />
            {/* It stays in place while hidden, so that a shell's output is not lost. */}
            {terminals.length > 0 && <TerminalPanel hidden={!terminalOpen} />}
          </main>
          {/* Closed until a row of the graph is clicked. */}
          {panelOpen && (
            <>
              <Resizer side="right" onResize={resize('right')} />
              <div className="og-repo__pane" style={{ width: widths.right }}>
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
            </>
          )}
        </div>
      )}
    </div>
  )
}
