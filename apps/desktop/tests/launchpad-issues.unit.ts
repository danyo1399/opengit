import { describe, expect, it } from 'vitest'
import type { Branch } from '@opengit/core'
import type { Issue } from '../src/shared/types'
import { toGhIssue } from '../src/main/githubClient'
import {
  buildIssueItems,
  dedupeIssues,
  extractIssueRepo,
  filterAndSortIssues,
  issueAge,
  matchIssueBranch,
  matchIssueLocalRepo,
  providerInfoForForge,
  providerInfoForTracker,
  type RepoForgeEntry,
} from '../src/renderer/src/util/launchpadIssues'

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    number: 7,
    title: 'Nothing works',
    state: 'open',
    stateReason: null,
    author: 'linus',
    authorAvatarUrl: '',
    url: 'https://github.com/octocat/demo/issues/7',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    labels: ['bug'],
    assignees: ['ada'],
    ...overrides,
  }
}

function makeBranch(name: string, isCurrent = false, isLocal = true): Branch {
  return {
    name,
    shortName: name,
    sha: 'a'.repeat(40),
    isLocal,
    isRemote: !isLocal,
    isCurrent,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

describe('launchpadIssues helpers', () => {
  it('formats relative age labels and tones across boundaries', () => {
    const now = 1_700_000_000_000
    expect(issueAge(0, now)).toEqual({ label: '--', tone: 'none' })
    expect(issueAge(Number.NaN, now)).toEqual({ label: '--', tone: 'none' })
    expect(issueAge(now - 200, now)).toEqual({ label: 'now', tone: 'fresh' })
    expect(issueAge(now - 25_000, now)).toEqual({ label: '25s', tone: 'fresh' })
    expect(issueAge(now - 12 * 60_000, now)).toEqual({ label: '12m', tone: 'fresh' })
    expect(issueAge(now - 5 * 3_600_000, now)).toEqual({ label: '5h', tone: 'fresh' })
    expect(issueAge(now - 3 * 86_400_000, now)).toEqual({ label: '3d', tone: 'fresh' })
    expect(issueAge(now - 14 * 86_400_000, now)).toEqual({ label: '14d', tone: 'normal' })
    expect(issueAge(now - 90 * 86_400_000, now)).toEqual({ label: '3mo', tone: 'aging' })
    expect(issueAge(now - 200 * 86_400_000, now)).toEqual({ label: '6mo', tone: 'stale' })
    expect(issueAge(now - 400 * 86_400_000, now)).toEqual({ label: '1y', tone: 'stale' })
  })

  it('extracts host, slug, and display label across providers', () => {
    expect(extractIssueRepo(makeIssue(), 'github')).toEqual({
      host: 'github.com',
      slug: 'octocat/demo',
      label: 'octocat/demo',
    })
    expect(
      extractIssueRepo(makeIssue({ url: 'https://ghe.example.com/team/app/issues/12' }), 'github'),
    ).toEqual({
      host: 'ghe.example.com',
      slug: 'ghe.example.com/team/app',
      label: 'team/app',
    })
    expect(
      extractIssueRepo(makeIssue({ url: 'https://gitlab.example.com/org/sub/widget/-/issues/4' }), 'gitlab'),
    ).toEqual({
      host: 'gitlab.example.com',
      slug: 'gitlab.example.com/org/sub/widget',
      label: 'org/sub/widget',
    })
    expect(
      extractIssueRepo(makeIssue({ url: 'https://dev.azure.com/myorg/My%20Project/_workitems/edit/42' }), 'azure'),
    ).toEqual({
      host: 'dev.azure.com',
      slug: 'dev.azure.com/myorg/My Project',
      label: 'My Project',
    })
    expect(
      extractIssueRepo(makeIssue({ url: 'https://myorg.visualstudio.com/WebApp/_workitems/edit/9' }), 'azure'),
    ).toEqual({
      host: 'myorg.visualstudio.com',
      slug: 'myorg.visualstudio.com/WebApp',
      label: 'WebApp',
    })
    expect(extractIssueRepo(makeIssue({ key: 'TEAM-123', url: 'https://acme.atlassian.net/browse/TEAM-123' }), 'jira')).toEqual({
      host: '',
      slug: 'TEAM',
      label: 'TEAM',
    })
    expect(extractIssueRepo(makeIssue({ key: 'abc123', url: 'https://trello.com/c/abc123' }), 'trello')).toEqual({
      host: '',
      slug: '',
      label: 'Trello',
    })
  })

  it('matches issues to local repositories while keeping GHE and github.com separate', () => {
    const entries: RepoForgeEntry[] = [
      {
        repo: { path: '/repos/demo', name: 'demo', lastOpened: 1 },
        kind: 'github',
        slug: 'octocat/demo',
        host: 'github.com',
        login: 'ada',
        branches: [],
      },
      {
        repo: { path: '/repos/ghe-demo', name: 'demo', lastOpened: 2 },
        kind: 'github',
        slug: 'ghe.example.com/octocat/demo',
        host: 'ghe.example.com',
        login: 'ada-at-work',
        branches: [],
      },
      {
        repo: { path: '/repos/azure-app', name: 'app', lastOpened: 3 },
        kind: 'azure',
        slug: 'dev.azure.com/myorg/My%20Project/_git/app',
        host: 'dev.azure.com',
        login: 'ada',
        branches: [],
      },
    ]

    expect(matchIssueLocalRepo(makeIssue(), 'github', entries)?.repo.path).toBe('/repos/demo')
    expect(
      matchIssueLocalRepo(makeIssue({ url: 'https://ghe.example.com/octocat/demo/issues/7' }), 'github', entries)?.repo.path,
    ).toBe('/repos/ghe-demo')
    expect(
      matchIssueLocalRepo(makeIssue({ url: 'https://dev.azure.com/myorg/My%20Project/_workitems/edit/5' }), 'azure', entries)?.repo.path,
    ).toBe('/repos/azure-app')
    expect(matchIssueLocalRepo(makeIssue({ key: 'TEAM-1' }), 'jira', entries)).toBeNull()
    expect(matchIssueLocalRepo(makeIssue({ key: 'card1' }), 'trello', entries)).toBeNull()
  })

  it('matches local branches to issues accurately without false positives', () => {
    const issue = makeIssue({ number: 7, title: 'Nothing works' })
    expect(matchIssueBranch(issue, [makeBranch('7-nothing-works')])?.name).toBe('7-nothing-works')
    expect(matchIssueBranch(issue, [makeBranch('feature/7-fix')])?.name).toBe('feature/7-fix')
    expect(matchIssueBranch(issue, [makeBranch('issue-7')])?.name).toBe('issue-7')
    expect(matchIssueBranch(issue, [makeBranch('fix/issue-7')])?.name).toBe('fix/issue-7')
    expect(matchIssueBranch(issue, [makeBranch('7-old'), makeBranch('feature/7-current', true)])?.name).toBe(
      'feature/7-current',
    )

    expect(matchIssueBranch(issue, [makeBranch('70-other')])).toBeNull()
    expect(matchIssueBranch(issue, [makeBranch('v7.0')])).toBeNull()
    expect(matchIssueBranch(issue, [makeBranch('release-17')])).toBeNull()
    expect(matchIssueBranch(issue, [makeBranch('origin/7-nothing-works', false, false)])).toBeNull()

    const jiraIssue = makeIssue({ number: 123, key: 'TEAM-123', title: 'Fix login' })
    expect(matchIssueBranch(jiraIssue, [makeBranch('feat/TEAM-123-fix')])?.name).toBe('feat/TEAM-123-fix')
  })

  it('describes forge and tracker providers and deduplicates issues', () => {
    expect(providerInfoForForge('github', 'github.com', 'ada', ['/r']).label).toBe('GitHub')
    expect(providerInfoForForge('github', 'ghe.example.com', 'ada', ['/r'])).toMatchObject({
      label: 'GitHub Enterprise (ghe.example.com)',
      actionLabel: 'Open in GitHub Enterprise',
    })
    expect(providerInfoForForge('gitlab', 'gitlab.com', 'ada', ['/r']).label).toBe('GitLab')
    expect(providerInfoForForge('gitlab', 'gitlab.corp', 'ada', ['/r']).label).toBe('GitLab (gitlab.corp)')
    expect(providerInfoForForge('azure', 'dev.azure.com', 'ada', ['/r']).label).toBe('Azure DevOps')
    expect(providerInfoForTracker('jira').actionLabel).toBe('Open in Jira')
    expect(providerInfoForTracker('trello').actionLabel).toBe('Open in Trello')

    const a = makeIssue({ number: 1, url: 'https://github.com/o/r/issues/1' })
    const b = makeIssue({ number: 1, url: 'https://github.com/o/r/issues/1' })
    const c = makeIssue({ number: 2, url: 'https://github.com/o/r/issues/2' })
    expect(dedupeIssues([a, b, c]).map((i) => i.number)).toEqual([1, 2])
  })

  it('filters and sorts enriched issue items', () => {
    const gh = providerInfoForForge('github', 'github.com', 'ada', ['/repos/demo'])
    const jira = providerInfoForTracker('jira')
    const entries: RepoForgeEntry[] = [
      {
        repo: { path: '/repos/demo', name: 'demo', lastOpened: 1 },
        kind: 'github',
        slug: 'octocat/demo',
        host: 'github.com',
        login: 'ada',
        branches: [makeBranch('7-nothing-works')],
      },
    ]

    const ghItems = buildIssueItems(
      [
        makeIssue({ number: 7, title: 'Nothing works', author: 'linus', updatedAt: 200, labels: ['bug'] }),
        makeIssue({ number: 12, title: 'Add dark mode', state: 'closed', author: 'ada', updatedAt: 500, labels: ['ui'], url: 'https://github.com/octocat/alpha/issues/12' }),
      ],
      gh,
      entries,
    )
    const jiraItems = buildIssueItems(
      [makeIssue({ number: 99, key: 'TEAM-99', title: 'Sync billing', author: 'zoe', updatedAt: 300, url: 'https://acme.atlassian.net/browse/TEAM-99' })],
      jira,
      entries,
    )
    const all = [...ghItems, ...jiraItems]

    expect(
      filterAndSortIssues(all, {
        providerId: 'all',
        repoFilter: 'all',
        search: '',
        sortField: 'updatedAt',
        sortDirection: 'desc',
      }).map((i) => i.issue.key ?? i.issue.number),
    ).toEqual([12, 'TEAM-99', 7])

    expect(
      filterAndSortIssues(all, {
        providerId: gh.id,
        repoFilter: 'all',
        search: '',
        sortField: 'title',
        sortDirection: 'asc',
      }).map((i) => i.issue.number),
    ).toEqual([12, 7])

    expect(
      filterAndSortIssues(all, {
        providerId: 'all',
        repoFilter: 'octocat/demo',
        search: '',
        sortField: 'updatedAt',
        sortDirection: 'desc',
      }).map((i) => i.issue.number),
    ).toEqual([7])

    expect(
      filterAndSortIssues(all, {
        providerId: 'all',
        repoFilter: 'all',
        search: '7-nothing-works',
        sortField: 'author',
        sortDirection: 'asc',
      }).map((i) => i.issue.number),
    ).toEqual([7])

    expect(
      filterAndSortIssues(all, {
        providerId: 'all',
        repoFilter: 'all',
        search: 'TEAM-99',
        sortField: 'repo',
        sortDirection: 'asc',
      }).map((i) => i.issue.key),
    ).toEqual(['TEAM-99'])
  })

  it('extracts optional commentCount and reactionCount from GraphQL issue nodes', () => {
    const withCounts = toGhIssue({
      number: 5,
      title: 'Test',
      commentCount: { totalCount: 4 },
      thumbsUp: { totalCount: 9 },
      labels: { nodes: [] },
      assignees: { nodes: [] },
    })
    expect(withCounts.commentCount).toBe(4)
    expect(withCounts.reactionCount).toBe(9)

    const withoutCounts = toGhIssue({
      number: 6,
      title: 'Plain',
      labels: { nodes: [] },
      assignees: { nodes: [] },
    })
    expect('commentCount' in withoutCounts).toBe(false)
    expect('reactionCount' in withoutCounts).toBe(false)
  })
})
