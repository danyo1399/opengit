import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ClipboardEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { FileChange, TodoScanResult } from '@opengit/core'
import {
  Archive,
  ArrowDownAZ,
  ArrowUpZA,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  GitCommitHorizontal,
  List,
  ListTree,
  Loader2,
  Regex,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useBranchColors } from '@renderer/state/branchColors'
import {
  canCommitChanges,
  commitStaged,
  discardAll,
  discardAllUnstaged,
  discardPaths,
  hasSomethingToCommit,
  runOperation,
  stageAll,
  stagePaths,
  unstageAll,
  unstagePaths,
} from '@renderer/state/actions'
import { explainPendingChanges } from '@renderer/state/actions/chatContext'
import { stashChanges } from '@renderer/state/actions/stash'
import { changeGroupMenu, fileMenu, folderMenu } from '@renderer/state/actions/fileMenus'
import { push } from '@renderer/state/actions/remote'
import { rebasingBranch, useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openMenuAt, toast, useUi } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Checkbox } from '@renderer/ui/Field'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { FolderChangeCounts } from '@renderer/ui/FolderChangeCounts'
import { aheadBehind, countLabel, shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import {
  checkCommitMessage,
  COMMIT_SUMMARY_LIMIT,
  splitTodoHighlight,
  todoDiffNavigation,
  todoSourceLabel,
} from '@renderer/util/commitChecks'
import { compileFilterExpression } from '@renderer/util/fileFilter'
import {
  contextMenuSelection,
  EMPTY_FILE_SELECTION,
  pruneFileSelection,
  selectFileRow,
  selectedFilesInOrder,
  visibleTreeFilePaths,
  type FileSelectionState,
  type SelectableChangeSide,
} from '@renderer/util/fileSelection'
import { buildFileTree, comparePaths, countChanges, itemsUnder, joinCommitMessage, splitCommitMessage, statusCodeBucket, type FileTreeNode } from '@renderer/util/fileTree'
import { FileChangeRow, type ChangeSide } from './FileChangeRow'
import '../styles/panels.css'

/** Minimum height of the commit form pane. */
const COMMIT_HEIGHT_KEY = 'og.commitPanel.height'
const MIN_COMMIT_HEIGHT = 190

function readCommitHeight(): number | null {
  try {
    const value = Number(localStorage.getItem(COMMIT_HEIGHT_KEY))
    return value >= MIN_COMMIT_HEIGHT ? value : null
  } catch {
    return null
  }
}

function saveCommitHeight(height: number): void {
  try {
    localStorage.setItem(COMMIT_HEIGHT_KEY, String(Math.round(height)))
  } catch {
    // Remembering the height is a convenience; without storage it starts from its natural height.
  }
}

interface FileListProps {
  files: readonly FileChange[]
  side: ChangeSide
  tree: boolean
  descending: boolean
  /** The path of the file whose diff is open from this list. */
  selected: string | null
  /** Multi-selected file paths in this list. */
  selectedPaths?: ReadonlySet<string>
  /** Whether to highlight the multi-selection visually on rows. */
  showSelectionRing?: boolean
  unsaved: (file: FileChange) => boolean
  menu?: (file: FileChange) => (event: ReactMouseEvent) => void
  onRowClick?: (file: FileChange, event: ReactMouseEvent, orderedPaths: readonly string[]) => void
  onRowContextMenu?: (file: FileChange, event: ReactMouseEvent, orderedPaths: readonly string[]) => void
  folderMenu?: (folderPath: string, files: FileChange[]) => (event: ReactMouseEvent) => void
  renderActions: (file: FileChange, orderedPaths: readonly string[]) => ReactNode
  /** The actions on a folder of the tree, for the files under it. */
  renderFolderActions?: (folderPath: string, files: FileChange[]) => ReactNode
  onOpen: (file: FileChange) => void
  /** Reports the visible path order whenever the rendered list changes. */
  onOrderChange?: (paths: readonly string[]) => void
}

/** The files of one group, by path or as a tree of folders. */
function FileList({
  files,
  side,
  tree,
  descending,
  selected,
  selectedPaths,
  showSelectionRing,
  unsaved,
  menu,
  onRowClick,
  onRowContextMenu,
  folderMenu,
  renderActions,
  renderFolderActions,
  onOpen,
  onOrderChange,
}: FileListProps) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
  const toggle = (path: string) =>
    setClosed((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const nodes = useMemo(() => (tree ? buildFileTree(files, (file) => file.path, descending) : []), [files, tree, descending])
  const sorted = useMemo(() => (tree ? [] : [...files].sort((a, b) => comparePaths(a.path, b.path, descending))), [files, tree, descending])
  const orderedPaths = useMemo(
    () => (tree ? visibleTreeFilePaths(nodes, closed) : sorted.map((file) => file.path)),
    [tree, nodes, closed, sorted],
  )

  useLayoutEffect(() => {
    onOrderChange?.(orderedPaths)
  }, [orderedPaths, onOrderChange])

  const row = (file: FileChange, depth?: number) => (
    <FileChangeRow
      key={`${side}:${file.path}`}
      file={file}
      side={side}
      depth={depth}
      selected={selected === file.path}
      multiSelected={selectedPaths?.has(file.path) ?? false}
      showMultiSelection={showSelectionRing}
      unsaved={unsaved(file)}
      onContextMenu={(event) => (onRowContextMenu ? onRowContextMenu(file, event, orderedPaths) : menu?.(file)(event))}
      onClick={(event) => (onRowClick ? onRowClick(file, event, orderedPaths) : onOpen(file))}
      onActivate={() => onOpen(file)}
      actions={renderActions(file, orderedPaths)}
    />
  )

  const statusOf = (file: FileChange) => (side === 'staged' ? file.indexStatus : side === 'unstaged' ? file.worktreeStatus : 'U')

  const renderNode = (node: FileTreeNode<FileChange>, depth: number): ReactNode => {
    if (node.kind === 'file') return row(node.item, depth)
    const open = !closed.has(node.path)
    const Icon = open ? FolderOpen : Folder
    const under = itemsUnder(node)
    const counts = open ? null : countChanges(under, (file) => statusCodeBucket(statusOf(file)))
    return (
      <div key={`${side}:${node.path}/`} role="group" aria-label={node.path}>
        <div
          className="og-row og-file og-file--folder"
          style={{ paddingLeft: 6 + depth * 14 }}
          data-folder={node.path}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={() => toggle(node.path)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') toggle(node.path)
          }}
          onContextMenu={folderMenu?.(node.path, under)}
        >
          {open ? <ChevronDown className="og-file__caret" aria-hidden /> : <ChevronRight className="og-file__caret" aria-hidden />}
          <Icon className="og-status-icon" aria-hidden />
          <span className="og-file__text">
            <span className="og-file__name">{node.name}</span>
            {counts && <FolderChangeCounts counts={counts} />}
          </span>
          {renderFolderActions && <span className="og-row-actions og-row-action">{renderFolderActions(node.path, under)}</span>}
        </div>
        {open && node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    )
  }

  return (
    <div className="og-files__list" data-testid={`${side}-files`}>
      {tree ? nodes.map((node) => renderNode(node, 0)) : sorted.map((file) => row(file))}
    </div>
  )
}

interface ChangeGroupProps {
  title: string
  side: ChangeSide
  /** The files the group lists, after the filter. */
  shown: number
  /** How many files the group holds in all. */
  total: number
  collapsed: boolean
  onToggle: () => void
  /** Optional context menu handler on the group header. */
  onHeaderContextMenu?: (event: ReactMouseEvent) => void
  /** The bulk action on the right of the header. */
  action?: ReactNode
  note?: ReactNode
  /** Grows to share the panel's height with the other groups. */
  grow?: boolean
  children: ReactNode
}

/** A header with its count and a bulk action, over a list of files that folds away. */
function ChangeGroup({ title, side, shown, total, collapsed, onToggle, onHeaderContextMenu, action, note, grow = true, children }: ChangeGroupProps) {
  const Caret = collapsed ? ChevronRight : ChevronDown
  return (
    <section className={cx('og-files', grow && !collapsed && 'og-files--grow')} data-testid={`${side}-group`} aria-label={title}>
      <div className="og-files__header" onContextMenu={onHeaderContextMenu}>
        <button type="button" className="og-files__toggle" aria-expanded={!collapsed} onClick={onToggle}>
          <Caret className="og-files__caret" aria-hidden />
          <span className="og-files__title">{title}</span>
          <span className="og-files__count">({shown !== total ? `${shown} of ${total}` : total})</span>
        </button>
        <span className="og-files__tools">{action}</span>
      </div>
      {!collapsed && (
        <div className="og-files__body">
          {note && shown > 0 && <div className="og-side__note">{note}</div>}
          {shown > 0 && children}
        </div>
      )}
    </section>
  )
}

/**
 * The working tree's changes: what changed and on which branch, the
 * unstaged and staged files by path or as a tree, and under them the commit's summary and
 * description (or a stash of the changes).
 */
export function RightPanel() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const status = useRepo((state) => state.status)
  const operation = useRepo((state) => state.operation)
  const drafts = useRepo((state) => state.drafts)
  const view = useRepo((state) => state.view)
  // Edits made in the app but not saved yet are marked on their files, wherever they are listed.
  const hasUnsaved = (file: FileChange) => Boolean(drafts[file.path])
  const branches = useRepo((state) => state.branches)
  const refs = useRepo((state) => state.refs)
  const worktreeChangeSeq = useRepo((state) => state.worktreeChangeSeq)
  const latestCommit = useRepo((state) => state.commits[0])
  const message = useRepo((state) => state.commitMessage)
  const amend = useRepo((state) => state.amend)
  const smartAmendSha = useRepo((state) => state.smartAmendSha)
  const editCommitMessage = useRepo((state) => state.editCommitMessage)
  const applySmartAmend = useRepo((state) => state.applySmartAmend)
  const undoSmartAmend = useRepo((state) => state.undoSmartAmend)
  const setManualAmend = useRepo((state) => state.setManualAmend)
  const busy = useApp((state) => state.busy[repoPath])
  const { changesView, pushAfterCommit, smartAmendHint } = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)
  const colorOf = useBranchColors()

  // The filter narrows the file lists, and the lists' bulk actions with them.
  const [fileFilter, setFileFilter] = useState('')
  const [regexMode, setRegexMode] = useState(false)
  const [descending, setDescending] = useState(false)
  const [collapsed, setCollapsed] = useState<Record<ChangeSide, boolean>>({ conflicted: false, unstaged: false, staged: false })
  // While the AI writes a message, the button spins and the message box waits for it.
  const [generating, setGenerating] = useState(false)
  const [generatingStash, setGeneratingStash] = useState(false)
  const [tab, setTab] = useState<'commit' | 'stash'>('commit')
  const [showOptions, setShowOptions] = useState(false)
  const [noVerify, setNoVerify] = useState(false)
  const [signoff, setSignoff] = useState(false)
  const [stashMessage, setStashMessage] = useState('')
  const [stashUntracked, setStashUntracked] = useState(true)
  const [commitHeight, setCommitHeight] = useState<number | null>(readCommitHeight)
  const [selection, setSelection] = useState<FileSelectionState>(EMPTY_FILE_SELECTION)
  const [todoResult, setTodoResult] = useState<TodoScanResult | null>(null)
  const [todosExpanded, setTodosExpanded] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const commitRef = useRef<HTMLDivElement>(null)
  const descriptionRef = useRef<HTMLTextAreaElement>(null)

  const files = status?.files ?? []
  const unstaged = useMemo(() => files.filter((file) => file.unstaged || file.untracked), [files])
  const staged = useMemo(() => files.filter((file) => file.staged), [files])
  const conflicted = useMemo(() => files.filter((file) => file.conflicted), [files])
  const compiledFilter = useMemo(() => compileFilterExpression(fileFilter, { regex: regexMode }), [fileFilter, regexMode])
  const underFilter = useMemo(
    () => (compiledFilter.active ? files.filter((file) => compiledFilter.matches(file.path, file.originalPath)) : files),
    [files, compiledFilter],
  )
  const filtering = compiledFilter.active && underFilter.length !== files.length
  const shown = (list: readonly FileChange[]): FileChange[] => (filtering ? list.filter((file) => underFilter.includes(file)) : [...list])
  const shownUnstaged = useMemo(() => shown(unstaged), [unstaged, underFilter, filtering])
  const shownStaged = useMemo(() => shown(staged), [staged, underFilter, filtering])
  const shownConflicted = useMemo(() => shown(conflicted), [conflicted, underFilter, filtering])
  const pathsOf = (list: readonly FileChange[]): string[] => list.map((file) => file.path)

  const setUnstagedOrder = useCallback((paths: readonly string[]) => store.getState().setChangeListOrder('unstaged', paths), [store])
  const setStagedOrder = useCallback((paths: readonly string[]) => store.getState().setChangeListOrder('staged', paths), [store])

  useLayoutEffect(() => {
    if (collapsed.unstaged || shownUnstaged.length === 0) store.getState().setChangeListOrder('unstaged', null)
  }, [store, collapsed.unstaged, shownUnstaged.length])

  useLayoutEffect(() => {
    if (collapsed.staged || shownStaged.length === 0) store.getState().setChangeListOrder('staged', null)
  }, [store, collapsed.staged, shownStaged.length])

  useEffect(
    () => () => {
      store.getState().setChangeListOrder('unstaged', null)
      store.getState().setChangeListOrder('staged', null)
    },
    [store],
  )

  useEffect(() => {
    setSelection((current) => {
      if (current.side === 'unstaged') return pruneFileSelection(current, 'unstaged', new Set(shownUnstaged.map((file) => file.path)))
      if (current.side === 'staged') return pruneFileSelection(current, 'staged', new Set(shownStaged.map((file) => file.path)))
      return current
    })
  }, [shownUnstaged, shownStaged])

  useEffect(() => {
    if (selection.paths.size === 0) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const ui = useUi.getState()
      if (ui.menu || ui.dialog || document.querySelector('[data-escape-layer]')) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.og-terminal')) return
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
      if (selection.paths.size > 1 || selection.explicit) {
        event.preventDefault()
        event.stopPropagation()
      }
      setSelection(EMPTY_FILE_SELECTION)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [selection.paths.size, selection.explicit])

  useEffect(() => {
    if (!selection.side || selection.paths.size === 0) return
    const activeSide = selection.side
    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.og-menu') || target?.closest('.og-dialog')) return
      if (target?.closest(`[data-testid="${activeSide}-files"]`)) return
      setSelection(EMPTY_FILE_SELECTION)
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [selection.side, selection.paths.size])

  // A stopped rebase detaches HEAD without leaving its branch.
  const rebasing = useRepo(rebasingBranch)
  const branch = branches.find((item) => item.isLocal && (item.isCurrent || item.name === rebasing))
  const detached = status?.head.type === 'detached' && !rebasing
  const unborn = status?.head.type === 'unborn'
  const headName = status && (status.head.type === 'branch' || status.head.type === 'unborn') ? status.head.name : ''
  const headSha = status && status.head.type !== 'unborn' ? status.head.sha : null
  const inMerge = operation?.type === 'merge'
  const tracking = branch && (branch.ahead > 0 || branch.behind > 0) ? aheadBehind(branch.ahead, branch.behind) : ''

  const { summary, description } = splitCommitMessage(message)
  const setMessage = (nextSummary: string, nextDescription: string) => editCommitMessage(joinCommitMessage(nextSummary, nextDescription))
  const hasPendingChanges = files.length > 0
  const commitState = { commitMessage: message, amend, status, operation }
  const somethingToCommit = hasSomethingToCommit(commitState)
  const canCommit = canCommitChanges(commitState, Boolean(busy))
  const canGenerateMessage = hasPendingChanges || (amend && Boolean(headSha))
  const generateTip = generating
    ? 'Generating commit message…'
    : !canGenerateMessage
      ? 'No changes to describe'
      : staged.length > 0
        ? 'Generate commit message from staged changes'
        : hasPendingChanges
          ? 'Generate commit message from unstaged changes'
          : 'Generate commit message from previous commit'
  const hasStashableChanges = stashUntracked ? hasPendingChanges : files.some((file) => !file.untracked)
  const canGenerateStashMessage = hasStashableChanges
  const generateStashTip = generatingStash
    ? 'Generating stash message…'
    : !canGenerateStashMessage
      ? hasPendingChanges
        ? 'No tracked changes to describe'
        : 'No changes to describe'
      : 'Generate stash message'
  const messageChecks = useMemo(() => checkCommitMessage(message), [message])
  const remaining = messageChecks.summaryRemaining
  const tree = changesView === 'tree'
  const isSmartAmending = amend && smartAmendSha !== null && smartAmendSha === headSha

  // Evaluate smart-amend eligibility whenever HEAD, refs, operation, or preference changes while the commit panel is open.
  useEffect(() => {
    if (!smartAmendHint || operation !== null || !headSha) {
      applySmartAmend({ eligible: false, headSha }, { enabled: smartAmendHint })
      return
    }
    let cancelled = false
    void api.git
      .checkSmartAmend(repoPath)
      .then((info) => {
        if (cancelled) return
        const currentHead = store.getState().status?.head
        const currentSha = currentHead && currentHead.type !== 'unborn' ? currentHead.sha : null
        if (currentSha !== headSha) return
        applySmartAmend(info, { enabled: smartAmendHint })
      })
      .catch(() => {
        if (!cancelled) applySmartAmend({ eligible: false, headSha }, { enabled: smartAmendHint })
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, headSha, refs, operation, smartAmendHint, store, applySmartAmend])

  // Run diff-based TODO check on changed lines while the commit panel is open.
  useEffect(() => {
    if (!hasPendingChanges) {
      setTodoResult(null)
      return
    }
    let cancelled = false
    void api.git
      .scanWorkingTreeTodos(repoPath, { scope: 'all' })
      .then((result) => {
        if (!cancelled) setTodoResult(result)
      })
      .catch(() => {
        if (!cancelled) setTodoResult(null)
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, worktreeChangeSeq, hasPendingChanges])

  const commitLabel = (() => {
    const andPush = pushAfterCommit ? ' and Push' : ''
    if (inMerge) return `Commit and Merge${andPush}`
    if (amend) return `Amend Previous Commit${andPush}`
    if (!somethingToCommit) return 'Stage Changes to Commit'
    if (operation) return `Commit Changes${andPush}`
    if (!summary.trim()) return 'Type a Commit Message'
    return `Commit Changes to ${countLabel(staged.length, 'File')}${andPush}`
  })()

  // The diff open over the graph, if it is of one of these files.
  const openDiffOf = (side: 'staged' | 'unstaged'): string | null =>
    view?.kind === 'diff' && view.target.kind === side ? (view.path ?? null) : null

  const openDiff = (file: FileChange, target: 'staged' | 'unstaged') =>
    store.getState().openView({ kind: 'diff', target: { kind: target }, path: file.path, oldPath: target === 'staged' ? file.originalPath : undefined })

  const toggleAmend = (next: boolean) => {
    // Turning amend on with an empty message starts from the commit being amended.
    const fallbackHead = latestCommit && headSha === latestCommit.sha ? latestCommit.message : undefined
    setManualAmend(next, fallbackHead)
  }

  const commit = async () => {
    if (!canCommit) return
    const sha = await commitStaged(store, { noVerify, signoff })
    if (sha && pushAfterCommit) await push(store)
  }

  const generateMessage = async () => {
    if (generating || !canGenerateMessage) return
    setGenerating(true)
    try {
      const sha = amend && !hasPendingChanges && headSha ? headSha : undefined
      const generated = await api.ai.commitMessage(repoPath, sha)
      if (generated) editCommitMessage(generated)
    } catch (error) {
      toast('error', 'Could not generate a commit message', errorMessage(error))
    } finally {
      setGenerating(false)
    }
  }

  // Stage All + Commit: every change goes in, then the commit is made as the button would make it.
  const stageAllAndCommit = async () => {
    if (busy || !message.trim()) return
    await stageAll(store)
    const sha = await commitStaged(store, { noVerify, signoff })
    if (sha && pushAfterCommit) await push(store)
  }

  // Mod+Enter commits from the message; with Shift, it stages everything first.
  const commitOnModEnter = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void (event.shiftKey ? stageAllAndCommit() : commit())
      return true
    }
    return false
  }

  // A summary is one line: Enter moves on to the description, and a pasted message splits across the two.
  const summaryKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (commitOnModEnter(event)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      descriptionRef.current?.focus()
    }
  }
  const summaryPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData('text')
    if (!text.includes('\n')) return
    event.preventDefault()
    const input = event.currentTarget
    const before = summary.slice(0, input.selectionStart ?? summary.length)
    const after = summary.slice(input.selectionEnd ?? summary.length)
    const pasted = splitCommitMessage(`${before}${text.replace(/\r\n/g, '\n')}${after}`)
    setMessage(pasted.summary, [pasted.description, description].filter(Boolean).join('\n\n'))
  }

  const generateStashMessage = async () => {
    if (generatingStash || !canGenerateStashMessage) return
    setGeneratingStash(true)
    try {
      const generated = await api.ai.stashMessage(repoPath, { includeUntracked: stashUntracked })
      if (generated) setStashMessage(generated)
    } catch (error) {
      toast('error', 'Could not generate a stash message', errorMessage(error))
    } finally {
      setGeneratingStash(false)
    }
  }

  const stash = async () => {
    const saved = await stashChanges(store, { message: stashMessage, includeUntracked: stashUntracked })
    if (saved) setStashMessage('')
  }

  // The bar between the files and the commit message moves up and down.
  const startResize = (event: ReactMouseEvent) => {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = commitRef.current?.getBoundingClientRect().height ?? MIN_COMMIT_HEIGHT
    const max = Math.max(MIN_COMMIT_HEIGHT, (panelRef.current?.getBoundingClientRect().height ?? 600) - 160)
    let height = startHeight
    const move = (moved: MouseEvent) => {
      height = Math.min(max, Math.max(MIN_COMMIT_HEIGHT, startHeight + startY - moved.clientY))
      setCommitHeight(height)
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.classList.remove('og-resizing-row')
      saveCommitHeight(height)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    document.body.classList.add('og-resizing-row')
  }

  // The file or folder menu opens under its "…" button, or at the pointer on a right-click.
  const handleRowClick = (side: SelectableChangeSide) => (file: FileChange, event: ReactMouseEvent, orderedPaths: readonly string[]) => {
    const toggle = event.metaKey || event.ctrlKey
    const range = event.shiftKey
    setSelection((current) => selectFileRow(current, side, file.path, orderedPaths, { toggle, range }))
    if (!toggle && !range) openDiff(file, side)
  }
  const openRowFileMenu = (
    file: FileChange,
    side: SelectableChangeSide,
    orderedPaths: readonly string[],
    x: number,
    y: number,
  ) => {
    const { nextState, selectedPaths } = contextMenuSelection(selection, side, file.path)
    if (nextState !== selection) setSelection(nextState)
    const groupFiles = side === 'unstaged' ? shownUnstaged : shownStaged
    const chosen = selectedFilesInOrder(groupFiles, orderedPaths, selectedPaths)
    openMenuAt(x, y, fileMenu(store, file, side, chosen))
  }
  const rowMenu = (file: FileChange, side: SelectableChangeSide, orderedPaths: readonly string[]) => (event: ReactMouseEvent) => {
    event.stopPropagation()
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    openRowFileMenu(file, side, orderedPaths, rect.left, rect.bottom + 2)
  }
  const rowContextMenu = (side: SelectableChangeSide) => (file: FileChange, event: ReactMouseEvent, orderedPaths: readonly string[]) => {
    event.preventDefault()
    openRowFileMenu(file, side, orderedPaths, event.clientX, event.clientY)
  }
  const conflictedContextMenu = (file: FileChange) => (event: ReactMouseEvent) => {
    event.preventDefault()
    openMenuAt(event.clientX, event.clientY, fileMenu(store, file, 'unstaged'))
  }
  const openGroupMenu = (side: SelectableChangeSide, groupFiles: readonly FileChange[], x: number, y: number) =>
    openMenuAt(x, y, changeGroupMenu(store, side, groupFiles, { filtered: filtering }))
  const groupButtonMenu = (side: SelectableChangeSide, groupFiles: readonly FileChange[]) => (event: ReactMouseEvent) => {
    event.stopPropagation()
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    openGroupMenu(side, groupFiles, rect.left, rect.bottom + 2)
  }
  const groupContextMenu = (side: SelectableChangeSide, groupFiles: readonly FileChange[]) => (event: ReactMouseEvent) => {
    event.preventDefault()
    openGroupMenu(side, groupFiles, event.clientX, event.clientY)
  }
  const folderMenuAt = (folderPath: string, under: FileChange[], side: ChangeSide, x: number, y: number) =>
    openMenuAt(x, y, folderMenu(store, folderPath, under, side))
  const folderButtonMenu = (folderPath: string, under: FileChange[], side: ChangeSide) => (event: ReactMouseEvent) => {
    event.stopPropagation()
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    folderMenuAt(folderPath, under, side, rect.left, rect.bottom + 2)
  }
  const folderContextMenu = (side: ChangeSide) => (folderPath: string, under: FileChange[]) => (event: ReactMouseEvent) => {
    event.preventDefault()
    folderMenuAt(folderPath, under, side, event.clientX, event.clientY)
  }

  const stop = (action: () => void) => (event: ReactMouseEvent) => {
    event.stopPropagation()
    action()
  }

  const takeSide = (file: FileChange, side: 'ours' | 'theirs') =>
    stop(() => void runOperation(store, `Take ${side}`, () => api.git.takeConflictSide(repoPath, file.path, side), 'worktree'))

  const toggleGroup = (side: ChangeSide) => setCollapsed((current) => ({ ...current, [side]: !current[side] }))

  const shownUniqueFiles = useMemo(() => {
    const seen = new Set<string>()
    return [...shownConflicted, ...shownUnstaged, ...shownStaged].filter((file) => {
      if (seen.has(file.path)) return false
      seen.add(file.path)
      return true
    })
  }, [shownConflicted, shownUnstaged, shownStaged])
  const shownFiles = shownUniqueFiles.length

  return (
    <div className="og-side og-side--right og-wip" data-testid="commit-panel" ref={panelRef}>
      <header className="og-wip__header">
        <IconButton
          icon={Trash2}
          label={filtering ? `Discard the changes of the ${shownFiles} matching files` : 'Discard all changes'}
          size="sm"
          className="og-wip__discard"
          disabled={shownFiles === 0}
          onClick={() => void (filtering ? discardPaths(store, pathsOf(shownUniqueFiles), { includeStaged: true }) : discardAll(store))}
          data-testid="discard-all"
        />
        <div className="og-wip__title og-commit__branch">
          {detached ? (
            <span className="og-commit__detached" data-tip="HEAD is not on a branch. Commits made here can be lost.">
              <TriangleAlert className="og-btn__icon" aria-hidden />
              {files.length > 0 ? `${countLabel(files.length, 'file change')} on detached HEAD` : 'Detached HEAD'}
            </span>
          ) : (
            <>
              <span>{files.length > 0 ? `${countLabel(files.length, 'file change')} on` : inMerge ? 'Merge in progress on' : 'No changes on'}</span>
              <span className="og-commit__branch-name" style={{ '--branch-color': `var(--branch-${branch ? colorOf(branch) : 0})` } as CSSProperties}>
                {branch?.name ?? headName}
              </span>
              {tracking && <span className="og-commit__tracking">{tracking}</span>}
            </>
          )}
        </div>
        <Button
          size="sm"
          icon={Sparkles}
          className="og-wip__explain"
          disabled={!hasPendingChanges}
          data-tip={hasPendingChanges ? 'Explain pending changes in a new Agent chat' : 'No pending changes to explain'}
          onClick={() => explainPendingChanges(store)}
          data-testid="explain-changes"
        >
          Explain
        </Button>
        <IconButton
          icon={X}
          label="Close changes"
          tip="Close (Esc)"
          size="sm"
          onClick={() => store.getState().closePanel()}
          data-testid="close-changes"
        />
      </header>

      {files.length > 0 && (
        <div className="og-wip__toolbar">
          <IconButton
            icon={descending ? ArrowUpZA : ArrowDownAZ}
            label={descending ? 'Sort files A to Z' : 'Sort files Z to A'}
            size="sm"
            onClick={() => setDescending((value) => !value)}
            data-testid="sort-files"
          />
          <SegmentedControl
            label="Show files"
            className="og-wip__view"
            value={changesView}
            onChange={(value) => void updateSettings({ changesView: value })}
            options={[
              { value: 'path', label: 'Path', icon: List, tip: 'List files by their full path' },
              { value: 'tree', label: 'Tree', icon: ListTree, tip: 'Group files under their folders' },
            ]}
          />
          <div className={cx('og-wip__filter', fileFilter && 'og-wip__filter--clearable')}>
            <Search className="og-wip__filter-icon" aria-hidden />
            <input
              className={cx('og-input', compiledFilter.error && 'og-input--invalid')}
              placeholder={regexMode ? 'Regex filter…' : 'Filter'}
              aria-label="Filter files"
              aria-invalid={Boolean(compiledFilter.error) || undefined}
              data-testid="file-filter"
              value={fileFilter}
              onChange={(event) => setFileFilter(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && fileFilter !== '') {
                  event.stopPropagation()
                  setFileFilter('')
                }
              }}
            />
            <div className="og-wip__filter-actions">
              {fileFilter && <IconButton icon={X} label="Clear the file filter" size="sm" onClick={() => setFileFilter('')} />}
              <button
                type="button"
                className={cx('og-wip__filter-toggle', regexMode && 'og-wip__filter-toggle--active')}
                data-testid="file-filter-regex"
                aria-label="Use regular expression"
                aria-pressed={regexMode}
                data-tip="Use regular expression (glob like *.ts and /regex/i also work)"
                onClick={() => setRegexMode((value) => !value)}
              >
                <Regex aria-hidden />
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="og-wip__files">
        {compiledFilter.error ? (
          <div className="og-side__note og-side__note--danger" role="status" data-testid="file-filter-error">
            Invalid regular expression: {compiledFilter.error}
          </div>
        ) : (
          filtering &&
          underFilter.length === 0 && (
            <div className="og-side__note" role="status">
              No files match “{fileFilter.trim()}”.
            </div>
          )
        )}
        {unborn && files.length === 0 && <EmptyState title="Nothing here yet">Add files, stage them, then write a summary and make the first commit.</EmptyState>}
        {status?.clean && !unborn && (
          inMerge ? (
            <EmptyState title="Merge ready to commit" icon={GitCommitHorizontal}>
              All conflicts are resolved with no file changes against HEAD. Review the merge message and commit to complete the merge.
            </EmptyState>
          ) : (
            <EmptyState title="Working directory clean" icon={Sparkles}>
              Edit files, or drag a branch onto another to merge or rebase.
            </EmptyState>
          )
        )}

        {conflicted.length > 0 && (
          <ChangeGroup
            title="Conflicted Files"
            side="conflicted"
            shown={shownConflicted.length}
            total={conflicted.length}
            collapsed={collapsed.conflicted}
            onToggle={() => toggleGroup('conflicted')}
            grow={false}
            // With no merge or rebase in progress, these are saved changes that conflicted as they were applied again.
            note={
              !operation &&
              'These files conflicted when saved changes were applied again. Resolve them as you would any change; a copy is kept in the stash.'
            }
          >
            <FileList
              files={shownConflicted}
              side="conflicted"
              tree={tree}
              descending={descending}
              selected={null}
              unsaved={hasUnsaved}
              menu={conflictedContextMenu}
              folderMenu={folderContextMenu('conflicted')}
              onOpen={(file) => store.getState().openView({ kind: 'merge', path: file.path })}
              renderActions={(file) => (
                <>
                  <button type="button" className="og-btn og-btn--sm" onClick={takeSide(file, 'ours')} data-tip="Keep the current branch's version">
                    Ours
                  </button>
                  <button type="button" className="og-btn og-btn--sm" onClick={takeSide(file, 'theirs')} data-tip="Keep the incoming version">
                    Theirs
                  </button>
                </>
              )}
            />
          </ChangeGroup>
        )}

        {files.length > 0 && (
          <>
            <ChangeGroup
              title="Unstaged Files"
              side="unstaged"
              shown={shownUnstaged.length}
              total={unstaged.length}
              collapsed={collapsed.unstaged}
              onToggle={() => toggleGroup('unstaged')}
              onHeaderContextMenu={groupContextMenu('unstaged', shownUnstaged)}
              // Under a filter, the bulk action takes the files shown and no others.
              action={
                <>
                  {shownUnstaged.length > 0 && (
                    <>
                      <IconButton
                        icon={RotateCcw}
                        label={filtering ? `Discard unstaged changes of ${countLabel(shownUnstaged.length, 'matching file')}` : 'Discard all unstaged changes'}
                        size="sm"
                        className="og-wip__discard-unstaged"
                        onClick={() => void (filtering ? discardPaths(store, pathsOf(shownUnstaged)) : discardAllUnstaged(store))}
                        data-testid="discard-unstaged"
                      />
                      <Button
                        size="sm"
                        className="og-wip__bulk og-wip__bulk--stage"
                        aria-label={filtering ? `Stage the ${shownUnstaged.length} matching files` : 'Stage all changes'}
                        onClick={() => void (filtering ? stagePaths(store, pathsOf(shownUnstaged)) : stageAll(store))}
                        data-testid="stage-all"
                      >
                        {filtering ? 'Stage Matching' : 'Stage All Changes'}
                      </Button>
                    </>
                  )}
                  <IconButton
                    icon={Ellipsis}
                    label="More unstaged actions"
                    size="sm"
                    onClick={groupButtonMenu('unstaged', shownUnstaged)}
                    data-testid="unstaged-more"
                  />
                </>
              }
            >
              <FileList
                files={shownUnstaged}
                side="unstaged"
                tree={tree}
                descending={descending}
                selected={openDiffOf('unstaged')}
                selectedPaths={selection.side === 'unstaged' ? selection.paths : undefined}
                showSelectionRing={selection.side === 'unstaged' && (selection.paths.size > 1 || selection.explicit)}
                unsaved={hasUnsaved}
                onRowClick={handleRowClick('unstaged')}
                onRowContextMenu={rowContextMenu('unstaged')}
                folderMenu={folderContextMenu('unstaged')}
                onOpen={(file) => openDiff(file, 'unstaged')}
                onOrderChange={setUnstagedOrder}
                renderActions={(file, orderedPaths) => (
                  <>
                    <IconButton icon={RotateCcw} label="Discard changes" size="sm" onClick={stop(() => void discardPaths(store, [file.path]))} />
                    <IconButton icon={Ellipsis} label="More" size="sm" onClick={rowMenu(file, 'unstaged', orderedPaths)} />
                    <button
                      type="button"
                      className="og-btn og-btn--sm og-wip__row-btn og-wip__row-btn--stage"
                      aria-label="Stage file"
                      onClick={stop(() => void stagePaths(store, [file.path]))}
                    >
                      Stage File
                    </button>
                  </>
                )}
                renderFolderActions={(folderPath, under) => (
                  <>
                    <IconButton icon={RotateCcw} label="Discard all changes in folder" size="sm" onClick={stop(() => void discardPaths(store, pathsOf(under)))} />
                    <IconButton icon={Ellipsis} label="More" size="sm" onClick={folderButtonMenu(folderPath, under, 'unstaged')} />
                    <button
                      type="button"
                      className="og-btn og-btn--sm og-wip__row-btn og-wip__row-btn--stage"
                      aria-label="Stage folder"
                      onClick={stop(() => void stagePaths(store, pathsOf(under)))}
                    >
                      Stage Folder
                    </button>
                  </>
                )}
              />
            </ChangeGroup>

            <ChangeGroup
              title="Staged Files"
              side="staged"
              shown={shownStaged.length}
              total={staged.length}
              collapsed={collapsed.staged}
              onToggle={() => toggleGroup('staged')}
              onHeaderContextMenu={groupContextMenu('staged', shownStaged)}
              action={
                <>
                  {shownStaged.length > 0 && (
                    <Button
                      size="sm"
                      className="og-wip__bulk og-wip__bulk--unstage"
                      aria-label={filtering ? `Unstage the ${shownStaged.length} matching files` : 'Unstage all changes'}
                      onClick={() => void (filtering ? unstagePaths(store, pathsOf(shownStaged)) : unstageAll(store))}
                      data-testid="unstage-all"
                    >
                      {filtering ? 'Unstage Matching' : 'Unstage All Changes'}
                    </Button>
                  )}
                  <IconButton
                    icon={Ellipsis}
                    label="More staged actions"
                    size="sm"
                    onClick={groupButtonMenu('staged', shownStaged)}
                    data-testid="staged-more"
                  />
                </>
              }
            >
              <FileList
                files={shownStaged}
                side="staged"
                tree={tree}
                descending={descending}
                selected={openDiffOf('staged')}
                selectedPaths={selection.side === 'staged' ? selection.paths : undefined}
                showSelectionRing={selection.side === 'staged' && (selection.paths.size > 1 || selection.explicit)}
                unsaved={hasUnsaved}
                onRowClick={handleRowClick('staged')}
                onRowContextMenu={rowContextMenu('staged')}
                folderMenu={folderContextMenu('staged')}
                onOpen={(file) => openDiff(file, 'staged')}
                onOrderChange={setStagedOrder}
                renderActions={(file, orderedPaths) => (
                  <>
                    <IconButton icon={Ellipsis} label="More" size="sm" onClick={rowMenu(file, 'staged', orderedPaths)} />
                    <button
                      type="button"
                      className="og-btn og-btn--sm og-wip__row-btn og-wip__row-btn--unstage"
                      aria-label="Unstage file"
                      onClick={stop(() => void unstagePaths(store, [file.path]))}
                    >
                      Unstage File
                    </button>
                  </>
                )}
                renderFolderActions={(folderPath, under) => (
                  <>
                    <IconButton icon={Ellipsis} label="More" size="sm" onClick={folderButtonMenu(folderPath, under, 'staged')} />
                    <button
                      type="button"
                      className="og-btn og-btn--sm og-wip__row-btn og-wip__row-btn--unstage"
                      aria-label="Unstage folder"
                      onClick={stop(() => void unstagePaths(store, pathsOf(under)))}
                    >
                      Unstage Folder
                    </button>
                  </>
                )}
              />
            </ChangeGroup>
          </>
        )}
      </div>

      <div
        className="og-wip__splitter"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize the commit message"
        onMouseDown={startResize}
        onDoubleClick={() => {
          setCommitHeight(null)
          saveCommitHeight(0)
        }}
      />

      <div className="og-wip__commit og-commit" ref={commitRef} style={commitHeight ? { height: commitHeight } : undefined}>
        <div className="og-wip__tabs" role="tablist" aria-label="Commit or stash">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'commit'}
            className={cx('og-wip__tab', tab === 'commit' && 'og-wip__tab--active')}
            onClick={() => setTab('commit')}
          >
            <GitCommitHorizontal className="og-btn__icon" aria-hidden />
            Commit
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'stash'}
            aria-label="Stash"
            data-tip="Stash the changes"
            className={cx('og-wip__tab', tab === 'stash' && 'og-wip__tab--active')}
            onClick={() => setTab('stash')}
            data-testid="stash-tab"
          >
            <Archive className="og-btn__icon" aria-hidden />
          </button>
        </div>

        {tab === 'commit' ? (
          <div className="og-wip__form" role="tabpanel" aria-label="Commit">
            <Checkbox label="Amend previous commit" checked={amend} onChange={toggleAmend} />

            {isSmartAmending && (
              <div className="og-wip__amend-hint" role="status" data-testid="smart-amend-hint">
                <span className="og-wip__amend-hint-text">
                  Amending HEAD{headSha ? <span className="mono"> ({shortSha(headSha)})</span> : null}
                </span>
                <button
                  type="button"
                  className="og-link og-wip__amend-undo"
                  onClick={undoSmartAmend}
                  data-testid="smart-amend-undo"
                >
                  Undo
                </button>
              </div>
            )}

            <div className="og-wip__message">
              <div className="og-wip__summary">
                <input
                  className="og-wip__summary-input selectable"
                  aria-label="Commit summary"
                  placeholder={generating ? 'Generating a commit message…' : inMerge ? 'Merge commit summary' : unborn ? 'Initial commit summary' : 'Commit summary'}
                  value={summary}
                  readOnly={generating}
                  aria-busy={generating}
                  spellCheck={false}
                  onChange={(event) => setMessage(event.target.value, description)}
                  onKeyDown={summaryKeyDown}
                  onPaste={summaryPaste}
                  data-testid="commit-summary"
                />
                <span
                  className={cx('og-wip__counter', messageChecks.subjectTooLong && 'og-wip__counter--over')}
                  data-tip="Characters left before the summary gets cut off in most places that show it"
                  data-testid="commit-summary-counter"
                >
                  {remaining}
                </span>
                <IconButton
                  icon={generating ? Loader2 : Sparkles}
                  label={generating ? 'Generating commit message…' : 'Generate commit message'}
                  tip={generateTip}
                  size="sm"
                  className={cx('og-wip__ai', generating && 'og-commit__generating')}
                  disabled={generating || !canGenerateMessage}
                  aria-busy={generating}
                  onClick={() => void generateMessage()}
                  data-testid="generate-commit-message"
                />
              </div>
              <textarea
                ref={descriptionRef}
                className="og-wip__description selectable"
                aria-label="Commit description"
                placeholder="Description"
                value={description}
                readOnly={generating}
                spellCheck={false}
                onChange={(event) => setMessage(summary, event.target.value)}
                onKeyDown={commitOnModEnter}
                data-testid="commit-description"
              />
            </div>

            {(messageChecks.subjectTooLong || messageChecks.missingDescription) && (
              <div className="og-wip__checks" data-testid="commit-message-checks">
                {messageChecks.subjectTooLong && (
                  <div className="og-wip__check og-wip__check--warning" role="status" data-testid="commit-warning-subject-length">
                    <TriangleAlert className="og-wip__check-icon" aria-hidden />
                    <span>
                      Subject exceeds {COMMIT_SUMMARY_LIMIT} characters ({messageChecks.summaryLength}/{COMMIT_SUMMARY_LIMIT})
                    </span>
                  </div>
                )}
                {messageChecks.missingDescription && (
                  <div className="og-wip__check og-wip__check--hint" data-testid="commit-hint-no-description">
                    <span>No description</span>
                  </div>
                )}
              </div>
            )}

            {todoResult && todoResult.matches.length > 0 && (
              <div className="og-wip__todos" data-testid="commit-todos">
                <div className="og-wip__todos-header">
                  <button
                    type="button"
                    className="og-wip__todos-toggle"
                    aria-expanded={todosExpanded}
                    onClick={() => setTodosExpanded((value) => !value)}
                    data-testid="commit-todos-toggle"
                  >
                    {todosExpanded ? <ChevronDown className="og-btn__icon" aria-hidden /> : <ChevronRight className="og-btn__icon" aria-hidden />}
                    <TriangleAlert className="og-wip__todos-icon" aria-hidden />
                    <span>
                      {countLabel(todoResult.matches.length, 'TODO')}
                      {todoResult.truncated ? '+' : ''} in changed lines
                    </span>
                  </button>
                  <button
                    type="button"
                    className="og-link og-wip__todos-open"
                    onClick={() => store.getState().openView({ kind: 'todoScan' })}
                    data-testid="commit-todos-open-view"
                  >
                    View all
                  </button>
                </div>
                {todosExpanded && (
                  <div className="og-wip__todos-list" data-testid="commit-todos-list">
                    {todoResult.matches.map((match) => {
                      const parts = splitTodoHighlight(match.text, match.column)
                      return (
                        <button
                          key={`${match.source}:${match.path}:${match.line}:${match.column}`}
                          type="button"
                          className="og-wip__todo-item"
                          data-testid="commit-todo-item"
                          data-file={match.path}
                          data-line={match.line}
                          data-source={match.source}
                          onClick={() => store.getState().openView(todoDiffNavigation(match))}
                        >
                          <span className="og-wip__todo-loc mono">
                            <span className="og-truncate">{match.path}</span>
                            <span>:{match.line}</span>
                            <span className="og-wip__todo-source">{todoSourceLabel(match.source)}</span>
                          </span>
                          <span className="og-wip__todo-text mono og-truncate">
                            {parts.before}
                            {parts.marker && <mark className="og-todo-mark">{parts.marker}</mark>}
                            {parts.after}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="og-wip__options">
              <button type="button" className="og-wip__options-toggle" aria-expanded={showOptions} onClick={() => setShowOptions((value) => !value)}>
                {showOptions ? <ChevronDown className="og-btn__icon" aria-hidden /> : <ChevronRight className="og-btn__icon" aria-hidden />}
                Commit options
              </button>
              {showOptions && (
                <div className="og-wip__options-body">
                  <Checkbox label="Skip git hooks (--no-verify)" checked={noVerify} onChange={setNoVerify} />
                  <Checkbox label="Add a Signed-off-by line" checked={signoff} onChange={setSignoff} />
                  <button
                    type="button"
                    className="og-link"
                    onClick={() => setMessage(summary, `${description.trimEnd()}${description.trim() ? '\n\n' : ''}Co-authored-by: `)}
                  >
                    Add a co-author
                  </button>
                </div>
              )}
              <Checkbox label="Push after committing" checked={pushAfterCommit} onChange={(value) => void updateSettings({ pushAfterCommit: value })} />
            </div>

            <Button
              variant="primary"
              block
              size="lg"
              className="og-wip__commit-btn og-wip__commit-btn--commit"
              disabled={!canCommit}
              onClick={() => void commit()}
              data-testid="commit-button"
            >
              <GitCommitHorizontal className="og-btn__icon" aria-hidden />
              {commitLabel}
            </Button>
          </div>
        ) : (
          <div className="og-wip__form" role="tabpanel" aria-label="Stash">
            <div className="og-wip__message og-wip__message--stash">
              <textarea
                className="og-wip__description og-wip__stash-input selectable"
                aria-label="Stash message"
                placeholder={generatingStash ? 'Generating a stash message…' : 'Stash message (optional)'}
                value={stashMessage}
                readOnly={generatingStash}
                aria-busy={generatingStash}
                spellCheck={false}
                onChange={(event) => setStashMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault()
                    if (!generatingStash) void stash()
                  }
                }}
                data-testid="stash-message"
              />
              <IconButton
                icon={generatingStash ? Loader2 : Sparkles}
                label={generatingStash ? 'Generating stash message…' : 'Generate stash message'}
                tip={generateStashTip}
                size="sm"
                className={cx('og-wip__ai og-wip__stash-ai', generatingStash && 'og-commit__generating')}
                disabled={generatingStash || !canGenerateStashMessage}
                aria-busy={generatingStash}
                onClick={() => void generateStashMessage()}
                data-testid="generate-stash-message"
              />
            </div>
            <Checkbox label="Include untracked files" checked={stashUntracked} onChange={setStashUntracked} />
            <Button
              variant="primary"
              block
              size="lg"
              className="og-wip__commit-btn"
              disabled={Boolean(status?.clean) || Boolean(busy) || generatingStash}
              onClick={() => void stash()}
              data-testid="stash-changes"
            >
              <Archive className="og-btn__icon" aria-hidden />
              Stash Changes
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
