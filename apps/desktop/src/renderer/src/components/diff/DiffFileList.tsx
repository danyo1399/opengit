import { useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import {
  ArrowDownAZ,
  ArrowUpZA,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDiff,
  FileMinus,
  FilePen,
  FilePlus,
  FileSymlink,
  FileText,
  FileWarning,
  Folder,
  FolderOpen,
  List,
  ListTree,
  type LucideIcon,
} from 'lucide-react'
import type { FileDiff as FileDiffType } from '@opengit/core'
import { useApp } from '@renderer/state/appStore'
import type { TooltipSide } from '@renderer/ui/Tooltip'
import { IconButton } from '@renderer/ui/Button'
import { FolderChangeCounts } from '@renderer/ui/FolderChangeCounts'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { baseName, dirName } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { buildFileTree, comparePaths, countChanges, diffStatusBucket, filePathTip, itemsUnder, mergeDiffFiles, type DiffListEntry, type FileTreeNode } from '@renderer/util/fileTree'

const SPECS: Record<FileDiffType['status'], { icon: LucideIcon; tone: string; label: string }> = {
  added: { icon: FilePlus, tone: 'added', label: 'Added' },
  deleted: { icon: FileMinus, tone: 'deleted', label: 'Deleted' },
  modified: { icon: FilePen, tone: 'modified', label: 'Modified' },
  renamed: { icon: FileSymlink, tone: 'renamed', label: 'Renamed' },
  copied: { icon: Copy, tone: 'renamed', label: 'Copied' },
  typechange: { icon: FileDiff, tone: 'modified', label: 'Type changed' },
  unmerged: { icon: FileWarning, tone: 'conflicted', label: 'Unmerged' },
}

/** Icon for a file's kind of change in a diff. */
export function DiffStatusIcon({ status, className }: { status: FileDiffType['status']; className?: string }) {
  const spec = SPECS[status] ?? SPECS.modified
  return <spec.icon className={cx('og-status-icon', `og-status-icon--${spec.tone}`, className)} aria-label={spec.label} />
}

/** The files a diff touches (or every file in a commit), by path or as a tree of folders. */
export function DiffFileList({
  files,
  selected,
  onSelect,
  onFileContextMenu,
  onFolderContextMenu,
  viewAll = false,
  onViewAllChange,
  allFiles,
  allFilesError,
  onSelectUnchanged,
  emptyTitle = 'No changed files',
  tooltipSide = 'left',
}: {
  files: readonly FileDiffType[]
  selected: string | null
  onSelect: (path: string) => void
  onFileContextMenu?: (entry: DiffListEntry<FileDiffType>, event: ReactMouseEvent) => void
  onFolderContextMenu?: (folderPath: string, entries: DiffListEntry<FileDiffType>[], event: ReactMouseEvent) => void
  /** Show every file in the commit's tree, not only the ones in `files`. */
  viewAll?: boolean
  /** When set, offers the "View all files" toggle in the toolbar. */
  onViewAllChange?: (next: boolean) => void
  /** Every file path in the commit when `viewAll` is on; null while loading. */
  allFiles?: readonly string[] | null
  /** Error text if loading `allFiles` failed. */
  allFilesError?: string
  /** Called when an unchanged file is picked in `viewAll` mode; falls back to `onSelect`. */
  onSelectUnchanged?: (path: string) => void
  /** Shown when `files` is empty and `viewAll` is off. */
  emptyTitle?: string
  /** Preferred side for the full-path hover tooltip. */
  tooltipSide?: TooltipSide
}) {
  const { changesView } = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)
  const [descending, setDescending] = useState(false)
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())

  const tree = changesView === 'tree'

  const toggle = (path: string) =>
    setClosed((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const entries = useMemo<DiffListEntry<FileDiffType>[]>(
    () => (viewAll ? (allFiles ? mergeDiffFiles(files, allFiles) : []) : files.map((diff) => ({ path: diff.path, diff }))),
    [files, viewAll, allFiles],
  )
  const nodes = useMemo(() => (tree ? buildFileTree(entries, (entry) => entry.path, descending) : []), [entries, tree, descending])
  const sorted = useMemo(() => (tree ? [] : [...entries].sort((a, b) => comparePaths(a.path, b.path, descending))), [entries, tree, descending])

  const additions = useMemo(() => files.reduce((sum, file) => sum + file.additions, 0), [files])
  const deletions = useMemo(() => files.reduce((sum, file) => sum + file.deletions, 0), [files])

  const renderRow = (entry: DiffListEntry<FileDiffType>, depth?: number) => {
    const folder = depth === undefined ? dirName(entry.path) : ''
    const active = entry.path === selected
    return (
      <button
        type="button"
        key={`file:${entry.path}`}
        className={cx('og-row og-file', active && 'og-row--active', !entry.diff && 'og-file--unchanged')}
        style={depth === undefined ? undefined : { paddingLeft: 22 + depth * 14 }}
        aria-current={active || undefined}
        data-file={entry.path}
        data-changed={entry.diff ? 'true' : 'false'}
        data-status={entry.diff ? entry.diff.status : 'unchanged'}
        data-tip={filePathTip(entry.path, entry.diff?.oldPath)}
        data-tip-side={tooltipSide}
        onClick={() => (entry.diff ? onSelect(entry.path) : (onSelectUnchanged ?? onSelect)(entry.path))}
        onContextMenu={onFileContextMenu ? (event) => onFileContextMenu(entry, event) : undefined}
      >
        {entry.diff ? <DiffStatusIcon status={entry.diff.status} /> : <FileText className="og-status-icon og-status-icon--none" aria-label="Unchanged" />}
        <span className="og-file__text">
          <span className="og-file__name">{baseName(entry.path)}</span>
          {folder && <span className="og-file__dir">{folder}</span>}
        </span>
        {entry.diff && (
          <span className="og-diffstat">
            <span className="og-add">+{entry.diff.additions}</span>
            <span className="og-del">−{entry.diff.deletions}</span>
          </span>
        )}
      </button>
    )
  }

  const renderNode = (node: FileTreeNode<DiffListEntry<FileDiffType>>, depth: number): ReactNode => {
    if (node.kind === 'file') return renderRow(node.item, depth)
    const open = !closed.has(node.path)
    const Icon = open ? FolderOpen : Folder
    const under = itemsUnder(node)
    const counts = open ? null : countChanges(under, (entry) => (entry.diff ? diffStatusBucket(entry.diff.status) : null))
    return (
      <div key={`folder:${node.path}/`} role="group" aria-label={node.path}>
        <button
          type="button"
          className="og-row og-file og-file--folder"
          style={{ paddingLeft: 6 + depth * 14 }}
          data-folder={node.path}
          aria-expanded={open}
          onClick={() => toggle(node.path)}
          onContextMenu={onFolderContextMenu ? (event) => onFolderContextMenu(node.path, under, event) : undefined}
        >
          {open ? <ChevronDown className="og-file__caret" aria-hidden /> : <ChevronRight className="og-file__caret" aria-hidden />}
          <Icon className="og-status-icon" aria-hidden />
          <span className="og-file__text">
            <span className="og-file__name">{node.name}</span>
            {counts && <FolderChangeCounts counts={counts} />}
          </span>
        </button>
        {open && node.children.map((child) => renderNode(child, depth + 1))}
      </div>
    )
  }

  const summary =
    viewAll && allFiles
      ? `${entries.length} ${entries.length === 1 ? 'file' : 'files'}${files.length !== entries.length ? ` (${files.length} changed)` : ''}`
      : `${files.length} ${files.length === 1 ? 'file' : 'files'}`

  let body: ReactNode
  if (viewAll && allFilesError) {
    body = <EmptyState title="The files could not be loaded">{allFilesError}</EmptyState>
  } else if (viewAll && allFiles == null) {
    body = <EmptyState title="Loading…" />
  } else if (entries.length === 0) {
    body = <EmptyState title={viewAll ? 'This commit has no files' : emptyTitle} />
  } else if (tree) {
    body = nodes.map((node) => renderNode(node, 0))
  } else {
    body = sorted.map((entry) => renderRow(entry))
  }

  return (
    <div className="og-difflist" data-testid="diff-file-list">
      <div className="og-difflist__header">
        <span data-testid="diff-file-count">{summary}</span>
        {files.length > 0 && (
          <span className="og-diffstat">
            <span className="og-add">+{additions}</span>
            <span className="og-del">−{deletions}</span>
          </span>
        )}
      </div>
      <div className="og-difflist__toolbar">
        <IconButton
          icon={descending ? ArrowUpZA : ArrowDownAZ}
          label={descending ? 'Sort files A to Z' : 'Sort files Z to A'}
          size="sm"
          onClick={() => setDescending((value) => !value)}
          data-testid="diff-sort-files"
        />
        <SegmentedControl
          label="Show files"
          className="og-difflist__view"
          value={changesView}
          onChange={(value) => void updateSettings({ changesView: value })}
          options={[
            { value: 'path', label: 'Path', icon: List, tip: 'List files by their full path' },
            { value: 'tree', label: 'Tree', icon: ListTree, tip: 'Group files under their folders' },
          ]}
        />
        {onViewAllChange && (
          <label className="og-check og-difflist__all" data-tip="Show every file in this commit, not only the ones it changed">
            <input
              type="checkbox"
              className="og-check__input"
              checked={viewAll}
              onChange={(event) => onViewAllChange(event.target.checked)}
              data-testid="view-all-files"
            />
            <span>View all files</span>
          </label>
        )}
      </div>
      <div className="og-difflist__scroll">{body}</div>
    </div>
  )
}
