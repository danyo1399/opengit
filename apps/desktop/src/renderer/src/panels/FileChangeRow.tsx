import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { ArrowRight, Copy, FileText, Minus, Pencil, Plus, TriangleAlert, type LucideIcon } from 'lucide-react'
import type { FileChange } from '@opengit/core'
import { baseName, dirName } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { filePathTip } from '@renderer/util/fileTree'
import { FileTypeIcon } from '@renderer/ui/FileTypeIcon'

interface StatusSpec {
  icon: LucideIcon
  title: string
  tone: string
}

const UNKNOWN: StatusSpec = { icon: FileText, title: 'Unchanged', tone: 'none' }

// The glyphs used here and on the graph's WIP row: a plus for a new file, a pencil for an edit, a minus for a deletion.
const STATUS: Record<string, StatusSpec> = {
  ' ': UNKNOWN,
  M: { icon: Pencil, title: 'Modified', tone: 'modified' },
  A: { icon: Plus, title: 'Added', tone: 'added' },
  D: { icon: Minus, title: 'Deleted', tone: 'deleted' },
  R: { icon: ArrowRight, title: 'Renamed', tone: 'renamed' },
  C: { icon: Copy, title: 'Copied', tone: 'renamed' },
  T: { icon: Pencil, title: 'Type changed', tone: 'modified' },
  '?': { icon: Plus, title: 'Untracked', tone: 'added' },
  U: { icon: TriangleAlert, title: 'Conflicted', tone: 'conflicted' },
}

/** Which list a file row belongs to. */
export type ChangeSide = 'staged' | 'unstaged' | 'conflicted'

/** Icon and name for a git status letter. */
export function statusSpec(code: string): StatusSpec {
  return STATUS[code] ?? UNKNOWN
}

export function StatusIcon({ code, className }: { code: string; className?: string }) {
  const spec = statusSpec(code)
  return <spec.icon className={cx('og-status-icon', `og-status-icon--${spec.tone}`, className)} aria-label={spec.title} />
}

/** One changed file: its status, name and folder, with optional hover actions. */
export function FileChangeRow({
  file,
  side,
  actions,
  onClick,
  onActivate,
  onContextMenu,
  unsaved,
  selected,
  multiSelected,
  showMultiSelection,
  depth,
}: {
  file: FileChange
  side: ChangeSide
  actions?: ReactNode
  onClick?: (event: ReactMouseEvent) => void
  /** Triggered by keyboard Enter to open the row. */
  onActivate?: () => void
  /** Opens the file's menu, as a right-click does. */
  onContextMenu?: (event: ReactMouseEvent) => void
  /** The file has edits made in the app that are not saved yet. */
  unsaved?: boolean
  /** Its diff is the one open. */
  selected?: boolean
  /** Part of the changes list's multi-selection. */
  multiSelected?: boolean
  /** Whether to show the multi-selection highlight on this row. */
  showMultiSelection?: boolean
  /** Set in a tree of folders: how deep the file is. The row then shows its name without its folder. */
  depth?: number
}) {
  const code = side === 'staged' ? file.indexStatus : side === 'unstaged' ? file.worktreeStatus : 'U'
  const folder = depth === undefined ? dirName(file.path) : ''
  return (
    <div
      className={cx('og-row og-file', selected && 'og-row--active', multiSelected && showMultiSelection && 'og-row--selected')}
      style={depth === undefined ? undefined : { paddingLeft: 22 + depth * 14 }}
      aria-current={selected || undefined}
      aria-selected={multiSelected || undefined}
      data-file={file.path}
      data-side={side}
      data-status={code.trim() || 'none'}
      data-selected={multiSelected ? 'true' : undefined}
      data-tip={filePathTip(file.path, file.originalPath)}
      data-tip-side="left"
      role="button"
      tabIndex={0}
      onMouseDown={(event) => {
        if (event.shiftKey) event.preventDefault()
      }}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onActivate?.()
      }}
      onContextMenu={onContextMenu}
    >
      <StatusIcon code={code} />
      <FileTypeIcon path={file.path} />
      <span className="og-file__text">
        <span className="og-file__name">
          {baseName(file.path)}
          {unsaved && <span className="og-unsaved-dot" data-tip="Unsaved changes" data-testid="file-unsaved" />}
        </span>
        {folder && <span className="og-file__dir">{folder}</span>}
        {file.originalPath && <span className="og-file__dir">← {file.originalPath}</span>}
      </span>
      {actions && <span className="og-row-actions og-row-action">{actions}</span>}
    </div>
  )
}
