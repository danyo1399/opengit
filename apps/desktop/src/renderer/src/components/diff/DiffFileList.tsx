import { Copy, FileDiff, FileMinus, FilePen, FilePlus, FileSymlink, FileWarning, type LucideIcon } from 'lucide-react'
import type { FileDiff as FileDiffType } from '@opengit/core'
import { baseName, dirName } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'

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

/** The files a diff touches, with per-file line counts. */
export function DiffFileList({
  files,
  selected,
  onSelect,
}: {
  files: readonly FileDiffType[]
  selected: string | null
  onSelect: (path: string) => void
}) {
  const additions = files.reduce((sum, file) => sum + file.additions, 0)
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0)
  return (
    <div className="og-difflist" data-testid="diff-file-list">
      <div className="og-difflist__header">
        <span>
          {files.length} {files.length === 1 ? 'file' : 'files'}
        </span>
        <span className="og-diffstat">
          <span className="og-add">+{additions}</span>
          <span className="og-del">−{deletions}</span>
        </span>
      </div>
      <div className="og-difflist__scroll">
        {files.map((file) => (
          <button
            type="button"
            key={file.path}
            className={cx('og-row og-difflist__row', file.path === selected && 'og-row--active')}
            data-file={file.path}
            onClick={() => onSelect(file.path)}
          >
            <DiffStatusIcon status={file.status} />
            <span className="og-file__text">
              <span className="og-file__name">{baseName(file.path)}</span>
              <span className="og-file__dir">{dirName(file.path)}</span>
            </span>
            <span className="og-diffstat">
              <span className="og-add">+{file.additions}</span>
              <span className="og-del">−{file.deletions}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}
