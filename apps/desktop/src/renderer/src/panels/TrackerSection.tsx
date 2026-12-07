/**
 * A service that tracks work apart from where a repository is hosted, Jira or
 * Trello, in the left panel wherever it can be asked: the user's own open
 * items, or what a filter brings. Written once for both, from what each says
 * of itself.
 */
import { useEffect, useState } from 'react'
import { Plus, Search } from 'lucide-react'
import type { Issue } from '@shared/types'
import { errorMessage } from '@renderer/api/client'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import { createBranchForIssue, openOnGitHub } from '@renderer/state/actions/github'
import { useApp } from '@renderer/state/appStore'
import { useTracker } from '@renderer/state/forge'
import { useRepoStore } from '@renderer/state/repoStore'
import { openContextMenu } from '@renderer/state/uiStore'
import type { Tracker } from '@renderer/state/trackers'
import { IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'

type Load = { status: 'loading' } | { status: 'unavailable'; reason: string } | { status: 'ready'; items: Issue[] }

/** How many are listed before pointing to the service for the rest. */
const SHOWN = 10

export function TrackerSection({ tracker, refreshKey = 0 }: { tracker: Tracker; refreshKey?: number }) {
  const store = useRepoStore()
  const source = useTracker(tracker.kind)
  const kind = tracker.kind
  const jiraRevision = useApp((state) => (kind === 'jira' ? state.jiraRevision : 0))
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  // The filter, in whatever the service takes; asked of it once typing pauses.
  const [filter, setFilter] = useState('')
  const [paused, setPaused] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setPaused(filter), 300)
    return () => clearTimeout(timer)
  }, [filter])

  useEffect(() => {
    // Until it is known whether the service can be asked, there is nothing to ask.
    if (!source) return
    let cancelled = false
    setLoad({ status: 'loading' })
    void (async () => {
      try {
        const items = await tracker.list(paused)
        if (!cancelled) setLoad({ status: 'ready', items })
      } catch (error) {
        if (!cancelled) setLoad({ status: 'unavailable', reason: errorMessage(error) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [paused, refreshKey, source, tracker, jiraRevision])

  // Opened by what the service calls it: its id, where that is not its name.
  const show = (issue: Issue): void => store.getState().openView({ kind: 'issue', number: issue.number, key: issue.id ?? issue.key, tracker: kind })
  const menu = (issue: Issue) => [
    { label: 'Triage with agent…', onSelect: () => void triageIssueWithAgent(store, { issue, provider: kind }) },
    { label: 'Create a branch for this issue', onSelect: () => void createBranchForIssue(store, issue) },
    { label: 'Open in browser', onSelect: () => openOnGitHub(issue.url) },
    { label: 'Copy link', onSelect: () => void navigator.clipboard.writeText(issue.url) },
  ]
  const more = load.status === 'ready' ? tracker.more(paused, load.items) : null

  return (
    <div data-testid={`${kind}-section`}>
      <div className="og-side__search og-prfilter">
        <Search className="og-side__search-icon" aria-hidden />
        <input
          className="og-input"
          placeholder={`Filter: ${tracker.filter}…`}
          aria-label={`Filter ${tracker.items}`}
          data-testid={`${kind}-filter`}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>
      {load.status === 'loading' && (
        <div className="og-side__note">
          <Spinner />
          Looking up {tracker.items}…
        </div>
      )}
      {load.status === 'unavailable' && <div className="og-side__note">{load.reason}</div>}
      {load.status === 'ready' && load.items.length === 0 && <div className="og-side__note">{paused.trim() ? `No ${tracker.items} match.` : tracker.none}</div>}
      {load.status === 'ready' &&
        load.items.slice(0, SHOWN).map((issue) => (
          <div
            key={issue.id ?? issue.key ?? issue.number}
            className="og-row og-pr"
            role="button"
            tabIndex={0}
            data-testid={`${kind}-${issue.key ?? issue.number}`}
            data-tip={[issue.title, issue.labels.join(', ')].filter(Boolean).join('\n')}
            onClick={() => show(issue)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') show(issue)
            }}
            onContextMenu={(event) => {
              event.preventDefault()
              openContextMenu(event, menu(issue))
            }}
          >
            <span className="og-pr__number">{issue.key ?? `#${issue.number}`}</span>
            <span className="og-row__label og-truncate">{issue.title}</span>
            {issue.state === 'closed' && <span className="og-badge">Done</span>}
          </div>
        ))}
      {load.status === 'ready' && load.items.length > SHOWN && more && (
        <button type="button" className="og-side__note og-link" onClick={() => openOnGitHub(more)}>
          and {load.items.length - SHOWN} more on {tracker.name}
        </button>
      )}
      {load.status === 'ready' && (
        <div className="og-side__foot">
          <span className="og-truncate og-faint" data-testid={`${kind}-summary`}>
            {paused.trim() || 'Assigned to you'}
          </span>
          <IconButton icon={Plus} label={`Create ${tracker.one}`} size="sm" onClick={() => void tracker.create(store)} />
        </div>
      )}
    </div>
  )
}
