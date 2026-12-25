import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  CircleDot,
  Clock,
  FolderGit2,
  GitBranch,
  ListFilter,
  MessageSquare,
  RefreshCw,
  Search,
  ThumbsUp,
  X,
} from 'lucide-react'
import type { RecentRepo } from '@shared/types'
import { checkout } from '@renderer/state/actions/branch'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import { getEnabledIssueWorkflowActions, invokeIssueWorkflowAction } from '@renderer/state/workflowsStore'
import { createBranchForIssue, openOnGitHub } from '@renderer/state/actions/github'
import { deleteIssueMenuLabel, deleteIssueWithConfirm, isDeletableIssueProvider, type DeletableIssueProvider } from '@renderer/state/actions/issues'
import { copyText } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { openContextMenu, openDropdown, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { serializeTooltipPills } from '@renderer/ui/Tooltip'
import { cx } from '@renderer/util/cx'
import { fullDateTime, hueFor, initials } from '@renderer/util/format'
import {
  extractIssueRepo,
  filterAndSortIssues,
  issueAge,
  type IssueProviderInfo,
  type IssueProviderKind,
  type IssueScope,
  type IssueSortField,
  type LaunchpadIssueItem,
  type SortDirection,
} from '@renderer/util/launchpadIssues'

interface MyIssuesTabProps {
  items: readonly LaunchpadIssueItem[] | null
  providers: readonly IssueProviderInfo[]
  recentRepos: readonly RecentRepo[]
  scope: IssueScope
  onScopeChange: (scope: IssueScope) => void
  scopeLoading: boolean
  serviceReason: string
  onRefresh: () => void
  refreshing: boolean
}

const SCOPE_LABELS: Record<IssueScope, string> = {
  mine: 'Mine',
  created: 'Created by me',
  all: 'All open',
  closed: 'Closed',
}

const SCOPE_EMPTY: Record<IssueScope, string> = {
  mine: 'No open issues are assigned to you.',
  created: 'You have not created any open issues.',
  all: 'No open issues were found.',
  closed: 'No closed issues were found.',
}

function ProviderMark({ kind }: { kind: IssueProviderKind | 'all' }) {
  if (kind === 'github') {
    return (
      <svg className="og-myissues__provider-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
    )
  }
  if (kind === 'gitlab') {
    return (
      <svg className="og-myissues__provider-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="m15.7 9.3-.9-2.8L13 1.1a.4.4 0 0 0-.8 0l-1.8 5.4H5.6L3.8 1.1a.4.4 0 0 0-.8 0L1.2 6.5.3 9.3a.8.8 0 0 0 .3.9L8 15.5l7.4-5.3a.8.8 0 0 0 .3-.9Z" />
      </svg>
    )
  }
  if (kind === 'jira') {
    return (
      <svg className="og-myissues__provider-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M14.9 7.6 8.4 1.1 8 .7 3.1 5.6 1 7.7a.5.5 0 0 0 0 .7l4.4 4.4L8 15.4l4.9-4.9.1-.1 1.9-1.9a.5.5 0 0 0 0-.9ZM8 9.9 6.1 8 8 6.1 9.9 8 8 9.9Z" />
      </svg>
    )
  }
  return <CircleDot className="og-myissues__provider-icon" aria-hidden />
}

function statusDescriptor(item: LaunchpadIssueItem): { tone: 'open' | 'closed' | 'not-planned'; label: string } {
  if (item.issue.state === 'open') return { tone: 'open', label: 'Open' }
  if (item.issue.stateReason === 'not planned') return { tone: 'not-planned', label: 'Closed as not planned' }
  return { tone: 'closed', label: 'Closed' }
}

/** Build the separator + danger Delete menu entries for a Launchpad issue (omitted for Trello). Pure. */
export function buildLaunchpadIssueDeleteMenuItems(
  item: LaunchpadIssueItem,
  recentRepos: readonly RecentRepo[],
  onDelete: (provider: DeletableIssueProvider, repoPath: string | undefined) => void,
): MenuItem[] {
  const kind = item.provider.kind
  if (!isDeletableIssueProvider(kind)) return []
  const targetRepoPath = kind === 'jira' ? undefined : (item.localRepo?.path ?? recentRepos[0]?.path)
  const disabled = kind !== 'jira' && !targetRepoPath
  return [
    { type: 'separator' },
    {
      label: deleteIssueMenuLabel(kind),
      danger: true,
      disabled,
      onSelect: () => onDelete(kind, targetRepoPath),
    },
  ]
}

export function MyIssuesTab({
  items,
  providers,
  recentRepos,
  scope,
  onScopeChange,
  scopeLoading,
  serviceReason,
  onRefresh,
  refreshing,
}: MyIssuesTabProps) {
  const openRepo = useApp((state) => state.openRepo)
  const [search, setSearch] = useState('')
  const [providerId, setProviderId] = useState('all')
  const [repoFilter, setRepoFilter] = useState('all')
  const [sortField, setSortField] = useState<IssueSortField>('updatedAt')
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc')

  // Keep selected provider & repo valid when providers or items change.
  useEffect(() => {
    if (providerId !== 'all' && !providers.some((provider) => provider.id === providerId)) {
      setProviderId('all')
    }
  }, [providers, providerId])

  const effectiveProviderId = providers.length === 1 ? providers[0].id : providerId

  const repoChoices = useMemo(() => {
    if (!items) return []
    const relevant =
      effectiveProviderId === 'all' ? items : items.filter((item) => item.provider.id === effectiveProviderId)
    return [...new Set(relevant.map((item) => item.repoLabel).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  }, [items, effectiveProviderId])

  useEffect(() => {
    if (repoFilter !== 'all' && !repoChoices.includes(repoFilter)) {
      setRepoFilter('all')
    }
  }, [repoChoices, repoFilter])

  const visibleItems = useMemo(() => {
    if (!items) return []
    return filterAndSortIssues(items, {
      providerId: effectiveProviderId,
      repoFilter,
      search,
      sortField,
      sortDirection,
    })
  }, [items, effectiveProviderId, repoFilter, search, sortField, sortDirection])

  const openRepoStore = async (repoPath: string) => {
    const tab = await openRepo(repoPath)
    if (!tab || tab.kind !== 'repo') return null
    const store = useApp.getState().repoStores[tab.repoPath]
    if (!store) return null
    if (!store.getState().loaded) await store.getState().init()
    return store
  }

  const openIssueInApp = async (item: LaunchpadIssueItem) => {
    const hostRepo = item.localRepo ?? (item.provider.tracker ? recentRepos[0] ?? null : null)
    if (!hostRepo) {
      openOnGitHub(item.issue.url)
      return
    }
    const store = await openRepoStore(hostRepo.path)
    if (!store) {
      openOnGitHub(item.issue.url)
      return
    }
    if (item.provider.tracker) {
      store.getState().openView({
        kind: 'issue',
        number: item.issue.number,
        key: item.issue.id ?? item.issue.key,
        tracker: item.provider.tracker,
      })
    } else {
      store.getState().openView({ kind: 'issue', number: item.issue.number })
    }
  }

  const branchInRepo = async (item: LaunchpadIssueItem, repoPath: string) => {
    const store = await openRepoStore(repoPath)
    if (store) await createBranchForIssue(store, item.issue)
  }

  const triageInRepo = async (item: LaunchpadIssueItem, repoPath: string) => {
    const store = await openRepoStore(repoPath)
    if (!store) return
    const repoSlug = item.provider.tracker ? undefined : extractIssueRepo(item.issue, item.provider.kind).slug || undefined
    await triageIssueWithAgent(store, { issue: item.issue, provider: item.provider.kind, repoSlug })
  }

  const runWorkflowActionInRepo = async (actionId: string, item: LaunchpadIssueItem, repoPath: string) => {
    const store = await openRepoStore(repoPath)
    if (!store) return
    const repoSlug = item.provider.tracker ? undefined : extractIssueRepo(item.issue, item.provider.kind).slug || undefined
    await invokeIssueWorkflowAction(actionId, store, { issue: item.issue, provider: item.provider.kind, repoSlug })
  }

  const deleteFromLaunchpad = async (item: LaunchpadIssueItem, provider: DeletableIssueProvider, repoPath: string | undefined) => {
    const store = repoPath ? (useApp.getState().repoStores[repoPath] ?? null) : null
    await deleteIssueWithConfirm(store, { issue: item.issue, provider, repoPath })
  }

  const checkoutMatchedBranch = async (item: LaunchpadIssueItem) => {
    if (!item.localRepo || !item.matchedBranch) return
    const store = await openRepoStore(item.localRepo.path)
    if (store) await checkout(store, item.matchedBranch.name)
  }

  const handleCreateBranch = (item: LaunchpadIssueItem, anchor?: HTMLElement | null) => {
    if (item.localRepo) {
      void branchInRepo(item, item.localRepo.path)
      return
    }
    if (recentRepos.length === 1) {
      void branchInRepo(item, recentRepos[0].path)
      return
    }
    if (recentRepos.length > 1 && anchor) {
      openDropdown(
        anchor,
        recentRepos.map((repo) => ({
          label: repo.name,
          onSelect: () => void branchInRepo(item, repo.path),
        })),
      )
    }
  }

  const buildActionMenu = (item: LaunchpadIssueItem): MenuItem[] => {
    const canViewInApp = Boolean(item.localRepo || (item.provider.tracker && recentRepos.length > 0))
    const canBranch = Boolean(item.localRepo || recentRepos.length > 0)
    const createBranchItem: MenuItem =
      !item.localRepo && recentRepos.length > 1
        ? {
            label: 'Create a branch',
            submenu: recentRepos.map((repo) => ({
              label: repo.name,
              onSelect: () => void branchInRepo(item, repo.path),
            })),
          }
        : {
            label: 'Create a branch',
            disabled: !canBranch,
            onSelect: () => {
              const target = item.localRepo?.path ?? recentRepos[0]?.path
              if (target) void branchInRepo(item, target)
            },
          }

    const triageItem: MenuItem =
      !item.localRepo && recentRepos.length > 1
        ? {
            label: 'Triage with agent…',
            submenu: recentRepos.map((repo) => ({
              label: repo.name,
              onSelect: () => void triageInRepo(item, repo.path),
            })),
          }
        : {
            label: 'Triage with agent…',
            disabled: !canBranch,
            onSelect: () => {
              const target = item.localRepo?.path ?? recentRepos[0]?.path
              if (target) void triageInRepo(item, target)
            },
          }

    const workflowActionItems: MenuItem[] = getEnabledIssueWorkflowActions().map((action) =>
      !item.localRepo && recentRepos.length > 1
        ? {
            label: action.name,
            submenu: recentRepos.map((repo) => ({
              label: repo.name,
              onSelect: () => void runWorkflowActionInRepo(action.id, item, repo.path),
            })),
          }
        : {
            label: action.name,
            disabled: !canBranch,
            onSelect: () => {
              const target = item.localRepo?.path ?? recentRepos[0]?.path
              if (target) void runWorkflowActionInRepo(action.id, item, target)
            },
          },
    )

    const menu: MenuItem[] = [
      {
        label: 'View in OpenGit',
        disabled: !canViewInApp,
        onSelect: () => void openIssueInApp(item),
      },
    ]

    if (item.matchedBranch && item.localRepo) {
      menu.push({
        label: `Check out ${item.matchedBranch.name}`,
        onSelect: () => void checkoutMatchedBranch(item),
      })
    }

    menu.push(
      triageItem,
      ...workflowActionItems,
      createBranchItem,
      { type: 'separator' },
      {
        label: item.provider.actionLabel,
        onSelect: () => openOnGitHub(item.issue.url),
      },
      {
        label: 'Copy link',
        onSelect: () => void copyText(item.issue.url, 'Link'),
      },
      {
        label: item.issue.key ? 'Copy key' : 'Copy issue number',
        onSelect: () => void copyText(item.issue.key ?? `#${item.issue.number}`, item.issue.key ? 'Key' : 'Issue number'),
      },
      ...buildLaunchpadIssueDeleteMenuItems(item, recentRepos, (provider, repoPath) => {
        void deleteFromLaunchpad(item, provider, repoPath)
      }),
    )
    return menu
  }

  const toggleSort = (field: IssueSortField) => {
    if (sortField === field) {
      setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortField(field)
      setSortDirection(field === 'updatedAt' ? 'desc' : 'asc')
    }
  }

  const sortArrow = (field: IssueSortField) => {
    if (sortField !== field) return null
    return sortDirection === 'asc' ? <ArrowUp className="og-issues-table__sort-icon" aria-hidden /> : <ArrowDown className="og-issues-table__sort-icon" aria-hidden />
  }

  const selectedProvider =
    effectiveProviderId === 'all' ? null : providers.find((provider) => provider.id === effectiveProviderId) ?? null

  const hasActiveFilters =
    search.trim() !== '' ||
    (providers.length > 1 && effectiveProviderId !== 'all') ||
    repoFilter !== 'all' ||
    scope !== 'mine'

  const clearFilters = () => {
    setSearch('')
    setProviderId('all')
    setRepoFilter('all')
    if (scope !== 'mine') onScopeChange('mine')
  }

  const openProviderMenu = (anchor: HTMLElement) => {
    const providerItems: MenuItem[] = []
    if (providers.length > 1) {
      providerItems.push({
        label: `All providers (${items?.length ?? 0})`,
        checked: effectiveProviderId === 'all',
        onSelect: () => setProviderId('all'),
      })
      providerItems.push({ type: 'separator' })
    }
    for (const provider of providers) {
      const count = items ? items.filter((item) => item.provider.id === provider.id).length : 0
      providerItems.push({
        label: `${provider.label} (${count})`,
        checked: effectiveProviderId === provider.id,
        onSelect: () => setProviderId(provider.id),
      })
    }
    openDropdown(anchor, providerItems)
  }

  const openScopeMenu = (anchor: HTMLElement) => {
    const scopes: IssueScope[] = ['mine', 'created', 'all', 'closed']
    openDropdown(
      anchor,
      scopes.map((value) => ({
        label: SCOPE_LABELS[value],
        checked: scope === value,
        onSelect: () => onScopeChange(value),
      })),
    )
  }

  const openRepoMenu = (anchor: HTMLElement) => {
    openDropdown(anchor, [
      {
        label: 'All repos',
        checked: repoFilter === 'all',
        onSelect: () => setRepoFilter('all'),
      },
      { type: 'separator' },
      ...repoChoices.map((repo) => ({
        label: repo,
        checked: repoFilter === repo,
        onSelect: () => setRepoFilter(repo),
      })),
    ])
  }

  const isLoading = items === null || scopeLoading

  return (
    <div className="og-myissues" data-testid="launchpad-my-issues">
      <div className="og-myissues__controls">
        <div className="og-myissues__toolbar">
          <IconButton
            icon={RefreshCw}
            label="Refresh issues"
            busy={refreshing || scopeLoading}
            onClick={onRefresh}
            data-testid="launchpad-issues-refresh"
          />
          <div className="og-myissues__search">
            <Search className="og-myissues__search-icon" aria-hidden />
            <input
              type="text"
              className="og-myissues__search-input"
              placeholder="Search issues…"
              aria-label="Search issues"
              data-testid="launchpad-issues-search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search && (
              <button
                type="button"
                className="og-myissues__search-clear"
                aria-label="Clear search"
                onClick={() => setSearch('')}
              >
                <X style={{ width: 13, height: 13 }} aria-hidden />
              </button>
            )}
          </div>
        </div>

        <div className="og-myissues__filters">
          {providers.length > 0 && (
            <button
              type="button"
              className="og-myissues__pill"
              data-testid="launchpad-issues-provider"
              onClick={(event) => openProviderMenu(event.currentTarget)}
            >
              <span className="og-myissues__pill-prefix">Issues:</span>
              <ProviderMark kind={selectedProvider ? selectedProvider.kind : 'all'} />
              <span className="og-myissues__pill-value">
                {selectedProvider ? selectedProvider.label : 'All providers'}
              </span>
              <ChevronDown className="og-myissues__pill-chevron" aria-hidden />
            </button>
          )}

          <button
            type="button"
            className="og-myissues__pill"
            data-testid="launchpad-issues-scope"
            onClick={(event) => openScopeMenu(event.currentTarget)}
          >
            <ListFilter className="og-myissues__pill-icon" aria-hidden />
            <span className="og-myissues__pill-value">{SCOPE_LABELS[scope]}</span>
            <ChevronDown className="og-myissues__pill-chevron" aria-hidden />
          </button>

          {repoChoices.length > 1 && (
            <button
              type="button"
              className="og-myissues__pill"
              data-testid="launchpad-issues-repo"
              onClick={(event) => openRepoMenu(event.currentTarget)}
            >
              <FolderGit2 className="og-myissues__pill-icon" aria-hidden />
              <span className="og-myissues__pill-value">{repoFilter === 'all' ? 'All repos' : repoFilter}</span>
              <ChevronDown className="og-myissues__pill-chevron" aria-hidden />
            </button>
          )}

          {hasActiveFilters && (
            <Button size="sm" variant="ghost" onClick={clearFilters}>
              Clear filters
            </Button>
          )}
        </div>
      </div>

      <div className="og-myissues__body">
        {isLoading ? (
          <div className="og-empty">
            <Spinner />
            Looking up issues…
          </div>
        ) : providers.length === 0 ? (
          <EmptyState
            icon={CircleDot}
            title="No issue providers connected"
            actions={
              <>
                <Button size="sm" onClick={() => useApp.getState().showPreferences('github')}>
                  GitHub settings…
                </Button>
                <Button size="sm" onClick={() => useApp.getState().showPreferences('jira')}>
                  Jira settings…
                </Button>
              </>
            }
          >
            {serviceReason || 'Open a repository hosted on GitHub, GitLab, or Azure DevOps, or connect Jira or Trello to see your issues here.'}
          </EmptyState>
        ) : visibleItems.length === 0 ? (
          <EmptyState
            icon={CircleDot}
            title="No issues found"
            actions={
              hasActiveFilters ? (
                <Button size="sm" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          >
            {search.trim() || repoFilter !== 'all' || (providers.length > 1 && effectiveProviderId !== 'all')
              ? 'No issues match your filters.'
              : SCOPE_EMPTY[scope]}
          </EmptyState>
        ) : (
          <div className="og-issues-table-wrap">
            <div className="og-issues-table" role="table" data-testid="launchpad-issues-table">
              <div className="og-issues-table__head" role="row">
                <button
                  type="button"
                  role="columnheader"
                  aria-label="Updated"
                  className={cx('og-issues-table__sort', sortField === 'updatedAt' && 'og-issues-table__sort--active')}
                  onClick={() => toggleSort('updatedAt')}
                >
                  <Clock style={{ width: 13, height: 13 }} aria-hidden />
                  {sortArrow('updatedAt')}
                </button>
                <button
                  type="button"
                  role="columnheader"
                  className={cx('og-issues-table__sort', sortField === 'state' && 'og-issues-table__sort--active')}
                  onClick={() => toggleSort('state')}
                >
                  STATUS
                  {sortArrow('state')}
                </button>
                <button
                  type="button"
                  role="columnheader"
                  className={cx('og-issues-table__sort', sortField === 'title' && 'og-issues-table__sort--active')}
                  onClick={() => toggleSort('title')}
                >
                  ITEM
                  {sortArrow('title')}
                </button>
                <button
                  type="button"
                  role="columnheader"
                  className={cx('og-issues-table__sort og-issues-table__sort--center', sortField === 'author' && 'og-issues-table__sort--active')}
                  onClick={() => toggleSort('author')}
                >
                  AUTHOR
                  {sortArrow('author')}
                </button>
                <div role="columnheader" className="og-issues-table__col-label">
                  COLLABORATORS
                </div>
                <button
                  type="button"
                  role="columnheader"
                  className={cx('og-issues-table__sort', sortField === 'repo' && 'og-issues-table__sort--active')}
                  onClick={() => toggleSort('repo')}
                >
                  REPO/BRANCH
                  {sortArrow('repo')}
                </button>
                <div role="columnheader" className="og-issues-table__col-label">
                  ACTION
                </div>
              </div>

              {visibleItems.map((item) => {
                const age = issueAge(item.issue.updatedAt)
                const status = statusDescriptor(item)
                const issueId = item.issue.key ?? String(item.issue.number)
                const assignees = item.issue.assignees
                const shownAssignees = assignees.slice(0, 3)
                const extraAssignees = assignees.length - shownAssignees.length
                const shownLabels = item.issue.labels.slice(0, 3)
                const extraLabels = item.issue.labels.slice(3)
                const hasCounts =
                  typeof item.issue.commentCount === 'number' || typeof item.issue.reactionCount === 'number'
                const showMeta = hasCounts || item.issue.labels.length > 0

                return (
                  <div
                    key={item.key}
                    className="og-issues-table__row"
                    role="row"
                    data-testid={`launchpad-issue-${issueId}`}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      openContextMenu(event, buildActionMenu(item))
                    }}
                  >
                    <div role="cell" className="og-issues-table__cell-age">
                      <span
                        className={cx('og-issue-age', `og-issue-age--${age.tone}`)}
                        data-tip={item.issue.updatedAt > 0 ? `Updated ${fullDateTime(item.issue.updatedAt)}` : undefined}
                      >
                        {age.label}
                      </span>
                    </div>

                    <div role="cell" className="og-issues-table__cell-status">
                      <span
                        className={cx('og-issue-status', `og-issue-status--${status.tone}`)}
                        data-tip={status.label}
                        aria-label={status.label}
                      />
                    </div>

                    <div role="cell" className="og-issues-table__cell-item">
                      <button
                        type="button"
                        className="og-issues-table__title-btn"
                        data-tip={item.issue.title}
                        data-tip-pills={serializeTooltipPills(item.issue.labels)}
                        onClick={() => void openIssueInApp(item)}
                      >
                        <span className="og-issues-table__title">{item.issue.title}</span>{' '}
                        <span className="og-issues-table__number">{item.issue.key ?? `#${item.issue.number}`}</span>
                      </button>
                      {showMeta && (
                        <div className="og-issues-table__meta">
                          {typeof item.issue.commentCount === 'number' && (
                            <span className="og-issues-table__stat" data-tip="Comments">
                              <MessageSquare style={{ width: 12, height: 12 }} aria-hidden />
                              {item.issue.commentCount}
                            </span>
                          )}
                          {typeof item.issue.reactionCount === 'number' && (
                            <span className="og-issues-table__stat" data-tip="Reactions">
                              <ThumbsUp style={{ width: 12, height: 12 }} aria-hidden />
                              {item.issue.reactionCount}
                            </span>
                          )}
                          {shownLabels.map((label) => (
                            <span key={label} className="og-issues-table__label">
                              {label}
                            </span>
                          ))}
                          {extraLabels.length > 0 && (
                            <span className="og-issues-table__label" data-tip-pills={serializeTooltipPills(extraLabels)}>
                              +{extraLabels.length}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div role="cell" className="og-issues-table__cell-author">
                      {item.issue.authorAvatarUrl ? (
                        <img
                          className="og-issue-avatar"
                          src={item.issue.authorAvatarUrl}
                          alt={item.issue.author}
                          width={26}
                          height={26}
                          data-tip={item.issue.author}
                        />
                      ) : (
                        <span
                          className="og-issue-avatar og-issue-avatar--initial"
                          style={{ '--avatar-hue': hueFor(item.issue.author) } as CSSProperties}
                          data-tip={item.issue.author}
                          aria-label={item.issue.author}
                        >
                          {initials(item.issue.author)}
                        </span>
                      )}
                    </div>

                    <div role="cell" className="og-issues-table__cell-collaborators">
                      {shownAssignees.length > 0 && (
                        <div className="og-issue-collaborators">
                          {shownAssignees.map((assignee) => (
                            <span
                              key={assignee}
                              className="og-issue-avatar og-issue-avatar--sm og-issue-avatar--initial"
                              style={{ '--avatar-hue': hueFor(assignee) } as CSSProperties}
                              data-tip={assignee}
                              aria-label={assignee}
                            >
                              {initials(assignee)}
                            </span>
                          ))}
                          {extraAssignees > 0 && (
                            <span
                              className="og-issue-avatar og-issue-avatar--sm og-issue-avatar--more"
                              data-tip={assignees.slice(3).join(', ')}
                            >
                              +{extraAssignees}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div role="cell" className="og-issues-table__cell-repo">
                      {item.localRepo ? (
                        <button
                          type="button"
                          className="og-issues-table__repo og-issues-table__repo--link og-truncate"
                          data-tip={item.localRepo.path}
                          onClick={() => void openRepo(item.localRepo!.path)}
                        >
                          {item.repoLabel}
                        </button>
                      ) : (
                        <span className="og-issues-table__repo og-truncate" data-tip={item.repoLabel}>
                          {item.repoLabel}
                        </span>
                      )}

                      {item.matchedBranch && item.localRepo ? (
                        <button
                          type="button"
                          className="og-issues-table__branch-link og-truncate"
                          data-testid={`launchpad-issue-branch-${issueId}`}
                          data-tip={`Check out ${item.matchedBranch.name}`}
                          onClick={() => void checkoutMatchedBranch(item)}
                        >
                          <GitBranch style={{ width: 11, height: 11, flexShrink: 0 }} aria-hidden />
                          <span className="og-truncate">{item.matchedBranch.name}</span>
                        </button>
                      ) : item.localRepo || recentRepos.length > 0 ? (
                        <button
                          type="button"
                          className="og-issues-table__create-branch"
                          data-testid={`launchpad-issue-create-branch-${issueId}`}
                          onClick={(event) => handleCreateBranch(item, event.currentTarget)}
                        >
                          Create a branch
                        </button>
                      ) : null}
                    </div>

                    <div role="cell" className="og-issues-table__cell-action">
                      <div className="og-split-btn">
                        <button
                          type="button"
                          className="og-split-btn__main"
                          data-tip={item.provider.actionLabel}
                          onClick={() => openOnGitHub(item.issue.url)}
                        >
                          <span className="og-truncate">{item.provider.actionLabel}</span>
                        </button>
                        <button
                          type="button"
                          className="og-split-btn__toggle"
                          aria-label="More actions"
                          data-testid={`launchpad-issue-actions-${issueId}`}
                          onClick={(event) => openDropdown(event.currentTarget, buildActionMenu(item))}
                        >
                          <ChevronDown style={{ width: 13, height: 13 }} aria-hidden />
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
