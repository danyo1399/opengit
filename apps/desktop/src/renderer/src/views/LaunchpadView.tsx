import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { Branch, WorkingTreeStatus } from '@opengit/core'
import { AlertTriangle, ArrowDownToLine, ArrowUpToLine, CircleDot, FolderGit2, GitPullRequest, RefreshCw } from 'lucide-react'
import type { Issue, PullRequest, RecentRepo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { checkoutPullRequest, openOnGitHub } from '@renderer/state/actions/github'
import { forgeOf, hasIssues, type Proposals } from '@renderer/state/forge'
import { openRepository } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { openContextMenu } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { countLabel } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import '../styles/launchpad.css'

/** A recent repository and what needs attention in it. */
interface RepoCard {
  repo: RecentRepo
  status: WorkingTreeStatus | null
  branch: Branch | null
  error: string
}

type Filter = 'all' | 'repos' | 'reviews' | 'mine' | 'issues'

const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['repos', 'Repositories'],
  ['reviews', 'To review'],
  ['mine', 'My pull requests'],
  ['issues', 'Issues'],
]

/** One repository's state, read without opening it in a tab. */
async function inspectRepo(repo: RecentRepo): Promise<RepoCard> {
  try {
    const [status, branches] = await Promise.all([api.git.status(repo.path), api.git.branches(repo.path)])
    return { repo, status, branch: branches.find((item) => item.isCurrent) ?? null, error: '' }
  } catch (error) {
    return { repo, status: null, branch: null, error: errorMessage(error) }
  }
}

function needsAttention(card: RepoCard): boolean {
  return Boolean(card.error) || (card.status !== null && !card.status.clean) || (card.branch !== null && (card.branch.ahead > 0 || card.branch.behind > 0))
}

function Section({ icon, title, count, children }: { icon: ReactNode; title: string; count: number; children: ReactNode }) {
  return (
    <section className="og-launchpad__section">
      <h2>
        {icon}
        {title}
        <span className="og-launchpad__count">{count}</span>
      </h2>
      {children}
    </section>
  )
}

function PullRequestCard({ pullRequest, repos }: { pullRequest: PullRequest; repos: readonly RecentRepo[] }) {
  const openRepo = useApp((state) => state.openRepo)
  const slug = pullRequest.base.repo
  // The repository hosting the pull request, when it is one of the user's recent ones.
  const repo = repos.find((item) => item.name === slug.split('/')[1])

  const checkout = async () => {
    if (!repo) return
    const tab = await openRepo(repo.path)
    const store = tab && useApp.getState().repoStores[repo.path]
    if (store) await checkoutPullRequest(store, pullRequest)
  }

  return (
    <div
      className="og-card og-prcard"
      data-testid={`launchpad-pr-${pullRequest.number}`}
      role="button"
      tabIndex={0}
      onClick={() => openOnGitHub(pullRequest.url)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') openOnGitHub(pullRequest.url)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        openContextMenu(event, [
          { label: 'Open in browser', onSelect: () => openOnGitHub(pullRequest.url) },
          { label: `Check out ${pullRequest.head.ref}`, disabled: !repo, onSelect: () => void checkout() },
          { label: 'Copy link', onSelect: () => void navigator.clipboard.writeText(pullRequest.url) },
        ])
      }}
    >
      {pullRequest.authorAvatarUrl ? (
        <img className="og-prcard__avatar" src={pullRequest.authorAvatarUrl} alt="" width={28} height={28} />
      ) : (
        <GitPullRequest className="og-prcard__icon" aria-hidden />
      )}
      <span className="og-card__text">
        <span className="og-truncate" data-tip={pullRequest.title}>
          <span className="og-prcard__number">#{pullRequest.number}</span> {pullRequest.title}
        </span>
        <span className="og-card__meta">
          <span>{slug}</span>
          <span>
            {pullRequest.head.ref} → {pullRequest.base.ref}
          </span>
          <span>{pullRequest.author}</span>
        </span>
      </span>
      {pullRequest.draft && <span className="og-badge">Draft</span>}
      {pullRequest.reviewDecision === 'CHANGES_REQUESTED' && <span className="og-badge og-badge--warning">Changes requested</span>}
      {pullRequest.mergeable === 'CONFLICTING' && (
        <AlertTriangle className="og-prcard__flag" data-tip="Has merge conflicts" aria-label="Has merge conflicts" />
      )}
      <span className={cx('og-prcard__checks', pullRequest.checks === 'FAILURE' && 'og-danger', pullRequest.checks === 'SUCCESS' && 'og-prcard__checks--ok')}>
        {pullRequest.checks === 'SUCCESS' ? 'Checks pass' : pullRequest.checks === 'FAILURE' ? 'Checks failing' : pullRequest.checks === 'PENDING' ? 'Checks running' : ''}
      </span>
    </div>
  )
}

function RepoTile({ card }: { card: RepoCard }) {
  const openRepo = useApp((state) => state.openRepo)
  const repo = card.repo
  const dirty = card.status ? card.status.files.length : 0
  const conflicts = card.status?.conflictCount ?? 0
  const ahead = card.branch?.ahead ?? 0
  const behind = card.branch?.behind ?? 0
  const clean = !card.error && dirty === 0 && ahead === 0 && behind === 0

  return (
    <button
      type="button"
      className={cx('og-card og-repotile', conflicts > 0 && 'og-repotile--conflicts')}
      data-testid={`launchpad-repo-${repo.name}`}
      onClick={() => void openRepo(repo.path)}
      onContextMenu={(event) => {
        event.preventDefault()
        openContextMenu(event, [
          { label: 'Open', onSelect: () => void openRepo(repo.path) },
          {
            label: 'Remove from recent repositories',
            onSelect: () => void api.app.removeRecentRepo(repo.path).then(() => useApp.getState().refreshRecents()),
          },
        ])
      }}
    >
      <FolderGit2 className="og-repotile__icon" aria-hidden />
      <span className="og-card__text">
        <span className="og-repotile__name">{repo.name}</span>
        <span className="og-card__meta og-truncate">
          {card.error ? card.error : card.branch ? `${card.branch.name}${card.branch.upstream ? ` → ${card.branch.upstream}` : ''}` : 'Detached HEAD'}
        </span>
      </span>
      <span className="og-repotile__flags">
        {conflicts > 0 && (
          <span className="og-badge og-badge--danger">
            <AlertTriangle style={{ width: 10, height: 10 }} aria-hidden /> {countLabel(conflicts, 'conflict')}
          </span>
        )}
        {dirty > 0 && <span className="og-badge">{countLabel(dirty, 'uncommitted file')}</span>}
        {ahead > 0 && (
          <span className="og-badge og-badge--accent">
            <ArrowUpToLine style={{ width: 10, height: 10 }} aria-hidden /> {countLabel(ahead, 'unpushed commit')}
          </span>
        )}
        {behind > 0 && (
          <span className="og-badge">
            <ArrowDownToLine style={{ width: 10, height: 10 }} aria-hidden /> {behind} behind
          </span>
        )}
        {clean && <span className="og-badge og-badge--ok">Up to date</span>}
      </span>
    </button>
  )
}

/** The Launchpad: work in progress and pull requests across the user's repositories. */
export function LaunchpadView() {
  const recentRepos = useApp((state) => state.recentRepos)
  const [cards, setCards] = useState<RepoCard[] | null>(null)
  const [pullRequests, setPullRequests] = useState<PullRequest[] | null>(null)
  const [issues, setIssues] = useState<Issue[] | null>(null)
  // Why a service could not be used, said once; how many could be asked, and whether any of them has issues.
  const [serviceReason, setServiceReason] = useState('')
  const [askable, setAskable] = useState(0)
  const [issuesAskable, setIssuesAskable] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const [attempt, setAttempt] = useState(0)

  const load = useCallback(async () => {
    const repos = recentRepos.slice(0, 12)
    setCards(null)
    setPullRequests(null)
    setIssues(null)
    setServiceReason('')
    setAskable(0)
    setIssuesAskable(false)
    setCards(await Promise.all(repos.map(inspectRepo)))
    if (repos.length === 0) return
    try {
      // Each recent repository by the service it is hosted on.
      const byService = new Map<Proposals, string[]>()
      for (const repo of repos) {
        const forge = await forgeOf(repo.path).catch(() => null)
        if (forge) byService.set(forge, [...(byService.get(forge) ?? []), repo.path])
      }
      const services = [...byService]
      // A service that cannot be used for the first of its repositories is said so once, below, and asked for nothing.
      const connections = await Promise.all(services.map(([forge, paths]) => forge.connection(paths[0]).catch(() => ({ ready: false, reason: `${forge.words.on} could not be reached.` }))))
      setServiceReason(connections.find((connection) => !connection.ready)?.reason ?? '')
      const usable = services.filter((_, index) => connections[index].ready)
      setAskable(usable.length)
      setIssuesAskable(usable.some(([forge]) => hasIssues(forge) && forge.listIssuesAcross !== undefined))
      const [found, assigned] = await Promise.all([
        // The most recently changed first, whichever service they are on.
        Promise.all(usable.map(([forge, paths]) => forge.listProposalsAcross?.(paths) ?? [])).then((lists) => lists.flat().sort((a, b) => b.updatedAt - a.updatedAt)),
        Promise.all(usable.map(([forge, paths]) => (hasIssues(forge) && forge.listIssuesAcross ? forge.listIssuesAcross(paths) : []))).then((lists) => lists.flat()),
      ])
      setPullRequests(found)
      setIssues(assigned)
    } catch (error) {
      setServiceReason(errorMessage(error))
      setAskable(0)
      setIssuesAskable(false)
      setPullRequests([])
      setIssues([])
    }
  }, [recentRepos])

  useEffect(() => {
    void load()
  }, [load, attempt])

  const show = (section: Filter) => filter === 'all' || filter === section
  const reviews = (pullRequests ?? []).filter((pullRequest) => pullRequest.isReviewer)
  const mine = (pullRequests ?? []).filter((pullRequest) => pullRequest.isAuthor && !pullRequest.isReviewer)

  /** A pull request section, with its loading and empty states. With no service to ask it says nothing: the reason is given once, above. */
  const prSection = (list: PullRequest[], empty: string) =>
    askable === 0 ? null : pullRequests === null ? (
      <Spinner />
    ) : list.length === 0 ? (
      <div className="og-launchpad__note">{empty}</div>
    ) : (
      <div className="og-launchpad__grid">
        {list.map((pullRequest) => (
          <PullRequestCard key={pullRequest.url} pullRequest={pullRequest} repos={recentRepos} />
        ))}
      </div>
    )

  return (
    <div className="og-launchpad" data-testid="launchpad">
      <header className="og-launchpad__header">
        <h1>Launchpad</h1>
        <div className="og-launchpad__filters" role="tablist" aria-label="Show">
          {FILTERS.map(([value, label]) => (
            <button key={value} type="button" role="tab" aria-selected={filter === value} className={cx('og-chip', filter === value && 'og-chip--active')} onClick={() => setFilter(value)}>
              {label}
            </button>
          ))}
        </div>
        <IconButton icon={RefreshCw} label="Refresh" onClick={() => setAttempt((value) => value + 1)} />
        <Button size="sm" variant="primary" onClick={() => void openRepository()}>
          Open repository…
        </Button>
      </header>

      <div className="og-launchpad__scroll">
        {cards === null && (
          <div className="og-empty">
            <Spinner />
            Looking at your repositories…
          </div>
        )}

        {cards !== null && cards.length === 0 && (
          <EmptyState icon={FolderGit2} title="No repositories yet">
            Open or clone a repository to see its status here.
          </EmptyState>
        )}

        {cards !== null && cards.length > 0 && show('repos') && (
          <Section icon={<FolderGit2 className="og-launchpad__icon" aria-hidden />} title="Repositories" count={cards.length}>
            <div className="og-launchpad__grid">
              {/* Repositories that need attention come first. */}
              {[...cards.filter(needsAttention), ...cards.filter((card) => !needsAttention(card))].map((card) => (
                <RepoTile key={card.repo.path} card={card} />
              ))}
            </div>
          </Section>
        )}

        {/* Why a service could not be used goes for every section below, so it is said once. */}
        {serviceReason && (show('reviews') || show('mine') || show('issues')) && (
          <div className="og-launchpad__note og-launchpad__unavailable" data-testid="launchpad-unavailable">
            {serviceReason}
          </div>
        )}

        {show('reviews') && (
          <Section icon={<GitPullRequest className="og-launchpad__icon" aria-hidden />} title="Pull requests to review" count={reviews.length}>
            {prSection(reviews, 'Nothing is waiting for your review.')}
          </Section>
        )}

        {show('mine') && (
          <Section icon={<GitPullRequest className="og-launchpad__icon" aria-hidden />} title="Your pull requests" count={mine.length}>
            {prSection(mine, 'You have no open pull requests.')}
          </Section>
        )}

        {show('issues') && issuesAskable && (
          <Section icon={<CircleDot className="og-launchpad__icon" aria-hidden />} title="Issues assigned to you" count={issues?.length ?? 0}>
            {issues === null ? (
              <Spinner />
            ) : issues.length === 0 ? (
              <div className="og-launchpad__note">No issues are assigned to you.</div>
            ) : (
              <div className="og-launchpad__grid">
                {issues.map((issue) => (
                  <div key={issue.url} className="og-card" role="button" tabIndex={0} onClick={() => openOnGitHub(issue.url)}>
                    <CircleDot className="og-prcard__icon" aria-hidden />
                    <span className="og-card__text">
                      <span className="og-truncate" data-tip={issue.title}>
                        <span className="og-prcard__number">#{issue.number}</span> {issue.title}
                      </span>
                      <span className="og-card__meta">
                        {issue.labels.length > 0 && <span>{issue.labels.join(', ')}</span>}
                        <span>{issue.author}</span>
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Section>
        )}
      </div>
    </div>
  )
}
