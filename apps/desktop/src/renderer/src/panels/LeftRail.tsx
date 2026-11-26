import type { LucideIcon } from 'lucide-react'
import { Archive, ChevronRight, Cloud, Laptop, Tag } from 'lucide-react'
import { useRepo } from '@renderer/state/repoStore'

interface RailItem {
  section: string
  label: string
  icon: LucideIcon
  count: number
}

/**
 * The left panel folded down to a strip of icons, shown while a file or diff is
 * open. Each icon stands for a section of the panel, with its count; any of them opens the panel.
 */
export function LeftRail({ onExpand }: { onExpand: () => void }) {
  const localCount = useRepo((state) => state.branches.filter((branch) => branch.isLocal).length)
  const remoteCount = useRepo((state) => state.remotes.length)
  const tagCount = useRepo((state) => state.tags.length)
  const stashCount = useRepo((state) => state.stashes.length)
  const items: RailItem[] = [
    { section: 'local', label: 'Local branches', icon: Laptop, count: localCount },
    { section: 'remote', label: 'Remotes', icon: Cloud, count: remoteCount },
    { section: 'tags', label: 'Tags', icon: Tag, count: tagCount },
    { section: 'stashes', label: 'Stashes', icon: Archive, count: stashCount },
  ]
  return (
    <nav className="og-rail" aria-label="Left panel, collapsed" data-testid="left-rail">
      <button type="button" className="og-rail__button og-rail__expand" aria-label="Expand the left panel" data-tip="Expand the left panel" onClick={onExpand} data-testid="expand-left">
        <ChevronRight className="og-rail__icon" aria-hidden />
      </button>
      {items.map(({ section, label, icon: Icon, count }) => (
        <button
          key={section}
          type="button"
          className="og-rail__button"
          aria-label={`${label}: ${count}`}
          data-tip={label}
          data-rail-section={section}
          onClick={onExpand}
        >
          <Icon className="og-rail__icon" aria-hidden />
          {count > 0 && <span className="og-rail__count">{count}</span>}
        </button>
      ))}
    </nav>
  )
}
