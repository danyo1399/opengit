/**
 * Two-way commit comparison between two branches: shows commits unique to each side,
 * marks rebased/cherry-picked equivalents (`applied`), and displays the combined or
 * commit-scoped file diff on the right.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { BranchComparison, ComparedCommit, FileDiff, Sha } from '@opengit/core'
import { ArrowLeftRight, Check, Cherry, ChevronDown, ChevronRight, Copy, EyeOff, GitBranch } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { DiffFileList } from '@renderer/components/diff/DiffFileList'
import { DiffView } from '@renderer/components/diff/DiffView'
import { INITIAL_DIFF_FIND_STATE, type DiffFindState } from '@renderer/components/diff/diffSearch'
import type { DiffViewHandle } from '@renderer/components/diff/diffTypes'
import { useBlobContextLines } from '@renderer/components/diff/useBlobContextLines'
import { cherryPick } from '@renderer/state/actions'
import { addDiffSelectionToChat } from '@renderer/state/actions/chatContext'
import { branchCompareOptions, openBranchCompare } from '@renderer/state/actions/compare'
import { commitFileMenu, commitFolderMenu } from '@renderer/state/actions/fileMenus'
import { copyText } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { useAuthorAvatars } from '@renderer/state/graphGitHub'
import { useRepo, useRepoStore, type DiffTarget } from '@renderer/state/repoStore'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { FilterableSelect } from '@renderer/ui/Field'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import {
  COMPARE_COLUMN_BOUNDS,
  COMPARE_COLUMN_DEFAULTS,
  clampCompareColumnWidth,
  filterComparedCommits,
  parseCompareColumnWidths,
  resolveCompareDiffRequest,
  summarizeComparedCommits,
  type CompareColumn,
  type CompareColumnWidths,
  type CompareDiffMode,
  type CompareDiffScope,
  type CompareSide,
} from '@renderer/util/compare'
import { cx } from '@renderer/util/cx'
import { fullDateTime, hueFor, initials, relativeTime, shortSha } from '@renderer/util/format'
import { DiffToolbar, WHOLE_FILE_CONTEXT } from './DiffPage'
import { useNow } from './GraphView'
import { ViewFrame } from './RepoView'

const COMPARE_WIDTHS_KEY = 'opengit.compare-column-widths'
const COMPARE_KEYBOARD_STEP = 16
const COMPARE_KEYBOARD_STEP_LARGE = 48

function readCompareWidths(): CompareColumnWidths {
  try {
    return parseCompareColumnWidths(localStorage.getItem(COMPARE_WIDTHS_KEY))
  } catch {
    return { ...COMPARE_COLUMN_DEFAULTS }
  }
}

function saveCompareWidths(widths: CompareColumnWidths): void {
  try {
    localStorage.setItem(COMPARE_WIDTHS_KEY, JSON.stringify(widths))
  } catch {
    // Remembering widths is a convenience.
  }
}

function AuthorAvatar({ commit, url }: { commit: ComparedCommit; url: string | null | undefined }) {
  if (url) return <img className="og-multicommit__avatar" src={url} alt="" aria-hidden />
  return (
    <span className="og-multicommit__avatar" style={{ background: `hsl(${hueFor(commit.author.name)} 45% 42%)` }} aria-hidden>
      {initials(commit.author.name)}
    </span>
  )
}

function CompareCommitRow({
  commit,
  side,
  selected,
  avatarUrl,
  now,
  canCherryPick,
  onSelect,
  onContextMenu,
  onCherryPick,
}: {
  commit: ComparedCommit
  side: CompareSide
  selected: boolean
  avatarUrl: string | null | undefined
  now: number
  canCherryPick: boolean
  onSelect: (event: ReactMouseEvent<HTMLButtonElement>) => void
  onContextMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void
  onCherryPick: () => void
}) {
  return (
    <div
      className={cx('og-compare__commit', selected && 'og-compare__commit--selected', commit.applied && 'og-compare__commit--applied')}
      data-testid="compare-commit"
      data-sha={commit.sha}
      data-side={side}
      data-applied={commit.applied ? 'true' : 'false'}
    >
      <button
        type="button"
        className="og-compare__commit-btn"
        aria-pressed={selected}
        onClick={onSelect}
        onContextMenu={onContextMenu}
        title={commit.applied ? `${commit.summary}\nEquivalent patch already applied on the other branch` : commit.summary}
      >
        <AuthorAvatar commit={commit} url={avatarUrl} />
        <span className="og-compare__commit-body">
          <span className="og-compare__commit-top">
            <span className="og-compare__commit-summary og-truncate">{commit.summary}</span>
            {commit.applied && (
              <span
                className="og-badge og-compare__applied-badge"
                data-testid="compare-applied-badge"
                title="An equivalent patch (rebased or cherry-picked) already exists on the other branch"
              >
                <Check className="og-compare__applied-icon" aria-hidden />
                Applied
              </span>
            )}
          </span>
          <span className="og-compare__commit-meta">
            <span className="og-compare__commit-sha mono">{shortSha(commit.sha, 7)}</span>
            <span className="og-truncate">{commit.author.name}</span>
            <span title={fullDateTime(commit.authorDate)}>{relativeTime(commit.authorDate, now)}</span>
          </span>
        </span>
      </button>
      {canCherryPick && !commit.applied && (
        <span className="og-compare__commit-action">
          <IconButton
            icon={Cherry}
            size="sm"
            label={`Cherry-pick ${shortSha(commit.sha)}`}
            tip="Cherry-pick onto current branch"
            data-testid="compare-cherry-pick"
            onClick={onCherryPick}
          />
        </span>
      )}
    </div>
  )
}

function CompareSection({
  side,
  title,
  commits,
  visibleCommits,
  truncated,
  collapsed,
  activeSide,
  selectedShas,
  avatars,
  now,
  canCherryPick,
  hideApplied,
  onToggleCollapse,
  onSelectSide,
  onSelectCommit,
  onCommitContextMenu,
  onCherryPick,
}: {
  side: CompareSide
  title: string
  commits: readonly ComparedCommit[]
  visibleCommits: readonly ComparedCommit[]
  truncated: boolean
  collapsed: boolean
  activeSide: boolean
  selectedShas: ReadonlySet<Sha>
  avatars: ReadonlyMap<string, string | null>
  now: number
  canCherryPick: boolean
  hideApplied: boolean
  onToggleCollapse: () => void
  onSelectSide: () => void
  onSelectCommit: (sha: Sha, event: ReactMouseEvent<HTMLButtonElement>) => void
  onCommitContextMenu: (commit: ComparedCommit, event: ReactMouseEvent<HTMLButtonElement>) => void
  onCherryPick: (sha: Sha) => void
}) {
  const summary = useMemo(() => summarizeComparedCommits(commits), [commits])
  const countLabel =
    summary.applied > 0 ? `${summary.unapplied} unapplied · ${summary.applied} applied` : `${summary.total}`

  return (
    <section className="og-compare__section" data-testid={`compare-section-${side}`}>
      <div className={cx('og-compare__section-head', activeSide && 'og-compare__section-head--active')}>
        <button
          type="button"
          className="og-compare__section-toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? `Expand ${title}` : `Collapse ${title}`}
          onClick={onToggleCollapse}
        >
          {collapsed ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}
        </button>
        <button type="button" className="og-compare__section-pick" onClick={onSelectSide} title={`Show diff for ${title}`}>
          <span className="og-compare__section-title og-truncate">{title}</span>
          <span className="og-compare__section-count" data-testid={`compare-count-${side}`}>
            {countLabel}
          </span>
        </button>
      </div>
      {!collapsed && (
        <div className="og-compare__section-body">
          {visibleCommits.length === 0 ? (
            <div className="og-compare__empty-side og-muted">
              {commits.length === 0
                ? 'No commits unique to this branch'
                : hideApplied
                  ? `All ${commits.length} commits already applied`
                  : 'No commits'}
            </div>
          ) : (
            visibleCommits.map((commit) => (
              <CompareCommitRow
                key={commit.sha}
                commit={commit}
                side={side}
                selected={selectedShas.has(commit.sha)}
                avatarUrl={avatars.get(commit.author.email.toLowerCase())}
                now={now}
                canCherryPick={canCherryPick}
                onSelect={(event) => onSelectCommit(commit.sha, event)}
                onContextMenu={(event) => onCommitContextMenu(commit, event)}
                onCherryPick={() => onCherryPick(commit.sha)}
              />
            ))
          )}
          {truncated && <div className="og-compare__truncated og-muted">Showing newest 500 commits</div>}
        </div>
      )}
    </section>
  )
}

/** Two-way commit and file comparison view between `base` and `compare`. */
export function CompareView({ base, compare }: { base: string; compare: string }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const branches = useRepo((state) => state.branches)
  const status = useRepo((state) => state.status)
  const { diffLayout, wordDiff, ignoreWhitespace, contextLines, diffWordWrap } = useApp((state) => state.settings)
  const wholeFile = diffLayout !== 'hunk'
  const now = useNow()
  const diffRef = useRef<DiffViewHandle>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const commitsRef = useRef<HTMLElement>(null)
  const filesRef = useRef<HTMLElement>(null)
  const resizeDragRef = useRef<{
    column: CompareColumn
    startX: number
    startWidth: number
    otherWidth: number
    latestWidth: number | null
  } | null>(null)

  const [columnWidths, setColumnWidths] = useState<CompareColumnWidths>(readCompareWidths)
  const columnWidthsRef = useRef(columnWidths)
  columnWidthsRef.current = columnWidths
  const [resizingColumn, setResizingColumn] = useState<CompareColumn | null>(null)

  const [comparison, setComparison] = useState<BranchComparison | null>(null)
  const [compareError, setCompareError] = useState('')
  const [hideApplied, setHideApplied] = useState(false)
  const [diffMode, setDiffMode] = useState<CompareDiffMode>('tip')
  const [scope, setScope] = useState<CompareDiffScope>({ kind: 'all' })
  const [anchor, setAnchor] = useState<{ side: CompareSide; sha: Sha } | null>(null)
  const [collapsed, setCollapsed] = useState<{ ahead: boolean; behind: boolean }>({ ahead: false, behind: false })

  const [files, setFiles] = useState<FileDiff[] | null>(null)
  const [diffError, setDiffError] = useState('')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [changeCount, setChangeCount] = useState(0)
  const [findState, setFindState] = useState<DiffFindState>(INITIAL_DIFF_FIND_STATE)

  const current = status?.head && (status.head.type === 'branch' || status.head.type === 'unborn') ? status.head.name : null
  const branchOptions = useMemo(() => {
    const options = branchCompareOptions(branches, current)
    const seen = new Set(options.map((option) => option.value))
    for (const ref of [base, compare]) {
      if (ref && !seen.has(ref)) {
        options.unshift({ value: ref, label: ref })
        seen.add(ref)
      }
    }
    return options
  }, [branches, current, base, compare])

  // Watch branch tip SHAs so cherry-picking, pulling, or committing refreshes the comparison automatically.
  const baseTipSha = branches.find((branch) => branch.name === base)?.sha ?? ''
  const compareTipSha = branches.find((branch) => branch.name === compare)?.sha ?? ''

  useEffect(() => {
    setScope({ kind: 'all' })
    setAnchor(null)
  }, [repoPath, base, compare])

  useEffect(() => {
    let cancelled = false
    setComparison(null)
    setCompareError('')
    api.git
      .compareBranches(repoPath, base, compare)
      .then((result) => {
        if (!cancelled) setComparison(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setCompareError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, base, compare, baseTipSha, compareTipSha])

  // Fall back to tip diff when the compared branches share no common ancestor.
  useEffect(() => {
    if (comparison && comparison.mergeBase === null && diffMode === 'mergeBase') {
      setDiffMode('tip')
    }
  }, [comparison, diffMode])

  const allCommits = useMemo(() => (comparison ? [...comparison.ahead, ...comparison.behind] : []), [comparison])
  const avatars = useAuthorAvatars(repoPath, allCommits, true)

  const visibleAhead = useMemo(() => (comparison ? filterComparedCommits(comparison.ahead, hideApplied) : []), [comparison, hideApplied])
  const visibleBehind = useMemo(() => (comparison ? filterComparedCommits(comparison.behind, hideApplied) : []), [comparison, hideApplied])
  const totalApplied = useMemo(
    () => (comparison ? summarizeComparedCommits(comparison.ahead).applied + summarizeComparedCommits(comparison.behind).applied : 0),
    [comparison],
  )
  const totalAheadSummary = useMemo(() => (comparison ? summarizeComparedCommits(comparison.ahead) : null), [comparison])
  const totalBehindSummary = useMemo(() => (comparison ? summarizeComparedCommits(comparison.behind) : null), [comparison])

  const diffRequest = useMemo(() => {
    if (!comparison) return null
    return resolveCompareDiffRequest({ comparison, scope, diffMode })
  }, [comparison, scope, diffMode])

  useEffect(() => {
    if (!diffRequest) {
      setFiles(comparison ? [] : null)
      setDiffError('')
      return
    }
    let cancelled = false
    setFiles(null)
    setDiffError('')
    const filter = { ignoreWhitespace, contextLines: wholeFile ? WHOLE_FILE_CONTEXT : contextLines }
    const load =
      diffRequest.kind === 'commit'
        ? api.git.diffCommit(repoPath, diffRequest.sha, filter)
        : api.git.diffBetween(repoPath, diffRequest.from, diffRequest.to, filter)
    load
      .then((result) => {
        if (!cancelled) {
          setFiles(result)
          setSelectedPath((prev) => (prev && result.some((item) => item.path === prev) ? prev : (result[0]?.path ?? null)))
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setDiffError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, diffRequest, ignoreWhitespace, contextLines, wholeFile])

  const toggleHideApplied = () => {
    const next = !hideApplied
    setHideApplied(next)
    if (next && comparison && scope.kind === 'commits') {
      const list = scope.side === 'ahead' ? comparison.ahead : comparison.behind
      const unappliedSet = new Set(list.filter((commit) => !commit.applied).map((commit) => commit.sha))
      const kept = scope.shas.filter((sha) => unappliedSet.has(sha))
      if (kept.length === 0) {
        setScope({ kind: 'all' })
        setAnchor(null)
      } else if (kept.length !== scope.shas.length) {
        setScope({ kind: 'commits', side: scope.side, shas: kept })
      }
    }
  }

  const selectCommit = (side: CompareSide, sha: Sha, event: ReactMouseEvent<HTMLButtonElement>) => {
    const list = side === 'ahead' ? visibleAhead : visibleBehind
    if (event.shiftKey && anchor && anchor.side === side) {
      const start = list.findIndex((commit) => commit.sha === anchor.sha)
      const end = list.findIndex((commit) => commit.sha === sha)
      if (start >= 0 && end >= 0) {
        const slice = list.slice(Math.min(start, end), Math.max(start, end) + 1).map((commit) => commit.sha)
        setScope({ kind: 'commits', side, shas: slice })
        return
      }
    }
    if (event.metaKey || event.ctrlKey) {
      if (scope.kind === 'commits' && scope.side === side) {
        const exists = scope.shas.includes(sha)
        const nextShas = exists ? scope.shas.filter((item) => item !== sha) : [...scope.shas, sha]
        if (nextShas.length === 0) {
          setScope({ kind: 'side', side })
          setAnchor(null)
        } else {
          setScope({ kind: 'commits', side, shas: nextShas })
          setAnchor({ side, sha })
        }
        return
      }
    }
    setScope({ kind: 'commits', side, shas: [sha] })
    setAnchor({ side, sha })
  }

  const commitContextMenu = (side: CompareSide, commit: ComparedCommit, event: ReactMouseEvent<HTMLButtonElement>) => {
    const branchName = side === 'ahead' ? compare : base
    const canPickToCurrent = current !== null && branchName !== current
    const selectedInSide = scope.kind === 'commits' && scope.side === side && scope.shas.includes(commit.sha) ? scope.shas : [commit.sha]
    const items: MenuItem[] = [
      ...(canPickToCurrent
        ? [
            {
              label:
                selectedInSide.length > 1
                  ? `Cherry-pick ${selectedInSide.length} commits to ${current}`
                  : `Cherry-pick to ${current}`,
              icon: <Cherry />,
              onSelect: () => void cherryPick(store, selectedInSide),
            },
          ]
        : []),
      {
        label: 'Reveal in commit graph',
        icon: <GitBranch />,
        onSelect: () => store.getState().showCommit(commit.sha),
      },
      { type: 'separator' },
      { label: 'Copy commit sha', icon: <Copy />, onSelect: () => void copyText(commit.sha, 'Commit sha') },
    ]
    openContextMenu(event, items)
  }

  const selectedFile = files?.find((item) => item.path === selectedPath) ?? (files?.length === 1 ? files[0] : null)
  const blobContext = useBlobContextLines(repoPath, selectedFile, !wholeFile)
  const canNavigateChanges = Boolean(selectedFile && !selectedFile.binary && !selectedFile.isImage && changeCount > 0)
  const canFind = Boolean(selectedFile && !selectedFile.binary && !selectedFile.isImage && selectedFile.hunks.length > 0)
  const identicalTrees =
    Boolean(comparison) &&
    comparison!.baseSha !== comparison!.compareSha &&
    (comparison!.ahead.length > 0 || comparison!.behind.length > 0) &&
    diffMode === 'tip' &&
    scope.kind === 'all' &&
    files !== null &&
    files.length === 0
  const nonContiguous = diffRequest?.kind === 'range' && diffRequest.nonContiguous

  const selectedAheadShas = useMemo(
    () => new Set(scope.kind === 'commits' && scope.side === 'ahead' ? scope.shas : []),
    [scope],
  )
  const selectedBehindShas = useMemo(
    () => new Set(scope.kind === 'commits' && scope.side === 'behind' ? scope.shas : []),
    [scope],
  )

  const chatTarget: DiffTarget | null = diffRequest
    ? diffRequest.kind === 'commit'
      ? { kind: 'commit', sha: diffRequest.sha }
      : { kind: 'range', from: diffRequest.from, to: diffRequest.to, title: diffRequest.title }
    : null

  const commitColumnWidth = (column: CompareColumn, width: number) => {
    const next = { ...columnWidthsRef.current, [column]: width }
    columnWidthsRef.current = next
    setColumnWidths(next)
    saveCompareWidths(next)
  }

  const measureColumnWidth = (column: CompareColumn) => {
    const element = column === 'commits' ? commitsRef.current : filesRef.current
    return element?.getBoundingClientRect().width ?? columnWidthsRef.current[column]
  }

  const startColumnResize = (column: CompareColumn, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const other: CompareColumn = column === 'commits' ? 'files' : 'commits'
    resizeDragRef.current = {
      column,
      startX: event.clientX,
      startWidth: measureColumnWidth(column),
      otherWidth: measureColumnWidth(other),
      latestWidth: null,
    }
    setResizingColumn(column)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveColumnResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDragRef.current
    if (!drag) return
    const nextWidth = clampCompareColumnWidth(drag.column, drag.startWidth + (event.clientX - drag.startX), {
      containerWidth: bodyRef.current?.clientWidth,
      otherWidth: drag.otherWidth,
    })
    drag.latestWidth = nextWidth
    if (columnWidthsRef.current[drag.column] !== nextWidth) {
      const next = { ...columnWidthsRef.current, [drag.column]: nextWidth }
      columnWidthsRef.current = next
      setColumnWidths(next)
    }
  }

  const stopColumnResize = () => {
    const drag = resizeDragRef.current
    if (!drag) return
    resizeDragRef.current = null
    setResizingColumn(null)
    if (drag.latestWidth !== null) {
      commitColumnWidth(drag.column, drag.latestWidth)
    }
  }

  const resetColumnWidth = (column: CompareColumn) => {
    commitColumnWidth(column, COMPARE_COLUMN_DEFAULTS[column])
  }

  const handleColumnResizeKeyDown = (column: CompareColumn, event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const step = event.shiftKey ? COMPARE_KEYBOARD_STEP_LARGE : COMPARE_KEYBOARD_STEP
      const delta = event.key === 'ArrowRight' ? step : -step
      const other: CompareColumn = column === 'commits' ? 'files' : 'commits'
      const nextWidth = clampCompareColumnWidth(column, measureColumnWidth(column) + delta, {
        containerWidth: bodyRef.current?.clientWidth,
        otherWidth: measureColumnWidth(other),
      })
      commitColumnWidth(column, nextWidth)
    } else if (event.key === 'Home' || event.key === 'Enter') {
      event.preventDefault()
      resetColumnWidth(column)
    }
  }

  let diffPane: ReactNode
  if (compareError) {
    diffPane = <EmptyState title="Could not compare branches">{compareError}</EmptyState>
  } else if (diffError) {
    diffPane = <EmptyState title="The diff could not be loaded">{diffError}</EmptyState>
  } else if (!comparison || !files) {
    diffPane = <EmptyState title="Loading…" />
  } else if (files.length === 0) {
    diffPane = (
      <EmptyState title={identicalTrees ? 'Branch trees are identical' : 'No changes'}>
        {identicalTrees
          ? 'These commits produce identical file trees — the changes may have been squashed, cherry-picked, or reverted.'
          : 'There are no file differences for the selected scope.'}
      </EmptyState>
    )
  } else if (!selectedFile) {
    diffPane = <EmptyState title="Choose a file">Select a file from the list to inspect its changes.</EmptyState>
  } else {
    diffPane = (
      <DiffView
        ref={diffRef}
        file={selectedFile}
        layout={diffLayout === 'split' ? 'split' : 'inline'}
        wordDiff={wordDiff}
        wholeFileContext={wholeFile ? contextLines : undefined}
        contextLines={wholeFile ? undefined : blobContext}
        wrap={diffWordWrap}
        loadImage={(blob) => api.git.imageDataUrl(repoPath, blob)}
        onChangeCount={setChangeCount}
        onAddToChat={chatTarget ? (selection) => addDiffSelectionToChat(store, { file: selectedFile, target: chatTarget, selection }) : undefined}
        findShortcuts
        findState={findState}
        onFindStateChange={setFindState}
      />
    )
  }

  return (
    <ViewFrame
      className="og-compare"
      title={
        <div className="og-compare__pickers" data-testid="compare-view">
          <FilterableSelect
            aria-label="Base branch"
            data-testid="compare-base-select"
            className="og-compare__select"
            value={base}
            options={branchOptions}
            filterPlaceholder="Filter base branch…"
            onChange={(nextBase) => openBranchCompare(store, nextBase, compare)}
          />
          <IconButton
            icon={ArrowLeftRight}
            label="Swap branches"
            tip="Swap base and compare branches"
            data-testid="compare-swap"
            onClick={() => openBranchCompare(store, compare, base)}
          />
          <FilterableSelect
            aria-label="Compare branch"
            data-testid="compare-target-select"
            className="og-compare__select"
            value={compare}
            options={branchOptions}
            filterPlaceholder="Filter compare branch…"
            onChange={(nextCompare) => openBranchCompare(store, base, nextCompare)}
          />
        </div>
      }
      onBack={() => store.getState().closeView()}
      actions={
        <>
          <button
            type="button"
            className={cx('og-chip', 'og-compare__applied-toggle', hideApplied && 'og-chip--active')}
            aria-pressed={hideApplied}
            data-testid="compare-hide-applied"
            data-tip="Hide commits whose patch has already been applied (rebased or cherry-picked) to the other branch"
            onClick={toggleHideApplied}
          >
            <EyeOff className="og-chip__icon" aria-hidden />
            {totalApplied > 0 ? `Hide applied (${totalApplied})` : 'Hide applied'}
          </button>
          <SegmentedControl
            label="Diff mode"
            value={diffMode}
            onChange={setDiffMode}
            options={[
              { value: 'tip', label: 'Tip diff', tip: `Compare branch tips (${base}..${compare})` },
              {
                value: 'mergeBase',
                label: 'Merge-base',
                tip:
                  comparison?.mergeBase === null
                    ? 'Branches share no common ancestor'
                    : `Changes since common ancestor (${base}...${compare})`,
                disabled: comparison?.mergeBase === null,
              },
            ]}
          />
          <DiffToolbar
            path={selectedFile?.path}
            rev={diffRequest ? (diffRequest.kind === 'commit' ? diffRequest.sha : diffRequest.to) : undefined}
            onPreviousChange={() => diffRef.current?.stepChange('previous')}
            onNextChange={() => diffRef.current?.stepChange('next')}
            canNavigateChanges={canNavigateChanges}
            onToggleFind={() => diffRef.current?.toggleFind()}
            findOpen={findState.open && canFind}
            canFind={canFind}
            onOpen={(view) => store.getState().openView(view)}
          />
        </>
      }
    >
      <div ref={bodyRef} className={cx('og-compare__body', resizingColumn && 'og-compare__body--resizing')}>
        <aside ref={commitsRef} className="og-compare__commits" style={{ width: columnWidths.commits }} data-testid="compare-commits">
          <button
            type="button"
            className={cx('og-compare__all', scope.kind === 'all' && 'og-compare__all--active')}
            data-testid="compare-scope-all"
            onClick={() => {
              setScope({ kind: 'all' })
              setAnchor(null)
            }}
          >
            <span className="og-compare__all-label">All changes ({base} → {compare})</span>
            {totalAheadSummary && totalBehindSummary && (
              <span className="og-compare__all-counts og-muted">
                +{totalAheadSummary.unapplied} / −{totalBehindSummary.unapplied}
              </span>
            )}
          </button>

          {compareError ? (
            <EmptyState title="Could not compare branches">{compareError}</EmptyState>
          ) : !comparison ? (
            <EmptyState title="Comparing branches…" />
          ) : (
            <div className="og-compare__sections">
              <CompareSection
                side="ahead"
                title={`In ${compare}, not in ${base}`}
                commits={comparison.ahead}
                visibleCommits={visibleAhead}
                truncated={comparison.aheadTruncated}
                collapsed={collapsed.ahead}
                activeSide={scope.kind === 'side' && scope.side === 'ahead'}
                selectedShas={selectedAheadShas}
                avatars={avatars}
                now={now}
                canCherryPick={current !== null && compare !== current}
                hideApplied={hideApplied}
                onToggleCollapse={() => setCollapsed((prev) => ({ ...prev, ahead: !prev.ahead }))}
                onSelectSide={() => {
                  setScope({ kind: 'side', side: 'ahead' })
                  setAnchor(null)
                }}
                onSelectCommit={(sha, event) => selectCommit('ahead', sha, event)}
                onCommitContextMenu={(commit, event) => commitContextMenu('ahead', commit, event)}
                onCherryPick={(sha) => void cherryPick(store, [sha])}
              />
              <CompareSection
                side="behind"
                title={`In ${base}, not in ${compare}`}
                commits={comparison.behind}
                visibleCommits={visibleBehind}
                truncated={comparison.behindTruncated}
                collapsed={collapsed.behind}
                activeSide={scope.kind === 'side' && scope.side === 'behind'}
                selectedShas={selectedBehindShas}
                avatars={avatars}
                now={now}
                canCherryPick={current !== null && base !== current}
                hideApplied={hideApplied}
                onToggleCollapse={() => setCollapsed((prev) => ({ ...prev, behind: !prev.behind }))}
                onSelectSide={() => {
                  setScope({ kind: 'side', side: 'behind' })
                  setAnchor(null)
                }}
                onSelectCommit={(sha, event) => selectCommit('behind', sha, event)}
                onCommitContextMenu={(commit, event) => commitContextMenu('behind', commit, event)}
                onCherryPick={(sha) => void cherryPick(store, [sha])}
              />
            </div>
          )}
        </aside>

        <div
          className={cx('og-resizer og-compare__resizer', resizingColumn === 'commits' && 'og-resizer--dragging')}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize commits column"
          aria-valuemin={COMPARE_COLUMN_BOUNDS.commits.min}
          aria-valuemax={COMPARE_COLUMN_BOUNDS.commits.max}
          aria-valuenow={Math.round(columnWidths.commits)}
          title="Drag to resize (double-click to reset)"
          data-testid="compare-commits-resizer"
          tabIndex={0}
          onPointerDown={(event) => startColumnResize('commits', event)}
          onPointerMove={moveColumnResize}
          onPointerUp={stopColumnResize}
          onPointerCancel={stopColumnResize}
          onDoubleClick={() => resetColumnWidth('commits')}
          onKeyDown={(event) => handleColumnResizeKeyDown('commits', event)}
        />

        <aside ref={filesRef} className="og-compare__files" style={{ width: columnWidths.files }} data-testid="compare-files">
          {identicalTrees && (
            <div className="og-commitpanel__compare og-muted" data-testid="compare-identical-trees">
              No file differences between branch tips — commits may have been squashed or reverted.
            </div>
          )}
          {nonContiguous && (
            <div className="og-commitpanel__compare og-muted" data-testid="compare-non-contiguous">
              The selected commits are not consecutive: changes of commits between them are included.
            </div>
          )}
          {files && !diffError ? (
            <DiffFileList
              files={files}
              selected={selectedFile?.path ?? null}
              onSelect={setSelectedPath}
              onFileContextMenu={(entry, event) => openContextMenu(event, commitFileMenu(store, entry))}
              onFolderContextMenu={(folderPath, entries, event) => openContextMenu(event, commitFolderMenu(store, folderPath, entries))}
            />
          ) : (
            <EmptyState title={diffError ? 'Diff unavailable' : 'Loading…'} />
          )}
        </aside>

        <div
          className={cx('og-resizer og-compare__resizer', resizingColumn === 'files' && 'og-resizer--dragging')}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize files column"
          aria-valuemin={COMPARE_COLUMN_BOUNDS.files.min}
          aria-valuemax={COMPARE_COLUMN_BOUNDS.files.max}
          aria-valuenow={Math.round(columnWidths.files)}
          title="Drag to resize (double-click to reset)"
          data-testid="compare-files-resizer"
          tabIndex={0}
          onPointerDown={(event) => startColumnResize('files', event)}
          onPointerMove={moveColumnResize}
          onPointerUp={stopColumnResize}
          onPointerCancel={stopColumnResize}
          onDoubleClick={() => resetColumnWidth('files')}
          onKeyDown={(event) => handleColumnResizeKeyDown('files', event)}
        />

        <div className="og-compare__diff" data-testid="compare-diff">
          {diffPane}
        </div>
      </div>
    </ViewFrame>
  )
}
