import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Branch, WorkingTreeStatus } from '@opengit/core'
import { AlertTriangle, ArrowDownToLine, ArrowUpToLine, CircleDot, FolderGit2, GitPullRequest, RefreshCw } from 'lucide-react'
import type { Issue, PullRequest, RecentRepo } from '@shared/types'
import { resolveRepoDisplayName } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { MyIssuesTab, buildLaunchpadIssueDeleteMenuItems } from '@renderer/components/launchpad/MyIssuesTab'
import { MyPullRequestsView } from '@renderer/components/launchpad/MyPullRequestsView'
import { triageIssueWithAgent } from '@renderer/state/actions/agents'
import { getEnabledIssueWorkflowActions, invokeIssueWorkflowAction } from '@renderer/state/workflowsStore'
import { checkoutPullRequest, createBranchForIssue, openOnGitHub } from '@renderer/state/actions/github'
import { deleteIssueWithConfirm } from '@renderer/state/actions/issues'
import { openRepositoryContextMenu } from '@renderer/state/actions/repoContextMenu'
import { copyText, openRepository } from '@renderer/state/actions/repository'
import { useApp } from '@renderer/state/appStore'
import { forgeInfoOf, forgeKind, hasIssues, type ForgeApi, type Proposals } from '@renderer/state/forge'
import { onIssuesChanged } from '@renderer/state/issueSync'
import { TRACKERS, type Tracker } from '@renderer/state/trackers'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { serializeTooltipPills } from '@renderer/ui/Tooltip'
import { cx } from '@renderer/util/cx'
import { countLabel } from '@renderer/util/format'
import {
  buildIssueItems,
  extractIssueRepo,
  hostFromForgeSlug,
  providerInfoForForge,
  providerInfoForTracker,
  type IssueProviderInfo,
  type IssueScope,
  type LaunchpadIssueItem,
  type RepoForgeEntry,
} from '@renderer/util/launchpadIssues'
import '../styles/launchpad.css'

/** A recent repository and what needs attention in it. */
interface RepoCard {
  repo: RecentRepo
  status: WorkingTreeStatus | null
  branches: Branch[]
  branch: Branch | null
  error: string
}

interface IssueProviderSource {
  provider: IssueProviderInfo
  forge?: ForgeApi
  tracker?: Tracker
}

type Filter = 'all' | 'repos' | 'reviews' | 'mine' | 'issues'

const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['repos', 'Repositories'],
  ['reviews', 'To review'],
  ['mine', 'My pull requests'],
  ['issues', 'My issues'],
]

/** One repository's state, read without opening it in a tab. */
async function inspectRepo(repo: RecentRepo): Promise<RepoCard> {
  try {
    const [status, branches] = await Promise.all([api.git.status(repo.path), api.git.branches(repo.path)])
    return { repo, status, branches, branch: branches.find((item) => item.isCurrent) ?? null, error: '' }
  } catch (error) {
    return { repo, status: null, branches: [], branch: null, error: errorMessage(error) }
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
  const repoAliases = useApp((state) => state.settings.repoAliases)
  const repoCommonDirs = useApp((state) => state.repoCommonDirs)
  const repo = card.repo
  const displayName = resolveRepoDisplayName(repoAliases, {
    repoPath: repo.path,
    commonDirs: repoCommonDirs,
    fallbackName: repo.name,
  })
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
      data-tip={repo.path}
      onClick={() => void openRepo(repo.path)}
      onContextMenu={(event) =>
        void openRepositoryContextMenu(
          event,
          { repoPath: repo.path, fallbackName: repo.name },
          {
            includeOpen: true,
            extraItems: [
              {
                label: 'Remove from recent repositories',
                onSelect: () => void api.app.removeRecentRepo(repo.path).then(() => useApp.getState().refreshRecents()),
              },
            ],
          },
        )
      }
    >
      <FolderGit2 className="og-repotile__icon" aria-hidden />
      <span className="og-card__text">
        <span className="og-repotile__name">{displayName}</span>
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

function scopeQueryForForge(kind: 'github' | 'gitlab' | 'azure', scope: Exclude<IssueScope, 'mine'>): string {
  if (kind === 'github') {
    if (scope === 'created') return 'is:open author:@me'
    if (scope === 'closed') return 'is:closed'
    return ''
  }
  if (kind === 'gitlab') {
    if (scope === 'created') return 'status = opened author = @me'
    if (scope === 'closed') return 'status = closed'
    return ''
  }
  return scope === 'closed' ? 'state=Closed' : ''
}

function scopeJqlForJira(scope: Exclude<IssueScope, 'mine'>): string {
  if (scope === 'created') return 'reporter = currentUser() AND resolution = Unresolved ORDER BY updated DESC'
  if (scope === 'closed') return 'assignee = currentUser() AND resolution != Unresolved ORDER BY updated DESC'
  return 'resolution = Unresolved AND updated >= -365d ORDER BY updated DESC'
}

/** The Launchpad: work in progress and pull requests across the user's repositories. */
export function LaunchpadView() {
  const recentRepos = useApp((state) => state.recentRepos)
  const jiraRevision = useApp((state) => state.jiraRevision)
  const openRepo = useApp((state) => state.openRepo)
  const [cards, setCards] = useState<RepoCard[] | null>(null)
  const [pullRequests, setPullRequests] = useState<PullRequest[] | null>(null)
  const [issues, setIssues] = useState<Issue[] | null>(null)
  const [mineIssueItems, setMineIssueItems] = useState<LaunchpadIssueItem[] | null>(null)
  const [scopeItems, setScopeItems] = useState<LaunchpadIssueItem[] | null>(null)
  const [issueProviders, setIssueProviders] = useState<IssueProviderInfo[]>([])
  const [issueScope, setIssueScope] = useState<IssueScope>('mine')
  const [scopeLoading, setScopeLoading] = useState(false)
  // Why a service could not be used, said once; how many could be asked, and whether any of them has issues.
  const [serviceReason, setServiceReason] = useState('')
  const [askable, setAskable] = useState(0)
  const [issuesAskable, setIssuesAskable] = useState(false)
  const [repoMetaByPath, setRepoMetaByPath] = useState<ReadonlyMap<string, { forge: Proposals; slug: string }>>(() => new Map())
  const [filter, setFilter] = useState<Filter>('all')
  const [attempt, setAttempt] = useState(0)

  const providerSourcesRef = useRef<IssueProviderSource[]>([])
  const repoEntriesRef = useRef<RepoForgeEntry[]>([])
  const issueScopeRef = useRef<IssueScope>('mine')
  const loadSeqRef = useRef(0)
  const scopeSeqRef = useRef(0)
  const lastLoadedAtRef = useRef(0)

  useEffect(() => {
    issueScopeRef.current = issueScope
  }, [issueScope])

  const fetchScopeIssues = useCallback(
    async (
      targetScope: Exclude<IssueScope, 'mine'>,
      sources: readonly IssueProviderSource[],
      entries: readonly RepoForgeEntry[],
      silent = false,
    ) => {
      const seq = ++scopeSeqRef.current
      if (!silent) setScopeLoading(true)
      try {
        const groups = await Promise.all(
          sources.map(async ({ provider, forge, tracker }) => {
            if (forge && (provider.kind === 'github' || provider.kind === 'gitlab' || provider.kind === 'azure')) {
              const query = scopeQueryForForge(provider.kind, targetScope)
              const matchingEntries = entries.filter(
                (entry) =>
                  entry.kind === provider.kind &&
                  (provider.kind === 'azure' || entry.host === provider.host),
              )
              // Query each distinct remote slug once, even if multiple local worktrees point at it.
              const uniqueBySlug = new Map<string, RepoForgeEntry>()
              for (const entry of matchingEntries) {
                if (!uniqueBySlug.has(entry.slug)) uniqueBySlug.set(entry.slug, entry)
              }
              const listedGroups = await Promise.all(
                [...uniqueBySlug.values()].map(async (entry) => {
                  try {
                    const listed = await forge.listIssues(entry.repo.path, query, false)
                    let items = listed.items
                    if (provider.kind === 'azure' && targetScope === 'created' && entry.login) {
                      const login = entry.login.toLowerCase()
                      items = items.filter((item) => item.author.toLowerCase() === login)
                    }
                    return items
                  } catch {
                    return []
                  }
                }),
              )
              return buildIssueItems(listedGroups.flat(), provider, entries)
            }

            if (tracker?.kind === 'jira') {
              const items = await api.jira.listWorkItems(scopeJqlForJira(targetScope)).catch(() => [])
              return buildIssueItems(items, provider, entries)
            }

            if (tracker?.kind === 'trello') {
              if (targetScope === 'closed') return []
              const items = await api.trello.listCards('').catch(() => [])
              return buildIssueItems(items, provider, entries)
            }

            return []
          }),
        )

        if (seq !== scopeSeqRef.current) return
        setScopeItems(groups.flat().sort((a, b) => b.issue.updatedAt - a.issue.updatedAt))
      } finally {
        if (!silent && seq === scopeSeqRef.current) setScopeLoading(false)
      }
    },
    [],
  )

  const handleScopeChange = useCallback(
    (nextScope: IssueScope) => {
      setIssueScope(nextScope)
      if (nextScope === 'mine') {
        scopeSeqRef.current++
        setScopeLoading(false)
        setScopeItems(null)
        return
      }
      void fetchScopeIssues(nextScope, providerSourcesRef.current, repoEntriesRef.current)
    },
    [fetchScopeIssues],
  )

  const load = useCallback(async (silent = false) => {
    const seq = ++loadSeqRef.current
    const repos = recentRepos.slice(0, 12)
    if (!silent) {
      setCards(null)
      setPullRequests(null)
      setIssues(null)
      setMineIssueItems(null)
      setIssueProviders([])
      setServiceReason('')
      setAskable(0)
      setIssuesAskable(false)
      setRepoMetaByPath(new Map())
    }

    const repoCards = await Promise.all(repos.map(inspectRepo))
    if (seq !== loadSeqRef.current) return
    setCards(repoCards)

    try {
      const byService = new Map<Proposals, RepoCard[]>()
      const byPath = new Map<string, { forge: Proposals; slug: string }>()
      for (const card of repoCards) {
        const info = await forgeInfoOf(card.repo.path).catch(() => null)
        if (info) {
          byService.set(info.forge, [...(byService.get(info.forge) ?? []), card])
          byPath.set(card.repo.path, info)
        }
      }
      if (seq !== loadSeqRef.current) return
      setRepoMetaByPath(byPath)
      const services = [...byService]
      const serviceChecks = await Promise.all(
        services.map(async ([forge, serviceCards]) => {
          const connections = await Promise.all(
            serviceCards.map((card) =>
              forge.connection(card.repo.path).catch(() => ({
                ready: false,
                reason: `${forge.words.on} could not be reached.`,
                slug: null,
                login: '',
              })),
            ),
          )
          return { forge, serviceCards, connections }
        }),
      )
      if (seq !== loadSeqRef.current) return

      const firstUnavailable = serviceChecks.flatMap((entry) => entry.connections).find((connection) => !connection.ready)
      setServiceReason(firstUnavailable?.reason ?? '')

      const usableServices = serviceChecks
        .map((entry) => ({
          forge: entry.forge,
          readyPaths: entry.serviceCards
            .filter((_, index) => entry.connections[index].ready)
            .map((card) => card.repo.path),
        }))
        .filter((entry) => entry.readyPaths.length > 0)

      setAskable(usableServices.length)

      const entries: RepoForgeEntry[] = []
      const forgeGroups = new Map<string, { provider: IssueProviderInfo; forge: ForgeApi; paths: string[] }>()

      for (const { forge, serviceCards, connections } of serviceChecks) {
        const kind = forgeKind(forge)
        if (!kind) continue
        serviceCards.forEach((card, index) => {
          const connection = connections[index]
          if (!connection.ready || !connection.slug) return
          const host = hostFromForgeSlug(kind, connection.slug)
          entries.push({
            repo: card.repo,
            kind,
            slug: connection.slug,
            host,
            login: connection.login,
            branches: card.branches,
          })

          if (hasIssues(forge) && forge.listIssuesAcross !== undefined && (kind === 'github' || kind === 'gitlab' || kind === 'azure')) {
            const id = kind === 'azure' ? 'azure' : `${kind}:${host}`
            const existing = forgeGroups.get(id)
            if (existing) {
              existing.paths.push(card.repo.path)
              if (!existing.provider.login && connection.login) {
                existing.provider = { ...existing.provider, login: connection.login }
              }
            } else {
              forgeGroups.set(id, {
                provider: providerInfoForForge(kind, host, connection.login, [card.repo.path]),
                forge,
                paths: [card.repo.path],
              })
            }
          }
        })
      }

      const [foundPrs, forgeIssueGroups, trackerGroups] = await Promise.all([
        Promise.all(usableServices.map(({ forge, readyPaths }) => forge.listProposalsAcross?.(readyPaths) ?? [])).then((lists) =>
          lists.flat().sort((a, b) => b.updatedAt - a.updatedAt),
        ),
        Promise.all(
          [...forgeGroups.values()].map(async (group) => ({
            provider: group.provider,
            forge: group.forge,
            issues: await group.forge.listIssuesAcross!(group.paths).catch(() => []),
          })),
        ),
        Promise.all(
          TRACKERS.map(async (tracker) => {
            const source = await tracker.sourceOf().catch(() => null)
            if (!source) return null
            const listed = await tracker.list('').catch(() => null)
            if (!listed) return null
            if (tracker.kind === 'jira') {
              const conn = await api.jira.connection().catch(() => null)
              let host: string | undefined
              if (conn?.site) {
                try {
                  host = new URL(conn.site).host
                } catch {
                  host = undefined
                }
              }
              return {
                provider: providerInfoForTracker('jira', {
                  ...(host ? { host } : {}),
                  ...(conn?.displayName ? { login: conn.displayName } : {}),
                }),
                tracker,
                issues: listed,
              }
            }
            return { provider: providerInfoForTracker(tracker.kind), tracker, issues: listed }
          }),
        ),
      ])
      if (seq !== loadSeqRef.current) return

      const activeTrackerGroups = trackerGroups.filter((group): group is NonNullable<typeof group> => group !== null)
      const sources: IssueProviderSource[] = [
        ...forgeIssueGroups.map((group) => ({ provider: group.provider, forge: group.forge })),
        ...activeTrackerGroups.map((group) => ({ provider: group.provider, tracker: group.tracker })),
      ]
      const mineItems = [
        ...forgeIssueGroups.flatMap((group) => buildIssueItems(group.issues, group.provider, entries)),
        ...activeTrackerGroups.flatMap((group) => buildIssueItems(group.issues, group.provider, entries)),
      ].sort((a, b) => b.issue.updatedAt - a.issue.updatedAt)

      repoEntriesRef.current = entries
      providerSourcesRef.current = sources
      setIssueProviders(sources.map((source) => source.provider))
      setIssuesAskable(sources.length > 0)
      setPullRequests(foundPrs)
      setIssues(mineItems.map((item) => item.issue))
      setMineIssueItems(mineItems)
      lastLoadedAtRef.current = Date.now()

      const activeScope = issueScopeRef.current
      if (activeScope !== 'mine') {
        void fetchScopeIssues(activeScope, sources, entries, silent)
      }
    } catch (error) {
      if (seq !== loadSeqRef.current || silent) return
      setServiceReason(errorMessage(error))
      setAskable(0)
      setIssuesAskable(false)
      setPullRequests([])
      setIssues([])
      setMineIssueItems([])
      setIssueProviders([])
      providerSourcesRef.current = []
      repoEntriesRef.current = []
    }
  }, [recentRepos, fetchScopeIssues])

  useEffect(() => {
    void load()
  }, [load, attempt, jiraRevision])

  useEffect(() => {
    return onIssuesChanged(() => {
      void load(true)
    })
  }, [load])

  useEffect(() => {
    const onFocus = () => {
      if (lastLoadedAtRef.current > 0 && Date.now() - lastLoadedAtRef.current >= 15_000) {
        void load(true)
      }
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load])

  const show = (section: Filter) => filter === 'all' || filter === section
  const reviews = (pullRequests ?? []).filter((pullRequest) => pullRequest.isReviewer)
  const mine = (pullRequests ?? []).filter((pullRequest) => pullRequest.isAuthor && !pullRequest.isReviewer)
  const myPullRequests = (pullRequests ?? []).filter((pullRequest) => pullRequest.isAuthor)

  const badgeCount = (tab: Filter): number | null => {
    if (tab === 'repos') return cards ? cards.length : null
    if (tab === 'reviews') return pullRequests ? reviews.length : null
    if (tab === 'mine') return pullRequests ? myPullRequests.length : null
    if (tab === 'issues') return mineIssueItems ? mineIssueItems.length : null
    return null
  }

  const openIssueInApp = async (item: LaunchpadIssueItem) => {
    const hostRepo = item.localRepo ?? (item.provider.tracker ? recentRepos[0] ?? null : null)
    if (!hostRepo) {
      openOnGitHub(item.issue.url)
      return
    }
    const tab = await openRepo(hostRepo.path)
    const store = tab?.kind === 'repo' ? useApp.getState().repoStores[tab.repoPath] : undefined
    if (!store) {
      openOnGitHub(item.issue.url)
      return
    }
    if (!store.getState().loaded) await store.getState().init()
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

  const createBranchFromCard = async (item: LaunchpadIssueItem) => {
    const targetRepo = item.localRepo ?? recentRepos[0]
    if (!targetRepo) return
    const tab = await openRepo(targetRepo.path)
    const store = tab?.kind === 'repo' ? useApp.getState().repoStores[tab.repoPath] : undefined
    if (!store) return
    if (!store.getState().loaded) await store.getState().init()
    await createBranchForIssue(store, item.issue)
  }

  const triageFromCard = async (item: LaunchpadIssueItem) => {
    const targetRepo = item.localRepo ?? recentRepos[0]
    if (!targetRepo) return
    const tab = await openRepo(targetRepo.path)
    const store = tab?.kind === 'repo' ? useApp.getState().repoStores[tab.repoPath] : undefined
    if (!store) return
    if (!store.getState().loaded) await store.getState().init()
    const repoSlug = item.provider.tracker ? undefined : extractIssueRepo(item.issue, item.provider.kind).slug || undefined
    await triageIssueWithAgent(store, { issue: item.issue, provider: item.provider.kind, repoSlug })
  }

  const runWorkflowActionFromCard = async (actionId: string, item: LaunchpadIssueItem) => {
    const targetRepo = item.localRepo ?? recentRepos[0]
    if (!targetRepo) return
    const tab = await openRepo(targetRepo.path)
    const store = tab?.kind === 'repo' ? useApp.getState().repoStores[tab.repoPath] : undefined
    if (!store) return
    if (!store.getState().loaded) await store.getState().init()
    const repoSlug = item.provider.tracker ? undefined : extractIssueRepo(item.issue, item.provider.kind).slug || undefined
    await invokeIssueWorkflowAction(actionId, store, { issue: item.issue, provider: item.provider.kind, repoSlug })
  }

  const issueCardMenu = (item: LaunchpadIssueItem): MenuItem[] => [
    {
      label: 'View in OpenGit',
      disabled: !item.localRepo && !(item.provider.tracker && recentRepos.length > 0),
      onSelect: () => void openIssueInApp(item),
    },
    {
      label: 'Triage with agent…',
      disabled: !item.localRepo && recentRepos.length === 0,
      onSelect: () => void triageFromCard(item),
    },
    ...getEnabledIssueWorkflowActions().map((action) => ({
      label: action.name,
      disabled: !item.localRepo && recentRepos.length === 0,
      onSelect: () => void runWorkflowActionFromCard(action.id, item),
    })),
    {
      label: 'Create a branch',
      disabled: !item.localRepo && recentRepos.length === 0,
      onSelect: () => void createBranchFromCard(item),
    },
    { type: 'separator' },
    { label: 'Open in browser', onSelect: () => openOnGitHub(item.issue.url) },
    { label: 'Copy link', onSelect: () => void copyText(item.issue.url, 'Link') },
    ...buildLaunchpadIssueDeleteMenuItems(item, recentRepos, (provider, repoPath) => {
      const store = repoPath ? (useApp.getState().repoStores[repoPath] ?? null) : null
      void deleteIssueWithConfirm(store, { issue: item.issue, provider, repoPath })
    }),
  ]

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
          {FILTERS.map(([value, label]) => {
            const count = badgeCount(value)
            return (
              <button
                key={value}
                type="button"
                role="tab"
                data-testid={`launchpad-tab-${value}`}
                aria-selected={filter === value}
                className={cx('og-chip', filter === value && 'og-chip--active')}
                onClick={() => setFilter(value)}
              >
                <span>{label}</span>
                {count !== null && <span className="og-chip__count">{count}</span>}
              </button>
            )
          })}
        </div>
        <IconButton icon={RefreshCw} label="Refresh" onClick={() => setAttempt((value) => value + 1)} />
        <Button size="sm" variant="primary" onClick={() => void openRepository()}>
          Open repository…
        </Button>
      </header>

      {filter === 'issues' ? (
        <MyIssuesTab
          items={issueScope === 'mine' ? mineIssueItems : scopeItems}
          providers={issueProviders}
          recentRepos={recentRepos}
          scope={issueScope}
          onScopeChange={handleScopeChange}
          scopeLoading={scopeLoading}
          serviceReason={serviceReason}
          onRefresh={() => setAttempt((value) => value + 1)}
          refreshing={mineIssueItems === null}
        />
      ) : (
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

          {filter === 'all' && show('mine') && (
            <Section icon={<GitPullRequest className="og-launchpad__icon" aria-hidden />} title="Your pull requests" count={mine.length}>
              {prSection(mine, 'You have no open pull requests.')}
            </Section>
          )}

          {filter === 'mine' && askable > 0 && (
            pullRequests === null ? (
              <Spinner />
            ) : (
              <MyPullRequestsView
                pullRequests={myPullRequests}
                repos={recentRepos}
                repoMetaByPath={repoMetaByPath}
                onRefresh={() => setAttempt((value) => value + 1)}
              />
            )
          )}

          {show('issues') && issuesAskable && (
            <Section icon={<CircleDot className="og-launchpad__icon" aria-hidden />} title="Issues assigned to you" count={issues?.length ?? 0}>
              {issues === null ? (
                <Spinner />
              ) : issues.length === 0 ? (
                <div className="og-launchpad__note">No issues are assigned to you.</div>
              ) : (
                <div className="og-launchpad__grid">
                  {(mineIssueItems ?? []).map((item) => (
                    <div
                      key={item.key}
                      className="og-card"
                      role="button"
                      tabIndex={0}
                      onClick={() => openOnGitHub(item.issue.url)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') openOnGitHub(item.issue.url)
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        openContextMenu(event, issueCardMenu(item))
                      }}
                    >
                      <CircleDot className="og-prcard__icon" aria-hidden />
                      <span className="og-card__text">
                        <span className="og-truncate" data-tip={item.issue.title} data-tip-pills={serializeTooltipPills(item.issue.labels)}>
                          <span className="og-prcard__number">{item.issue.key ?? `#${item.issue.number}`}</span> {item.issue.title}
                        </span>
                        <span className="og-card__meta">
                          {item.issue.labels.length > 0 && <span>{item.issue.labels.join(', ')}</span>}
                          <span>{item.issue.author}</span>
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Section>
          )}
        </div>
      )}
    </div>
  )
}
