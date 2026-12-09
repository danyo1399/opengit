/** The open repository's issues on the service it is hosted on, GitHub or GitLab, listed in the left panel: those assigned to the signed-in user, or all of them. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, Search } from 'lucide-react'
import type { Issue } from '@shared/types'
import { errorMessage } from '@renderer/api/client'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import { createBranchForIssue, createIssueDialog, openOnGitHub } from '@renderer/state/actions/github'
import { useApp } from '@renderer/state/appStore'
import { forgeKind, hasIssues, listWords, useForge, type ForgeApi } from '@renderer/state/forge'
import { issueScopeKey, onIssueObserved, onIssuesChanged } from '@renderer/state/issueSync'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { SegmentedControl, Spinner } from '@renderer/ui/Misc'
import { serializeTooltipPills } from '@renderer/ui/Tooltip'
import { ISSUE_LIST_FOCUS_STALE_MS, mergeObservedIssue } from '@renderer/util/issues'
import { shouldRefreshOnFocus } from '@renderer/util/pullRequests'

type Load =
  | { status: 'loading' }
  | { status: 'unavailable'; reason: string }
  | { status: 'ready'; forge: ForgeApi; issues: Issue[]; slug: string; summary: string; unsupported: string[] }

/** How many issues the panel lists before pointing to the service for the rest. */
const SHOWN = 10

export function IssuesSection({ refreshKey = 0 }: { refreshKey?: number } = {}) {
  const store = useRepoStore()
  const path = useRepo((state) => state.path)
  // The service the repository is on, where it has issues; Bitbucket has none.
  const found = useForge(path)
  const forge = hasIssues(found) ? found : null
  const head = useRepo((state) => state.status?.head)
  // Read again whenever the current commit changes, as a push may have closed one or a fetch brought others.
  const headSha = head && head.type !== 'unborn' ? head.sha : ''
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  // The filter, in the service's own search syntax for issues. It is asked of the service once typing pauses.
  const [filter, setFilter] = useState('')
  const [paused, setPaused] = useState('')
  // The two lists to start from: the issues assigned to the signed-in user, or every one of them.
  const issuesScope = useApp((state) => state.settings.issuesScope)
  const updateSettings = useApp((state) => state.updateSettings)
  const mine = issuesScope === 'mine'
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

  const fetchIssues = useCallback(
    async (silent = false): Promise<void> => {
      if (!forge) return
      const seq = ++requestSeqRef.current
      if (!silent) setLoad({ status: 'loading' })
      try {
        const connection = await forge.connection(path)
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        if (!connection.ready) {
          if (!silent) setLoad({ status: 'unavailable', reason: connection.reason })
          return
        }
        const listed = await forge.listIssues(path, paused, mine)
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        lastLoadedAtRef.current = Date.now()
        setLoad({ status: 'ready', forge, issues: listed.items, slug: connection.slug ?? '', summary: listed.summary, unsupported: listed.unsupported })
      } catch (error) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        if (!silent) setLoad({ status: 'unavailable', reason: errorMessage(error) })
      }
    },
    [forge, path, paused, mine],
  )
  loadRef.current = fetchIssues

  useEffect(() => {
    mountedRef.current = true
    void fetchIssues(false)
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [fetchIssues, headSha, refreshKey])

  useEffect(() => {
    const scope = issueScopeKey(path)
    const stopObserved = onIssueObserved((changedScope, observed) => {
      if (changedScope !== scope) return
      setLoad((current) => {
        if (current.status !== 'ready') return current
        const merged = mergeObservedIssue(current.issues, observed)
        return merged.changed ? { ...current, issues: merged.items } : current
      })
    })
    const stopChanged = onIssuesChanged((changedScope) => {
      if (changedScope === scope) void loadRef.current(true)
    })
    return () => {
      stopObserved()
      stopChanged()
    }
  }, [path])

  useEffect(() => {
    const onFocus = () => {
      if (readyRef.current && shouldRefreshOnFocus(lastLoadedAtRef.current, Date.now(), ISSUE_LIST_FOCUS_STALE_MS)) {
        void loadRef.current(true)
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  const show = (issue: Issue): void => store.getState().openView({ kind: 'issue', number: issue.number })
  const menu = (issue: Issue, slug: string): MenuItem[] => {
    const provider = forgeKind(forge)
    return [
      ...(provider && provider !== 'bitbucket'
        ? [{ label: 'Triage with agent…', onSelect: () => void triageIssueWithAgent(store, { issue, provider, repoSlug: slug || undefined }) }]
        : []),
      { label: 'Create a branch for this issue', onSelect: () => void createBranchForIssue(store, issue) },
      { label: 'Open in browser', onSelect: () => openOnGitHub(issue.url) },
      { label: 'Copy link', onSelect: () => void navigator.clipboard.writeText(issue.url) },
    ]
  }

  return (
    <div className="og-side__section-content" data-testid="issues-section">
      <div className="og-side__controls">
        <div className="og-side__search og-prfilter">
          <Search className="og-side__search-icon" aria-hidden />
          <input
            className="og-input"
            placeholder={forge?.words.issueFilter ?? 'Filter…'}
            aria-label="Filter issues"
            data-testid="issue-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </div>
        <SegmentedControl
          label="Issues to show"
          className="og-issues__scope"
          value={issuesScope}
          onChange={(value) => {
            if (value !== issuesScope) void updateSettings({ issuesScope: value })
          }}
          options={[
            { value: 'mine', label: 'Assigned to me' },
            { value: 'all', label: 'All' },
          ]}
        />
      </div>
      {load.status === 'loading' && (
        <div className="og-side__note">
          <Spinner />
          Looking up issues…
        </div>
      )}
      {load.status === 'unavailable' && <div className="og-side__note">{load.reason}</div>}
      {load.status === 'ready' && load.issues.length === 0 && (
        <div className="og-side__note">
          {load.summary ? 'No issues match.' : mine ? 'No issues are assigned to you.' : 'No open issues.'}
        </div>
      )}
      {load.status === 'ready' && load.unsupported.length > 0 && (
        <div className="og-side__note" data-testid="issue-unsupported">
          {load.forge.words.on}’s list can filter by {listWords(load.unsupported)}, its command-line tool cannot.
        </div>
      )}
      {load.status === 'ready' &&
        load.issues.slice(0, SHOWN).map((issue) => (
          <div
            key={issue.number}
            className="og-row og-pr"
            role="button"
            tabIndex={0}
            data-testid={`issue-${issue.number}`}
            data-tip={issue.title}
            data-tip-pills={serializeTooltipPills(issue.labels)}
            onClick={() => show(issue)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') show(issue)
            }}
            onContextMenu={(event) => {
              event.preventDefault()
              openContextMenu(event, menu(issue, load.slug))
            }}
          >
            <span className="og-pr__number">#{issue.number}</span>
            <span className="og-row__label og-truncate">{issue.title}</span>
            {issue.state === 'closed' && <span className="og-badge">{issue.stateReason === 'not planned' ? 'Not planned' : 'Closed'}</span>}
            {/* One label at most: the title is what the row is for, and the panel is narrow. All of them are in the tooltip. */}
            {issue.labels.slice(0, 1).map((label) => (
              <span key={label} className="og-badge og-badge--accent">
                {label}
              </span>
            ))}
          </div>
        ))}
      {load.status === 'ready' && load.issues.length > SHOWN && (
        <button type="button" className="og-side__note og-link" onClick={() => openOnGitHub(load.forge.issuesPage(load.slug))}>
          and {load.issues.length - SHOWN} more on {load.forge.words.on}
        </button>
      )}
      {load.status === 'ready' && (
        <div className="og-side__foot">
          <span className="og-truncate og-faint" data-testid="issue-summary">
            {load.slug}
            {load.summary ? ` · ${load.summary}` : ''}
          </span>
          <IconButton icon={Plus} label="Create issue" size="sm" onClick={() => void createIssueDialog(store)} />
        </div>
      )}
    </div>
  )
}
