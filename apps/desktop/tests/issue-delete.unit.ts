import type { StoreApi } from 'zustand'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Issue, IssueDetails, RecentRepo } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { RepoState } from '@renderer/state/repoStore'
import type { MenuItem } from '@renderer/state/uiStore'
import type { LaunchpadIssueItem } from '@renderer/util/launchpadIssues'

const mockApi = {
  github: {
    connection: vi.fn(),
    listPullRequests: vi.fn(),
    listPullRequestsAcross: vi.fn(),
    createPullRequest: vi.fn(),
    listIssues: vi.fn(),
    listIssuesAcross: vi.fn(),
    viewIssue: vi.fn(),
    commentOnIssue: vi.fn(),
    setIssueState: vi.fn(),
    updateIssue: vi.fn(),
    issueEditOptions: vi.fn(),
    createIssue: vi.fn(),
    issueMetadata: vi.fn(),
    deleteIssue: vi.fn(),
  },
  gitlab: {
    connection: vi.fn(),
    listMergeRequests: vi.fn(),
    listMergeRequestsAcross: vi.fn(),
    createMergeRequest: vi.fn(),
    listIssues: vi.fn(),
    listIssuesAcross: vi.fn(),
    viewIssue: vi.fn(),
    commentOnIssue: vi.fn(),
    setIssueState: vi.fn(),
    updateIssue: vi.fn(),
    issueEditOptions: vi.fn(),
    createIssue: vi.fn(),
    deleteIssue: vi.fn(),
  },
  azure: {
    connection: vi.fn(),
    listPullRequests: vi.fn(),
    listPullRequestsAcross: vi.fn(),
    createPullRequest: vi.fn(),
    listIssues: vi.fn(),
    listIssuesAcross: vi.fn(),
    viewIssue: vi.fn(),
    commentOnIssue: vi.fn(),
    moveWorkItem: vi.fn(),
    updateIssue: vi.fn(),
    issueEditOptions: vi.fn(),
    createIssue: vi.fn(),
    deleteIssue: vi.fn(),
  },
  bitbucket: {
    connection: vi.fn(),
    listPullRequests: vi.fn(),
    listPullRequestsAcross: vi.fn(),
    createPullRequest: vi.fn(),
  },
  jira: {
    connection: vi.fn(async () => ({ ready: true, reason: '' })),
    viewWorkItem: vi.fn(),
    commentOnWorkItem: vi.fn(),
    transitionWorkItem: vi.fn(),
    updateWorkItem: vi.fn(),
    workItemEditOptions: vi.fn(),
    deleteIssue: vi.fn(),
  },
  trello: {
    connection: vi.fn(async () => ({ ready: true, reason: '' })),
    viewCard: vi.fn(),
    commentOnCard: vi.fn(),
    setCardState: vi.fn(),
    moveCard: vi.fn(),
    updateCard: vi.fn(),
    cardEditOptions: vi.fn(),
  },
}

const mockConfirm = vi.fn()
const mockToast = vi.fn()

vi.mock('@renderer/api/client', () => ({
  api: mockApi,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  useAppEvent: vi.fn(),
}))
vi.mock('@renderer/ui/confirm', () => ({ confirm: (...args: unknown[]) => mockConfirm(...args) }))
vi.mock('@renderer/state/uiStore', () => ({
  toast: (...args: unknown[]) => mockToast(...args),
  openContextMenu: vi.fn(),
  openDropdown: vi.fn(),
  useUi: { getState: () => ({ dialog: null, menu: null }) },
}))
vi.mock('@renderer/state/appStore', () => ({
  useApp: { getState: () => ({ workspaces: [], repoStores: {}, settings: { issuesScope: 'all' } }) },
}))
vi.mock('@renderer/state/actions/agents', () => ({
  assignIssueToAgent: vi.fn(),
  triageIssueWithAgent: vi.fn(),
}))
vi.mock('@renderer/state/actions/github', () => ({
  createBranchForIssue: vi.fn(),
  openOnGitHub: vi.fn(),
}))
vi.mock('@renderer/state/actions/branch', () => ({
  checkout: vi.fn(),
}))
vi.mock('@renderer/state/actions/repository', () => ({
  copyText: vi.fn(),
}))

const {
  deleteIssueConfirmOptions,
  deleteIssueMenuLabel,
  deleteIssueWithConfirm,
  isDeletableIssueProvider,
} = await import('@renderer/state/actions/issues')
const { issueScopeKey, onIssuesChanged } = await import('@renderer/state/issueSync')
const { invalidateTracker, issueSource, trackerSource } = await import('@renderer/state/forge')
const { createRepoStore } = await import('@renderer/state/repoStore')
const { buildIssueContextMenu } = await import('@renderer/panels/IssuesSection')
const { buildTrackerContextMenu } = await import('@renderer/panels/TrackerSection')
const { buildLaunchpadIssueDeleteMenuItems } = await import('@renderer/components/launchpad/MyIssuesTab')

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    number: 7,
    title: 'Fix crash on startup',
    state: 'open',
    stateReason: null,
    author: 'ada',
    authorAvatarUrl: '',
    url: 'https://github.com/octocat/demo/issues/7',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    labels: ['bug'],
    assignees: ['ada'],
    ...overrides,
  }
}

function makeDetails(overrides: Partial<IssueDetails> = {}): IssueDetails {
  return {
    ...makeIssue(overrides),
    body: 'Stack trace details',
    comments: [],
    isAuthor: true,
    isAssignee: true,
    ...overrides,
  }
}

function makeLaunchpadItem(
  kind: LaunchpadIssueItem['provider']['kind'],
  overrides: Partial<LaunchpadIssueItem> = {},
): LaunchpadIssueItem {
  const tracker = kind === 'jira' || kind === 'trello' ? kind : undefined
  return {
    key: `${kind}:7`,
    issue: makeIssue(kind === 'jira' ? { number: 7, key: 'TEAM-7' } : {}),
    provider: {
      id: kind,
      kind,
      label: kind,
      actionLabel: `Open on ${kind}`,
      repoPaths: [],
      ...(tracker ? { tracker } : {}),
    },
    repoLabel: 'octocat/demo',
    localRepo: null,
    matchedBranch: null,
    isAssignedToMe: false,
    isCreatedByMe: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.jira.connection.mockResolvedValue({ ready: true, reason: '' })
  mockApi.trello.connection.mockResolvedValue({ ready: true, reason: '' })
  invalidateTracker('jira')
  invalidateTracker('trello')
})

describe('IssueSource and ForgeApi deleteIssue mapping', () => {
  it('exposes deleteIssue on forge-backed sources and Jira, and omits it on Trello', async () => {
    const deleteFn = vi.fn(async (_path: string, num: number) => makeDetails({ number: num }))
    const fakeForge = {
      words: {
        plural: 'Pull requests',
        one: 'pull request',
        create: 'Create',
        createTitle: 'Create',
        created: () => 'Created',
        refresh: 'Refresh',
        filter: '',
        on: 'GitHub',
        looking: '',
        none: '',
        noneMatching: '',
        unavailable: '',
      },
      connection: vi.fn(),
      listProposals: vi.fn(),
      listMergedProposals: vi.fn(),
      createProposal: vi.fn(),
      proposalsPage: () => '',
      issuesPage: () => '',
      listIssues: vi.fn(),
      viewIssue: vi.fn(),
      commentOnIssue: vi.fn(),
      createIssue: vi.fn(),
      deleteIssue: deleteFn,
    }
    const forgeSrc = issueSource(fakeForge, '/repo/demo')
    expect(forgeSrc.deleteIssue).toBeTypeOf('function')
    await forgeSrc.deleteIssue!('7')
    expect(deleteFn).toHaveBeenCalledWith('/repo/demo', 7)

    const jiraSrc = await trackerSource('jira')
    expect(jiraSrc?.deleteIssue).toBeTypeOf('function')
    mockApi.jira.deleteIssue.mockResolvedValueOnce(makeDetails({ key: 'TEAM-7' }))
    await jiraSrc!.deleteIssue!('TEAM-7', { deleteSubtasks: true })
    expect(mockApi.jira.deleteIssue).toHaveBeenCalledWith('TEAM-7', { deleteSubtasks: true })

    const trelloSrc = await trackerSource('trello')
    expect(trelloSrc).not.toBeNull()
    expect(trelloSrc?.deleteIssue).toBeUndefined()
  })
})

describe('deleteIssueConfirmOptions and deleteIssueWithConfirm', () => {
  it('produces provider-aware destructive confirmation copy', () => {
    const gh = deleteIssueConfirmOptions({ issue: makeIssue(), provider: 'github' })
    expect(gh.danger).toBe(true)
    expect(gh.title).toBe('Delete issue #7?')
    expect(gh.confirmLabel).toBe('Delete issue')
    expect(gh.description).toMatch(/permanently delete/i)

    const az = deleteIssueConfirmOptions({ issue: makeIssue(), provider: 'azure' })
    expect(az.title).toBe('Delete work item #7?')
    expect(az.confirmLabel).toBe('Delete work item')
    expect(az.description).toMatch(/recycle bin/i)

    const jira = deleteIssueConfirmOptions({ issue: makeIssue({ key: 'TEAM-7' }), provider: 'jira' })
    expect(jira.title).toBe('Delete work item TEAM-7?')
    expect(jira.confirmLabel).toBe('Delete work item')
    expect(jira.description).toMatch(/subtasks/i)
  })

  it('does nothing when the confirmation dialog is cancelled', async () => {
    mockConfirm.mockResolvedValueOnce(false)
    const store = createRepoStore('/repo/demo', () => DEFAULT_SETTINGS)
    store.getState().openView({ kind: 'issue', number: 7 })
    const onStart = vi.fn()
    const onFinish = vi.fn()
    const changed = vi.fn()
    const stop = onIssuesChanged(changed)
    try {
      const res = await deleteIssueWithConfirm(store, {
        issue: makeIssue(),
        provider: 'github',
        onStart,
        onFinish,
      })
      expect(res).toBeNull()
      expect(mockApi.github.deleteIssue).not.toHaveBeenCalled()
      expect(onStart).not.toHaveBeenCalled()
      expect(onFinish).not.toHaveBeenCalled()
      expect(changed).not.toHaveBeenCalled()
      expect(mockToast).not.toHaveBeenCalled()
      expect(store.getState().view).toEqual({ kind: 'issue', number: 7 })
    } finally {
      stop()
    }
  })

  it('deletes on confirm, toasts, emits issuesChanged, and closes matching IssueView without closing unrelated views', async () => {
    mockConfirm.mockResolvedValue(true)
    mockApi.github.deleteIssue.mockResolvedValueOnce(makeDetails({ number: 7, title: 'Fix crash on startup' }))
    const store = createRepoStore('/repo/demo', () => DEFAULT_SETTINGS)
    store.getState().openView({ kind: 'issue', number: 7 })

    const scopes: string[] = []
    const stop = onIssuesChanged((scope) => scopes.push(scope))
    const onStart = vi.fn()
    const onFinish = vi.fn()

    try {
      const res = await deleteIssueWithConfirm(store, {
        issue: makeIssue({ number: 7 }),
        provider: 'github',
        onStart,
        onFinish,
      })
      expect(res?.number).toBe(7)
      expect(mockApi.github.deleteIssue).toHaveBeenCalledWith('/repo/demo', 7)
      expect(scopes).toEqual([issueScopeKey('/repo/demo')])
      expect(store.getState().view).toBeNull()
      expect(mockToast).toHaveBeenCalledWith('success', 'Issue #7 deleted', 'Fix crash on startup')
      expect(onStart).toHaveBeenCalledTimes(1)
      expect(onFinish).toHaveBeenCalledWith(true)

      // Deleting another issue leaves an open IssueView for #9 intact.
      store.getState().openView({ kind: 'issue', number: 9 })
      mockApi.azure.deleteIssue.mockResolvedValueOnce(makeDetails({ number: 21, title: 'Azure task' }))
      await deleteIssueWithConfirm(store, { issue: makeIssue({ number: 21, title: 'Azure task' }), provider: 'azure' })
      expect(store.getState().view).toEqual({ kind: 'issue', number: 9 })
      expect(mockToast).toHaveBeenLastCalledWith('success', 'Work item #21 deleted', 'Moved to the Azure DevOps recycle bin.')

      // Jira deletion notifies tracker:jira scope and closes matching Jira IssueView.
      store.getState().openView({ kind: 'issue', number: 7, key: 'TEAM-7', tracker: 'jira' })
      mockApi.jira.deleteIssue.mockResolvedValueOnce(makeDetails({ number: 7, key: 'TEAM-7', title: 'Jira item' }))
      await deleteIssueWithConfirm(store, { issue: makeIssue({ number: 7, key: 'TEAM-7', title: 'Jira item' }), provider: 'jira' })
      expect(scopes.at(-1)).toBe(issueScopeKey('', 'jira'))
      expect(store.getState().view).toBeNull()
    } finally {
      stop()
    }
  })

  it('toasts error, leaves IssueView open, and skips issuesChanged when deletion fails', async () => {
    mockConfirm.mockResolvedValueOnce(true)
    mockApi.github.deleteIssue.mockRejectedValueOnce(new Error('GitHub answered: Viewer does not have permission.'))
    const store = createRepoStore('/repo/demo', () => DEFAULT_SETTINGS)
    store.getState().openView({ kind: 'issue', number: 7 })
    const onFinish = vi.fn()
    const changed = vi.fn()
    const stop = onIssuesChanged(changed)
    try {
      const res = await deleteIssueWithConfirm(store, {
        issue: makeIssue(),
        provider: 'github',
        onFinish,
      })
      expect(res).toBeNull()
      expect(store.getState().view).toEqual({ kind: 'issue', number: 7 })
      expect(changed).not.toHaveBeenCalled()
      expect(mockToast).toHaveBeenCalledWith('error', 'Could not delete issue #7', 'GitHub answered: Viewer does not have permission.')
      expect(onFinish).toHaveBeenCalledWith(false)
    } finally {
      stop()
    }
  })
})

describe('Issue context menus and Trello exclusion', () => {
  const mockStore = { getState: () => ({ path: '/repo/demo', view: null }) } as unknown as StoreApi<RepoState>

  function findDeleteItem(items: readonly MenuItem[]) {
    return items.find(
      (item) => item.type !== 'separator' && item.type !== 'label' && typeof item.label === 'string' && /Delete (issue|work item)/.test(item.label),
    )
  }

  it('adds separator + danger Delete entry in IssuesSection for GitHub, GitLab, and Azure (not Bitbucket/null)', () => {
    for (const provider of ['github', 'gitlab', 'azure'] as const) {
      const items = buildIssueContextMenu(mockStore, { issue: makeIssue(), provider, slug: 'octocat/demo' })
      const del = findDeleteItem(items)
      expect(del).toMatchObject({ label: deleteIssueMenuLabel(provider), danger: true })
      const idx = items.indexOf(del!)
      expect(items[idx - 1]).toEqual({ type: 'separator' })
    }
    for (const provider of ['bitbucket', null] as const) {
      const items = buildIssueContextMenu(mockStore, { issue: makeIssue(), provider, slug: 'octocat/demo' })
      expect(findDeleteItem(items)).toBeUndefined()
    }
  })

  it('includes danger Delete work item in TrackerSection for Jira and excludes Trello', () => {
    const jiraItems = buildTrackerContextMenu(mockStore, { issue: makeIssue({ key: 'TEAM-7' }), kind: 'jira' })
    const jiraDel = findDeleteItem(jiraItems)
    expect(jiraDel).toMatchObject({ label: 'Delete work item…', danger: true })
    expect(jiraItems[jiraItems.indexOf(jiraDel!) - 1]).toEqual({ type: 'separator' })

    const trelloItems = buildTrackerContextMenu(mockStore, { issue: makeIssue({ key: 'card1' }), kind: 'trello' })
    expect(findDeleteItem(trelloItems)).toBeUndefined()
    expect(isDeletableIssueProvider('trello')).toBe(false)
  })

  it('builds Launchpad MyIssuesTab delete entries with repoPath fallback, disabled state, and Trello exclusion', () => {
    const recent: RecentRepo[] = [{ path: '/repos/fallback', name: 'fallback', lastOpened: 1 }]
    const local: RecentRepo = { path: '/repos/exact', name: 'exact', lastOpened: 2 }

    // GitHub with localRepo uses localRepo.path.
    const onDelete = vi.fn()
    const ghLocal = buildLaunchpadIssueDeleteMenuItems(makeLaunchpadItem('github', { localRepo: local }), recent, onDelete)
    expect(ghLocal).toHaveLength(2)
    expect(ghLocal[0]).toEqual({ type: 'separator' })
    expect(ghLocal[1]).toMatchObject({ label: 'Delete issue…', danger: true, disabled: false })
    if ('onSelect' in ghLocal[1]!) ghLocal[1].onSelect?.()
    expect(onDelete).toHaveBeenLastCalledWith('github', '/repos/exact')

    // GitHub without localRepo falls back to recentRepos[0].path.
    const ghFallback = buildLaunchpadIssueDeleteMenuItems(makeLaunchpadItem('github', { localRepo: null }), recent, onDelete)
    expect(ghFallback[1]).toMatchObject({ disabled: false })
    if ('onSelect' in ghFallback[1]!) ghFallback[1].onSelect?.()
    expect(onDelete).toHaveBeenLastCalledWith('github', '/repos/fallback')

    // GitHub without localRepo AND without recentRepos is disabled.
    const ghDisabled = buildLaunchpadIssueDeleteMenuItems(makeLaunchpadItem('github', { localRepo: null }), [], onDelete)
    expect(ghDisabled[1]).toMatchObject({ disabled: true })

    // Jira needs no local repo and stays enabled even when recentRepos is empty.
    const jiraItems = buildLaunchpadIssueDeleteMenuItems(makeLaunchpadItem('jira', { localRepo: null }), [], onDelete)
    expect(jiraItems[1]).toMatchObject({ label: 'Delete work item…', danger: true, disabled: false })
    if ('onSelect' in jiraItems[1]!) jiraItems[1].onSelect?.()
    expect(onDelete).toHaveBeenLastCalledWith('jira', undefined)

    // Trello produces no delete menu items.
    expect(buildLaunchpadIssueDeleteMenuItems(makeLaunchpadItem('trello'), recent, onDelete)).toEqual([])
  })
})
