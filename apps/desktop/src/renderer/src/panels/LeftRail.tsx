import type { LucideIcon } from 'lucide-react'
import { Archive, ChevronRight, Cloud, Laptop, Tag } from 'lucide-react'
import { useApp } from '@renderer/state/appStore'
import { useRepo } from '@renderer/state/repoStore'
import { orderSections } from '@renderer/util/sidebarLayout'

interface RailItem {
  id: string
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
  const leftPanel = useApp((state) => state.settings.leftPanel)
  const localCount = useRepo((state) => state.branches.filter((branch) => branch.isLocal).length)
  const remoteCount = useRepo((state) => state.remotes.length)
  const tagCount = useRepo((state) => state.tags.length)
  const stashCount = useRepo((state) => state.stashes.length)
  const items: RailItem[] = [
    { id: 'local', section: 'local', label: 'Local branches', icon: Laptop, count: localCount },
    { id: 'remote', section: 'remote', label: 'Remotes', icon: Cloud, count: remoteCount },
    { id: 'tags', section: 'tags', label: 'Tags', icon: Tag, count: tagCount },
    { id: 'stash', section: 'stashes', label: 'Stashes', icon: Archive, count: stashCount },
  ]
  const hidden = new Set(leftPanel.hiddenSections)
  const visibleItems = orderSections(items, leftPanel.sectionOrder).filter((item) => !hidden.has(item.id))
  return (
    <nav className="og-rail" aria-label="Left panel, collapsed" data-testid="left-rail">
      <button type="button" className="og-rail__button og-rail__expand" aria-label="Expand the left panel" data-tip="Expand the left panel" onClick={onExpand} data-testid="expand-left">
        <ChevronRight className="og-rail__icon" aria-hidden />
      </button>
      {visibleItems.map(({ section, label, icon: Icon, count }) => (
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
