import { useMemo, useState, type CSSProperties } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  Copy,
  ExternalLink,
  FileDiff,
  FilePenLine,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Link2,
  MessageSquareWarning,
  Milestone,
  Minus,
  Pin,
  Rocket,
  Search,
  UserX,
  X,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import type { MergeMethod, PullRequest, RecentRepo } from '@shared/types'
import { resolvePullRequestMergeMethod } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { checkoutPullRequest, openOnGitHub, openProposal, showPullRequestChanges } from '@renderer/state/actions/github'
import { copyText } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { isGitHub, type Proposals } from '@renderer/state/forge'
import { proposalsChanged } from '@renderer/state/graphGitHub'
import { openContextMenu, openDropdown, toast, type MenuItem } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { confirm } from '@renderer/ui/confirm'
import { EmptyState } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'
import { cx } from '@renderer/util/cx'
import { compactRelativeTime, countLabel, fullDateTime, hueFor, initials } from '@renderer/util/format'
import {
  diffSizeOf,
  filterMyPullRequests,
  groupMyPullRequests,
  isUnassignedPullRequest,
  loadPinnedPullRequests,
  primaryActionFor,
  repoNameOf,
  sanitizedLabelColor,
  savePinnedPullRequests,
  togglePinnedPullRequest,
  type LaunchpadPrGroupId,
  type LaunchpadPrSort,
} from '@renderer/util/launchpadPullRequests'

interface MyPullRequestsViewProps {
  pullRequests: readonly PullRequest[]
  repos: readonly RecentRepo[]
  repoMetaByPath: ReadonlyMap<string, { forge: Proposals; slug: string }>
  onRefresh: () => void
}

const DAY_MS = 24 * 60 * 60 * 1000

const METHOD_LABELS: Record<MergeMethod, string> = {
  merge: 'Create a merge commit',
  squash: 'Squash and merge',
  rebase: 'Rebase and merge',
}

const GROUP_ICONS: Record<LaunchpadPrGroupId, LucideIcon> = {
  pinned: Pin,
  ready: Rocket,
  changesRequested: MessageSquareWarning,
  unassigned: UserX,
  ciFailing: XCircle,
  conflicts: AlertTriangle,
  waitingForReview: Clock,
  draft: FilePenLine,
}

function AvatarCircle({ login, url, size = 26, className }: { login: string; url?: string; size?: number; className?: string }) {
  const [failed, setFailed] = useState(false)
  const showImage = Boolean(url) && !failed
  const style: CSSProperties = showImage
    ? { width: size, height: size }
    : { width: size, height: size, backgroundColor: `hsl(${hueFor(login)} 52% 36%)` }

  return (
    <span className={cx('og-lpr-avatar', className)} style={style} data-tip={login} aria-label={login}>
      {showImage ? (
        <img src={url} alt="" width={size} height={size} onError={() => setFailed(true)} />
      ) : (
        <span>{initials(login)}</span>
      )}
    </span>
  )
}

function StatusIcons({ pullRequest }: { pullRequest: PullRequest }) {
  let ReviewIcon = Clock
  let reviewTone = 'og-lpr-status--warn'
  let reviewTip = 'Awaiting review'
  if (pullRequest.draft) {
    ReviewIcon = FilePenLine
    reviewTone = 'og-lpr-status--faint'
    reviewTip = 'Draft pull request'
  } else if (pullRequest.reviewDecision === 'APPROVED') {
    ReviewIcon = CheckCircle2
    reviewTone = 'og-lpr-status--ok'
    reviewTip = 'Approved'
  } else if (pullRequest.reviewDecision === 'CHANGES_REQUESTED') {
    ReviewIcon = MessageSquareWarning
    reviewTone = 'og-lpr-status--bad'
    reviewTip = 'Changes requested'
  } else if (isUnassignedPullRequest(pullRequest)) {
    ReviewIcon = UserX
    reviewTone = 'og-lpr-status--bad'
    reviewTip = 'No reviewers assigned'
  }

  let MergeIcon = GitMerge
  let mergeTone = 'og-lpr-status--faint'
  let mergeTip = 'Merge status unknown'
  if (pullRequest.mergeable === 'MERGEABLE') {
    mergeTone = 'og-lpr-status--ok'
    mergeTip = 'No merge conflicts'
  } else if (pullRequest.mergeable === 'CONFLICTING') {
    MergeIcon = AlertTriangle
    mergeTone = 'og-lpr-status--warn'
    mergeTip = 'Has merge conflicts'
  }

  let CheckIcon = Minus
  let checkTone = 'og-lpr-status--faint'
  let checkTip = 'No CI checks'
  if (pullRequest.checks === 'SUCCESS') {
    CheckIcon = Check
    checkTone = 'og-lpr-status--ok'
    checkTip = 'All CI checks passed'
  } else if (pullRequest.checks === 'FAILURE') {
    CheckIcon = X
    checkTone = 'og-lpr-status--bad'
    checkTip = 'CI checks failing'
  } else if (pullRequest.checks === 'PENDING') {
    CheckIcon = CircleDot
    checkTone = 'og-lpr-status--warn'
    checkTip = 'CI checks running'
  }

  return (
    <span className="og-lpr-statuses">
      <span className={cx('og-lpr-status-icon', reviewTone)} data-tip={reviewTip} aria-label={reviewTip}>
        <ReviewIcon aria-hidden />
      </span>
      <span className={cx('og-lpr-status-icon', mergeTone)} data-tip={mergeTip} aria-label={mergeTip}>
        <MergeIcon aria-hidden />
      </span>
      <span className={cx('og-lpr-status-icon', checkTone)} data-tip={checkTip} aria-label={checkTip}>
        <CheckIcon aria-hidden />
      </span>
    </span>
  )
}

function labelBadgeStyle(colorHex: string | null): CSSProperties | undefined {
  if (!colorHex) return undefined
  const hex = `#${colorHex}`
  return {
    backgroundColor: `color-mix(in srgb, ${hex} 20%, transparent)`,
    borderColor: `color-mix(in srgb, ${hex} 45%, transparent)`,
    color: `color-mix(in srgb, ${hex} 75%, var(--text-strong))`,
  }
}

/** GitKraken-inspired Launchpad view for the signed-in user's own pull requests. */
export function MyPullRequestsView({ pullRequests, repos, repoMetaByPath, onRefresh }: MyPullRequestsViewProps) {
  const openRepo = useApp((state) => state.openRepo)
  const [pinned, setPinned] = useState<string[]>(() => loadPinnedPullRequests())
  const [collapsed, setCollapsed] = useState<Set<LaunchpadPrGroupId>>(() => new Set())
  const [sort, setSort] = useState<LaunchpadPrSort>({ column: 'updated', direction: 'desc' })
  const [query, setQuery] = useState('')
  const [repoFilter, setRepoFilter] = useState('')
  const [busyUrls, setBusyUrls] = useState<Set<string>>(() => new Set())

  const pinnedSet = useMemo(() => new Set(pinned), [pinned])

  const repoSlugs = useMemo(() => {
    const slugs = new Set<string>()
    for (const pr of pullRequests) {
      if (pr.base.repo) slugs.add(pr.base.repo)
    }
    return [...slugs].sort((a, b) => a.localeCompare(b))
  }, [pullRequests])

  const filtered = useMemo(() => filterMyPullRequests(pullRequests, query, repoFilter), [pullRequests, query, repoFilter])
  const groups = useMemo(() => groupMyPullRequests(filtered, pinnedSet, sort), [filtered, pinnedSet, sort])

  const setRowBusy = (url: string, busy: boolean) => {
    setBusyUrls((prev) => {
      const next = new Set(prev)
      if (busy) next.add(url)
      else next.delete(url)
      return next
    })
  }

  const togglePin = (url: string) => {
    setPinned((prev) => {
      const next = togglePinnedPullRequest(prev, url)
      savePinnedPullRequests(next)
      return next
    })
  }

  const toggleCollapsed = (id: LaunchpadPrGroupId) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const allCollapsed = groups.length > 0 && groups.every((group) => collapsed.has(group.id))
  const toggleCollapseAll = () => {
    if (allCollapsed) setCollapsed(new Set())
    else setCollapsed(new Set(groups.map((group) => group.id)))
  }

  const toggleSort = (column: 'updated' | 'item') => {
    setSort((prev) => {
      if (prev.column === column) {
        return { column, direction: prev.direction === 'desc' ? 'asc' : 'desc' }
      }
      return { column, direction: column === 'updated' ? 'desc' : 'asc' }
    })
  }

  const findLocalRepo = (pr: PullRequest): { repo: RecentRepo; forge: Proposals | undefined; github: boolean } | null => {
    const prSlug = pr.base.repo.trim().toLowerCase()
    const shortLower = repoNameOf(pr.base.repo).toLowerCase()
    const matchBySlug =
      repos.find((item) => {
        const slug = repoMetaByPath.get(item.path)?.slug.trim().toLowerCase()
        if (!slug || !prSlug) return false
        return slug === prSlug || slug.endsWith(`/${prSlug}`) || prSlug.endsWith(`/${slug}`)
      }) ?? repos.find((item) => item.name.toLowerCase() === shortLower)
    if (!matchBySlug) return null
    const forge = repoMetaByPath.get(matchBySlug.path)?.forge
    return { repo: matchBySlug, forge, github: isGitHub(forge) }
  }

  const openRepoStore = async (repoPath: string) => {
    const tab = await openRepo(repoPath)
    return tab ? useApp.getState().repoStores[repoPath] : undefined
  }

  const openInAppOrBrowser = async (pr: PullRequest) => {
    const local = findLocalRepo(pr)
    if (local && local.github) {
      const store = await openRepoStore(local.repo.path)
      if (store) {
        openProposal(store, pr, local.forge)
        return
      }
    }
    openOnGitHub(pr.url)
  }

  const checkoutBranch = async (repo: RecentRepo, forge: Proposals | undefined, pr: PullRequest) => {
    const store = await openRepoStore(repo.path)
    if (store) await checkoutPullRequest(store, pr, forge)
  }

  const viewChanges = async (repo: RecentRepo, pr: PullRequest) => {
    const store = await openRepoStore(repo.path)
    if (store) await showPullRequestChanges(store, pr)
  }

  const mergeFromLaunchpad = async (repo: RecentRepo, pr: PullRequest) => {
    setRowBusy(pr.url, true)
    try {
      const details = await api.github.viewPullRequest(repo.path, pr.number)
      if (details.state !== 'open') {
        toast('info', `Pull request #${pr.number} is already ${details.state}`)
        onRefresh()
        return
      }
      if (details.draft) {
        toast('warning', 'Draft pull request', 'Mark it ready for review before merging.')
        return
      }
      if (details.mergeable === 'CONFLICTING') {
        toast('warning', 'Merge conflicts detected', 'Resolve the conflicts before merging.')
        return
      }
      if (details.mergeMethods.length === 0) {
        toast('error', 'Merging is disabled', `${pr.base.repo} does not allow merging from the API.`)
        return
      }
      const preferred = useApp.getState().settings.pullRequestMergeMethod
      const initialMethod = resolvePullRequestMergeMethod(preferred, details.mergeMethods)
      await prompt({
        title: `Merge pull request #${pr.number}?`,
        description: `${pr.head.label} into ${pr.base.ref} on ${pr.base.repo}. This cannot be undone here.`,
        fields: [
          {
            name: 'method',
            type: 'select',
            label: 'Merge method',
            value: initialMethod,
            options: details.mergeMethods.map((method) => ({ value: method, label: METHOD_LABELS[method] })),
          },
        ],
        submitLabel: 'Merge pull request',
        onSubmit: async (values) => {
          const selected = values.method as MergeMethod | undefined
          const method = selected && details.mergeMethods.includes(selected) ? selected : initialMethod
          if (method !== initialMethod) {
            void useApp.getState().updateSettings({ pullRequestMergeMethod: method })
          }
          await api.github.mergePullRequest(repo.path, pr.number, { method })
          proposalsChanged(repo.path)
          toast('success', `Pull request #${pr.number} merged`)
          onRefresh()
        },
      })
    } catch (error) {
      toast('error', `Could not merge pull request #${pr.number}`, errorMessage(error))
    } finally {
      setRowBusy(pr.url, false)
    }
  }

  const markReadyFromLaunchpad = async (repo: RecentRepo, pr: PullRequest) => {
    setRowBusy(pr.url, true)
    try {
      await api.github.markPullRequestReadyForReview(repo.path, pr.number)
      proposalsChanged(repo.path)
      toast('success', `Pull request #${pr.number} marked ready for review`)
      onRefresh()
    } catch (error) {
      toast('error', `Could not mark pull request #${pr.number} ready for review`, errorMessage(error))
    } finally {
      setRowBusy(pr.url, false)
    }
  }

  const closeFromLaunchpad = async (repo: RecentRepo, pr: PullRequest) => {
    const confirmed = await confirm({
      title: `Close pull request #${pr.number}?`,
      description: `${pr.title} on ${pr.base.repo}`,
      confirmLabel: 'Close pull request',
      danger: true,
    })
    if (!confirmed) return
    setRowBusy(pr.url, true)
    try {
      await api.github.setPullRequestState(repo.path, pr.number, 'closed')
      proposalsChanged(repo.path)
      toast('success', `Pull request #${pr.number} closed`)
      onRefresh()
    } catch (error) {
      toast('error', `Could not close pull request #${pr.number}`, errorMessage(error))
    } finally {
      setRowBusy(pr.url, false)
    }
  }

  const buildMenuItems = (pr: PullRequest): MenuItem[] => {
    const local = findLocalRepo(pr)
    const isPinned = pinnedSet.has(pr.url)
    const items: MenuItem[] = []
    if (local?.github) {
      items.push({ label: 'Open in opengit', icon: <GitPullRequest aria-hidden />, onSelect: () => void openInAppOrBrowser(pr) })
    }
    items.push({ label: 'Open in browser', icon: <ExternalLink aria-hidden />, onSelect: () => openOnGitHub(pr.url) })
    if (local?.github) {
      items.push({ label: 'View changes', icon: <FileDiff aria-hidden />, onSelect: () => void viewChanges(local.repo, pr) })
    }
    if (local) {
      items.push({ label: `Check out ${pr.head.ref}`, icon: <GitBranch aria-hidden />, onSelect: () => void checkoutBranch(local.repo, local.forge, pr) })
    }
    if (local?.github) {
      items.push({ type: 'separator' })
      if (pr.draft && pr.state === 'open') {
        items.push({
          label: 'Mark ready for review',
          icon: <GitPullRequest aria-hidden />,
          onSelect: () => void markReadyFromLaunchpad(local.repo, pr),
        })
      }
      items.push({
        label: 'Merge pull request…',
        icon: <GitMerge aria-hidden />,
        disabled: pr.draft || pr.mergeable === 'CONFLICTING',
        onSelect: () => void mergeFromLaunchpad(local.repo, pr),
      })
      items.push({
        label: 'Close pull request',
        danger: true,
        onSelect: () => void closeFromLaunchpad(local.repo, pr),
      })
    }
    items.push({ type: 'separator' })
    items.push({
      label: isPinned ? 'Unpin pull request' : 'Pin pull request',
      icon: <Pin aria-hidden />,
      onSelect: () => togglePin(pr.url),
    })
    items.push({ label: 'Copy link', icon: <Link2 aria-hidden />, onSelect: () => void copyText(pr.url, 'Link') })
    items.push({ label: 'Copy branch name', icon: <Copy aria-hidden />, onSelect: () => void copyText(pr.head.ref, 'Branch name') })
    return items
  }

  const runPrimaryAction = (pr: PullRequest) => {
    const local = findLocalRepo(pr)
    const action = primaryActionFor(pr, Boolean(local?.github))
    if (action.kind === 'merge' && local?.github) {
      void mergeFromLaunchpad(local.repo, pr)
      return
    }
    void openInAppOrBrowser(pr)
  }

  if (pullRequests.length === 0) {
    return (
      <EmptyState icon={GitPullRequest} title="You have no open pull requests">
        Open pull requests you author across your repositories will appear here.
      </EmptyState>
    )
  }

  return (
    <div className="og-lpr" data-testid="launchpad-my-pull-requests">
      <div className="og-lpr-toolbar">
        <div className="og-lpr-search">
          <Search className="og-lpr-search__icon" aria-hidden />
          <input
            type="text"
            className="og-lpr-search__input"
            placeholder="Filter pull requests…"
            aria-label="Filter pull requests"
            data-testid="launchpad-mypr-search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && (
            <button
              type="button"
              className="og-lpr-search__clear"
              aria-label="Clear filter"
              onClick={() => setQuery('')}
            >
              <X aria-hidden />
            </button>
          )}
        </div>

        {repoSlugs.length > 1 && (
          <select
            className="og-select og-lpr-repo-select"
            aria-label="Filter by repository"
            data-testid="launchpad-mypr-repo-filter"
            value={repoFilter}
            onChange={(event) => setRepoFilter(event.target.value)}
          >
            <option value="">All repositories</option>
            {repoSlugs.map((slug) => (
              <option key={slug} value={slug}>
                {slug}
              </option>
            ))}
          </select>
        )}

        {groups.length > 1 && (
          <Button size="sm" variant="ghost" onClick={toggleCollapseAll}>
            {allCollapsed ? 'Expand all' : 'Collapse all'}
          </Button>
        )}
      </div>

      {groups.length === 0 ? (
        <EmptyState
          icon={Search}
          title="No matching pull requests"
          actions={
            <Button
              size="sm"
              onClick={() => {
                setQuery('')
                setRepoFilter('')
              }}
            >
              Clear filters
            </Button>
          }
        >
          Try adjusting your search or repository filter.
        </EmptyState>
      ) : (
        <div className="og-lpr-groups">
          {groups.map((group) => {
            const GroupIcon = GROUP_ICONS[group.id]
            const isCollapsed = collapsed.has(group.id)
            return (
              <section key={group.id} className="og-lpr-group" data-testid={`launchpad-mypr-group-${group.id}`}>
                <button
                  type="button"
                  className="og-lpr-group__header"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleCollapsed(group.id)}
                >
                  {isCollapsed ? (
                    <ChevronRight className="og-lpr-group__chevron" aria-hidden />
                  ) : (
                    <ChevronDown className="og-lpr-group__chevron" aria-hidden />
                  )}
                  <GroupIcon className={cx('og-lpr-group__icon', `og-lpr-group__icon--${group.id}`)} aria-hidden />
                  <span className="og-lpr-group__title">{group.label}</span>
                  <span className="og-lpr-group__count">{group.items.length}</span>
                </button>

                {!isCollapsed && (
                  <div className="og-lpr-table" role="table" aria-label={group.label}>
                    <div className="og-lpr-head" role="row">
                      <div className="og-lpr-cell og-lpr-cell--pin" role="columnheader" aria-label="Pinned">
                        <Pin className="og-lpr-head__pin" aria-hidden />
                      </div>
                      <div className="og-lpr-cell og-lpr-cell--age" role="columnheader">
                        <button
                          type="button"
                          className={cx('og-lpr-sort', sort.column === 'updated' && 'og-lpr-sort--active')}
                          aria-label="Sort by updated time"
                          onClick={() => toggleSort('updated')}
                        >
                          <Clock className="og-lpr-head__clock" aria-hidden />
                          {sort.column === 'updated' &&
                            (sort.direction === 'asc' ? <ArrowUp aria-hidden /> : <ArrowDown aria-hidden />)}
                        </button>
                      </div>
                      <div className="og-lpr-cell og-lpr-cell--status" role="columnheader">
                        STATUS
                      </div>
                      <div className="og-lpr-cell og-lpr-cell--item" role="columnheader">
                        <button
                          type="button"
                          className={cx('og-lpr-sort', sort.column === 'item' && 'og-lpr-sort--active')}
                          onClick={() => toggleSort('item')}
                        >
                          {sort.column === 'item' &&
                            (sort.direction === 'asc' ? <ArrowUp aria-hidden /> : <ArrowDown aria-hidden />)}
                          <span>ITEM</span>
                        </button>
                      </div>
                      <div className="og-lpr-cell og-lpr-cell--author" role="columnheader">
                        AUTHOR
                      </div>
                      <div className="og-lpr-cell og-lpr-cell--collabs" role="columnheader">
                        COLLABORATORS
                      </div>
                      <div className="og-lpr-cell og-lpr-cell--repo" role="columnheader">
                        REPO / BRANCH
                      </div>
                      <div className="og-lpr-cell og-lpr-cell--actions" role="columnheader">
                        ACTIONS
                      </div>
                    </div>

                    {group.items.map((pr) => {
                      const isPinned = pinnedSet.has(pr.url)
                      const local = findLocalRepo(pr)
                      const action = primaryActionFor(pr, Boolean(local?.github))
                      const busy = busyUrls.has(pr.url)
                      const recent = pr.updatedAt > 0 && Date.now() - pr.updatedAt < DAY_MS
                      const showDiff = pr.additions > 0 || pr.deletions > 0 || pr.changedFiles > 0
                      const diffScale = diffSizeOf(pr.additions, pr.deletions)
                      const labels = pr.labels ?? []
                      const visibleLabels = labels.slice(0, 3)
                      const extraLabels = labels.slice(3)
                      const collaborators = pr.collaborators ?? []
                      const visibleCollabs = collaborators.slice(0, 3)
                      const extraCollabs = collaborators.slice(3)
                      const hasSecondary = showDiff || labels.length > 0 || Boolean(pr.milestone)

                      return (
                        <div
                          key={`${group.id}:${pr.url}`}
                          className="og-lpr-row"
                          role="row"
                          data-testid={`launchpad-mypr-row-${pr.number}`}
                          onContextMenu={(event) => openContextMenu(event, buildMenuItems(pr))}
                        >
                          <div className="og-lpr-cell og-lpr-cell--pin" role="cell">
                            <button
                              type="button"
                              className={cx('og-lpr-pin', isPinned && 'og-lpr-pin--active')}
                              data-testid={`launchpad-mypr-pin-${pr.number}`}
                              aria-pressed={isPinned}
                              aria-label={isPinned ? 'Unpin pull request' : 'Pin pull request'}
                              data-tip={isPinned ? 'Unpin' : 'Pin to top'}
                              onClick={() => togglePin(pr.url)}
                            >
                              <Pin aria-hidden />
                            </button>
                          </div>

                          <div className="og-lpr-cell og-lpr-cell--age" role="cell">
                            <span
                              className={cx('og-lpr-age', recent && 'og-lpr-age--recent')}
                              data-tip={`Updated ${fullDateTime(pr.updatedAt)}`}
                            >
                              {compactRelativeTime(pr.updatedAt)}
                            </span>
                          </div>

                          <div className="og-lpr-cell og-lpr-cell--status" role="cell">
                            <StatusIcons pullRequest={pr} />
                          </div>

                          <div className="og-lpr-cell og-lpr-cell--item" role="cell">
                            <div className="og-lpr-item__primary">
                              <button
                                type="button"
                                className="og-lpr-item__link"
                                data-tip={pr.title}
                                onClick={() => void openInAppOrBrowser(pr)}
                              >
                                <span className="og-lpr-item__title">{pr.title}</span>
                                <span className="og-lpr-item__number">#{pr.number}</span>
                              </button>
                              {pr.draft && <span className="og-badge">Draft</span>}
                            </div>

                            {hasSecondary && (
                              <div className="og-lpr-item__secondary">
                                {showDiff && (
                                  <span
                                    className="og-lpr-diff"
                                    data-tip={`+${pr.additions} / -${pr.deletions}${pr.changedFiles > 0 ? ` across ${countLabel(pr.changedFiles, 'file')}` : ''}`}
                                  >
                                    <span className="og-lpr-diff__add">+{pr.additions}</span>
                                    <span className="og-lpr-diff__sep">/</span>
                                    <span className="og-lpr-diff__del">-{pr.deletions}</span>
                                    <span className={cx('og-lpr-squares', `og-lpr-squares--${diffScale.tone}`)} aria-hidden>
                                      {Array.from({ length: diffScale.squares }, (_, idx) => (
                                        <span key={idx} className="og-lpr-square" />
                                      ))}
                                    </span>
                                  </span>
                                )}

                                {visibleLabels.map((label) => {
                                  const color = sanitizedLabelColor(pr.labelColors?.[label])
                                  return (
                                    <span key={label} className="og-lpr-label" style={labelBadgeStyle(color)}>
                                      {label}
                                    </span>
                                  )
                                })}

                                {extraLabels.length > 0 && (
                                  <span className="og-lpr-label-more" data-tip={extraLabels.join(', ')}>
                                    +{extraLabels.length}
                                  </span>
                                )}

                                {pr.milestone && (
                                  <span className="og-lpr-milestone" data-tip={`Milestone: ${pr.milestone}`}>
                                    <Milestone aria-hidden />
                                    <span className="og-truncate">{pr.milestone}</span>
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          <div className="og-lpr-cell og-lpr-cell--author" role="cell">
                            <AvatarCircle login={pr.author} url={pr.authorAvatarUrl} size={26} />
                          </div>

                          <div className="og-lpr-cell og-lpr-cell--collabs" role="cell">
                            {collaborators.length > 0 ? (
                              <div className="og-lpr-collabs">
                                {visibleCollabs.map((collab) => (
                                  <AvatarCircle key={collab.login} login={collab.login} url={collab.avatarUrl} size={24} />
                                ))}
                                {extraCollabs.length > 0 && (
                                  <span
                                    className="og-lpr-collabs__more"
                                    data-tip={collaborators.map((c) => c.login).join(', ')}
                                  >
                                    +{extraCollabs.length}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="og-lpr-none" aria-label="No collaborators">
                                —
                              </span>
                            )}
                          </div>

                          <div className="og-lpr-cell og-lpr-cell--repo" role="cell">
                            <div className="og-lpr-repo__name og-truncate" data-tip={pr.base.repo}>
                              {repoNameOf(pr.base.repo)}
                            </div>
                            <div className="og-lpr-branch" data-tip={`${pr.head.ref} → ${pr.base.ref}`}>
                              <GitBranch aria-hidden />
                              <span className="og-truncate">{pr.head.ref}</span>
                            </div>
                          </div>

                          <div className="og-lpr-cell og-lpr-cell--actions" role="cell">
                            <div className="og-lpr-split">
                              <button
                                type="button"
                                className="og-lpr-split__main"
                                disabled={busy}
                                onClick={() => runPrimaryAction(pr)}
                              >
                                {action.label}
                              </button>
                              <button
                                type="button"
                                className="og-lpr-split__toggle"
                                aria-label="More actions"
                                data-testid={`launchpad-mypr-menu-${pr.number}`}
                                disabled={busy}
                                onClick={(event) => openDropdown(event.currentTarget, buildMenuItems(pr))}
                              >
                                <ChevronDown aria-hidden />
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
