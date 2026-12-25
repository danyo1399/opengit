/** The open repository's issues on the service it is hosted on, GitHub or GitLab, listed in the left panel: those assigned to the signed-in user, or all of them. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, FunnelPlus, MessageSquarePlus, Pencil, Search, SlidersHorizontal, Trash2 } from 'lucide-react'
import type { StoreApi } from 'zustand'
import type { GitHubIssueFilter, GitHubIssueFilterInput, Issue } from '@shared/types'
import { githubFilteredIssuesPage, issueQuery } from '@shared/github'
import { nextDuplicateFilterName, normalizeGitHubFilterRepoKey } from '@shared/githubIssueFilters'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { GitHubIssueFilterDialog } from '@renderer/components/github/GitHubIssueFilterDialog'
import { ManageGitHubIssueFiltersDialog } from '@renderer/components/github/ManageGitHubIssueFiltersDialog'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import {
  getCustomIssueWorkflowActions,
  getSystemAssignWorkflowAction,
  invokeIssueWorkflowAction,
} from '@renderer/state/workflowsStore'
import { addIssueToChat } from '@renderer/state/actions/chatContext'
import { createBranchForIssue, openOnGitHub } from '@renderer/state/actions/github'
import { deleteIssueMenuLabel, deleteIssueWithConfirm, isDeletableIssueProvider } from '@renderer/state/actions/issues'
import { useApp } from '@renderer/state/appStore'
import { forgeKind, hasIssues, isGitHub, listWords, useForge, type ForgeApi, type ForgeKind } from '@renderer/state/forge'
import { issueScopeKey, onIssueObserved, onIssuesChanged } from '@renderer/state/issueSync'
import { useRepo, useRepoStore, type RepoState } from '@renderer/state/repoStore'
import { openContextMenu, toast, type MenuItem } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { confirm } from '@renderer/ui/confirm'
import { SegmentedControl, Spinner } from '@renderer/ui/Misc'
import { SidePreview } from '@renderer/ui/SidePreview'
import { TooltipContent } from '@renderer/ui/Tooltip'
import { cx } from '@renderer/util/cx'
import { filterDefaultIssues, ISSUE_LIST_FOCUS_STALE_MS, mergeObservedIssue, type SavedIssueGroupLoad } from '@renderer/util/issues'
import { shouldRefreshOnFocus } from '@renderer/util/pullRequests'

type Load =
  | { status: 'loading' }
  | { status: 'unavailable'; reason: string }
  | { status: 'ready'; forge: ForgeApi; issues: Issue[]; slug: string; summary: string; unsupported: string[] }

type FilterModalState =
  | null
  | { kind: 'create'; initialName?: string; initialQuery?: string; returnToManage?: boolean }
  | { kind: 'edit'; filter: GitHubIssueFilter; returnToManage?: boolean }
  | { kind: 'manage' }

/** How many issues the panel lists before pointing to the service for the rest. */
const SHOWN = 10
const COLLAPSED_FILTERS_KEY = 'opengit:github-issue-filters-collapsed'

function loadCollapsedFilterIds(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_FILTERS_KEY) ?? '[]') as unknown
    return Array.isArray(raw) ? new Set(raw.filter((item): item is string => typeof item === 'string')) : new Set()
  } catch {
    return new Set()
  }
}

function saveCollapsedFilterIds(ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_FILTERS_KEY, JSON.stringify([...ids]))
  } catch {
    // Ignore storage quota / sandbox issues.
  }
}

function IssueRow({
  issue,
  testId,
  filterId,
  onOpen,
  onContextMenu,
  onHoverStart,
  onHoverUpdate,
  onHoverEnd,
}: {
  issue: Issue
  testId: string
  filterId?: string
  onOpen: (issue: Issue) => void
  onContextMenu: (event: React.MouseEvent, issue: Issue) => void
  onHoverStart: (issue: Issue, el: HTMLElement) => void
  onHoverUpdate: (issue: Issue, el: HTMLElement) => void
  onHoverEnd: (el: HTMLElement) => void
}) {
  const rowRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = rowRef.current
    return () => {
      if (el) onHoverEnd(el)
    }
  }, [onHoverEnd])

  useEffect(() => {
    if (rowRef.current) onHoverUpdate(issue, rowRef.current)
  }, [issue, onHoverUpdate])

  return (
    <div
      ref={rowRef}
      className="og-row og-pr"
      role="button"
      tabIndex={0}
      data-testid={testId}
      data-filter-id={filterId}
      onMouseEnter={(event) => onHoverStart(issue, event.currentTarget)}
      onMouseLeave={(event) => onHoverEnd(event.currentTarget)}
      onClick={() => onOpen(issue)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onOpen(issue)
      }}
      onContextMenu={(event) => onContextMenu(event, issue)}
    >
      <span className="og-pr__number">#{issue.number}</span>
      <span className="og-row__label og-truncate">{issue.title}</span>
      {issue.state === 'closed' && (
        <span className="og-badge">{issue.stateReason === 'not planned' ? 'Not planned' : 'Closed'}</span>
      )}
      {/* One label at most: the title is what the row is for, and the panel is narrow. All of them are in the tooltip. */}
      {issue.labels.slice(0, 1).map((label) => (
        <span key={label} className="og-badge og-badge--accent">
          {label}
        </span>
      ))}
    </div>
  )
}

const IDLE_SAVED_GROUP_LOAD: SavedIssueGroupLoad = { status: 'idle' }

function SavedIssueFilterGroup({
  filterItem,
  index,
  totalCount,
  path,
  slug,
  headSha,
  refreshKey,
  open,
  groupLoad,
  onGroupLoadChange,
  onToggle,
  onEdit,
  onDuplicate,
  onDelete,
  onMove,
  onOpenIssue,
  onIssueContextMenu,
  onIssueHoverStart,
  onIssueHoverUpdate,
  onIssueHoverEnd,
}: {
  filterItem: GitHubIssueFilter
  index: number
  totalCount: number
  path: string
  slug: string
  headSha: string
  refreshKey: number
  open: boolean
  groupLoad: SavedIssueGroupLoad
  onGroupLoadChange: (
    filterId: string,
    updater: SavedIssueGroupLoad | ((current: SavedIssueGroupLoad) => SavedIssueGroupLoad),
  ) => void
  onToggle: () => void
  onEdit: () => void
  onDuplicate: () => void
  onDelete: () => void
  onMove: (delta: -1 | 1) => void
  onOpenIssue: (issue: Issue) => void
  onIssueContextMenu: (event: React.MouseEvent, issue: Issue) => void
  onIssueHoverStart: (issue: Issue, el: HTMLElement) => void
  onIssueHoverUpdate: (issue: Issue, el: HTMLElement) => void
  onIssueHoverEnd: (el: HTMLElement) => void
}) {
  const [localRefresh, setLocalRefresh] = useState(0)
  const mountedRef = useRef(true)
  const seqRef = useRef(0)
  const hasLoadedRef = useRef(false)
  const loadRef = useRef<(silent?: boolean) => Promise<void>>(async () => undefined)
  const statusRef = useRef(groupLoad.status)
  statusRef.current = groupLoad.status

  const fetchGroupIssues = useCallback(
    async (silent = false): Promise<void> => {
      const seq = ++seqRef.current
      if (!silent || !hasLoadedRef.current) onGroupLoadChange(filterItem.id, { status: 'loading' })
      try {
        const parsed = issueQuery(filterItem.query)
        const items = await api.github.listIssues(path, { ...parsed, mine: false })
        if (!mountedRef.current || seq !== seqRef.current) return
        hasLoadedRef.current = true
        onGroupLoadChange(filterItem.id, { status: 'ready', issues: items })
      } catch (error) {
        if (!mountedRef.current || seq !== seqRef.current) return
        if (!silent || !hasLoadedRef.current) {
          onGroupLoadChange(filterItem.id, { status: 'error', message: errorMessage(error) })
        }
      }
    },
    [filterItem.id, filterItem.query, onGroupLoadChange, path],
  )
  loadRef.current = fetchGroupIssues

  useEffect(() => {
    hasLoadedRef.current = false
  }, [filterItem.query, path])

  useEffect(() => {
    mountedRef.current = true
    void fetchGroupIssues(hasLoadedRef.current)
    return () => {
      mountedRef.current = false
      seqRef.current += 1
    }
  }, [fetchGroupIssues, headSha, localRefresh, refreshKey])

  useEffect(() => {
    if (open && statusRef.current === 'error') {
      void loadRef.current(false)
    }
  }, [open])

  useEffect(() => {
    const scope = issueScopeKey(path)
    const stopObserved = onIssueObserved((changedScope, observed) => {
      if (changedScope !== scope) return
      onGroupLoadChange(filterItem.id, (current) => {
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
  }, [filterItem.id, onGroupLoadChange, path])

  const groupMenu = (): MenuItem[] => [
    { label: 'Edit filter…', onSelect: onEdit },
    { label: 'Duplicate filter', onSelect: onDuplicate },
    {
      label: 'Refresh',
      onSelect: () => {
        if (!open) onToggle()
        setLocalRefresh((count) => count + 1)
      },
    },
    { type: 'separator' },
    { label: 'Move up', disabled: index === 0, onSelect: () => onMove(-1) },
    { label: 'Move down', disabled: index === totalCount - 1, onSelect: () => onMove(1) },
    ...(slug ? [{ label: 'Open on GitHub', onSelect: () => openOnGitHub(githubFilteredIssuesPage(slug, filterItem.query)) }] : []),
    { type: 'separator' },
    { label: 'Delete filter', danger: true, onSelect: onDelete },
  ]

  return (
    <div className="og-issue-filter-group">
      <div
        className="og-row og-issue-filter__header"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        data-testid={`saved-issue-filter-${filterItem.id}`}
        data-tip={filterItem.query.trim() ? `${filterItem.name}\n${filterItem.query}` : `${filterItem.name}\nAll open issues`}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onToggle()
          }
        }}
        onContextMenu={(event) => openContextMenu(event, groupMenu())}
      >
        <ChevronRight className={cx('og-side__chevron', open && 'og-side__chevron--open')} aria-hidden />
        <span className="og-row__label og-truncate">{filterItem.name}</span>
        {groupLoad.status === 'loading' && <Spinner />}
        {groupLoad.status === 'ready' && <span className="og-side__count">{groupLoad.issues.length}</span>}
        <IconButton
          icon={Pencil}
          label={`Edit ${filterItem.name}`}
          size="sm"
          className="og-row-action"
          onClick={(event) => {
            event.stopPropagation()
            onEdit()
          }}
        />
        <IconButton
          icon={Trash2}
          label={`Delete ${filterItem.name}`}
          size="sm"
          className="og-row-action"
          onClick={(event) => {
            event.stopPropagation()
            onDelete()
          }}
        />
      </div>
      {open && (
        <div className="og-issue-filter__items">
          {groupLoad.status === 'loading' && (
            <div className="og-side__note">
              <Spinner />
              Looking up issues…
            </div>
          )}
          {groupLoad.status === 'error' && <div className="og-side__note og-side__note--danger">{groupLoad.message}</div>}
          {groupLoad.status === 'ready' && groupLoad.issues.length === 0 && <div className="og-side__note">No issues match.</div>}
          {groupLoad.status === 'ready' &&
            groupLoad.issues.slice(0, SHOWN).map((issue) => (
              <IssueRow
                key={issue.number}
                issue={issue}
                testId={`saved-filter-issue-${issue.number}`}
                filterId={filterItem.id}
                onOpen={onOpenIssue}
                onContextMenu={onIssueContextMenu}
                onHoverStart={onIssueHoverStart}
                onHoverUpdate={onIssueHoverUpdate}
                onHoverEnd={onIssueHoverEnd}
              />
            ))}
          {groupLoad.status === 'ready' && groupLoad.issues.length > SHOWN && slug && (
            <button
              type="button"
              className="og-side__note og-link"
              onClick={() => openOnGitHub(githubFilteredIssuesPage(slug, filterItem.query))}
            >
              and {groupLoad.issues.length - SHOWN} more on GitHub
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** Build the context menu for an issue row in the left panel's Issues section. */
export function buildIssueContextMenu(
  store: StoreApi<RepoState>,
  { issue, provider, slug }: { issue: Issue; provider: ForgeKind | null; slug: string },
): MenuItem[] {
  const repoSlug = slug || undefined
  const hasAgentActions = Boolean(provider && provider !== 'bitbucket')
  const assignAction = hasAgentActions ? getSystemAssignWorkflowAction() : null
  const customActions = hasAgentActions ? getCustomIssueWorkflowActions() : []
  return [
    ...(hasAgentActions && provider && provider !== 'bitbucket'
      ? [
          { label: 'Triage with agent…', onSelect: () => void triageIssueWithAgent(store, { issue, provider, repoSlug }) },
          ...(assignAction
            ? [
                {
                  label: assignAction.name,
                  onSelect: () => void invokeIssueWorkflowAction(assignAction.id, store, { issue, provider, repoSlug }),
                },
              ]
            : []),
        ]
      : []),
    ...(provider === 'github'
      ? [
          {
            label: 'Add to chat',
            icon: <MessageSquarePlus />,
            onSelect: () => addIssueToChat(store, { issue, repoSlug }),
          },
        ]
      : []),
    ...(hasAgentActions && provider && provider !== 'bitbucket'
      ? customActions.map((action) => ({
          label: action.name,
          onSelect: () => void invokeIssueWorkflowAction(action.id, store, { issue, provider, repoSlug }),
        }))
      : []),
    ...(hasAgentActions ? [{ type: 'separator' as const }] : []),
    { label: 'Create a branch for this issue', onSelect: () => void createBranchForIssue(store, issue) },
    { label: 'Open in browser', onSelect: () => openOnGitHub(issue.url) },
    { label: 'Copy link', onSelect: () => void navigator.clipboard.writeText(issue.url) },
    ...(isDeletableIssueProvider(provider)
      ? [
          { type: 'separator' as const },
          {
            label: deleteIssueMenuLabel(provider),
            danger: true,
            onSelect: () => void deleteIssueWithConfirm(store, { issue, provider }),
          },
        ]
      : []),
  ]
}

export function IssuesSection({ refreshKey = 0 }: { refreshKey?: number } = {}) {
  const store = useRepoStore()
  const path = useRepo((state) => state.path)
  // The service the repository is on, where it has issues; Bitbucket has none.
  const found = useForge(path)
  const forge = hasIssues(found) ? found : null
  const github = isGitHub(forge)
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

  const [savedFilters, setSavedFilters] = useState<GitHubIssueFilter[]>([])
  const [savedGroupLoads, setSavedGroupLoads] = useState<Record<string, SavedIssueGroupLoad>>({})
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(loadCollapsedFilterIds)
  const [defaultGroupOpen, setDefaultGroupOpen] = useState(true)
  const [filterModal, setFilterModal] = useState<FilterModalState>(null)
  const [hoveredIssue, setHoveredIssue] = useState<{ issue: Issue; el: HTMLElement } | null>(null)

  const handleIssueHoverStart = useCallback((issue: Issue, el: HTMLElement) => {
    setHoveredIssue({ issue, el })
  }, [])

  const handleIssueHoverUpdate = useCallback((issue: Issue, el: HTMLElement) => {
    setHoveredIssue((current) => (current && current.el === el && current.issue !== issue ? { issue, el } : current))
  }, [])

  const handleIssueHoverEnd = useCallback((el: HTMLElement) => {
    setHoveredIssue((current) => (current && current.el === el ? null : current))
  }, [])

  const updateSavedGroupLoad = useCallback(
    (filterId: string, updater: SavedIssueGroupLoad | ((current: SavedIssueGroupLoad) => SavedIssueGroupLoad)) => {
      setSavedGroupLoads((previous) => {
        const current = previous[filterId] ?? IDLE_SAVED_GROUP_LOAD
        const next = typeof updater === 'function' ? updater(current) : updater
        if (next === current) return previous
        return { ...previous, [filterId]: next }
      })
    },
    [],
  )

  useEffect(() => {
    setSavedGroupLoads({})
  }, [github, path])

  useEffect(() => {
    const activeIds = new Set(savedFilters.map((item) => item.id))
    setSavedGroupLoads((previous) => {
      const keys = Object.keys(previous)
      if (keys.every((key) => activeIds.has(key))) return previous
      const next: Record<string, SavedIssueGroupLoad> = {}
      for (const key of keys) {
        if (activeIds.has(key)) next[key] = previous[key]
      }
      return next
    })
  }, [savedFilters])

  useEffect(() => {
    const timer = setTimeout(() => setPaused(filter), 300)
    return () => clearTimeout(timer)
  }, [filter])

  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const filterReqSeqRef = useRef(0)
  const lastLoadedAtRef = useRef(0)
  const readyRef = useRef(false)
  readyRef.current = load.status === 'ready'
  const slugRef = useRef('')
  slugRef.current = load.status === 'ready' ? load.slug : ''
  const loadRef = useRef<(silent?: boolean) => Promise<void>>(async () => undefined)
  const loadFiltersRef = useRef<() => Promise<void>>(async () => undefined)

  const fetchSavedFilters = useCallback(async (): Promise<void> => {
    if (!github) {
      setSavedFilters([])
      return
    }
    const seq = ++filterReqSeqRef.current
    try {
      const listed = await api.github.listIssueFilters(path)
      if (!mountedRef.current || seq !== filterReqSeqRef.current) return
      setSavedFilters(listed)
    } catch {
      if (!mountedRef.current || seq !== filterReqSeqRef.current) return
      setSavedFilters([])
    }
  }, [github, path])
  loadFiltersRef.current = fetchSavedFilters

  useEffect(() => {
    mountedRef.current = true
    void fetchSavedFilters()
    return () => {
      filterReqSeqRef.current += 1
    }
  }, [fetchSavedFilters])

  useAppEvent('github:issueFilters', (payload) => {
    if (!github || !slugRef.current) return
    if (payload.repoKey === normalizeGitHubFilterRepoKey(slugRef.current)) {
      setSavedFilters(payload.filters)
    }
  })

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
      if (github) void loadFiltersRef.current()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [github])

  const show = (issue: Issue): void => store.getState().openView({ kind: 'issue', number: issue.number })
  const menu = (issue: Issue, slug: string): MenuItem[] =>
    buildIssueContextMenu(store, { issue, provider: forgeKind(forge), slug })

  const toggleSavedFilter = (id: string): void => {
    setCollapsedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      saveCollapsedFilterIds(next)
      return next
    })
  }

  const activeSlug = load.status === 'ready' ? load.slug : ''

  const handleSaveFilter = async (input: GitHubIssueFilterInput): Promise<void> => {
    const next = await api.github.saveIssueFilter(path, input)
    setSavedFilters(next)
    toast('success', input.id ? `Updated filter "${input.name}"` : `Created filter "${input.name}"`)
  }

  const handleDeleteFilter = async (target: GitHubIssueFilter): Promise<boolean> => {
    const confirmed = await confirm({
      title: `Delete "${target.name}"?`,
      description: `This removes the saved filter from ${activeSlug || 'this repository'} across all worktrees and profiles.`,
      confirmLabel: 'Delete filter',
      danger: true,
    })
    if (!confirmed) return false
    const next = await api.github.deleteIssueFilter(path, target.id)
    setSavedFilters(next)
    toast('success', `Deleted filter "${target.name}"`)
    return true
  }

  const handleDuplicateFilter = async (target: GitHubIssueFilter): Promise<void> => {
    try {
      const name = nextDuplicateFilterName(target.name, savedFilters)
      const next = await api.github.saveIssueFilter(path, { name, query: target.query })
      setSavedFilters(next)
      toast('success', `Created filter "${name}"`)
    } catch (error) {
      toast('error', 'Could not duplicate filter', errorMessage(error))
    }
  }

  const handleReorderFilters = async (ids: string[]): Promise<void> => {
    try {
      const next = await api.github.reorderIssueFilters(path, ids)
      setSavedFilters(next)
    } catch (error) {
      toast('error', 'Could not reorder filters', errorMessage(error))
    }
  }

  const moveSavedFilter = (index: number, delta: -1 | 1): void => {
    const target = index + delta
    if (target < 0 || target >= savedFilters.length) return
    const next = savedFilters.map((item) => item.id)
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    void handleReorderFilters(next)
  }

  const closeFilterEditor = (): void => {
    setFilterModal((current) => (current && current.kind !== 'manage' && current.returnToManage ? { kind: 'manage' } : null))
  }

  const defaultIssues = useMemo(
    () =>
      load.status === 'ready'
        ? filterDefaultIssues(
            load.issues,
            savedFilters.map((item) => item.id),
            savedGroupLoads,
          )
        : [],
    [load, savedFilters, savedGroupLoads],
  )

  const renderDefaultList = () => {
    if (load.status !== 'ready') return null
    return (
      <>
        {defaultIssues.length === 0 && (
          <div className="og-side__note">
            {load.issues.length > 0 ? (
              load.summary ? (
                'All matching issues are shown in saved filters.'
              ) : (
                'All issues are shown in saved filters.'
              )
            ) : load.summary && mine ? (
              <>
                No matching issues assigned to you.{' '}
                <button
                  type="button"
                  className="og-link"
                  data-testid="issue-search-all"
                  onClick={() => void updateSettings({ issuesScope: 'all' })}
                >
                  Search all issues
                </button>
              </>
            ) : load.summary ? (
              'No issues match.'
            ) : mine ? (
              'No issues are assigned to you.'
            ) : (
              'No open issues.'
            )}
          </div>
        )}
        {load.unsupported.length > 0 && (
          <div className="og-side__note" data-testid="issue-unsupported">
            {load.forge.words.on}’s list can filter by {listWords(load.unsupported)}, its command-line tool cannot.
          </div>
        )}
        {defaultIssues.slice(0, SHOWN).map((issue) => (
          <IssueRow
            key={issue.number}
            issue={issue}
            testId={`issue-${issue.number}`}
            onOpen={show}
            onContextMenu={(event, target) => openContextMenu(event, menu(target, load.slug))}
            onHoverStart={handleIssueHoverStart}
            onHoverUpdate={handleIssueHoverUpdate}
            onHoverEnd={handleIssueHoverEnd}
          />
        ))}
        {defaultIssues.length > SHOWN && (
          <button
            type="button"
            className="og-side__note og-link"
            onClick={() =>
              openOnGitHub(
                github && paused.trim()
                  ? githubFilteredIssuesPage(load.slug, paused, { defaultState: 'all' })
                  : load.forge.issuesPage(load.slug),
              )
            }
          >
            and {defaultIssues.length - SHOWN} more on {load.forge.words.on}
          </button>
        )}
      </>
    )
  }

  const hoveredLabels = hoveredIssue ? hoveredIssue.issue.labels.map((label) => label.trim()).filter(Boolean) : []
  const hasHoveredPreview = Boolean(hoveredIssue && (hoveredIssue.issue.title || hoveredLabels.length > 0))

  return (
    <div className="og-side__section-content" data-testid="issues-section">
      <div className="og-side__controls">
        <div className="og-issues__search-row">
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
          {github && (
            <div className="og-issues__filter-actions">
              <IconButton
                icon={FunnelPlus}
                label="Create GitHub filter"
                size="sm"
                data-testid="issue-filter-create"
                onClick={() => setFilterModal({ kind: 'create', initialQuery: filter.trim() })}
              />
              {savedFilters.length > 0 && (
                <IconButton
                  icon={SlidersHorizontal}
                  label="Manage GitHub filters"
                  size="sm"
                  data-testid="issue-filters-manage"
                  onClick={() => setFilterModal({ kind: 'manage' })}
                />
              )}
            </div>
          )}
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
      {load.status === 'ready' && savedFilters.length > 0 ? (
        <>
          {savedFilters.map((item, index) => (
            <SavedIssueFilterGroup
              key={item.id}
              filterItem={item}
              index={index}
              totalCount={savedFilters.length}
              path={path}
              slug={load.slug}
              headSha={headSha}
              refreshKey={refreshKey}
              open={!collapsedIds.has(item.id)}
              groupLoad={savedGroupLoads[item.id] ?? IDLE_SAVED_GROUP_LOAD}
              onGroupLoadChange={updateSavedGroupLoad}
              onToggle={() => toggleSavedFilter(item.id)}
              onEdit={() => setFilterModal({ kind: 'edit', filter: item })}
              onDuplicate={() => void handleDuplicateFilter(item)}
              onDelete={() => void handleDeleteFilter(item)}
              onMove={(delta) => moveSavedFilter(index, delta)}
              onOpenIssue={show}
              onIssueContextMenu={(event, issue) => openContextMenu(event, menu(issue, load.slug))}
              onIssueHoverStart={handleIssueHoverStart}
              onIssueHoverUpdate={handleIssueHoverUpdate}
              onIssueHoverEnd={handleIssueHoverEnd}
            />
          ))}
          <div className="og-issue-filter-group">
            <div
              className="og-row og-issue-filter__header"
              role="button"
              tabIndex={0}
              aria-expanded={defaultGroupOpen}
              data-testid="default-issues-group"
              onClick={() => setDefaultGroupOpen((open) => !open)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  setDefaultGroupOpen((open) => !open)
                }
              }}
            >
              <ChevronRight className={cx('og-side__chevron', defaultGroupOpen && 'og-side__chevron--open')} aria-hidden />
              <span className="og-row__label og-truncate">
                {load.summary ? `Matching: ${load.summary}` : mine ? 'Assigned to me' : 'All Open Issues'}
              </span>
              <span className="og-side__count" data-testid="default-issues-count">
                {defaultIssues.length}
              </span>
            </div>
            {defaultGroupOpen && <div className="og-issue-filter__items">{renderDefaultList()}</div>}
          </div>
        </>
      ) : (
        renderDefaultList()
      )}
      {load.status === 'ready' && (
        <div className="og-side__foot">
          <span className="og-truncate og-faint" data-testid="issue-summary">
            {load.slug}
            {load.summary ? ` · ${load.summary}` : ''}
          </span>
        </div>
      )}
      {filterModal && (filterModal.kind === 'create' || filterModal.kind === 'edit') && (
        <GitHubIssueFilterDialog
          mode={filterModal.kind}
          slug={activeSlug}
          existingFilters={savedFilters}
          initialName={filterModal.kind === 'create' ? filterModal.initialName : undefined}
          initialQuery={filterModal.kind === 'create' ? filterModal.initialQuery : undefined}
          editingFilter={filterModal.kind === 'edit' ? filterModal.filter : undefined}
          onSave={handleSaveFilter}
          onDelete={
            filterModal.kind === 'edit'
              ? async (target) => {
                  if (await handleDeleteFilter(target)) closeFilterEditor()
                }
              : undefined
          }
          onClose={closeFilterEditor}
        />
      )}
      {filterModal?.kind === 'manage' && (
        <ManageGitHubIssueFiltersDialog
          slug={activeSlug}
          filters={savedFilters}
          onCreate={() => setFilterModal({ kind: 'create', initialQuery: filter.trim(), returnToManage: true })}
          onEdit={(target) => setFilterModal({ kind: 'edit', filter: target, returnToManage: true })}
          onDelete={async (target) => {
            await handleDeleteFilter(target)
          }}
          onReorder={handleReorderFilters}
          onClose={() => setFilterModal(null)}
        />
      )}
      <SidePreview
        side="left"
        anchorEl={hasHoveredPreview ? hoveredIssue?.el ?? null : null}
        className={hoveredLabels.length > 0 ? 'og-tooltip--pills' : undefined}
      >
        {hoveredIssue && hasHoveredPreview ? <TooltipContent text={hoveredIssue.issue.title} pills={hoveredLabels} /> : null}
      </SidePreview>
    </div>
  )
}
