/**
 * A service that tracks work apart from where a repository is hosted, Jira or
 * Trello, in the left panel wherever it can be asked: the user's own open
 * items, or what a filter brings. Written once for both, from what each says
 * of itself.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, Search } from 'lucide-react'
import type { StoreApi } from 'zustand'
import type { Issue } from '@shared/types'
import { errorMessage } from '@renderer/api/client'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import { getEnabledIssueWorkflowActions, invokeIssueWorkflowAction } from '@renderer/state/workflowsStore'
import { createBranchForIssue, openOnGitHub } from '@renderer/state/actions/github'
import { deleteIssueMenuLabel, deleteIssueWithConfirm } from '@renderer/state/actions/issues'
import { useApp } from '@renderer/state/appStore'
import { useTracker } from '@renderer/state/forge'
import { issueScopeKey, onIssueObserved, onIssuesChanged } from '@renderer/state/issueSync'
import { useRepoStore, type RepoState } from '@renderer/state/repoStore'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import type { Tracker, TrackerKind } from '@renderer/state/trackers'
import { IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { serializeTooltipPills } from '@renderer/ui/Tooltip'
import { ISSUE_LIST_FOCUS_STALE_MS, mergeObservedIssue } from '@renderer/util/issues'
import { shouldRefreshOnFocus } from '@renderer/util/pullRequests'

type Load = { status: 'loading' } | { status: 'unavailable'; reason: string } | { status: 'ready'; items: Issue[] }

/** How many are listed before pointing to the service for the rest. */
const SHOWN = 10

/** Build the context menu for a tracker item (Jira or Trello) in the left panel. */
export function buildTrackerContextMenu(
  store: StoreApi<RepoState>,
  { issue, kind }: { issue: Issue; kind: TrackerKind },
): MenuItem[] {
  const workflowActions = getEnabledIssueWorkflowActions()
  return [
    { label: 'Triage with agent…', onSelect: () => void triageIssueWithAgent(store, { issue, provider: kind }) },
    ...workflowActions.map((action) => ({
      label: action.name,
      onSelect: () => void invokeIssueWorkflowAction(action.id, store, { issue, provider: kind }),
    })),
    { label: 'Create a branch for this issue', onSelect: () => void createBranchForIssue(store, issue) },
    { label: 'Open in browser', onSelect: () => openOnGitHub(issue.url) },
    { label: 'Copy link', onSelect: () => void navigator.clipboard.writeText(issue.url) },
    ...(kind === 'jira'
      ? [
          { type: 'separator' as const },
          {
            label: deleteIssueMenuLabel('jira'),
            danger: true,
            onSelect: () => void deleteIssueWithConfirm(store, { issue, provider: 'jira' }),
          },
        ]
      : []),
  ]
}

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

  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const lastLoadedAtRef = useRef(0)
  const readyRef = useRef(false)
  readyRef.current = load.status === 'ready'
  const loadRef = useRef<(silent?: boolean) => Promise<void>>(async () => undefined)

  const fetchItems = useCallback(
    async (silent = false): Promise<void> => {
      // Until it is known whether the service can be asked, there is nothing to ask.
      if (!source) return
      const seq = ++requestSeqRef.current
      if (!silent) setLoad({ status: 'loading' })
      try {
        const items = await tracker.list(paused)
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        lastLoadedAtRef.current = Date.now()
        setLoad({ status: 'ready', items })
      } catch (error) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        if (!silent) setLoad({ status: 'unavailable', reason: errorMessage(error) })
      }
    },
    [paused, source, tracker],
  )
  loadRef.current = fetchItems

  useEffect(() => {
    mountedRef.current = true
    void fetchItems(false)
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [fetchItems, refreshKey, jiraRevision])

  useEffect(() => {
    const scope = issueScopeKey('', kind)
    const stopObserved = onIssueObserved((changedScope, observed) => {
      if (changedScope !== scope) return
      setLoad((current) => {
        if (current.status !== 'ready') return current
        const merged = mergeObservedIssue(current.items, observed)
        return merged.changed ? { ...current, items: merged.items } : current
      })
    })
    const stopChanged = onIssuesChanged((changedScope) => {
      if (changedScope === scope) void loadRef.current(true)
    })
    return () => {
      stopObserved()
      stopChanged()
    }
  }, [kind])

  useEffect(() => {
    const onFocus = () => {
      if (readyRef.current && shouldRefreshOnFocus(lastLoadedAtRef.current, Date.now(), ISSUE_LIST_FOCUS_STALE_MS)) {
        void loadRef.current(true)
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // Opened by what the service calls it: its id, where that is not its name.
  const show = (issue: Issue): void => store.getState().openView({ kind: 'issue', number: issue.number, key: issue.id ?? issue.key, tracker: kind })
  const menu = (issue: Issue) => buildTrackerContextMenu(store, { issue, kind })
  const more = load.status === 'ready' ? tracker.more(paused, load.items) : null

  return (
    <div className="og-side__section-content" data-testid={`${kind}-section`}>
      <div className="og-side__controls">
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
            data-tip={issue.title}
            data-tip-pills={serializeTooltipPills(issue.labels)}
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
