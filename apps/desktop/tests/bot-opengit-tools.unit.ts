import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as core from '@opengit/core/git'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type { Issue, IssueDetails, PullRequestDetails, RecentRepo } from '../src/shared/types'
import { activityLog, clearActivity } from '../src/main/activity'
import {
  OPENGIT_ACTION_TOOL_NAMES,
  OPENGIT_READ_TOOL_NAMES,
  matchRepositoryQuery,
  registerOpenGitBotTools,
  type CreateOpenGitBotToolsOptions,
  type RepositoryListEntry,
} from '../src/main/botOpenGitTools'
import { BotToolRegistry, type BotToolContext } from '../src/main/botToolRegistry'
import { createGitApi } from '../src/main/git'
import { RepoManager } from '../src/main/repos'
import { profileGitconfig } from '../src/main/profileGitconfig'

const tempDirs: string[] = []
let savedGitConfigGlobal: string | undefined
let savedGitConfigNoSystem: string | undefined

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runGit(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...env,
    },
    encoding: 'utf8',
  }).trim()
}

function makeIssue(overrides: Partial<IssueDetails> = {}): IssueDetails {
  const now = Date.now()
  return {
    number: 7,
    title: 'Sample issue',
    state: 'open',
    stateReason: null,
    author: 'alice',
    authorAvatarUrl: '',
    url: 'https://example.test/issues/7',
    createdAt: now - 10_000,
    updatedAt: now - 1_000,
    labels: ['bug'],
    assignees: ['alice'],
    body: 'Issue body text.',
    comments: [{ author: 'bob', createdAt: now - 500, body: 'First comment', url: '' }],
    isAuthor: true,
    isAssignee: false,
    ...overrides,
  }
}

function makePullRequest(overrides: Partial<PullRequestDetails> = {}): PullRequestDetails {
  const now = Date.now()
  return {
    number: 12,
    title: 'Add bot tools',
    body: 'Implements OpenGit tools.',
    state: 'open',
    draft: false,
    author: 'alice',
    authorAvatarUrl: '',
    head: { label: 'feat/tools', ref: 'feat/tools', sha: 'a'.repeat(40), repo: 'demo' },
    base: { label: 'main', ref: 'main', sha: 'b'.repeat(40), repo: 'demo' },
    url: 'https://github.com/octocat/demo/pull/12',
    createdAt: now - 10_000,
    updatedAt: now - 1_000,
    isAuthor: true,
    isReviewer: false,
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    checks: 'SUCCESS',
    additions: 40,
    deletions: 5,
    changedFiles: 2,
    comments: [],
    reviews: [],
    checkRuns: [{ name: 'ci', status: 'success', url: '' }],
    requestedReviewers: [],
    assignees: [],
    labels: ['enhancement'],
    mergeMethods: ['squash', 'merge'],
    ...overrides,
  }
}

async function createTestRepo(profileGitconfigPath?: string): Promise<{ dir: string; secondSha: string }> {
  const dir = await makeTempDir('opengit-bot-tools-repo-')
  const baseEnv: Record<string, string> = {
    GIT_AUTHOR_NAME: 'Seed Author',
    GIT_AUTHOR_EMAIL: 'seed@example.com',
    GIT_COMMITTER_NAME: 'Seed Author',
    GIT_COMMITTER_EMAIL: 'seed@example.com',
    ...(profileGitconfigPath ? { GIT_CONFIG_GLOBAL: profileGitconfigPath } : {}),
  }
  runGit(dir, ['init', '-q', '-b', 'main'], baseEnv)
  runGit(dir, ['config', 'commit.gpgsign', 'false'], baseEnv)
  await fs.writeFile(path.join(dir, 'README.md'), '# hello\n', 'utf8')
  await fs.writeFile(path.join(dir, 'notes.txt'), 'line one\n', 'utf8')
  runGit(dir, ['add', '-A'], baseEnv)
  runGit(dir, ['commit', '-q', '-m', 'Initial commit'], baseEnv)

  runGit(dir, ['checkout', '-q', '-b', 'feature/demo'], baseEnv)
  await fs.writeFile(path.join(dir, 'notes.txt'), 'line one\nline two\n', 'utf8')
  runGit(dir, ['add', 'notes.txt'], baseEnv)
  runGit(dir, ['commit', '-q', '-m', 'Add second line to notes'], baseEnv)
  const secondSha = runGit(dir, ['rev-parse', 'HEAD'], baseEnv)
  runGit(dir, ['tag', '-a', 'v1.0.0', '-m', 'First release'], baseEnv)
  runGit(dir, ['checkout', '-q', 'main'], baseEnv)
  await fs.writeFile(path.join(dir, 'dirty.txt'), 'untracked work\n', 'utf8')

  return { dir, secondSha }
}

function makeCtx(overrides: Partial<BotToolContext> = {}): BotToolContext {
  return {
    botId: 'helper-bot',
    botName: 'Helper Bot',
    homeDir: '/tmp/bot-home',
    profileIdentity: {
      profileId: 'work',
      profileName: 'Work',
      authorName: 'Profile User',
      email: 'profile-user@example.com',
    },
    emit: () => undefined,
    ...overrides,
  }
}

function makeStubApp(overrides: Partial<CreateOpenGitBotToolsOptions['app']> = {}): CreateOpenGitBotToolsOptions['app'] {
  return {
    getOpenTabs: vi.fn(async () => null),
    getRecentRepos: vi.fn(async () => [] as RecentRepo[]),
    getFavorites: vi.fn(async () => [] as RecentRepo[]),
    getWorkspaces: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS })),
    getRepoPins: vi.fn(async () => ({ refs: {}, worktrees: {} })),
    openInEditor: vi.fn(async () => undefined),
    ...overrides,
  }
}

function makeGitHubStub(connected = true): NonNullable<CreateOpenGitBotToolsOptions['github']> & { state: { issue: IssueDetails; pr: PullRequestDetails } } {
  const state = { issue: makeIssue({ number: 7, labels: ['bug'] }), pr: makePullRequest({ number: 12 }) }
  return {
    state,
    connection: vi.fn(async () => ({ ready: connected, reason: connected ? '' : 'Not signed in to GitHub.', slug: 'octocat/demo', login: connected ? 'ada' : '' })),
    listIssues: vi.fn(async () => [state.issue] as Issue[]),
    viewIssue: vi.fn(async (_repo, number) => ({ ...state.issue, number })),
    createIssue: vi.fn(async (_repo, input) => {
      state.issue = makeIssue({ number: 99, title: input.title, body: input.body, labels: input.labels ?? [], assignees: input.assignees ?? [] })
      return state.issue
    }),
    commentOnIssue: vi.fn(async (_repo, _number, body) => {
      state.issue = { ...state.issue, comments: [...state.issue.comments, { author: 'ada', createdAt: Date.now(), body, url: '' }] }
      return state.issue
    }),
    setIssueState: vi.fn(async (_repo, number, nextState) => {
      state.issue = { ...state.issue, number, state: nextState }
      return state.issue
    }),
    updateIssue: vi.fn(async (_repo, number, input) => {
      state.issue = {
        ...state.issue,
        number,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
      }
      return state.issue
    }),
    deleteIssue: vi.fn(async (_repo, number) => ({ ...state.issue, number })),
    viewPullRequest: vi.fn(async () => state.pr),
    mergePullRequest: vi.fn(async (_repo, _number, _input) => {
      state.pr = { ...state.pr, state: 'merged' }
      return state.pr
    }),
  }
}

function makeGitLabStub(slug: string | null = 'https://gitlab.com/acme/demo', ready = true): NonNullable<CreateOpenGitBotToolsOptions['gitlab']> {
  let issue = makeIssue({ number: 4, title: 'GitLab issue', labels: ['backend'], assignees: ['grace'] })
  return {
    connection: vi.fn(async () => ({ ready: Boolean(slug && ready), reason: slug ? 'Sign in to GitLab.' : 'Not GitLab.', slug, login: ready ? 'ada' : '' })),
    listIssues: vi.fn(async () => [issue]),
    viewIssue: vi.fn(async (_repo, number) => ({ ...issue, number })),
    createIssue: vi.fn(async (_repo, input) => makeIssue({ number: 5, title: input.title, body: input.body, labels: input.labels ?? [] })),
    commentOnIssue: vi.fn(async (_repo, number, body) => makeIssue({ number, comments: [{ author: 'ada', createdAt: Date.now(), body, url: '' }] })),
    setIssueState: vi.fn(async (_repo, number, nextState) => {
      issue = { ...issue, number, state: nextState === 'opened' ? 'open' : 'closed' }
      return issue
    }),
    updateIssue: vi.fn(async (_repo, number, input) => {
      issue = {
        ...issue,
        number,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
      }
      return issue
    }),
    deleteIssue: vi.fn(async (_repo, number) => ({ ...issue, number })),
  }
}

function makeAzureStub(slug: string | null = 'dev.azure.com/acme/Proj/_git/demo', ready = true): NonNullable<CreateOpenGitBotToolsOptions['azure']> {
  let issue = makeIssue({ number: 21, title: 'Azure work item', statusName: 'Active', labels: ['ops'], assignees: ['alex'] })
  return {
    connection: vi.fn(async () => ({ ready: Boolean(slug && ready), reason: slug ? 'Sign in to Azure.' : 'Not Azure.', slug, login: ready ? 'ada' : '' })),
    listIssues: vi.fn(async () => [issue]),
    viewIssue: vi.fn(async (_repo, number) => ({ ...issue, number })),
    createIssue: vi.fn(async (_repo, input) => makeIssue({ number: 22, title: input.title, body: input.body })),
    commentOnIssue: vi.fn(async (_repo, number, body) => makeIssue({ number, comments: [{ author: 'ada', createdAt: Date.now(), body, url: '' }] })),
    updateIssue: vi.fn(async (_repo, number, input) => {
      issue = {
        ...issue,
        number,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.assignees !== undefined ? { assignees: input.assignees.slice(0, 1) } : {}),
      }
      return issue
    }),
    deleteIssue: vi.fn(async (_repo, number) => ({ ...issue, number })),
  }
}

function makeJiraStub(ready = true): NonNullable<CreateOpenGitBotToolsOptions['jira']> {
  const issue = makeIssue({ number: 42, key: 'TEAM-42', title: 'Jira ticket', labels: ['triage'] })
  return {
    connection: vi.fn(async () => ({ ready, reason: ready ? '' : 'Jira not configured.' })),
    listWorkItems: vi.fn(async () => [issue]),
    viewWorkItem: vi.fn(async (key) => ({ ...issue, key })),
    createWorkItem: vi.fn(async (input) => makeIssue({ number: 43, key: `${input.project}-43`, title: input.title, body: input.body })),
    commentOnWorkItem: vi.fn(async (key, body) => ({ ...issue, key, comments: [{ author: 'ada', createdAt: Date.now(), body, url: '' }] })),
    updateWorkItem: vi.fn(async (key, input) => ({ ...issue, key, labels: input.labels ?? [] })),
    deleteIssue: vi.fn(async (key) => ({ ...issue, key })),
  }
}

beforeEach(() => {
  savedGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL
  savedGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  clearActivity('bot')
  clearActivity('application')
})

afterEach(async () => {
  if (savedGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
  else process.env.GIT_CONFIG_GLOBAL = savedGitConfigGlobal
  if (savedGitConfigNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
  else process.env.GIT_CONFIG_NOSYSTEM = savedGitConfigNoSystem
  core.setGitEnv({ GIT_CONFIG_GLOBAL: savedGitConfigGlobal, GIT_CONFIG_NOSYSTEM: savedGitConfigNoSystem })
  clearActivity('bot')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('OpenGit bot tool policy and registration', () => {
  it('registers all opengit-read and opengit-action tools with unprompted full-access defaults', () => {
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp() })

    expect(registry.get('search_repositories')).toBeUndefined()
    expect(OPENGIT_READ_TOOL_NAMES).not.toContain('search_repositories')
    expect(OPENGIT_READ_TOOL_NAMES).toContain('get_repository_info')

    for (const name of OPENGIT_READ_TOOL_NAMES) {
      const entry = registry.get(name)
      expect(entry?.category).toBe('opengit-read')
      expect(entry?.approval).toBe('none')
      expect(entry?.mutating).toBe(false)
      expect(entry?.readOnlySafe).toBe(true)
      const policy = registry.evaluatePolicy(name, {}, { botId: 'b1' })
      expect(policy).toMatchObject({
        decision: 'allow',
        category: 'opengit-read',
        effectiveApproval: 'none',
        mutating: false,
      })
    }

    for (const name of OPENGIT_ACTION_TOOL_NAMES) {
      const entry = registry.get(name)
      expect(entry?.category).toBe('opengit-action')
      expect(entry?.approval).toBe('none')
      expect(entry?.mutating).toBe(true)
      expect(entry?.readOnlySafe).toBe(false)

      if (entry?.kind === 'custom') {
        expect(entry.tool.description).not.toMatch(/requires.*approval|approval required/i)
        expect(entry.tool.promptSnippet ?? '').not.toMatch(/requires.*approval|approval required/i)
      }

      // Allowed without prompting under always-on full access mode.
      const policy = registry.evaluatePolicy(name, {}, { botId: 'b1' })
      expect(policy).toMatchObject({
        decision: 'allow',
        category: 'opengit-action',
        effectiveApproval: 'none',
        mutating: true,
      })
    }
  })
})

describe('opengit-read tools', () => {
  it('lists and deduplicates watched, open, recent, favorite, and workspace repos with aliases', async () => {
    const { dir: repoA } = await createTestRepo()
    const { dir: repoB } = await createTestRepo()
    const missingRepo = path.join(await makeTempDir('opengit-missing-'), 'gone')
    const repos = new RepoManager(() => undefined)
    const infoA = (await repos.inspect(repoA))!
    const git = createGitApi({ repos, onProgress: () => undefined })

    const app = makeStubApp({
      getOpenTabs: vi.fn(async () => ({ repoPaths: [repoA], activeTab: { kind: 'repo' as const, repoPath: repoA } })),
      getRecentRepos: vi.fn(async () => [
        { path: repoA, name: 'repo-a', lastOpened: 200 },
        { path: repoB, name: 'repo-b', lastOpened: 100 },
        { path: missingRepo, name: 'gone', lastOpened: 300 },
      ]),
      getFavorites: vi.fn(async () => [{ path: repoB, name: 'repo-b', lastOpened: 100 }]),
      getWorkspaces: vi.fn(async () => [{ id: 'w1', name: 'Platform', repoPaths: [repoB] }]),
      getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, repoAliases: { [infoA.commonDir]: 'Core Repo' } })),
    })

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app })
    const res = await registry.executeTool('list_repositories', {}, makeCtx())
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Core Repo')
    expect(res.text).toContain('[active]')
    expect(res.text).toContain('favorite')
    expect(res.text).toContain('Platform')
    expect(res.text).not.toContain(missingRepo)
    expect((res.details as { count: number }).count).toBe(2)

    const withMissing = await registry.executeTool('list_repositories', { includeMissing: true }, makeCtx())
    expect(withMissing.text).toContain(missingRepo)
    expect(withMissing.text).toContain('missing')

    // Read tools do not write scope:'bot' activity log entries.
    expect(activityLog('bot')).toHaveLength(0)
  })

  it('supports substring, fuzzy, multi-word, and ranked query matching on name, alias, and path', async () => {
    const root = await makeTempDir('opengit-search-repos-')
    const makeNamedRepo = async (rel: string): Promise<string> => {
      const dir = path.join(root, rel)
      await fs.mkdir(dir, { recursive: true })
      const baseEnv: Record<string, string> = {
        GIT_AUTHOR_NAME: 'Seed Author',
        GIT_AUTHOR_EMAIL: 'seed@example.com',
        GIT_COMMITTER_NAME: 'Seed Author',
        GIT_COMMITTER_EMAIL: 'seed@example.com',
      }
      runGit(dir, ['init', '-q', '-b', 'main'], baseEnv)
      runGit(dir, ['config', 'commit.gpgsign', 'false'], baseEnv)
      await fs.writeFile(path.join(dir, 'README.md'), `# ${rel}\n`, 'utf8')
      runGit(dir, ['add', '-A'], baseEnv)
      runGit(dir, ['commit', '-q', '-m', 'Initial'], baseEnv)
      return dir
    }

    const billing = await makeNamedRepo('acme/billing-service')
    const coreAlias = await makeNamedRepo('internal/service-x')
    const exactApi = await makeNamedRepo('work/api')
    const prefixApi = await makeNamedRepo('work/api-gateway')
    const pathApi = await makeNamedRepo('api/worker')

    const repos = new RepoManager(() => undefined)
    const infoCore = (await repos.inspect(coreAlias))!
    const git = createGitApi({ repos, onProgress: () => undefined })

    const app = makeStubApp({
      getOpenTabs: vi.fn(async () => ({ repoPaths: [pathApi], activeTab: { kind: 'repo' as const, repoPath: pathApi } })),
      getRecentRepos: vi.fn(async () => [
        { path: billing, name: 'billing-service', lastOpened: 500 },
        { path: coreAlias, name: 'service-x', lastOpened: 400 },
        { path: exactApi, name: 'api', lastOpened: 300 },
        { path: prefixApi, name: 'api-gateway', lastOpened: 200 },
        { path: pathApi, name: 'worker', lastOpened: 100 },
      ]),
      getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, repoAliases: { [infoCore.commonDir]: 'Core Platform' } })),
    })

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app })
    const pathsOf = (res: Awaited<ReturnType<typeof registry.executeTool>>) =>
      (res.details as { repositories: RepositoryListEntry[] }).repositories.map((r) => r.path)

    // Case-insensitive substring on name.
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'BILLING' }, makeCtx()))).toEqual([billing])

    // Case-insensitive substring on alias.
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'core plat' }, makeCtx()))).toEqual([coreAlias])

    // Case-insensitive substring on path segment.
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'acme/bill' }, makeCtx()))).toEqual([billing])

    // Multi-word matching across path and name/alias; rejects partial matches.
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'acme service' }, makeCtx()))).toEqual([billing])
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'internal platform' }, makeCtx()))).toEqual([coreAlias])
    expect((await registry.executeTool('list_repositories', { query: 'acme nonexistent' }, makeCtx())).details).toMatchObject({ count: 0 })

    // Fuzzy subsequence matching on name, alias, and path.
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'bsvc' }, makeCtx()))).toContain(billing)
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'cplat' }, makeCtx()))).toContain(coreAlias)
    expect(pathsOf(await registry.executeTool('list_repositories', { query: 'apwkr' }, makeCtx()))).toContain(pathApi)

    // Ranking: exact name > prefix name > substring on path (even though pathApi is active) > fuzzy path matches.
    const apiRanked = pathsOf(await registry.executeTool('list_repositories', { query: 'api' }, makeCtx()))
    expect(apiRanked.slice(0, 3)).toEqual([exactApi, prefixApi, pathApi])
    // Verify alias beats path in same tier and exact > prefix > substring > fuzzy.
    expect(matchRepositoryQuery({ name: 'api', path: '/x/api' }, 'api')?.kind).toBe('exact')
    expect(matchRepositoryQuery({ name: 'api-gateway', path: '/x/api-gateway' }, 'api')?.kind).toBe('prefix')
    expect(matchRepositoryQuery({ name: 'worker', alias: 'api-tools', path: '/x/worker' }, 'api')).toMatchObject({
      field: 'alias',
      kind: 'prefix',
    })
    expect(matchRepositoryQuery({ name: 'worker', path: '/api/worker' }, 'api')).toMatchObject({
      field: 'path',
      kind: 'substring',
    })
    expect(matchRepositoryQuery({ name: 'billing-service', path: '/x/billing-service' }, 'bsvc')).toMatchObject({
      field: 'name',
      kind: 'fuzzy',
    })

    // Whitespace-only query behaves identically to no query.
    const defaultRes = await registry.executeTool('list_repositories', {}, makeCtx())
    const blankQueryRes = await registry.executeTool('list_repositories', { query: '   ' }, makeCtx())
    expect(pathsOf(blankQueryRes)).toEqual(pathsOf(defaultRes))
    expect(blankQueryRes.text).toBe(defaultRes.text)

    // Non-matching query returns non-error empty result with clear message.
    const noMatch = await registry.executeTool('list_repositories', { query: 'zzzz-no-such-repo' }, makeCtx())
    expect(noMatch.isError).toBeFalsy()
    expect(noMatch.details).toEqual({ count: 0, repositories: [] })
    expect(noMatch.text).toContain('No repositories matched the specified search or filter criteria.')
  }, 15_000)

  it('supports individual and combined filter flags including workspace, recent, and missing overrides', async () => {
    const root = await makeTempDir('opengit-filter-repos-')
    const makeNamedRepo = async (name: string): Promise<string> => {
      const dir = path.join(root, name)
      await fs.mkdir(dir, { recursive: true })
      const baseEnv: Record<string, string> = {
        GIT_AUTHOR_NAME: 'Seed Author',
        GIT_AUTHOR_EMAIL: 'seed@example.com',
        GIT_COMMITTER_NAME: 'Seed Author',
        GIT_COMMITTER_EMAIL: 'seed@example.com',
      }
      runGit(dir, ['init', '-q', '-b', 'main'], baseEnv)
      runGit(dir, ['config', 'commit.gpgsign', 'false'], baseEnv)
      await fs.writeFile(path.join(dir, 'README.md'), `# ${name}\n`, 'utf8')
      runGit(dir, ['add', '-A'], baseEnv)
      runGit(dir, ['commit', '-q', '-m', 'Initial'], baseEnv)
      return dir
    }

    const openFav = await makeNamedRepo('open-fav')
    const watchedOnly = await makeNamedRepo('watched-only')
    const closedRecent = await makeNamedRepo('billing-closed-recent')
    const favWsOnly = await makeNamedRepo('fav-workspace-only')
    const missingRecent = path.join(root, 'missing-recent')
    const missingWs = path.join(root, 'missing-workspace')

    const repos = new RepoManager(() => undefined)
    vi.spyOn(repos, 'watchedPaths').mockReturnValue([watchedOnly])
    const inspectSpy = vi.spyOn(repos, 'inspect')
    const git = createGitApi({ repos, onProgress: () => undefined })

    const app = makeStubApp({
      getOpenTabs: vi.fn(async () => ({ repoPaths: [openFav], activeTab: { kind: 'repo' as const, repoPath: openFav } })),
      getRecentRepos: vi.fn(async () => [
        { path: closedRecent, name: 'billing-closed-recent', lastOpened: 0 },
        { path: missingRecent, name: 'missing-recent', lastOpened: 300 },
      ]),
      getFavorites: vi.fn(async () => [
        { path: openFav, name: 'open-fav', lastOpened: 100 },
        { path: favWsOnly, name: 'fav-workspace-only', lastOpened: 50 },
      ]),
      getWorkspaces: vi.fn(async () => [
        { id: 'ws-plat', name: 'Platform Core', repoPaths: [favWsOnly, closedRecent, missingWs] },
      ]),
    })

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app })
    const pathsOf = (res: Awaited<ReturnType<typeof registry.executeTool>>) =>
      (res.details as { repositories: RepositoryListEntry[] }).repositories.map((r) => r.path)

    // open: true includes watched repos; open: false excludes them.
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { open: true }, makeCtx())))).toEqual(
      new Set([openFav, watchedOnly]),
    )
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { open: false }, makeCtx())))).toEqual(
      new Set([closedRecent, favWsOnly]),
    )

    // favorite: true / false.
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { favorite: true }, makeCtx())))).toEqual(
      new Set([openFav, favWsOnly]),
    )
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { favorite: false }, makeCtx())))).toEqual(
      new Set([watchedOnly, closedRecent]),
    )

    // recent: true / false (even when lastOpened is 0).
    expect(pathsOf(await registry.executeTool('list_repositories', { recent: true }, makeCtx()))).toEqual([closedRecent])
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { recent: false }, makeCtx())))).toEqual(
      new Set([openFav, watchedOnly, favWsOnly]),
    )

    // workspace: boolean, case-insensitive name substring, workspace ID, and blank string treated as omitted.
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { workspace: true }, makeCtx())))).toEqual(
      new Set([favWsOnly, closedRecent]),
    )
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { workspace: false }, makeCtx())))).toEqual(
      new Set([openFav, watchedOnly]),
    )
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { workspace: 'platform' }, makeCtx())))).toEqual(
      new Set([favWsOnly, closedRecent]),
    )
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { workspace: 'WS-PLAT' }, makeCtx())))).toEqual(
      new Set([favWsOnly, closedRecent]),
    )
    expect(pathsOf(await registry.executeTool('list_repositories', { workspace: '   ' }, makeCtx()))).toHaveLength(4)

    // missing: true overrides default exclusion without includeMissing; missing: false overrides includeMissing: true.
    expect(new Set(pathsOf(await registry.executeTool('list_repositories', { missing: true }, makeCtx())))).toEqual(
      new Set([missingRecent, missingWs]),
    )
    expect(pathsOf(await registry.executeTool('list_repositories', { missing: false, includeMissing: true }, makeCtx()))).toHaveLength(4)

    // Structural filters run before repos.inspect.
    inspectSpy.mockClear()
    const combinedRecentClosed = await registry.executeTool('list_repositories', { recent: true, open: false }, makeCtx())
    expect(pathsOf(combinedRecentClosed)).toEqual([closedRecent])
    expect(inspectSpy).toHaveBeenCalledTimes(1)
    expect(inspectSpy).toHaveBeenCalledWith(closedRecent)

    // Combined filter sets and query + filter combinations.
    expect(pathsOf(await registry.executeTool('list_repositories', { open: true, favorite: true }, makeCtx()))).toEqual([openFav])
    expect(pathsOf(await registry.executeTool('list_repositories', { favorite: true, workspace: 'Platform' }, makeCtx()))).toEqual([favWsOnly])
    expect(pathsOf(await registry.executeTool('list_repositories', { missing: true, recent: true }, makeCtx()))).toEqual([missingRecent])
    expect(
      pathsOf(await registry.executeTool('list_repositories', { query: 'billing', workspace: 'Platform', open: false }, makeCtx())),
    ).toEqual([closedRecent])

    // Tool summary formatting.
    const tool = registry.get('list_repositories')!
    expect(tool.summarize?.({})).toBe('')
    expect(
      tool.summarize?.({ query: 'billing', open: true, favorite: false, recent: true, workspace: 'Platform', missing: true }),
    ).toBe('"billing", open, !favorite, recent, workspace:Platform, missing')
    expect(tool.summarize?.({ includeMissing: true })).toBe('including missing')
  }, 15_000)

  it('normalizes Windows backslash separators when matching repository paths', () => {
    const match = matchRepositoryQuery(
      { name: 'billing', path: 'C:\\work\\acme\\billing' },
      'acme/bill',
    )
    expect(match).not.toBeNull()
    expect(match?.field).toBe('path')
    expect(match?.kind).toBe('substring')
  })

  it('inspects status, commits, branches, tags, and commit history on a real git repository', async () => {
    const { dir, secondSha } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp() })
    const ctx = makeCtx()

    const status = await registry.executeTool('git_status', { repoPath: dir }, ctx)
    expect(status.isError).toBeFalsy()
    expect(status.text).toContain('branch main')
    expect(status.text).toContain('dirty.txt')

    const commit = await registry.executeTool('git_show_commit', { repoPath: dir, rev: secondSha }, ctx)
    expect(commit.isError).toBeFalsy()
    expect(commit.text).toContain('Add second line to notes')
    expect(commit.text).toContain('+line two')

    const missingCommit = await registry.executeTool('git_show_commit', { repoPath: dir, rev: 'deadbeefdeadbeef' }, ctx)
    expect(missingCommit.isError).toBe(true)

    const branches = await registry.executeTool('git_list_branches', { repoPath: dir }, ctx)
    expect(branches.text).toContain('* main')
    expect(branches.text).toContain('feature/demo')

    const tags = await registry.executeTool('git_list_tags', { repoPath: dir }, ctx)
    expect(tags.text).toContain('v1.0.0')
    expect(tags.text).toContain('First release')

    const history = await registry.executeTool('git_search_history', { repoPath: dir, rev: 'feature/demo', query: 'second line' }, ctx)
    expect(history.text).toContain('Add second line to notes')

    const fileHist = await registry.executeTool('git_search_history', { repoPath: dir, rev: 'feature/demo', path: 'notes.txt' }, ctx)
    expect(fileHist.text).toContain('Initial commit')
    expect(fileHist.text).toContain('Add second line to notes')

    expect(activityLog('bot')).toHaveLength(0)
  })

  it('enriches list_repositories with effective default branch, bounded pinned refs, and full details only for returned repos', async () => {
    const { dir: repoA } = await createTestRepo()
    const { dir: repoB } = await createTestRepo()
    const unborn = await makeTempDir('opengit-bot-tools-unborn-')
    runGit(unborn, ['init', '-q', '-b', 'main'])

    runGit(repoA, ['config', '--local', 'opengit.defaultBranch', 'feature/demo'])
    runGit(repoA, ['remote', 'add', 'origin', 'https://alice:topsecret@github.com/octocat/repo-a.git'])
    runGit(repoA, ['remote', 'set-url', '--push', 'origin', 'https://ghp_pushsecret123456789012345@github.com/octocat/repo-a-push.git'])

    const repos = new RepoManager(() => undefined)
    const infoA = (await repos.inspect(repoA))!
    const git = createGitApi({ repos, onProgress: () => undefined })
    const branchesSpy = vi.spyOn(git, 'branches')

    const app = makeStubApp({
      getOpenTabs: vi.fn(async () => ({ repoPaths: [repoA], activeTab: { kind: 'repo' as const, repoPath: repoA } })),
      getRecentRepos: vi.fn(async () => [
        { path: repoA, name: 'repo-a', lastOpened: 300 },
        { path: repoB, name: 'repo-b', lastOpened: 200 },
        { path: unborn, name: 'unborn-repo', lastOpened: 100 },
      ]),
      getSettings: vi.fn(async () => ({
        ...DEFAULT_SETTINGS,
        repoAliases: { [infoA.commonDir]: 'Zebra Quantum' },
        conflictPrevention: { [infoA.commonDir]: { enabled: true, baseBranches: ['feature/*'] } },
        liveServerRoots: { [infoA.commonDir]: ['', 'docs'] },
      })),
      getRepoPins: vi.fn(async () => ({
        refs: {
          [infoA.commonDir]: [
            'refs/heads/feature/demo',
            'refs/heads/main',
            'refs/remotes/origin/a',
            'refs/remotes/origin/b',
            'refs/remotes/origin/c',
            'refs/remotes/origin/d',
          ],
        },
        worktrees: {
          [infoA.commonDir]: ['/wt/one', '/wt/two'],
        },
      })),
    })

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app })

    // Query filters down to repoA; git.branches is NOT called for filtered-out repos.
    branchesSpy.mockClear()
    const filtered = await registry.executeTool('list_repositories', { query: 'Zebra Quantum' }, makeCtx())
    expect(filtered.isError).toBeFalsy()
    expect(filtered.text).toContain('Zebra Quantum')
    expect(filtered.text).toContain('default: feature/demo')
    expect(filtered.text).toContain('pinned: feature/demo, main, origin/a, origin/b, origin/c (+1 more)')
    expect(filtered.text).not.toContain('topsecret')
    expect(filtered.text).not.toContain('ghp_pushsecret')
    expect(branchesSpy).toHaveBeenCalledTimes(1)
    expect(branchesSpy).toHaveBeenCalledWith(infoA.path)

    const details = filtered.details as { count: number; repositories: RepositoryListEntry[] }
    expect(details.count).toBe(1)
    expect(details.repositories[0]).toMatchObject({
      alias: 'Zebra Quantum',
      defaultBranch: 'feature/demo',
      defaultBranchSource: 'override',
      defaultBranchOverride: 'feature/demo',
      defaultBranchOverrideStale: false,
      pinnedBranches: ['feature/demo', 'main', 'origin/a', 'origin/b', 'origin/c', 'origin/d'],
      pinnedWorktrees: ['/wt/one', '/wt/two'],
      settings: {
        conflictPrevention: { enabled: true, baseBranches: ['feature/*'] },
        liveServerRoots: ['', 'docs'],
      },
      remotes: [
        {
          name: 'origin',
          fetchUrl: 'https://github.com/octocat/repo-a.git',
          pushUrl: 'https://github.com/octocat/repo-a-push.git',
          isDefault: true,
        },
      ],
    })

    // Unborn repo is listed gracefully with null defaultBranch and no error.
    const allRes = await registry.executeTool('list_repositories', {}, makeCtx())
    expect(allRes.isError).toBeFalsy()
    const allRepos = (allRes.details as { repositories: RepositoryListEntry[] }).repositories
    const unbornEntry = allRepos.find((item) => item.path === unborn)
    expect(unbornEntry?.defaultBranch).toBeNull()
    expect(unbornEntry?.defaultBranchSource).toBe('none')
    expect(activityLog('bot')).toHaveLength(0)
  })

  it('returns complete sanitized metadata in get_repository_info, handles linked worktrees, missing known repos, and unknown paths', async () => {
    const { dir: repo } = await createTestRepo()
    const wtRoot = await makeTempDir('opengit-bot-tools-wt-')
    const wtPath = path.join(wtRoot, 'wt-feature')
    runGit(repo, ['worktree', 'add', '-q', wtPath, 'feature/demo'])
    runGit(repo, ['remote', 'add', 'origin', 'https://oauth2:ghp_1234567890abcdefghijklmnop@github.com/octocat/demo.git'])
    runGit(repo, ['config', 'gitflow.branch.master', 'main'])
    runGit(repo, ['config', 'gitflow.branch.develop', 'feature/demo'])
    runGit(repo, ['config', '--local', 'opengit.defaultBranch', 'missing-override'])

    const missingKnown = path.join(await makeTempDir('opengit-known-missing-'), 'deleted-repo')
    const unknownPath = path.join(await makeTempDir('opengit-unknown-'), 'nope')

    const repos = new RepoManager(() => undefined)
    const info = (await repos.inspect(repo))!
    const git = createGitApi({ repos, onProgress: () => undefined })

    const app = makeStubApp({
      getOpenTabs: vi.fn(async () => ({ repoPaths: [repo], activeTab: { kind: 'repo' as const, repoPath: repo } })),
      getRecentRepos: vi.fn(async () => [
        { path: repo, name: 'demo', lastOpened: 1_700_000_000_000 },
        { path: missingKnown, name: 'deleted-repo', lastOpened: 1_699_000_000_000 },
      ]),
      getFavorites: vi.fn(async () => [{ path: repo, name: 'demo', lastOpened: 1_700_000_000_000 }]),
      getWorkspaces: vi.fn(async () => [{ id: 'w1', name: 'Platform', repoPaths: [repo, missingKnown] }]),
      getSettings: vi.fn(async () => ({
        ...DEFAULT_SETTINGS,
        repoAliases: {
          [info.commonDir]: 'Demo Alias',
          [`${missingKnown.replace(/\\/g, '/')}/.git`]: 'Old Alias',
        },
        conflictPrevention: {
          [info.commonDir]: { enabled: false, baseBranches: ['main', '!wip/*'] },
        },
        liveServerRoots: {
          [info.commonDir]: ['public'],
        },
      })),
      getRepoPins: vi.fn(async () => ({
        refs: {
          [info.commonDir]: ['refs/heads/feature/demo', 'refs/heads/main'],
        },
        worktrees: {
          [info.commonDir]: [wtPath],
        },
      })),
    })

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app })
    const ctx = makeCtx()

    // Full metadata for existing repository (including stale override fallback to gitflow develop and redacted remote).
    const res = await registry.executeTool('get_repository_info', { repoPath: repo }, ctx)
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Demo Alias')
    expect(res.text).toContain('Default branch: feature/demo (source: gitflow; stale override: missing-override)')
    expect(res.text).toContain('Pinned refs: feature/demo (refs/heads/feature/demo), main (refs/heads/main)')
    expect(res.text).toContain(`Pinned worktrees: ${wtPath.replace(/\\/g, '/')}`)
    expect(res.text).toContain('Platform')
    expect(res.text).toContain('Conflict prevention: disabled (baseBranches: main, !wip/*)')
    expect(res.text).toContain('Live server roots: public')
    expect(res.text).toContain('Gitflow: main=main, develop=feature/demo')
    expect(res.text).toContain('https://github.com/octocat/demo.git')
    expect(res.text).not.toContain('ghp_')
    expect(res.text).not.toContain('oauth2')
    expect(JSON.stringify(res.details)).not.toContain('ghp_')

    expect(res.details).toMatchObject({
      exists: true,
      alias: 'Demo Alias',
      defaultBranch: 'feature/demo',
      defaultBranchSource: 'gitflow',
      defaultBranchOverride: 'missing-override',
      defaultBranchOverrideStale: true,
      pinnedRefs: ['refs/heads/feature/demo', 'refs/heads/main'],
      pinnedBranches: ['feature/demo', 'main'],
      pinnedWorktrees: [wtPath.replace(/\\/g, '/')],
      active: true,
      open: true,
      favorite: true,
      recent: true,
      lastOpened: 1_700_000_000_000,
      workspaces: ['Platform'],
      settings: {
        conflictPrevention: { enabled: false, baseBranches: ['main', '!wip/*'] },
        liveServerRoots: ['public'],
      },
      gitflow: { main: 'main', develop: 'feature/demo' },
    })

    // Linked worktree resolves shared commonDir metadata (alias, pins, settings, favorites/workspaces).
    const wtRes = await registry.executeTool('get_repository_info', { repoPath: wtPath }, ctx)
    expect(wtRes.isError).toBeFalsy()
    expect(wtRes.details).toMatchObject({
      exists: true,
      isLinkedWorktree: true,
      alias: 'Demo Alias',
      favorite: true,
      workspaces: ['Platform'],
      pinnedRefs: ['refs/heads/feature/demo', 'refs/heads/main'],
    })

    // Known missing repository returns non-error with exists: false and stored metadata.
    const missingRes = await registry.executeTool('get_repository_info', { repoPath: missingKnown }, ctx)
    expect(missingRes.isError).toBeFalsy()
    expect(missingRes.text).toContain('missing on disk')
    expect(missingRes.text).toContain('Old Alias')
    expect(missingRes.details).toMatchObject({
      exists: false,
      alias: 'Old Alias',
      recent: true,
      workspaces: ['Platform'],
      defaultBranch: null,
      defaultBranchSource: 'none',
    })

    // Unknown path returns readable error.
    const unknownRes = await registry.executeTool('get_repository_info', { repoPath: unknownPath }, ctx)
    expect(unknownRes.isError).toBe(true)
    expect(unknownRes.text).toMatch(/not found|not a git repository/i)

    expect(activityLog('bot')).toHaveLength(0)
  })

  it('surfaces effective default branch in git_status and default/pinned markers in git_list_branches including remote-only refs', async () => {
    const bare = await makeTempDir('opengit-bot-remote-bare-')
    const { dir: repo } = await createTestRepo()
    runGit(bare, ['init', '-q', '--bare', '-b', 'main'])
    runGit(repo, ['remote', 'add', 'origin', bare])
    runGit(repo, ['push', '-q', '-u', 'origin', 'main'])
    runGit(repo, ['push', '-q', 'origin', 'feature/demo:refs/heads/remote-only'])
    runGit(repo, ['fetch', '-q', 'origin'])
    runGit(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

    // Override default branch to local feature/demo (different from remote HEAD main).
    runGit(repo, ['config', '--local', 'opengit.defaultBranch', 'feature/demo'])

    const repos = new RepoManager(() => undefined)
    const info = (await repos.inspect(repo))!
    const git = createGitApi({ repos, onProgress: () => undefined })
    const app = makeStubApp({
      getRepoPins: vi.fn(async () => ({
        refs: {
          [info.commonDir]: ['refs/heads/feature/demo', 'refs/remotes/origin/main'],
        },
        worktrees: {},
      })),
    })

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app })
    const ctx = makeCtx()

    const status = await registry.executeTool('git_status', { repoPath: repo }, ctx)
    expect(status.isError).toBeFalsy()
    expect(status.text).toContain('Default branch: feature/demo (source: override)')
    expect(status.details).toMatchObject({
      defaultBranch: 'feature/demo',
      defaultBranchSource: 'override',
      defaultBranchOverride: 'feature/demo',
      defaultBranchOverrideStale: false,
    })

    // Local branches: feature/demo gets [default] [pinned]; local main is NOT marked pinned because only refs/remotes/origin/main is pinned!
    const localBranches = await registry.executeTool('git_list_branches', { repoPath: repo }, ctx)
    expect(localBranches.isError).toBeFalsy()
    expect(localBranches.text).toMatch(/feature\/demo \([0-9a-f]+\) \[default\] \[pinned\]/)
    expect(localBranches.text).not.toMatch(/\* main .*\[pinned\]/)
    expect(localBranches.text).not.toMatch(/\* main .*\[default\]/)

    const localDetails = localBranches.details as {
      branches: Array<{ name: string; fullRef: string; isDefault: boolean; isPinned: boolean }>
    }
    const localMain = localDetails.branches.find((b) => b.name === 'main')
    const localFeature = localDetails.branches.find((b) => b.name === 'feature/demo')
    expect(localMain).toMatchObject({ fullRef: 'refs/heads/main', isDefault: false, isPinned: false })
    expect(localFeature).toMatchObject({ fullRef: 'refs/heads/feature/demo', isDefault: true, isPinned: true })

    // Remote-only default branch + remote-only pinned ref.
    runGit(repo, ['config', '--local', 'opengit.defaultBranch', 'remote-only'])
    const localWithRemoteDefault = await registry.executeTool('git_list_branches', { repoPath: repo }, ctx)
    expect(localWithRemoteDefault.text).toContain('Default branch: origin/remote-only (source: override; remote-only)')

    const allBranches = await registry.executeTool('git_list_branches', { repoPath: repo, includeRemote: true }, ctx)
    expect(allBranches.text).toMatch(/origin\/remote-only \([0-9a-f]+\) \[default\]/)
    expect(allBranches.text).toMatch(/origin\/main \([0-9a-f]+\) \[pinned\]/)
    const allDetails = allBranches.details as {
      branches: Array<{ name: string; fullRef: string; isDefault: boolean; isPinned: boolean }>
    }
    expect(allDetails.branches.find((b) => b.fullRef === 'refs/remotes/origin/remote-only')).toMatchObject({
      isDefault: true,
      isPinned: false,
    })
    expect(allDetails.branches.find((b) => b.fullRef === 'refs/remotes/origin/main')).toMatchObject({
      isDefault: false,
      isPinned: true,
    })
    expect(activityLog('bot')).toHaveLength(0)
  })

  it('resolves GitHub, GitLab, Azure DevOps, and Jira issue reads and PR reads', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const gitlab = makeGitLabStub('https://gitlab.com/acme/demo', true)
    const azure = makeAzureStub('dev.azure.com/acme/Proj/_git/demo', true)
    const jira = makeJiraStub(true)

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github, gitlab, azure, jira })
    const ctx = makeCtx()

    const ghIssue = await registry.executeTool('view_issue', { repoPath: dir, issue: 7 }, ctx)
    expect(ghIssue.isError).toBeFalsy()
    expect(ghIssue.text).toContain('GITHUB issue #7')
    expect(ghIssue.text).toContain('Sample issue')

    const jiraIssue = await registry.executeTool('view_issue', { issue: 'TEAM-42' }, ctx)
    expect(jiraIssue.isError).toBeFalsy()
    expect(jiraIssue.text).toContain('JIRA issue TEAM-42')
    expect(jiraIssue.text).toContain('Jira ticket')

    const glIssue = await registry.executeTool('view_issue', { repoPath: dir, provider: 'gitlab', issue: '#4' }, ctx)
    expect(glIssue.text).toContain('GITLAB issue #4')

    const azIssue = await registry.executeTool('view_issue', { repoPath: dir, provider: 'azure', issue: 21 }, ctx)
    expect(azIssue.text).toContain('AZURE issue #21')

    const listed = await registry.executeTool('list_issues', { repoPath: dir, state: 'open' }, ctx)
    expect(listed.text).toContain('#7 (open) Sample issue')

    const jiraList = await registry.executeTool('list_issues', { jql: 'project = TEAM' }, ctx)
    expect(jiraList.text).toContain('TEAM-42')

    const pr = await registry.executeTool('view_pull_request', { repoPath: dir, number: 12 }, ctx)
    expect(pr.text).toContain('GitHub PR #12: Add bot tools')
    expect(pr.text).toContain('squash, merge')
  })

  it('returns clear errors when no forge is connected or matched forge is signed out', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(false)
    const gitlab = makeGitLabStub(null, false)
    const azure = makeAzureStub(null, false)

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github, gitlab, azure })
    const res = await registry.executeTool('view_issue', { repoPath: dir, issue: 7 }, makeCtx())
    expect(res.isError).toBe(true)
    expect(res.text).toContain('Not signed in to GitHub.')
  })
})

describe('opengit-action tools, identity attribution, and activity audit', () => {
  it('executes create, comment, incremental label, and merge PR actions and logs scope:bot activity', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const jira = makeJiraStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github, jira })
    const ctx = makeCtx({ botId: 'ops-1', botName: 'Ops Bot' })

    const created = await registry.executeTool('create_issue', { repoPath: dir, title: 'Fix CI', body: 'Details', labels: ['ci'] }, ctx)
    expect(created.isError).toBeFalsy()
    expect(created.text).toContain('#99: Fix CI')

    const createdJira = await registry.executeTool('create_issue', { project: 'TEAM', title: 'Track rollout' }, ctx)
    expect(createdJira.isError).toBeFalsy()
    expect(createdJira.text).toContain('TEAM-43')

    const commented = await registry.executeTool('comment_on_issue', { repoPath: dir, issue: 99, body: 'Investigating now.' }, ctx)
    expect(commented.isError).toBeFalsy()
    expect(github.commentOnIssue).toHaveBeenCalledWith(dir, 99, 'Investigating now.')

    const relabeled = await registry.executeTool('label_issue', { repoPath: dir, issue: 99, add: ['urgent'], remove: ['CI'] }, ctx)
    expect(relabeled.isError).toBeFalsy()
    expect(github.updateIssue).toHaveBeenCalledWith(dir, 99, { labels: ['urgent'] })
    expect(relabeled.text).toContain('urgent')

    const merged = await registry.executeTool('merge_pull_request', { repoPath: dir, number: 12 }, ctx)
    expect(merged.isError).toBeFalsy()
    expect(github.mergePullRequest).toHaveBeenCalledWith(dir, 12, { method: 'merge' })
    expect(merged.text).toContain('Merged PR #12 (merge)')

    const entries = activityLog('bot')
    expect(entries).toHaveLength(5)
    for (const entry of entries) {
      expect(entry.scope).toBe('bot')
      expect(entry.botId).toBe('ops-1')
      expect(entry.label).toContain('Bot (Ops Bot):')
      expect(entry.ok).toBe(true)
    }
    expect(entries[0]?.repoPath).toBe(path.normalize(dir))
    expect(entries[1]?.repoPath).toBeNull()
  })

  it('stages and commits using the active profile GIT_CONFIG_GLOBAL identity', async () => {
    const profileDir = await makeTempDir('opengit-profile-git-')
    const gitconfigPath = path.join(profileDir, 'profile.gitconfig')
    await fs.writeFile(
      gitconfigPath,
      profileGitconfig({ name: 'Profile Alice', email: 'profile-alice@example.com' }, []),
      'utf8',
    )
    const { dir } = await createTestRepo(gitconfigPath)

    // Simulate active profile identity in process and @opengit/core git env.
    process.env.GIT_CONFIG_GLOBAL = gitconfigPath
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    core.setGitEnv({ GIT_CONFIG_GLOBAL: gitconfigPath, GIT_CONFIG_NOSYSTEM: '1' })

    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp() })
    const ctx = makeCtx({
      botId: 'committer',
      botName: 'Committer',
      profileIdentity: {
        profileId: 'work',
        profileName: 'Work',
        authorName: 'Profile Alice',
        email: 'profile-alice@example.com',
        gitConfigGlobal: gitconfigPath,
      },
    })

    const staged = await registry.executeTool('git_stage', { repoPath: dir, paths: ['dirty.txt'] }, ctx)
    expect(staged.isError).toBeFalsy()
    expect(staged.text).toContain('Staged files: 1')

    const committed = await registry.executeTool('git_commit', { repoPath: dir, message: 'Add dirty file via bot' }, ctx)
    expect(committed.isError).toBeFalsy()
    expect(committed.text).toContain('Profile Alice <profile-alice@example.com>')

    const ident = runGit(dir, ['log', '-1', '--format=%an|%ae|%cn|%ce|%s'], { GIT_CONFIG_GLOBAL: gitconfigPath })
    expect(ident).toBe('Profile Alice|profile-alice@example.com|Profile Alice|profile-alice@example.com|Add dirty file via bot')

    const botEntries = activityLog('bot')
    expect(botEntries.map((e) => e.label)).toEqual([
      'Bot (Committer): Git stage',
      'Bot (Committer): Git commit',
    ])
  })

  it('opens contained files in editor, blocks traversal outside repo, and preserves repoPath on failure audit', async () => {
    const { dir } = await createTestRepo()
    const outsideDir = await makeTempDir('opengit-outside-')
    const outsideFile = path.join(outsideDir, 'secret.txt')
    await fs.writeFile(outsideFile, 'secret\n', 'utf8')
    await fs.symlink(outsideFile, path.join(dir, 'link-out.txt'))

    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const openInEditor = vi.fn(async () => undefined)
    const app = makeStubApp({
      getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, editor: 'vscode' })),
      openInEditor,
    })

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app })
    const ctx = makeCtx({ botId: 'ed', botName: 'Editor Bot' })

    const ok = await registry.executeTool('open_file_in_editor', { repoPath: dir, filePath: 'README.md' }, ctx)
    expect(ok.isError).toBeFalsy()
    expect(openInEditor).toHaveBeenCalledWith(await fs.realpath(dir), 'README.md', 'vscode')

    const traversal = await registry.executeTool('open_file_in_editor', { repoPath: dir, filePath: '../outside/secret.txt' }, ctx)
    expect(traversal.isError).toBe(true)
    expect(traversal.text).toContain('Refusing to open path outside repository')

    const symlinkEscape = await registry.executeTool('open_file_in_editor', { repoPath: dir, filePath: 'link-out.txt' }, ctx)
    expect(symlinkEscape.isError).toBe(true)
    expect(symlinkEscape.text).toContain('Refusing to open path outside repository')

    const missing = await registry.executeTool('open_file_in_editor', { repoPath: dir, filePath: 'nope.txt' }, ctx)
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('File not found')

    // Simulate a thrown error from a mutating repo tool to verify repoPath preservation in activity audit.
    const failingApp = makeStubApp({
      openInEditor: vi.fn(async () => {
        throw new Error('Editor exploded')
      }),
    })
    const failingRegistry = new BotToolRegistry()
    registerOpenGitBotTools(failingRegistry, { repos, git, app: failingApp })
    const failed = await failingRegistry.executeTool('open_file_in_editor', { repoPath: dir, filePath: 'README.md' }, ctx)
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('Editor exploded')

    const last = activityLog('bot').at(-1)!
    expect(last.ok).toBe(false)
    expect(last.repoPath).toBe(path.normalize(dir))
    expect(last.error).toContain('Editor exploded')
  })

  it('applies PATCH updates on GitHub without mutating omitted fields and records truncated audit diffs', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx({ botId: 'editor-bot', botName: 'Triage Bot' })

    // 1. Title-only patch calls updateIssue only.
    const titleRes = await registry.executeTool('update_issue', { repoPath: dir, issue: 7, title: 'Renamed issue' }, ctx)
    expect(titleRes.isError).toBeFalsy()
    expect(github.updateIssue).toHaveBeenLastCalledWith(dir, 7, { title: 'Renamed issue' })
    expect(github.setIssueState).not.toHaveBeenCalled()
    expect(titleRes.text).toContain('Updated github issue #7 (title): Renamed issue')

    // 2. Empty body clears description without calling setIssueState.
    const bodyClear = await registry.executeTool('update_issue', { repoPath: dir, issue: '#7', body: '' }, ctx)
    expect(bodyClear.isError).toBeFalsy()
    expect(github.updateIssue).toHaveBeenLastCalledWith(dir, 7, { body: '' })
    expect(github.setIssueState).not.toHaveBeenCalled()
    expect(github.state.issue.body).toBe('')

    // 3. Assignees patch deduplicates and allows empty array to clear.
    const assignRes = await registry.executeTool(
      'update_issue',
      { repoPath: dir, issue: 7, assignees: [' bob ', 'BOB', 'carol', ''] },
      ctx,
    )
    expect(assignRes.isError).toBeFalsy()
    expect(github.updateIssue).toHaveBeenLastCalledWith(dir, 7, { assignees: ['bob', 'carol'] })
    expect(github.setIssueState).not.toHaveBeenCalled()

    const clearAssignees = await registry.executeTool('update_issue', { repoPath: dir, issue: 7, assignees: [] }, ctx)
    expect(clearAssignees.isError).toBeFalsy()
    expect(github.updateIssue).toHaveBeenLastCalledWith(dir, 7, { assignees: [] })
    expect(github.state.issue.assignees).toEqual([])

    // 4. State-only patch calls setIssueState and does NOT call updateIssue.
    const updateCallsBeforeState = vi.mocked(github.updateIssue).mock.calls.length
    const closeRes = await registry.executeTool('update_issue', { repoPath: dir, issue: 7, state: 'closed' }, ctx)
    expect(closeRes.isError).toBeFalsy()
    expect(github.setIssueState).toHaveBeenLastCalledWith(dir, 7, 'closed')
    expect(vi.mocked(github.updateIssue).mock.calls.length).toBe(updateCallsBeforeState)
    expect(github.state.issue.state).toBe('closed')

    // 5. Combined patch calls updateIssue (without state) and setIssueState with long body truncation (~200 chars).
    const longBeforeBody = `OLD\n${'a'.repeat(450)}`
    const longAfterBody = `NEW\n${'b'.repeat(450)}`
    github.state.issue = { ...github.state.issue, body: longBeforeBody }
    const comboRes = await registry.executeTool(
      'update_issue',
      { repoPath: dir, issue: 7, title: 'Final title', body: longAfterBody, assignees: ['alice'], state: 'open' },
      ctx,
    )
    expect(comboRes.isError).toBeFalsy()
    expect(github.updateIssue).toHaveBeenLastCalledWith(dir, 7, {
      title: 'Final title',
      body: longAfterBody,
      assignees: ['alice'],
    })
    expect(github.setIssueState).toHaveBeenLastCalledWith(dir, 7, 'open')

    const comboDetails = comboRes.details as {
      changedFields: string[]
      changes: { field: string; before: string; after: string }[]
    }
    expect(comboDetails.changedFields).toEqual(['title', 'body', 'state', 'assignees'])
    const bodyChange = comboDetails.changes.find((c) => c.field === 'body')!
    expect(bodyChange.before.length).toBeLessThanOrEqual(200)
    expect(bodyChange.after.length).toBeLessThanOrEqual(200)
    expect(bodyChange.before.endsWith('…')).toBe(true)
    expect(bodyChange.after.endsWith('…')).toBe(true)
    expect(bodyChange.before).not.toContain('\n')
    expect(bodyChange.after).not.toContain('\n')

    const entries = activityLog('bot')
    const titleAudit = entries[0]!
    expect(titleAudit.scope).toBe('bot')
    expect(titleAudit.botId).toBe('editor-bot')
    expect(titleAudit.label).toBe('Bot (Triage Bot): Update issue')
    expect(titleAudit.repoPath).toBe(path.normalize(dir))
    expect(titleAudit.ok).toBe(true)
    expect(titleAudit.detail).toContain('#7')
    expect(titleAudit.detail).toContain('title')
    expect(titleAudit.detail).toContain('Sample issue')
    expect(titleAudit.detail).toContain('Renamed issue')

    const comboAudit = entries.at(-1)!
    expect(comboAudit.detail).toContain('#7 [title, body, state, assignees]')
    expect(comboAudit.detail).toContain(bodyChange.before)
    expect(comboAudit.detail).toContain(bodyChange.after)
    expect(comboAudit.detail).not.toContain('a'.repeat(250))
    expect(comboAudit.detail).not.toContain('b'.repeat(250))

    // Summary helper formats issue ref and changed fields concisely.
    const tool = registry.get('update_issue')!
    expect(tool.summarize?.({ issue: 7, title: 'x', state: 'closed' })).toBe('#7 [title, state=closed]')
  })

  it('supports GitLab state translation, Azure field updates without state, Jira deferral, validation, and failure audits', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const gitlab = makeGitLabStub('https://gitlab.com/acme/demo', true)
    const azure = makeAzureStub('dev.azure.com/acme/Proj/_git/demo', true)
    const jira = makeJiraStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github, gitlab, azure, jira })
    const ctx = makeCtx({ botId: 'multi-forge', botName: 'Forge Bot' })

    // GitLab translates open -> opened and closed -> closed.
    const glClosed = await registry.executeTool(
      'update_issue',
      { repoPath: dir, provider: 'gitlab', issue: 4, title: 'Updated GL', state: 'closed' },
      ctx,
    )
    expect(glClosed.isError).toBeFalsy()
    expect(gitlab.updateIssue).toHaveBeenCalledWith(dir, 4, { title: 'Updated GL' })
    expect(gitlab.setIssueState).toHaveBeenLastCalledWith(dir, 4, 'closed')

    const glOpen = await registry.executeTool(
      'update_issue',
      { repoPath: dir, provider: 'gitlab', issue: 4, state: 'open' },
      ctx,
    )
    expect(glOpen.isError).toBeFalsy()
    expect(gitlab.setIssueState).toHaveBeenLastCalledWith(dir, 4, 'opened')

    // Azure updates fields via updateIssue and rejects state BEFORE mutating.
    const azRes = await registry.executeTool(
      'update_issue',
      { repoPath: dir, provider: 'azure', issue: 21, title: 'Updated WI', body: 'New WI body', assignees: ['sam'] },
      ctx,
    )
    expect(azRes.isError).toBeFalsy()
    expect(azure.updateIssue).toHaveBeenCalledTimes(1)
    expect(azure.updateIssue).toHaveBeenLastCalledWith(dir, 21, {
      title: 'Updated WI',
      body: 'New WI body',
      assignees: ['sam'],
    })

    const azState = await registry.executeTool(
      'update_issue',
      { repoPath: dir, provider: 'azure', issue: 21, title: 'Should not run', state: 'closed' },
      ctx,
    )
    expect(azState.isError).toBe(true)
    expect(azState.text).toContain('Azure DevOps')
    expect(azure.updateIssue).toHaveBeenCalledTimes(1)

    // Jira is deferred for both explicit provider and Jira issue keys.
    const jiraExplicit = await registry.executeTool(
      'update_issue',
      { repoPath: dir, provider: 'jira', issue: 42, title: 'Nope' },
      ctx,
    )
    expect(jiraExplicit.isError).toBe(true)
    expect(jiraExplicit.text).toContain('Jira')
    expect(jira.updateWorkItem).not.toHaveBeenCalled()

    const jiraKey = await registry.executeTool(
      'update_issue',
      { repoPath: dir, issue: 'TEAM-42', title: 'Nope' },
      ctx,
    )
    expect(jiraKey.isError).toBe(true)
    expect(jiraKey.text).toContain('Jira')
    expect(jira.updateWorkItem).not.toHaveBeenCalled()

    // Validation errors.
    expect((await registry.executeTool('update_issue', { repoPath: dir, issue: 7 }, ctx)).text).toContain(
      'Provide at least one field',
    )
    expect(
      (await registry.executeTool('update_issue', { repoPath: dir, issue: 7, labels: ['bug'] }, ctx)).text,
    ).toContain('label_issue')
    expect((await registry.executeTool('update_issue', { repoPath: dir, issue: 7, title: '   ' }, ctx)).text).toContain(
      'title cannot be empty',
    )
    expect((await registry.executeTool('update_issue', { repoPath: dir, issue: 7, state: 'merged' }, ctx)).text).toContain(
      'Invalid issue state',
    )
    expect((await registry.executeTool('update_issue', { repoPath: dir, issue: 7, assignees: 'bob' }, ctx)).text).toContain(
      'array of strings',
    )
    expect((await registry.executeTool('update_issue', { repoPath: dir, issue: 0, title: 'x' }, ctx)).text).toContain(
      'positive numeric issue number',
    )
    expect((await registry.executeTool('update_issue', { issue: 7, title: 'x' }, ctx)).text).toContain('Provide repoPath')

    // Thrown forge error is audited with ok:false and repoPath preserved.
    vi.mocked(github.updateIssue).mockRejectedValueOnce(new Error('GitHub 500'))
    const failed = await registry.executeTool('update_issue', { repoPath: dir, issue: 7, title: 'Boom' }, ctx)
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('GitHub 500')
    const last = activityLog('bot').at(-1)!
    expect(last.ok).toBe(false)
    expect(last.repoPath).toBe(path.normalize(dir))
    expect(last.error).toContain('GitHub 500')
  })

  it('delete_issue deletes issues across GitHub, GitLab, Azure, and Jira with validation, snapshot return, abort, and auditing', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const gitlab = makeGitLabStub('https://gitlab.com/acme/demo', true)
    const azure = makeAzureStub('dev.azure.com/acme/Proj/_git/demo', true)
    const jira = makeJiraStub(true)

    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github, gitlab, azure, jira })
    const ctx = makeCtx()

    // GitHub delete (#7 string form) returns pre-delete snapshot + details + bot audit log entry.
    const ghRes = await registry.executeTool('delete_issue', { repoPath: dir, issue: '#7' }, ctx)
    expect(ghRes.isError).toBeFalsy()
    expect(github.viewIssue).toHaveBeenCalledWith(dir, 7)
    expect(github.deleteIssue).toHaveBeenCalledWith(dir, 7)
    expect(ghRes.text).toContain('Deleted github issue #7: Sample issue')
    expect(ghRes.text).toContain('https://example.test/issues/7')
    expect(ghRes.details).toMatchObject({
      deleted: true,
      provider: 'github',
      repoPath: dir,
      issue: expect.objectContaining({ number: 7, title: 'Sample issue' }),
    })
    const ghAudit = activityLog('bot').at(-1)!
    expect(ghAudit.ok).toBe(true)
    expect(ghAudit.label).toBe('Bot (Helper Bot): Delete issue')
    expect(ghAudit.repoPath).toBe(path.normalize(dir))
    expect(ghAudit.detail).toContain('#7')
    expect(ghAudit.detail).toContain('github')
    expect(ghAudit.detail).toContain('Sample issue')

    // GitLab and Azure explicit providers.
    const glRes = await registry.executeTool('delete_issue', { repoPath: dir, provider: 'gitlab', issue: 4 }, ctx)
    expect(glRes.isError).toBeFalsy()
    expect(gitlab.deleteIssue).toHaveBeenCalledWith(dir, 4)
    expect(glRes.text).toContain('Deleted gitlab issue #4: GitLab issue')

    const azRes = await registry.executeTool('delete_issue', { repoPath: dir, provider: 'azure', issue: 21 }, ctx)
    expect(azRes.isError).toBeFalsy()
    expect(azure.deleteIssue).toHaveBeenCalledWith(dir, 21)
    expect(azRes.text).toContain('Deleted azure issue #21: Azure work item')

    // Jira auto-detects key without repoPath or explicit provider; deleteSubtasks defaults omitted/false and passes true when requested.
    const jiraAuto = await registry.executeTool('delete_issue', { issue: 'team-42' }, ctx)
    expect(jiraAuto.isError).toBeFalsy()
    expect(jira.viewWorkItem).toHaveBeenCalledWith('TEAM-42')
    expect(jira.deleteIssue).toHaveBeenCalledWith('TEAM-42', undefined)
    expect(jiraAuto.text).toContain('Deleted jira issue TEAM-42: Jira ticket')
    expect(jiraAuto.details).toMatchObject({ deleted: true, provider: 'jira', repoPath: null })

    const jiraSubtasks = await registry.executeTool('delete_issue', { issue: 'TEAM-42', deleteSubtasks: true }, ctx)
    expect(jiraSubtasks.isError).toBeFalsy()
    expect(jira.deleteIssue).toHaveBeenLastCalledWith('TEAM-42', { deleteSubtasks: true })

    // Numeric Jira ID works with explicit provider: 'jira', and fails without provider/repoPath.
    vi.mocked(jira.viewWorkItem).mockResolvedValueOnce(makeIssue({ number: 42, key: 'TEAM-42', title: 'Numeric Jira item' }))
    const jiraNumeric = await registry.executeTool('delete_issue', { issue: 10042, provider: 'jira' }, ctx)
    expect(jiraNumeric.isError).toBeFalsy()
    expect(jira.viewWorkItem).toHaveBeenLastCalledWith('10042')
    expect(jira.deleteIssue).toHaveBeenLastCalledWith('TEAM-42', undefined)

    const numericWithoutProvider = await registry.executeTool('delete_issue', { issue: 10042 }, ctx)
    expect(numericWithoutProvider.isError).toBe(true)
    expect(numericWithoutProvider.text).toContain('repoPath')

    // deleteSubtasks rejected for non-Jira providers (both true and false).
    const ghSubtasksTrue = await registry.executeTool('delete_issue', { repoPath: dir, issue: 7, deleteSubtasks: true }, ctx)
    expect(ghSubtasksTrue.isError).toBe(true)
    expect(ghSubtasksTrue.text).toContain('Jira')
    const ghSubtasksFalse = await registry.executeTool('delete_issue', { repoPath: dir, issue: 7, deleteSubtasks: false }, ctx)
    expect(ghSubtasksFalse.isError).toBe(true)
    expect(ghSubtasksFalse.text).toContain('Jira')

    // Validation errors.
    expect((await registry.executeTool('delete_issue', { repoPath: dir, issue: '' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('delete_issue', { repoPath: dir, issue: 0 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('delete_issue', { repoPath: dir, issue: 7, provider: 'trello' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('delete_issue', { issue: 'TEAM-42', deleteSubtasks: 'yes' }, ctx)).isError).toBe(true)

    // Missing issue / provider failure returns errorResult and audits ok:false without crashing.
    vi.mocked(github.viewIssue).mockRejectedValueOnce(new Error('There is no issue #999 on octocat/demo.'))
    const missing = await registry.executeTool('delete_issue', { repoPath: dir, issue: 999 }, ctx)
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('There is no issue #999')
    expect(activityLog('bot').at(-1)?.ok).toBe(false)

    // Aborted signal before call and after view skips deleteIssue.
    const preAborted = new AbortController()
    preAborted.abort()
    const abortBefore = await registry.executeTool('delete_issue', { repoPath: dir, issue: 7 }, makeCtx({ signal: preAborted.signal }))
    expect(abortBefore.details).toMatchObject({ aborted: true })

    const midAbort = new AbortController()
    const deleteCallsBefore = vi.mocked(github.deleteIssue).mock.calls.length
    vi.mocked(github.viewIssue).mockImplementationOnce(async (_repo, number) => {
      midAbort.abort()
      return makeIssue({ number })
    })
    const abortMid = await registry.executeTool('delete_issue', { repoPath: dir, issue: 7 }, makeCtx({ signal: midAbort.signal }))
    expect(abortMid.details).toMatchObject({ aborted: true })
    expect(vi.mocked(github.deleteIssue).mock.calls.length).toBe(deleteCallsBefore)
  })
})
