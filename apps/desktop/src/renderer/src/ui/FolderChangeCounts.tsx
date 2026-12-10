import { Minus, Pencil, Plus, TriangleAlert } from 'lucide-react'
import type { ChangeCounts } from '@renderer/util/fileTree'

/** Aggregated change counts shown on a collapsed folder row, omitting zero entries. */
export function FolderChangeCounts({ counts }: { counts: ChangeCounts }) {
  const entries = [
    { kind: 'conflicted', count: counts.conflicted, icon: TriangleAlert, label: 'conflicted' },
    { kind: 'modified', count: counts.modified, icon: Pencil, label: 'modified' },
    { kind: 'added', count: counts.added, icon: Plus, label: 'added' },
    { kind: 'deleted', count: counts.deleted, icon: Minus, label: 'deleted' },
  ].filter((entry) => entry.count > 0)

  if (entries.length === 0) return null

  return (
    <span className="og-folder-counts" data-testid="folder-change-counts">
      {entries.map(({ kind, count, icon: Icon, label }) => (
        <span
          key={kind}
          className={`og-folder-counts__item og-folder-counts__item--${kind}`}
          data-change-kind={kind}
          aria-label={`${count} ${label}`}
        >
          <Icon className="og-folder-counts__icon" aria-hidden />
          <span className="og-folder-counts__num">{count}</span>
        </span>
      ))}
    </span>
  )
}
