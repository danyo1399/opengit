import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as core from '@opengit/core/git'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type {
  Issue,
  IssueDetails,
  PullRequestDetails,
  RecentRepo,
  WorkflowJob,
  WorkflowRun,
  WorkflowRunDetails,
} from '../src/shared/types'
import { isToolAllowedByPermissions, WORKFLOW_DEFAULT_PERMISSIONS } from '../src/shared/workflows'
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

function makeWorkflowRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const startedAt = Date.parse('2026-12-26T10:00:00.000Z')
  const updatedAt = Date.parse('2026-12-26T10:02:15.000Z')
  return {
    id: 9001,
    runNumber: 48,
    attempt: 1,
    name: 'CI',
    title: 'Fix login retry',
    status: 'completed',
    conclusion: 'success',
    event: 'push',
    branch: 'main',
    sha: 'abcdef1234567890abcdef1234567890abcdef12',
    actor: 'ada',
    actorAvatarUrl: '',
    startedAt,
    createdAt: startedAt - 5_000,
    updatedAt,
    url: 'https://github.com/octocat/demo/actions/runs/9001',
    ...overrides,
  }
}

function makeWorkflowJob(overrides: Partial<WorkflowJob> = {}): WorkflowJob {
  const startedAt = Date.parse('2026-12-26T10:00:05.000Z')
  const completedAt = Date.parse('2026-12-26T10:01:20.000Z')
  return {
    id: 501,
    name: 'test',
    status: 'completed',
    conclusion: 'success',
    startedAt,
    completedAt,
    runnerName: 'GitHub Actions 4',
    url: 'https://github.com/octocat/demo/actions/runs/9001/job/501',
    steps: [
      {
        name: 'Checkout',
        number: 1,
        status: 'completed',
        conclusion: 'success',
        startedAt,
        completedAt: startedAt + 4_000,
      },
      {
        name: 'Run tests',
        number: 2,
        status: 'completed',
        conclusion: 'success',
        startedAt: startedAt + 4_000,
        completedAt,
      },
    ],
    ...overrides,
  }
}

function makeWorkflowRunDetails(overrides: Partial<WorkflowRunDetails> = {}): WorkflowRunDetails {
  const base = makeWorkflowRun(overrides)
  return {
    ...base,
    jobs: overrides.jobs ?? [makeWorkflowJob()],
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

function makeGitHubStub(connected = true): NonNullable<CreateOpenGitBotToolsOptions['github']> & {
  state: {
    issue: IssueDetails
    pr: PullRequestDetails
    pullRequests: PullRequestDetails[]
    workflowRuns: WorkflowRun[]
    workflowRunDetails: WorkflowRunDetails
  }
} {
  const initialPr = makePullRequest({ number: 12 })
  const state = {
    issue: makeIssue({ number: 7, labels: ['bug'] }),
    pr: initialPr,
    pullRequests: [initialPr],
    workflowRuns: [makeWorkflowRun()],
    workflowRunDetails: makeWorkflowRunDetails(),
  }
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
    listPullRequests: vi.fn(async (_repo, prState, _filter) =>
      state.pullRequests.filter((pr) => prState === 'all' || pr.state === prState),
    ),
    viewPullRequest: vi.fn(async () => state.pr),
    createPullRequest: vi.fn(async (_repo, input) => {
      const created = makePullRequest({
        number: 101,
        title: input.title,
        body: input.body,
        draft: input.draft,
        state: 'open',
        head: { label: input.head, ref: input.head, sha: 'c'.repeat(40), repo: 'demo' },
        base: { label: input.base, ref: input.base, sha: 'b'.repeat(40), repo: 'demo' },
        url: 'https://github.com/octocat/demo/pull/101',
        requestedReviewers: input.reviewers ?? [],
        assignees: input.assignees ?? [],
        labels: input.labels ?? [],
      })
      state.pr = created
      state.pullRequests = [created, ...state.pullRequests]
      return created
    }),
    commentOnPullRequest: vi.fn(async (_repo, number, body) => {
      state.pr = {
        ...state.pr,
        number,
        comments: [
          ...state.pr.comments,
          { author: 'ada', authorAvatarUrl: '', createdAt: Date.now(), body, url: '' },
        ],
      }
      return state.pr
    }),
    reviewPullRequest: vi.fn(async (_repo, number, input) => {
      const mappedState =
        input.event === 'APPROVE'
          ? 'APPROVED'
          : input.event === 'REQUEST_CHANGES'
            ? 'CHANGES_REQUESTED'
            : 'COMMENTED'
      state.pr = {
        ...state.pr,
        number,
        reviewDecision:
          input.event === 'APPROVE'
            ? 'APPROVED'
            : input.event === 'REQUEST_CHANGES'
              ? 'CHANGES_REQUESTED'
              : state.pr.reviewDecision,
        reviews: [
          ...state.pr.reviews,
          {
            author: 'ada',
            authorAvatarUrl: '',
            state: mappedState,
            body: input.body,
            submittedAt: Date.now(),
            url: '',
          },
        ],
      }
      return state.pr
    }),
    setPullRequestState: vi.fn(async (_repo, number, nextState) => {
      if (state.pr.state === 'merged') {
        throw new Error(`Pull request #${number} is already merged and its state cannot be changed.`)
      }
      state.pr = { ...state.pr, number, state: nextState }
      return state.pr
    }),
    markPullRequestReadyForReview: vi.fn(async (_repo, number) => {
      if (state.pr.state !== 'open') {
        throw new Error(`Pull request #${number} is not open.`)
      }
      state.pr = { ...state.pr, number, draft: false }
      return state.pr
    }),
    mergePullRequest: vi.fn(async (_repo, _number, _input) => {
      state.pr = { ...state.pr, state: 'merged' }
      return state.pr
    }),
    listWorkflowRuns: vi.fn(async (_repo, branch) =>
      branch ? state.workflowRuns.filter((run) => run.branch === branch) : state.workflowRuns,
    ),
    viewWorkflowRun: vi.fn(async (_repo, runId) => ({ ...state.workflowRunDetails, id: runId })),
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
  let issue = makeIssue({
    number: 21,
    title: 'Azure work item',
    statusName: 'Active',
    states: ['New', 'Active', 'Resolved', 'Closed'],
    labels: ['ops'],
    assignees: ['alex'],
  })
  return {
    connection: vi.fn(async () => ({ ready: Boolean(slug && ready), reason: slug ? 'Sign in to Azure.' : 'Not Azure.', slug, login: ready ? 'ada' : '' })),
    listIssues: vi.fn(async () => [issue]),
    viewIssue: vi.fn(async (_repo, number) => ({ ...issue, number })),
    createIssue: vi.fn(async (_repo, input) => makeIssue({ number: 22, title: input.title, body: input.body })),
    commentOnIssue: vi.fn(async (_repo, number, body) => makeIssue({ number, comments: [{ author: 'ada', createdAt: Date.now(), body, url: '' }] })),
    moveWorkItem: vi.fn(async (_repo, number, nextState) => {
      const closed = /^(?:closed|done|resolved)$/i.test(nextState)
      issue = {
        ...issue,
        number,
        state: closed ? 'closed' : 'open',
        statusName: nextState,
        states: ['New', 'Active', 'Resolved', 'Closed'].filter((s) => s !== nextState),
      }
      return issue
    }),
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
  let issue = makeIssue({
    number: 42,
    key: 'TEAM-42',
    title: 'Jira ticket',
    body: 'Original Jira description',
    statusName: 'To Do',
    states: ['Start Progress', 'Done'],
    labels: ['triage'],
    assignees: ['ada'],
    url: 'https://acme.atlassian.net/browse/TEAM-42',
  })
  return {
    connection: vi.fn(async () => ({ ready, reason: ready ? '' : 'Jira not configured.' })),
    listWorkItems: vi.fn(async () => [issue]),
    viewWorkItem: vi.fn(async (key) => ({ ...issue, key: /^[A-Z][A-Z0-9_]+-\d+$/i.test(key) ? key.toUpperCase() : issue.key })),
    createWorkItem: vi.fn(async (input) => makeIssue({ number: 43, key: `${input.project}-43`, title: input.title, body: input.body })),
    commentOnWorkItem: vi.fn(async (key, body) => ({ ...issue, key, comments: [{ author: 'ada', createdAt: Date.now(), body, url: '' }] })),
    transitionWorkItem: vi.fn(async (key, transitionName) => {
      const statusMap: Record<string, { statusName: string; state: 'open' | 'closed'; states: string[] }> = {
        'Start Progress': { statusName: 'In Progress', state: 'open', states: ['To Do', 'Done'] },
        Done: { statusName: 'Done', state: 'closed', states: ['Reopen'] },
        'To Do': { statusName: 'To Do', state: 'open', states: ['Start Progress', 'Done'] },
        Reopen: { statusName: 'To Do', state: 'open', states: ['Start Progress', 'Done'] },
      }
      const next = statusMap[transitionName] ?? { statusName: transitionName, state: 'open' as const, states: [] }
      issue = {
        ...issue,
        key,
        state: next.state,
        statusName: next.statusName,
        states: next.states,
      }
      return issue
    }),
    updateWorkItem: vi.fn(async (key, input) => {
      issue = {
        ...issue,
        key,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.labels !== undefined ? { labels: input.labels } : {}),
        ...(input.assignees !== undefined ? { assignees: input.assignees.slice(0, 1) } : {}),
      }
      return issue
    }),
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
    expect(OPENGIT_READ_TOOL_NAMES).toContain('list_pull_requests')
    expect(OPENGIT_READ_TOOL_NAMES).toContain('view_pull_request')
    expect(OPENGIT_READ_TOOL_NAMES).toContain('list_workflow_runs')
    expect(OPENGIT_READ_TOOL_NAMES).toContain('view_workflow_run')
    expect(OPENGIT_READ_TOOL_NAMES).toHaveLength(13)

    expect(OPENGIT_ACTION_TOOL_NAMES).toContain('transition_issue')
    expect(OPENGIT_ACTION_TOOL_NAMES).toContain('create_pull_request')
    expect(OPENGIT_ACTION_TOOL_NAMES).toContain('comment_on_pull_request')
    expect(OPENGIT_ACTION_TOOL_NAMES).toContain('review_pull_request')
    expect(OPENGIT_ACTION_TOOL_NAMES).toContain('set_pull_request_state')
    expect(OPENGIT_ACTION_TOOL_NAMES).toContain('mark_pull_request_ready_for_review')
    expect(OPENGIT_ACTION_TOOL_NAMES).toContain('merge_pull_request')
    expect(OPENGIT_ACTION_TOOL_NAMES).toHaveLength(15)

    for (const name of OPENGIT_READ_TOOL_NAMES) {
      const entry = registry.get(name)
      expect(entry?.category).toBe('opengit-read')
      expect(entry?.approval).toBe('none')
      expect(entry?.mutating).toBe(false)
      expect(entry?.readOnlySafe).toBe(true)
      expect(isToolAllowedByPermissions(WORKFLOW_DEFAULT_PERMISSIONS, name, 'opengit-read')).toBe(true)
      const policy = registry.evaluatePolicy(name, {}, { botId: 'b1' })
      expect(policy).toMatchObject({
        decision: 'allow',
        category: 'opengit-read',
        effectiveApproval: 'none',
        mutating: false,
      })
    }

    const toolSet = registry.buildSessionToolSet({ botId: 'b1', botName: 'Helper', homeDir: '/tmp/bot' })
    expect(toolSet.activeTools).toContain('list_pull_requests')
    expect(toolSet.readOnlyTools).toContain('list_pull_requests')
    expect(toolSet.activeTools).toContain('list_workflow_runs')
    expect(toolSet.activeTools).toContain('view_workflow_run')
    expect(toolSet.readOnlyTools).toContain('list_workflow_runs')
    expect(toolSet.readOnlyTools).toContain('view_workflow_run')

    for (const name of OPENGIT_ACTION_TOOL_NAMES) {
      const entry = registry.get(name)
      expect(entry?.category).toBe('opengit-action')
      expect(entry?.approval).toBe('none')
      expect(entry?.mutating).toBe(true)
      expect(entry?.readOnlySafe).toBe(false)
      expect(isToolAllowedByPermissions(WORKFLOW_DEFAULT_PERMISSIONS, name, 'opengit-action')).toBe(false)
      expect(toolSet.activeTools).toContain(name)
      expect(toolSet.readOnlyTools).not.toContain(name)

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
    expect(ghIssue.text).not.toContain('Available states:')

    const jiraIssue = await registry.executeTool('view_issue', { issue: 'TEAM-42' }, ctx)
    expect(jiraIssue.isError).toBeFalsy()
    expect(jiraIssue.text).toContain('JIRA issue TEAM-42')
    expect(jiraIssue.text).toContain('Jira ticket')
    expect(jiraIssue.text).toContain('Available states: Start Progress, Done')
    expect((jiraIssue.details as { issue: IssueDetails }).issue.states).toEqual(['Start Progress', 'Done'])

    const glIssue = await registry.executeTool('view_issue', { repoPath: dir, provider: 'gitlab', issue: '#4' }, ctx)
    expect(glIssue.text).toContain('GITLAB issue #4')
    expect(glIssue.text).not.toContain('Available states:')

    const azIssue = await registry.executeTool('view_issue', { repoPath: dir, provider: 'azure', issue: 21 }, ctx)
    expect(azIssue.text).toContain('AZURE issue #21')
    expect(azIssue.text).toContain('Available states: New, Active, Resolved, Closed')
    expect((azIssue.details as { issue: IssueDetails }).issue.states).toEqual(['New', 'Active', 'Resolved', 'Closed'])

    // Empty states array omits the Available states line.
    vi.mocked(jira.viewWorkItem).mockResolvedValueOnce(makeIssue({ number: 42, key: 'TEAM-42', title: 'No states', states: [] }))
    const jiraNoStates = await registry.executeTool('view_issue', { issue: 'TEAM-42' }, ctx)
    expect(jiraNoStates.text).not.toContain('Available states:')

    const listed = await registry.executeTool('list_issues', { repoPath: dir, state: 'open' }, ctx)
    expect(listed.text).toContain('#7 (open) Sample issue')

    const jiraList = await registry.executeTool('list_issues', { jql: 'project = TEAM' }, ctx)
    expect(jiraList.text).toContain('TEAM-42')

    const pr = await registry.executeTool('view_pull_request', { repoPath: dir, number: 12 }, ctx)
    expect(pr.text).toContain('GitHub PR #12: Add bot tools')
    expect(pr.text).toContain('squash, merge')
  })

  it('list_pull_requests lists PRs by state and filter, formats fields, handles empty/truncation/errors/abort, and emits zero audits', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx()

    // Tool metadata & argument summary.
    const entry = registry.get('list_pull_requests')
    expect(entry).toMatchObject({
      kind: 'custom',
      name: 'list_pull_requests',
      label: 'List pull requests',
      category: 'opengit-read',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
    })
    expect(registry.summarizeTool('list_pull_requests', { repoPath: dir, state: 'merged', filter: 'author:alice' })).toBe(
      `${path.basename(dir)} merged author:alice`,
    )

    const updatedAt = Date.parse('2026-12-26T11:30:00.000Z')
    const openPr = makePullRequest({
      number: 12,
      title: 'Add bot tools',
      state: 'open',
      draft: false,
      author: 'alice',
      head: { label: 'feat/tools', ref: 'feat/tools', sha: 'a'.repeat(40), repo: 'demo' },
      base: { label: 'main', ref: 'main', sha: 'b'.repeat(40), repo: 'demo' },
      reviewDecision: 'APPROVED',
      checks: 'SUCCESS',
      updatedAt,
      url: 'https://github.com/octocat/demo/pull/12',
    })
    const draftPr = makePullRequest({
      number: 13,
      title: 'WIP draft refactor',
      state: 'open',
      draft: true,
      author: 'bob',
      head: { label: 'wip/refactor', ref: 'wip/refactor', sha: 'c'.repeat(40), repo: 'demo' },
      base: { label: 'main', ref: 'main', sha: 'b'.repeat(40), repo: 'demo' },
      reviewDecision: '',
      checks: 'PENDING',
      updatedAt,
      url: 'https://github.com/octocat/demo/pull/13',
    })
    const closedPr = makePullRequest({
      number: 10,
      title: 'Abandoned prototype',
      state: 'closed',
      draft: false,
      author: 'carol',
      head: { label: 'old/proto', ref: 'old/proto', sha: 'd'.repeat(40), repo: 'demo' },
      base: { label: 'main', ref: 'main', sha: 'b'.repeat(40), repo: 'demo' },
      reviewDecision: '',
      checks: 'NONE',
      updatedAt,
      url: 'https://github.com/octocat/demo/pull/10',
    })
    const mergedPr = makePullRequest({
      number: 9,
      title: 'Ship release',
      state: 'merged',
      draft: false,
      author: 'dana',
      head: { label: 'release/1.0', ref: 'release/1.0', sha: 'e'.repeat(40), repo: 'demo' },
      base: { label: 'main', ref: 'main', sha: 'b'.repeat(40), repo: 'demo' },
      reviewDecision: 'APPROVED',
      checks: 'SUCCESS',
      updatedAt,
      url: 'https://github.com/octocat/demo/pull/9',
    })
    github.state.pullRequests = [openPr, draftPr, closedPr, mergedPr]

    // Default state ('open') and no filter.
    const openRes = await registry.executeTool('list_pull_requests', { repoPath: dir }, ctx)
    expect(openRes.isError).toBeFalsy()
    expect(github.listPullRequests).toHaveBeenLastCalledWith(dir, 'open', undefined)
    expect(openRes.text).toContain('Pull requests (2, state: open):')
    expect(openRes.text).toContain('- #12 [open] Add bot tools')
    expect(openRes.text).toContain('author: alice | branches: feat/tools -> main | review: APPROVED | checks: SUCCESS | updated: 2026-12-26T11:30:00.000Z')
    expect(openRes.text).toContain('url: https://github.com/octocat/demo/pull/12')
    expect(openRes.text).toContain('- #13 [open, draft] WIP draft refactor')
    expect(openRes.text).toContain('author: bob | branches: wip/refactor -> main | checks: PENDING')
    expect(openRes.details).toEqual({
      repoPath: dir,
      state: 'open',
      filter: null,
      count: 2,
      pullRequests: [openPr, draftPr],
    })

    // Explicit closed and merged states + search filter forwarding.
    const closedRes = await registry.executeTool('list_pull_requests', { repoPath: dir, state: 'closed' }, ctx)
    expect(closedRes.isError).toBeFalsy()
    expect(github.listPullRequests).toHaveBeenLastCalledWith(dir, 'closed', undefined)
    expect(closedRes.text).toContain('#10 [closed] Abandoned prototype')
    expect(closedRes.text).not.toContain('checks: NONE')

    const mergedRes = await registry.executeTool(
      'list_pull_requests',
      { repoPath: dir, state: 'merged', filter: 'author:dana label:release' },
      ctx,
    )
    expect(mergedRes.isError).toBeFalsy()
    expect(github.listPullRequests).toHaveBeenLastCalledWith(dir, 'merged', 'author:dana label:release')
    expect(mergedRes.text).toContain('Pull requests (1, state: merged, filter: author:dana label:release):')
    expect(mergedRes.text).toContain('#9 [merged] Ship release')
    expect(mergedRes.details).toMatchObject({
      repoPath: dir,
      state: 'merged',
      filter: 'author:dana label:release',
      count: 1,
    })

    // Empty states (with and without filter).
    vi.mocked(github.listPullRequests).mockResolvedValueOnce([])
    const emptyPlain = await registry.executeTool('list_pull_requests', { repoPath: dir, state: 'open' }, ctx)
    expect(emptyPlain.isError).toBeFalsy()
    expect(emptyPlain.text).toContain('No pull requests found (state: open)')
    expect(emptyPlain.details).toEqual({ repoPath: dir, state: 'open', filter: null, count: 0, pullRequests: [] })

    vi.mocked(github.listPullRequests).mockResolvedValueOnce([])
    const emptyFiltered = await registry.executeTool('list_pull_requests', { repoPath: dir, filter: 'author:nobody' }, ctx)
    expect(emptyFiltered.isError).toBeFalsy()
    expect(emptyFiltered.text).toContain('No pull requests matched "author:nobody"')

    // Truncation for large lists.
    vi.mocked(github.listPullRequests).mockResolvedValueOnce(
      Array.from({ length: 150 }, (_, idx) =>
        makePullRequest({ number: 500 + idx, title: `Large PR batch item ${idx}` }),
      ),
    )
    const truncatedRes = await registry.executeTool('list_pull_requests', { repoPath: dir }, ctx)
    expect(truncatedRes.isError).toBeFalsy()
    expect(truncatedRes.text).toContain('[truncated]')
    expect((truncatedRes.details as { count: number }).count).toBe(150)

    // Validation errors.
    expect((await registry.executeTool('list_pull_requests', {}, ctx)).isError).toBe(true)
    expect((await registry.executeTool('list_pull_requests', { repoPath: '   ' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('list_pull_requests', { repoPath: dir, state: 'all' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('list_pull_requests', { repoPath: dir, state: 'bogus' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('list_pull_requests', { repoPath: dir, filter: 123 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('list_pull_requests', { repoPath: dir, filter: 'bad\0filter' }, ctx)).isError).toBe(true)

    // Disconnected GitHub / non-GitHub repo / missing integration.
    vi.mocked(github.connection).mockResolvedValueOnce({
      ready: false,
      reason: 'Available for repositories on GitHub.',
      slug: null,
      login: '',
    })
    const nonGh = await registry.executeTool('list_pull_requests', { repoPath: dir }, ctx)
    expect(nonGh.isError).toBe(true)
    expect(nonGh.text).toContain('Available for repositories on GitHub.')

    vi.mocked(github.connection).mockResolvedValueOnce({ ready: false, reason: '', slug: 'octocat/demo', login: '' })
    const disconnectedFallback = await registry.executeTool('list_pull_requests', { repoPath: dir }, ctx)
    expect(disconnectedFallback.isError).toBe(true)
    expect(disconnectedFallback.text).toContain(`GitHub is not connected for ${dir}.`)

    const noGhRegistry = new BotToolRegistry()
    registerOpenGitBotTools(noGhRegistry, { repos, git, app: makeStubApp() })
    const noGhRes = await noGhRegistry.executeTool('list_pull_requests', { repoPath: dir }, ctx)
    expect(noGhRes.isError).toBe(true)
    expect(noGhRes.text).toContain('GitHub integration is not available.')

    // Abort before and mid-call.
    const preAborted = new AbortController()
    preAborted.abort()
    const abortBefore = await registry.executeTool('list_pull_requests', { repoPath: dir }, makeCtx({ signal: preAborted.signal }))
    expect(abortBefore.details).toMatchObject({ aborted: true })

    const midAbort = new AbortController()
    const listCallsBefore = vi.mocked(github.listPullRequests).mock.calls.length
    vi.mocked(github.connection).mockImplementationOnce(async () => {
      midAbort.abort()
      return { ready: true, reason: '', slug: 'octocat/demo', login: 'ada' }
    })
    const abortMid = await registry.executeTool('list_pull_requests', { repoPath: dir }, makeCtx({ signal: midAbort.signal }))
    expect(abortMid.details).toMatchObject({ aborted: true })
    expect(vi.mocked(github.listPullRequests).mock.calls.length).toBe(listCallsBefore)

    // Workflow execution under default `opengit-read:*` permissions succeeds.
    const wfRes = await registry.executeCatalogTool(
      'list_pull_requests',
      { repoPath: dir },
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-1',
          workflowName: 'PR Audit',
          runId: 'run-1',
          authorKind: 'user',
          authorBotId: null,
          runAsBotId: null,
        },
        profileIdentity: ctx.profileIdentity,
      },
      { allowedPermissions: [...WORKFLOW_DEFAULT_PERMISSIONS], enforceWorkflowEligible: true },
    )
    expect(wfRes.isError).toBeFalsy()
    expect(wfRes.text).toContain('#12 [open] Add bot tools')

    // Zero mutating audit entries emitted.
    expect(activityLog('bot')).toHaveLength(0)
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

  it('list_workflow_runs lists runs across statuses and conclusions, supports branch filtering, empty states, truncation, errors, and abort', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx()

    // Tool metadata and summary formatting.
    const entry = registry.get('list_workflow_runs')
    expect(entry).toMatchObject({
      kind: 'custom',
      name: 'list_workflow_runs',
      label: 'List workflow runs',
      category: 'opengit-read',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
    })
    if (entry?.kind === 'custom') {
      expect(entry.tool.promptSnippet).toBeTruthy()
      expect(entry.tool.promptSnippet).not.toContain('\n')
      expect(entry.tool.description).toMatch(/workflow runs/i)
      expect(entry.tool.summarize?.({ repoPath: dir })).toBe(path.basename(dir))
      expect(entry.tool.summarize?.({ repoPath: dir, branch: 'feat/ci' })).toBe(`${path.basename(dir)} feat/ci`)
    }

    // Populate runs covering queued, in_progress, and all completed conclusions.
    const started = Date.parse('2026-12-26T10:00:00.000Z')
    github.state.workflowRuns = [
      makeWorkflowRun({
        id: 1001,
        runNumber: 50,
        attempt: 1,
        name: 'CI',
        title: 'Queued build',
        status: 'queued',
        conclusion: null,
        event: 'push',
        branch: 'main',
        sha: '1111111abcdef',
        actor: 'ada',
        startedAt: 0,
        createdAt: started,
        updatedAt: started + 10_000,
        url: 'https://github.com/octocat/demo/actions/runs/1001',
      }),
      makeWorkflowRun({
        id: 1002,
        runNumber: 49,
        attempt: 2,
        name: 'CI',
        title: 'Running tests',
        status: 'in_progress',
        conclusion: null,
        event: 'pull_request',
        branch: 'feat/ci',
        sha: '2222222abcdef',
        actor: 'grace',
        startedAt: started,
        updatedAt: started + 45_000,
        url: 'https://github.com/octocat/demo/actions/runs/1002',
      }),
      makeWorkflowRun({
        id: 1003,
        runNumber: 48,
        attempt: 1,
        name: 'CI',
        title: 'Passing build',
        status: 'completed',
        conclusion: 'success',
        branch: 'main',
        sha: '3333333abcdef',
        startedAt: started,
        updatedAt: started + 135_000,
        url: 'https://github.com/octocat/demo/actions/runs/1003',
      }),
      makeWorkflowRun({ id: 1004, runNumber: 47, status: 'completed', conclusion: 'failure', branch: 'main', title: 'Failed build' }),
      makeWorkflowRun({ id: 1005, runNumber: 46, status: 'completed', conclusion: 'cancelled', branch: 'main', title: 'Cancelled build' }),
      makeWorkflowRun({ id: 1006, runNumber: 45, status: 'completed', conclusion: 'skipped', branch: 'main', title: 'Skipped build' }),
      makeWorkflowRun({ id: 1007, runNumber: 44, status: 'completed', conclusion: 'neutral', branch: 'main', title: 'Neutral build' }),
      makeWorkflowRun({ id: 1008, runNumber: 43, status: 'completed', conclusion: 'timed_out', branch: 'main', title: 'Timed out build' }),
      makeWorkflowRun({ id: 1009, runNumber: 42, status: 'completed', conclusion: 'other', branch: 'main', title: 'Other conclusion' }),
    ]

    // Unfiltered call.
    const allRes = await registry.executeTool('list_workflow_runs', { repoPath: dir }, ctx)
    expect(allRes.isError).toBeFalsy()
    expect(github.connection).toHaveBeenCalledWith(dir)
    expect(github.listWorkflowRuns).toHaveBeenCalledWith(dir, undefined)
    expect(allRes.text).toContain('Workflow runs (9):')
    expect(allRes.text).toContain('[queued] CI #50 (id: 1001, attempt 1) — Queued build')
    expect(allRes.text).toContain('created: 2026-12-26T10:00:00.000Z')
    expect(allRes.text).toContain('[in_progress] CI #49 (id: 1002, attempt 2) — Running tests')
    expect(allRes.text).toContain('branch: feat/ci | sha: 2222222 | event: pull_request | actor: grace')
    expect(allRes.text).toContain('[completed (success)] CI #48 (id: 1003, attempt 1) — Passing build')
    expect(allRes.text).toContain('duration: 2m 15s')
    expect(allRes.text).toContain('url: https://github.com/octocat/demo/actions/runs/1003')
    expect(allRes.text).toContain('[completed (failure)]')
    expect(allRes.text).toContain('[completed (cancelled)]')
    expect(allRes.text).toContain('[completed (skipped)]')
    expect(allRes.text).toContain('[completed (neutral)]')
    expect(allRes.text).toContain('[completed (timed_out)]')
    expect(allRes.text).toContain('[completed (other)]')
    expect(allRes.details).toEqual({
      repoPath: dir,
      branch: null,
      count: 9,
      runs: github.state.workflowRuns,
    })

    // Branch-filtered call.
    const branchRes = await registry.executeTool('list_workflow_runs', { repoPath: dir, branch: 'feat/ci' }, ctx)
    expect(branchRes.isError).toBeFalsy()
    expect(github.listWorkflowRuns).toHaveBeenLastCalledWith(dir, 'feat/ci')
    expect(branchRes.text).toContain('Workflow runs (1, branch: feat/ci):')
    expect(branchRes.text).toContain('id: 1002')
    expect(branchRes.details).toEqual({
      repoPath: dir,
      branch: 'feat/ci',
      count: 1,
      runs: [github.state.workflowRuns[1]],
    })

    // Empty result with branch and without branch.
    const emptyBranch = await registry.executeTool('list_workflow_runs', { repoPath: dir, branch: 'nonexistent' }, ctx)
    expect(emptyBranch.isError).toBeFalsy()
    expect(emptyBranch.text).toContain('No workflow runs found for branch "nonexistent"')
    expect(emptyBranch.details).toEqual({ repoPath: dir, branch: 'nonexistent', count: 0, runs: [] })

    github.state.workflowRuns = []
    const emptyAll = await registry.executeTool('list_workflow_runs', { repoPath: dir }, ctx)
    expect(emptyAll.isError).toBeFalsy()
    expect(emptyAll.text).toContain('No workflow runs found in')
    expect(emptyAll.details).toEqual({ repoPath: dir, branch: null, count: 0, runs: [] })

    // Output truncation on large lists.
    github.state.workflowRuns = Array.from({ length: 130 }, (_, idx) =>
      makeWorkflowRun({ id: 2000 + idx, runNumber: idx + 1, title: `Run ${idx + 1}` }),
    )
    const truncatedRes = await registry.executeTool('list_workflow_runs', { repoPath: dir }, ctx)
    expect(truncatedRes.isError).toBeFalsy()
    expect(truncatedRes.text).toContain('[truncated]')
    expect((truncatedRes.details as { count: number; runs: WorkflowRun[] }).count).toBe(130)

    // Validation errors.
    expect((await registry.executeTool('list_workflow_runs', {}, ctx)).isError).toBe(true)
    expect((await registry.executeTool('list_workflow_runs', { repoPath: '   ' }, ctx)).isError).toBe(true)

    // Disconnected GitHub with custom reason and fallback reason.
    vi.mocked(github.connection).mockResolvedValueOnce({
      ready: false,
      reason: 'Sign in to GitHub (github.enterprise.local).',
      slug: 'acme/demo',
      login: '',
    })
    const disconnectedReason = await registry.executeTool('list_workflow_runs', { repoPath: dir }, ctx)
    expect(disconnectedReason.isError).toBe(true)
    expect(disconnectedReason.text).toContain('Sign in to GitHub (github.enterprise.local).')

    vi.mocked(github.connection).mockResolvedValueOnce({ ready: false, reason: '', slug: null, login: '' })
    const disconnectedFallback = await registry.executeTool('list_workflow_runs', { repoPath: dir }, ctx)
    expect(disconnectedFallback.isError).toBe(true)
    expect(disconnectedFallback.text).toContain(`GitHub is not connected for ${dir}.`)

    // Missing GitHub integration on options.
    const noGhRegistry = new BotToolRegistry()
    registerOpenGitBotTools(noGhRegistry, { repos, git, app: makeStubApp() })
    const noGhRes = await noGhRegistry.executeTool('list_workflow_runs', { repoPath: dir }, ctx)
    expect(noGhRes.isError).toBe(true)
    expect(noGhRes.text).toContain('GitHub integration is not available.')

    // Abort handling (before call and mid-call after connection check).
    const preAborted = new AbortController()
    preAborted.abort()
    const abortBefore = await registry.executeTool('list_workflow_runs', { repoPath: dir }, makeCtx({ signal: preAborted.signal }))
    expect(abortBefore.details).toMatchObject({ aborted: true })

    const midAbort = new AbortController()
    const listCallsBefore = vi.mocked(github.listWorkflowRuns).mock.calls.length
    vi.mocked(github.connection).mockImplementationOnce(async () => {
      midAbort.abort()
      return { ready: true, reason: '', slug: 'octocat/demo', login: 'ada' }
    })
    const abortMid = await registry.executeTool('list_workflow_runs', { repoPath: dir }, makeCtx({ signal: midAbort.signal }))
    expect(abortMid.details).toMatchObject({ aborted: true })
    expect(vi.mocked(github.listWorkflowRuns).mock.calls.length).toBe(listCallsBefore)

    // Workflow catalog execution under default `opengit-read:*` permissions succeeds.
    github.state.workflowRuns = [makeWorkflowRun({ id: 3001 })]
    const wfRes = await registry.executeCatalogTool(
      'list_workflow_runs',
      { repoPath: dir },
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-actions',
          workflowName: 'Actions Inspector',
          runId: 'wf-run-1',
          authorKind: 'user',
          authorBotId: null,
          runAsBotId: null,
        },
        profileIdentity: ctx.profileIdentity,
      },
      { allowedPermissions: [...WORKFLOW_DEFAULT_PERMISSIONS], enforceWorkflowEligible: true },
    )
    expect(wfRes.isError).toBeFalsy()
    expect(wfRes.text).toContain('id: 3001')

    // Zero mutating activity-log entries emitted.
    expect(activityLog('bot')).toHaveLength(0)
  })

  it('view_workflow_run formats run metadata, jobs, steps, edge fields, errors, abort, and workflow permissions', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx()

    // Tool metadata and summarize.
    const entry = registry.get('view_workflow_run')
    expect(entry).toMatchObject({
      kind: 'custom',
      name: 'view_workflow_run',
      label: 'View workflow run',
      category: 'opengit-read',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
    })
    if (entry?.kind === 'custom') {
      expect(entry.tool.promptSnippet).toBeTruthy()
      expect(entry.tool.promptSnippet).not.toContain('\n')
      expect(entry.tool.description).toMatch(/jobs/i)
      expect(entry.tool.summarize?.({ repoPath: dir, runId: 9001 })).toBe(`${path.basename(dir)} run 9001`)
    }

    // Run with multiple jobs in order: one with completed/failed/skipped steps, one with empty steps, one in-progress with edge fields.
    const t0 = Date.parse('2026-12-26T11:00:00.000Z')
    github.state.workflowRunDetails = makeWorkflowRunDetails({
      id: 9001,
      runNumber: 55,
      attempt: 2,
      name: 'Release CI',
      title: 'Publish desktop build',
      status: 'completed',
      conclusion: 'failure',
      event: 'workflow_dispatch',
      branch: 'release/1.2',
      sha: 'deadbeef1234567890abcdef1234567890abcdef',
      actor: 'linus',
      createdAt: t0 - 10_000,
      startedAt: t0,
      updatedAt: t0 + 185_000,
      url: 'https://github.com/octocat/demo/actions/runs/9001',
      jobs: [
        makeWorkflowJob({
          id: 701,
          name: 'build-macos',
          status: 'completed',
          conclusion: 'failure',
          startedAt: t0 + 5_000,
          completedAt: t0 + 95_000,
          runnerName: 'macos-15-arm64',
          url: 'https://github.com/octocat/demo/actions/runs/9001/job/701',
          steps: [
            {
              name: 'Checkout',
              number: 1,
              status: 'completed',
              conclusion: 'success',
              startedAt: t0 + 5_000,
              completedAt: t0 + 10_000,
            },
            {
              name: 'Run vitest',
              number: 2,
              status: 'completed',
              conclusion: 'failure',
              startedAt: t0 + 10_000,
              completedAt: t0 + 95_000,
            },
            {
              name: 'Upload artifacts',
              number: 3,
              status: 'completed',
              conclusion: 'skipped',
              startedAt: 0,
              completedAt: 0,
            },
          ],
        }),
        makeWorkflowJob({
          id: 702,
          name: 'deploy-preview',
          status: 'queued',
          conclusion: null,
          startedAt: 0,
          completedAt: 0,
          runnerName: '',
          url: '',
          steps: [],
        }),
      ],
    })

    const res = await registry.executeTool('view_workflow_run', { repoPath: dir, runId: 9001 }, ctx)
    expect(res.isError).toBeFalsy()
    expect(github.connection).toHaveBeenCalledWith(dir)
    expect(github.viewWorkflowRun).toHaveBeenCalledWith(dir, 9001)
    expect(res.text).toContain('GitHub Actions run: Release CI #55 (id: 9001, attempt 2) — Publish desktop build')
    expect(res.text).toContain('Status: completed (failure)')
    expect(res.text).toContain('Branch: release/1.2')
    expect(res.text).toContain('Commit: deadbee (deadbeef1234567890abcdef1234567890abcdef)')
    expect(res.text).toContain('Event: workflow_dispatch')
    expect(res.text).toContain('Actor: linus')
    expect(res.text).toContain('Duration: 3m 5s')
    expect(res.text).toContain('URL: https://github.com/octocat/demo/actions/runs/9001')
    expect(res.text).toContain('Jobs (2):')
    expect(res.text).toContain('- build-macos (id: 701) [completed (failure)]')
    expect(res.text).toContain('runner: macos-15-arm64')
    expect(res.text).toContain('duration: 1m 30s')
    expect(res.text).toContain('url: https://github.com/octocat/demo/actions/runs/9001/job/701')
    expect(res.text).toContain('1. Checkout [completed (success)] (5s,')
    expect(res.text).toContain('2. Run vitest [completed (failure)] (1m 25s,')
    expect(res.text).toContain('3. Upload artifacts [completed (skipped)]')
    expect(res.text).toContain('- deploy-preview (id: 702) [queued]')
    expect(res.text).toContain('Steps: none')
    expect(res.text.indexOf('build-macos')).toBeLessThan(res.text.indexOf('deploy-preview'))
    expect(res.details).toEqual({
      repoPath: dir,
      run: github.state.workflowRunDetails,
    })

    // Non-GitHub-style / sparse edge fields (runNumber 0, empty title/sha/actor/url, no jobs, unfinished status).
    github.state.workflowRunDetails = makeWorkflowRunDetails({
      id: 9002,
      runNumber: 0,
      attempt: 1,
      name: '',
      title: '',
      status: 'in_progress',
      conclusion: null,
      event: '',
      branch: '',
      sha: '',
      actor: '',
      createdAt: 0,
      startedAt: t0,
      updatedAt: 0,
      url: '',
      jobs: [],
    })
    const sparse = await registry.executeTool('view_workflow_run', { repoPath: dir, runId: 9002 }, ctx)
    expect(sparse.isError).toBeFalsy()
    expect(sparse.text).toContain('GitHub Actions run: Workflow (id: 9002, attempt 1)')
    expect(sparse.text).toContain('Status: in_progress')
    expect(sparse.text).toContain('Jobs: none')

    // Validation errors for missing repoPath and invalid runId.
    expect((await registry.executeTool('view_workflow_run', { runId: 9001 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('view_workflow_run', { repoPath: dir }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('view_workflow_run', { repoPath: dir, runId: 0 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('view_workflow_run', { repoPath: dir, runId: -10 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('view_workflow_run', { repoPath: dir, runId: 12.5 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('view_workflow_run', { repoPath: dir, runId: 'not-a-number' }, ctx)).isError).toBe(true)

    // Disconnected GitHub and missing run errors.
    vi.mocked(github.connection).mockResolvedValueOnce({
      ready: false,
      reason: 'Not signed in to GitHub.',
      slug: 'octocat/demo',
      login: '',
    })
    const disconnected = await registry.executeTool('view_workflow_run', { repoPath: dir, runId: 9001 }, ctx)
    expect(disconnected.isError).toBe(true)
    expect(disconnected.text).toContain('Not signed in to GitHub.')

    vi.mocked(github.viewWorkflowRun).mockRejectedValueOnce(new Error('GitHub returned 404: Workflow run not found.'))
    const missingRun = await registry.executeTool('view_workflow_run', { repoPath: dir, runId: 999999 }, ctx)
    expect(missingRun.isError).toBe(true)
    expect(missingRun.text).toContain('Workflow run not found')

    // Abort handling.
    const preAborted = new AbortController()
    preAborted.abort()
    const abortBefore = await registry.executeTool(
      'view_workflow_run',
      { repoPath: dir, runId: 9001 },
      makeCtx({ signal: preAborted.signal }),
    )
    expect(abortBefore.details).toMatchObject({ aborted: true })

    // Workflow catalog execution under default `opengit-read:*` permissions succeeds.
    const wfRes = await registry.executeCatalogTool(
      'view_workflow_run',
      { repoPath: dir, runId: 9002 },
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-actions',
          workflowName: 'Actions Inspector',
          runId: 'wf-run-2',
          authorKind: 'user',
          authorBotId: null,
          runAsBotId: null,
        },
        profileIdentity: ctx.profileIdentity,
      },
      { allowedPermissions: [...WORKFLOW_DEFAULT_PERMISSIONS], enforceWorkflowEligible: true },
    )
    expect(wfRes.isError).toBeFalsy()
    expect(wfRes.text).toContain('id: 9002')

    // Zero mutating activity-log entries emitted.
    expect(activityLog('bot')).toHaveLength(0)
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

  it('supports GitLab state translation, Azure field updates with transition_issue guidance, validation, and failure audits', async () => {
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

    // Azure updates fields via updateIssue and rejects state BEFORE mutating with transition_issue guidance + available states.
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
    expect(azState.text).toContain('transition_issue')
    expect(azState.text).toContain('Available states: New, Active, Resolved, Closed')
    expect(azure.updateIssue).toHaveBeenCalledTimes(1)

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

  it('update_issue supports Jira PATCH updates, key auto-detection, numeric IDs, transition_issue guidance, audit, abort, and errors', async () => {
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const jira = makeJiraStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), jira })
    const ctx = makeCtx({ botId: 'jira-bot', botName: 'Jira Bot' })

    // 1. Key auto-detection without repoPath (lowercased key normalized to uppercase) + title-only PATCH.
    const titleRes = await registry.executeTool('update_issue', { issue: 'team-42', title: 'Updated Jira title' }, ctx)
    expect(titleRes.isError).toBeFalsy()
    expect(jira.viewWorkItem).toHaveBeenCalledWith('TEAM-42')
    expect(jira.updateWorkItem).toHaveBeenLastCalledWith('TEAM-42', { title: 'Updated Jira title' })
    expect(titleRes.text).toContain('Updated jira issue TEAM-42 (title): Updated Jira title')
    expect(titleRes.text).toContain('https://acme.atlassian.net/browse/TEAM-42')
    expect(titleRes.details).toMatchObject({
      provider: 'jira',
      repoPath: null,
      changedFields: ['title'],
      changes: [{ field: 'title', before: 'Jira ticket', after: 'Updated Jira title' }],
    })
    const titleAudit = activityLog('bot').at(-1)!
    expect(titleAudit.scope).toBe('bot')
    expect(titleAudit.botId).toBe('jira-bot')
    expect(titleAudit.repoPath).toBeNull()
    expect(titleAudit.ok).toBe(true)
    expect(titleAudit.detail).toContain('TEAM-42 [title]')
    expect(titleAudit.detail).toContain('Jira ticket')
    expect(titleAudit.detail).toContain('Updated Jira title')

    // 2. Empty body clears description; assignees deduplicate and allow empty array to clear.
    const bodyClear = await registry.executeTool('update_issue', { issue: 'TEAM-42', body: '' }, ctx)
    expect(bodyClear.isError).toBeFalsy()
    expect(jira.updateWorkItem).toHaveBeenLastCalledWith('TEAM-42', { body: '' })

    const assignRes = await registry.executeTool(
      'update_issue',
      { issue: 'TEAM-42', assignees: [' acc-linus ', 'ACC-LINUS', ''] },
      ctx,
    )
    expect(assignRes.isError).toBeFalsy()
    expect(jira.updateWorkItem).toHaveBeenLastCalledWith('TEAM-42', { assignees: ['acc-linus'] })

    const clearAssignees = await registry.executeTool('update_issue', { issue: 'TEAM-42', assignees: [] }, ctx)
    expect(clearAssignees.isError).toBeFalsy()
    expect(jira.updateWorkItem).toHaveBeenLastCalledWith('TEAM-42', { assignees: [] })

    // 3. Long body values are truncated to <= 200 chars in changes and audit detail.
    const longBody = `Updated\n${'x'.repeat(350)}`
    const longRes = await registry.executeTool('update_issue', { issue: 'TEAM-42', body: longBody }, ctx)
    expect(longRes.isError).toBeFalsy()
    const longDetails = longRes.details as { changes: { field: string; before: string; after: string }[] }
    expect(longDetails.changes[0]!.after.length).toBeLessThanOrEqual(200)
    expect(longDetails.changes[0]!.after.endsWith('…')).toBe(true)

    // 4. Numeric Jira ID works with explicit provider: 'jira' (resolves canonical key before updateWorkItem) and fails without provider.
    const numericOk = await registry.executeTool(
      'update_issue',
      { issue: 10042, provider: 'jira', title: 'Numeric ID update' },
      ctx,
    )
    expect(numericOk.isError).toBeFalsy()
    expect(jira.viewWorkItem).toHaveBeenLastCalledWith('10042')
    expect(jira.updateWorkItem).toHaveBeenLastCalledWith('TEAM-42', { title: 'Numeric ID update' })

    const numericMissingProvider = await registry.executeTool('update_issue', { issue: 10042, title: 'No provider' }, ctx)
    expect(numericMissingProvider.isError).toBe(true)
    expect(numericMissingProvider.text).toContain('Provide repoPath')

    // 5. Rejects labels with label_issue guidance; rejects state with transition_issue guidance + available states without mutating.
    const callsBeforeGuards = vi.mocked(jira.updateWorkItem).mock.calls.length
    const labelsErr = await registry.executeTool('update_issue', { issue: 'TEAM-42', labels: ['bug'] }, ctx)
    expect(labelsErr.isError).toBe(true)
    expect(labelsErr.text).toContain('label_issue')

    const stateErr = await registry.executeTool('update_issue', { issue: 'TEAM-42', title: 'Skip', state: 'closed' }, ctx)
    expect(stateErr.isError).toBe(true)
    expect(stateErr.text).toContain('Jira')
    expect(stateErr.text).toContain('transition_issue')
    expect(stateErr.text).toContain('view_issue')
    expect(stateErr.text).toContain('Available states: Start Progress, Done')
    expect(vi.mocked(jira.updateWorkItem).mock.calls.length).toBe(callsBeforeGuards)

    // 6. Invalid Jira ref rejected cleanly.
    const badKey = await registry.executeTool('update_issue', { issue: 'not-a-key!', provider: 'jira', title: 'x' }, ctx)
    expect(badKey.isError).toBe(true)
    expect(badKey.text).toContain('Jira issue key')

    // 7. Pre-abort and mid-abort skip updateWorkItem.
    const preAbort = new AbortController()
    preAbort.abort()
    const preAborted = await registry.executeTool(
      'update_issue',
      { issue: 'TEAM-42', title: 'Aborted' },
      makeCtx({ signal: preAbort.signal }),
    )
    expect(preAborted.details).toMatchObject({ aborted: true })

    const midAbort = new AbortController()
    const callsBeforeAbort = vi.mocked(jira.updateWorkItem).mock.calls.length
    vi.mocked(jira.viewWorkItem).mockImplementationOnce(async () => {
      midAbort.abort()
      return makeIssue({ number: 42, key: 'TEAM-42', title: 'Jira ticket' })
    })
    const midAborted = await registry.executeTool(
      'update_issue',
      { issue: 'TEAM-42', title: 'Aborted mid' },
      makeCtx({ signal: midAbort.signal }),
    )
    expect(midAborted.details).toMatchObject({ aborted: true })
    expect(vi.mocked(jira.updateWorkItem).mock.calls.length).toBe(callsBeforeAbort)

    // 8. Disconnected Jira and provider errors (with secret redaction).
    const disconnectedRegistry = new BotToolRegistry()
    registerOpenGitBotTools(disconnectedRegistry, { repos, git, app: makeStubApp(), jira: makeJiraStub(false) })
    const disconnected = await disconnectedRegistry.executeTool('update_issue', { issue: 'TEAM-42', title: 'Nope' }, ctx)
    expect(disconnected.isError).toBe(true)
    expect(disconnected.text).toContain('Jira not configured')

    vi.mocked(jira.updateWorkItem).mockRejectedValueOnce(new Error('HTTP 401 Authorization: Bearer secret-jira-token-12345'))
    const authErr = await registry.executeTool('update_issue', { issue: 'TEAM-42', title: 'Fail' }, ctx)
    expect(authErr.isError).toBe(true)
    expect(authErr.text).not.toContain('secret-jira-token-12345')
    expect(activityLog('bot').at(-1)?.error).not.toContain('secret-jira-token-12345')

    // 9. Summary formatting for Jira keys and numeric IDs.
    const tool = registry.get('update_issue')!
    expect(tool.summarize?.({ issue: 'team-42', title: 'x', assignees: ['ada'] })).toBe('TEAM-42 [title, assignees]')
    expect(tool.summarize?.({ issue: 10042, provider: 'jira', body: '' })).toBe('10042 [body]')
  })

  it('transition_issue transitions Azure and Jira work items with state validation, guidance, auditing, and abort handling', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const gitlab = makeGitLabStub('https://gitlab.com/acme/demo', true)
    const azure = makeAzureStub('dev.azure.com/acme/Proj/_git/demo', true)
    const jira = makeJiraStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github, gitlab, azure, jira })
    const ctx = makeCtx({ botId: 'workflow-bot', botName: 'Workflow Bot' })

    // Tool metadata and summary formatting.
    const entry = registry.get('transition_issue')!
    expect(entry).toMatchObject({
      kind: 'custom',
      name: 'transition_issue',
      label: 'Transition issue',
      category: 'opengit-action',
      approval: 'none',
      readOnlySafe: false,
      mutating: true,
    })
    expect(entry.summarize?.({ issue: 123, repoPath: dir, state: 'Active' })).toBe('#123 state=Active')
    expect(entry.summarize?.({ issue: 'team-7', state: 'Done' })).toBe('TEAM-7 state=Done')

    // 1. Azure transition matches case-insensitively with trimming and audits old -> new state with repoPath.
    const azRes = await registry.executeTool(
      'transition_issue',
      { repoPath: dir, provider: 'azure', issue: '#21', state: '  resolved  ' },
      ctx,
    )
    expect(azRes.isError).toBeFalsy()
    expect(azure.viewIssue).toHaveBeenCalledWith(dir, 21)
    expect(azure.moveWorkItem).toHaveBeenCalledWith(dir, 21, 'Resolved')
    expect(azRes.text).toContain('Transitioned azure issue #21 (Active -> Resolved): Azure work item')
    expect(azRes.text).toContain('Available states: New, Active, Closed')
    expect(azRes.details).toMatchObject({
      provider: 'azure',
      repoPath: dir,
      fromState: 'Active',
      toState: 'Resolved',
      transition: 'Resolved',
      states: ['New', 'Active', 'Closed'],
    })
    const azAudit = activityLog('bot').at(-1)!
    expect(azAudit.scope).toBe('bot')
    expect(azAudit.botId).toBe('workflow-bot')
    expect(azAudit.label).toBe('Bot (Workflow Bot): Transition issue')
    expect(azAudit.repoPath).toBe(path.normalize(dir))
    expect(azAudit.ok).toBe(true)
    expect(azAudit.detail).toContain('#21')
    expect(azAudit.detail).toContain('azure')
    expect(azAudit.detail).toContain('Active -> Resolved')

    // 2. Jira transition auto-detects key without repoPath, matches case-insensitively, returns updated status & remaining states.
    const jiraRes = await registry.executeTool('transition_issue', { issue: 'team-42', state: ' start progress ' }, ctx)
    expect(jiraRes.isError).toBeFalsy()
    expect(jira.viewWorkItem).toHaveBeenCalledWith('TEAM-42')
    expect(jira.transitionWorkItem).toHaveBeenCalledWith('TEAM-42', 'Start Progress')
    expect(jiraRes.text).toContain('Transitioned jira issue TEAM-42 (To Do -> In Progress): Jira ticket')
    expect(jiraRes.text).toContain('Available states: To Do, Done')
    expect(jiraRes.text).toContain('https://acme.atlassian.net/browse/TEAM-42')
    expect(jiraRes.details).toMatchObject({
      provider: 'jira',
      repoPath: null,
      fromState: 'To Do',
      toState: 'In Progress',
      transition: 'Start Progress',
      states: ['To Do', 'Done'],
    })
    const jiraAudit = activityLog('bot').at(-1)!
    expect(jiraAudit.ok).toBe(true)
    expect(jiraAudit.repoPath).toBeNull()
    expect(jiraAudit.detail).toBe('TEAM-42 (jira): To Do -> In Progress')

    // 3. Jira numeric ID works with explicit provider: 'jira' and fails without provider/repoPath.
    const jiraNumeric = await registry.executeTool(
      'transition_issue',
      { issue: 10042, provider: 'jira', state: 'done' },
      ctx,
    )
    expect(jiraNumeric.isError).toBeFalsy()
    expect(jira.viewWorkItem).toHaveBeenLastCalledWith('10042')
    expect(jira.transitionWorkItem).toHaveBeenLastCalledWith('TEAM-42', 'Done')
    expect(jiraNumeric.details).toMatchObject({ fromState: 'In Progress', toState: 'Done', states: ['Reopen'] })

    const jiraNumericNoProvider = await registry.executeTool('transition_issue', { issue: 10042, state: 'Done' }, ctx)
    expect(jiraNumericNoProvider.isError).toBe(true)
    expect(jiraNumericNoProvider.text).toContain('Provide repoPath')

    // 4. Invalid target state error lists available states without calling provider mutation.
    const jiraCallsBeforeMismatch = vi.mocked(jira.transitionWorkItem).mock.calls.length
    const mismatch = await registry.executeTool('transition_issue', { issue: 'TEAM-42', state: 'Archived' }, ctx)
    expect(mismatch.isError).toBe(true)
    expect(mismatch.text).toContain('Archived')
    expect(mismatch.text).toContain('Available states: Reopen')
    expect(vi.mocked(jira.transitionWorkItem).mock.calls.length).toBe(jiraCallsBeforeMismatch)

    // 5. No available states returns clear error with guidance instead of blindly mutating.
    vi.mocked(jira.viewWorkItem).mockResolvedValueOnce(
      makeIssue({ number: 42, key: 'TEAM-42', title: 'Jira ticket', statusName: 'Done', states: [] }),
    )
    const noJiraStates = await registry.executeTool('transition_issue', { issue: 'TEAM-42', state: 'Reopen' }, ctx)
    expect(noJiraStates.isError).toBe(true)
    expect(noJiraStates.text).toContain('No available workflow transitions')
    expect(noJiraStates.text).toContain('Preferences › Jira')
    expect(vi.mocked(jira.transitionWorkItem).mock.calls.length).toBe(jiraCallsBeforeMismatch)

    const azCallsBeforeNoStates = vi.mocked(azure.moveWorkItem).mock.calls.length
    vi.mocked(azure.viewIssue).mockResolvedValueOnce(
      makeIssue({ number: 21, title: 'Azure work item', statusName: 'Resolved', states: [] }),
    )
    const noAzStates = await registry.executeTool(
      'transition_issue',
      { repoPath: dir, provider: 'azure', issue: 21, state: 'Closed' },
      ctx,
    )
    expect(noAzStates.isError).toBe(true)
    expect(noAzStates.text).toContain('No available workflow states')
    expect(vi.mocked(azure.moveWorkItem).mock.calls.length).toBe(azCallsBeforeNoStates)

    // 6. GitHub (auto-detected & explicit) and GitLab (explicit & auto-detected) return guidance to use update_issue.
    const ghAuto = await registry.executeTool('transition_issue', { repoPath: dir, issue: 7, state: 'closed' }, ctx)
    expect(ghAuto.isError).toBe(true)
    expect(ghAuto.text).toContain('GitHub')
    expect(ghAuto.text).toContain('update_issue')
    expect(ghAuto.text).toContain('open')

    const glExplicit = await registry.executeTool(
      'transition_issue',
      { repoPath: dir, provider: 'gitlab', issue: 4, state: 'closed' },
      ctx,
    )
    expect(glExplicit.isError).toBe(true)
    expect(glExplicit.text).toContain('GitLab')
    expect(glExplicit.text).toContain('update_issue')

    // 7. Validation errors: missing state, missing repoPath for Azure, invalid issue/ID, unsupported provider.
    expect((await registry.executeTool('transition_issue', { issue: 'TEAM-42', state: '   ' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('transition_issue', { issue: '', state: 'Done' }, ctx)).isError).toBe(true)
    const missingAzRepo = await registry.executeTool('transition_issue', { provider: 'azure', issue: 21, state: 'Active' }, ctx)
    expect(missingAzRepo.isError).toBe(true)
    expect(missingAzRepo.text).toContain('repoPath')
    const badAzId = await registry.executeTool('transition_issue', { repoPath: dir, provider: 'azure', issue: 0, state: 'Active' }, ctx)
    expect(badAzId.isError).toBe(true)
    expect(badAzId.text).toContain('positive numeric issue number')
    const badJiraId = await registry.executeTool('transition_issue', { provider: 'jira', issue: 'bad!', state: 'Done' }, ctx)
    expect(badJiraId.isError).toBe(true)
    expect(badJiraId.text).toContain('Jira issue key')
    const badProvider = await registry.executeTool('transition_issue', { provider: 'trello', issue: 'c1', state: 'Done' }, ctx)
    expect(badProvider.isError).toBe(true)

    // 8. Provider error propagation (e.g. Jira token error) audited ok:false and never retried.
    const jiraCallsBeforeErr = vi.mocked(jira.transitionWorkItem).mock.calls.length
    vi.mocked(jira.transitionWorkItem).mockRejectedValueOnce(
      new Error('Moving work items requires signing in to Jira with a token in Preferences › Jira.'),
    )
    const jiraErr = await registry.executeTool('transition_issue', { issue: 'TEAM-42', state: 'Reopen' }, ctx)
    expect(jiraErr.isError).toBe(true)
    expect(jiraErr.text).toContain('Preferences › Jira')
    expect(vi.mocked(jira.transitionWorkItem).mock.calls.length).toBe(jiraCallsBeforeErr + 1)
    const errAudit = activityLog('bot').at(-1)!
    expect(errAudit.ok).toBe(false)
    expect(errAudit.error).toContain('Preferences › Jira')

    // 9. Pre-abort and mid-abort skip provider mutation.
    const preAbort = new AbortController()
    preAbort.abort()
    const preAborted = await registry.executeTool(
      'transition_issue',
      { issue: 'TEAM-42', state: 'Reopen' },
      makeCtx({ signal: preAbort.signal }),
    )
    expect(preAborted.details).toMatchObject({ aborted: true })

    const midAbort = new AbortController()
    const azCallsBeforeAbort = vi.mocked(azure.moveWorkItem).mock.calls.length
    vi.mocked(azure.viewIssue).mockImplementationOnce(async (_r, number) => {
      midAbort.abort()
      return makeIssue({ number, statusName: 'Resolved', states: ['Closed'] })
    })
    const midAborted = await registry.executeTool(
      'transition_issue',
      { repoPath: dir, provider: 'azure', issue: 21, state: 'Closed' },
      makeCtx({ signal: midAbort.signal }),
    )
    expect(midAborted.details).toMatchObject({ aborted: true })
    expect(vi.mocked(azure.moveWorkItem).mock.calls.length).toBe(azCallsBeforeAbort)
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

  it('create_pull_request validates inputs, forwards optional fields, handles errors/abort, and audits scope:bot', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx({ botId: 'pr-bot', botName: 'PR Bot' })

    // Parameter validation.
    expect((await registry.executeTool('create_pull_request', { title: 'T', head: 'h', base: 'main' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: '  ', head: 'h', base: 'main' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: '', base: 'main' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: ' ' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main', body: 42 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main', draft: 'yes' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main', reviewers: 'alice' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main', assignees: [1] }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main', labels: [null] }, ctx)).isError).toBe(true)

    clearActivity('bot')

    // Minimal call uses default body: '' and draft: false.
    const minimal = await registry.executeTool(
      'create_pull_request',
      { repoPath: dir, title: 'Minimal PR', head: 'feat/minimal', base: 'main' },
      ctx,
    )
    expect(minimal.isError).toBeFalsy()
    expect(github.createPullRequest).toHaveBeenLastCalledWith(dir, {
      title: 'Minimal PR',
      head: 'feat/minimal',
      base: 'main',
      body: '',
      draft: false,
    })
    expect(minimal.text).toContain('Created GitHub PR #101 [open]: Minimal PR (feat/minimal -> main)')
    expect(minimal.text).toContain('https://github.com/octocat/demo/pull/101')
    expect(minimal.details).toMatchObject({ repoPath: dir, pullRequest: { number: 101, title: 'Minimal PR', draft: false } })

    // Full call forwards body, draft, reviewers, assignees, labels.
    const full = await registry.executeTool(
      'create_pull_request',
      {
        repoPath: dir,
        title: 'Full PR',
        head: 'feat/full',
        base: 'main',
        body: 'Implements feature.',
        draft: true,
        reviewers: ['alice', 'bob', 'Alice'],
        assignees: ['carol'],
        labels: ['enhancement', 'ci'],
      },
      ctx,
    )
    expect(full.isError).toBeFalsy()
    expect(github.createPullRequest).toHaveBeenLastCalledWith(dir, {
      title: 'Full PR',
      head: 'feat/full',
      base: 'main',
      body: 'Implements feature.',
      draft: true,
      reviewers: ['alice', 'bob'],
      assignees: ['carol'],
      labels: ['enhancement', 'ci'],
    })
    expect(full.text).toContain('Created GitHub PR #101 [open, draft]: Full PR')

    // Bot-attributed audit entries.
    const entries = activityLog('bot')
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      scope: 'bot',
      botId: 'pr-bot',
      label: 'Bot (PR Bot): Create pull request',
      repoPath: path.normalize(dir),
      ok: true,
    })
    expect(entries[0]?.detail).toContain('PR #101')
    expect(entries[0]?.detail).toContain('Minimal PR')

    // Disconnected / error propagation.
    vi.mocked(github.connection).mockResolvedValueOnce({ ready: false, reason: 'Sign in required.', slug: 'octocat/demo', login: '' })
    const disconnected = await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main' }, ctx)
    expect(disconnected.isError).toBe(true)
    expect(disconnected.text).toContain('Sign in required.')

    vi.mocked(github.createPullRequest).mockRejectedValueOnce(new Error('Validation Failed: No commits between main and h'))
    const failed = await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main' }, ctx)
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('No commits between main and h')
    expect(activityLog('bot').at(-1)?.ok).toBe(false)

    // Abort handling (pre-aborted and mid-call).
    const preAborted = new AbortController()
    preAborted.abort()
    expect(
      (await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main' }, makeCtx({ signal: preAborted.signal }))).details,
    ).toMatchObject({ aborted: true })

    const midAbort = new AbortController()
    const callsBefore = vi.mocked(github.createPullRequest).mock.calls.length
    vi.mocked(github.connection).mockImplementationOnce(async () => {
      midAbort.abort()
      return { ready: true, reason: '', slug: 'octocat/demo', login: 'ada' }
    })
    const abortMid = await registry.executeTool('create_pull_request', { repoPath: dir, title: 'T', head: 'h', base: 'main' }, makeCtx({ signal: midAbort.signal }))
    expect(abortMid.details).toMatchObject({ aborted: true })
    expect(vi.mocked(github.createPullRequest).mock.calls.length).toBe(callsBefore)
  })

  it('comment_on_pull_request validates inputs, posts comment, returns updated details, handles errors/abort, and audits scope:bot', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx({ botId: 'pr-bot', botName: 'PR Bot' })

    expect((await registry.executeTool('comment_on_pull_request', { number: 12, body: 'hi' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('comment_on_pull_request', { repoPath: dir, number: 0, body: 'hi' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('comment_on_pull_request', { repoPath: dir, number: -1, body: 'hi' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('comment_on_pull_request', { repoPath: dir, number: 12, body: '   ' }, ctx)).isError).toBe(true)

    clearActivity('bot')

    const res = await registry.executeTool(
      'comment_on_pull_request',
      { repoPath: dir, number: 12, body: 'Thanks for the PR!' },
      ctx,
    )
    expect(res.isError).toBeFalsy()
    expect(github.commentOnPullRequest).toHaveBeenCalledWith(dir, 12, 'Thanks for the PR!')
    expect(res.text).toContain('Commented on GitHub PR #12 [open]: Add bot tools')
    expect(res.text).toContain('1 comment')
    expect(res.details).toMatchObject({
      repoPath: dir,
      number: 12,
      pullRequest: { number: 12, comments: [{ body: 'Thanks for the PR!' }] },
    })

    const audit = activityLog('bot')
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      scope: 'bot',
      botId: 'pr-bot',
      label: 'Bot (PR Bot): Comment on pull request',
      repoPath: path.normalize(dir),
      ok: true,
    })

    vi.mocked(github.commentOnPullRequest).mockRejectedValueOnce(new Error('There is no pull request #999 on octocat/demo.'))
    const missing = await registry.executeTool('comment_on_pull_request', { repoPath: dir, number: 999, body: 'hi' }, ctx)
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('#999')
    expect(activityLog('bot').at(-1)?.ok).toBe(false)

    const preAborted = new AbortController()
    preAborted.abort()
    expect(
      (await registry.executeTool('comment_on_pull_request', { repoPath: dir, number: 12, body: 'hi' }, makeCtx({ signal: preAborted.signal }))).details,
    ).toMatchObject({ aborted: true })
  })

  it('review_pull_request enforces body rules per event, submits APPROVE/REQUEST_CHANGES/COMMENT, and audits scope:bot', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx({ botId: 'reviewer-bot', botName: 'Reviewer Bot' })

    const entry = registry.get('review_pull_request')
    expect(entry?.kind).toBe('custom')
    if (entry?.kind === 'custom') {
      expect(entry.tool.description).toMatch(/submitted GitHub review/i)
      expect(entry.tool.description).toMatch(/conversation comment/i)
    }

    // Validation errors: missing/invalid params and required non-empty body for REQUEST_CHANGES & COMMENT.
    expect((await registry.executeTool('review_pull_request', { number: 12, event: 'APPROVE' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('review_pull_request', { repoPath: dir, number: 0, event: 'APPROVE' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'DISMISS' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'APPROVE', body: 123 }, ctx)).isError).toBe(true)
    const missingRcBody = await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'REQUEST_CHANGES' }, ctx)
    expect(missingRcBody.isError).toBe(true)
    expect(missingRcBody.text).toContain('REQUEST_CHANGES')
    const emptyRcBody = await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'REQUEST_CHANGES', body: '   ' }, ctx)
    expect(emptyRcBody.isError).toBe(true)
    const missingCommentBody = await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'COMMENT' }, ctx)
    expect(missingCommentBody.isError).toBe(true)
    expect(missingCommentBody.text).toContain('COMMENT')
    const emptyCommentBody = await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'COMMENT', body: '\n\t' }, ctx)
    expect(emptyCommentBody.isError).toBe(true)

    clearActivity('bot')

    // APPROVE without body passes body: ''.
    const approveBare = await registry.executeTool(
      'review_pull_request',
      { repoPath: dir, number: 12, event: 'APPROVE' },
      ctx,
    )
    expect(approveBare.isError).toBeFalsy()
    expect(github.reviewPullRequest).toHaveBeenLastCalledWith(dir, 12, { event: 'APPROVE', body: '' })
    expect(approveBare.text).toContain('Submitted APPROVE review on GitHub PR #12')
    expect(approveBare.text).toContain('review: APPROVED')

    // APPROVE with body.
    const approveWithBody = await registry.executeTool(
      'review_pull_request',
      { repoPath: dir, number: 12, event: 'APPROVE', body: 'Looks great!' },
      ctx,
    )
    expect(approveWithBody.isError).toBeFalsy()
    expect(github.reviewPullRequest).toHaveBeenLastCalledWith(dir, 12, { event: 'APPROVE', body: 'Looks great!' })

    // REQUEST_CHANGES with body.
    const reqChanges = await registry.executeTool(
      'review_pull_request',
      { repoPath: dir, number: 12, event: 'REQUEST_CHANGES', body: 'Please add unit tests.' },
      ctx,
    )
    expect(reqChanges.isError).toBeFalsy()
    expect(github.reviewPullRequest).toHaveBeenLastCalledWith(dir, 12, {
      event: 'REQUEST_CHANGES',
      body: 'Please add unit tests.',
    })
    expect(reqChanges.text).toContain('Submitted REQUEST_CHANGES review on GitHub PR #12')
    expect(reqChanges.text).toContain('review: CHANGES_REQUESTED')

    // COMMENT with body.
    const commentReview = await registry.executeTool(
      'review_pull_request',
      { repoPath: dir, number: 12, event: 'COMMENT', body: 'Small nit on naming.' },
      ctx,
    )
    expect(commentReview.isError).toBeFalsy()
    expect(github.reviewPullRequest).toHaveBeenLastCalledWith(dir, 12, {
      event: 'COMMENT',
      body: 'Small nit on naming.',
    })
    expect(commentReview.details).toMatchObject({
      repoPath: dir,
      number: 12,
      event: 'COMMENT',
      pullRequest: { number: 12 },
    })

    const audit = activityLog('bot')
    expect(audit).toHaveLength(4)
    expect(audit.map((a) => a.detail)).toEqual([
      'PR #12 (APPROVE)',
      'PR #12 (APPROVE)',
      'PR #12 (REQUEST_CHANGES)',
      'PR #12 (COMMENT)',
    ])
    expect(audit.every((a) => a.scope === 'bot' && a.botId === 'reviewer-bot' && a.ok)).toBe(true)

    // Error propagation & abort.
    vi.mocked(github.reviewPullRequest).mockRejectedValueOnce(new Error('Can not approve your own pull request'))
    const selfApprove = await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'APPROVE' }, ctx)
    expect(selfApprove.isError).toBe(true)
    expect(selfApprove.text).toContain('Can not approve your own pull request')

    const preAborted = new AbortController()
    preAborted.abort()
    expect(
      (await registry.executeTool('review_pull_request', { repoPath: dir, number: 12, event: 'APPROVE' }, makeCtx({ signal: preAborted.signal }))).details,
    ).toMatchObject({ aborted: true })
  })

  it('set_pull_request_state closes/reopens PRs, surfaces merged errors clearly, handles abort, and audits scope:bot', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx({ botId: 'triage-bot', botName: 'Triage Bot' })

    // Parameter validation.
    expect((await registry.executeTool('set_pull_request_state', { number: 12, state: 'closed' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('set_pull_request_state', { repoPath: dir, number: 0, state: 'closed' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('set_pull_request_state', { repoPath: dir, number: 12, state: 'merged' }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('set_pull_request_state', { repoPath: dir, number: 12, state: '' }, ctx)).isError).toBe(true)

    clearActivity('bot')

    const closed = await registry.executeTool('set_pull_request_state', { repoPath: dir, number: 12, state: 'closed' }, ctx)
    expect(closed.isError).toBeFalsy()
    expect(github.setPullRequestState).toHaveBeenLastCalledWith(dir, 12, 'closed')
    expect(closed.text).toContain('Closed GitHub PR #12 [closed]')
    expect(closed.details).toMatchObject({ repoPath: dir, number: 12, state: 'closed', pullRequest: { state: 'closed' } })

    const reopened = await registry.executeTool('set_pull_request_state', { repoPath: dir, number: 12, state: 'open' }, ctx)
    expect(reopened.isError).toBeFalsy()
    expect(github.setPullRequestState).toHaveBeenLastCalledWith(dir, 12, 'open')
    expect(reopened.text).toContain('Reopened GitHub PR #12 [open]')
    expect(reopened.details).toMatchObject({ repoPath: dir, number: 12, state: 'open', pullRequest: { state: 'open' } })

    // Merged PR error surfaces clearly and audits failure.
    github.state.pr = { ...github.state.pr, state: 'merged' }
    const reopenMerged = await registry.executeTool('set_pull_request_state', { repoPath: dir, number: 12, state: 'open' }, ctx)
    expect(reopenMerged.isError).toBe(true)
    expect(reopenMerged.text).toContain('already merged')

    const audit = activityLog('bot')
    expect(audit).toHaveLength(3)
    expect(audit[0]).toMatchObject({ scope: 'bot', botId: 'triage-bot', ok: true, detail: 'PR #12 -> closed' })
    expect(audit[1]).toMatchObject({ scope: 'bot', botId: 'triage-bot', ok: true, detail: 'PR #12 -> open' })
    expect(audit[2]).toMatchObject({ scope: 'bot', botId: 'triage-bot', ok: false })

    const preAborted = new AbortController()
    preAborted.abort()
    expect(
      (await registry.executeTool('set_pull_request_state', { repoPath: dir, number: 12, state: 'closed' }, makeCtx({ signal: preAborted.signal }))).details,
    ).toMatchObject({ aborted: true })
  })

  it('mark_pull_request_ready_for_review promotes drafts, stays idempotent for ready PRs, rejects non-open PRs, and audits scope:bot', async () => {
    const { dir } = await createTestRepo()
    const repos = new RepoManager(() => undefined)
    const git = createGitApi({ repos, onProgress: () => undefined })
    const github = makeGitHubStub(true)
    const registry = new BotToolRegistry()
    registerOpenGitBotTools(registry, { repos, git, app: makeStubApp(), github })
    const ctx = makeCtx({ botId: 'release-bot', botName: 'Release Bot' })

    expect((await registry.executeTool('mark_pull_request_ready_for_review', { number: 12 }, ctx)).isError).toBe(true)
    expect((await registry.executeTool('mark_pull_request_ready_for_review', { repoPath: dir, number: -5 }, ctx)).isError).toBe(true)

    clearActivity('bot')

    // Draft -> ready for review.
    github.state.pr = makePullRequest({ number: 12, state: 'open', draft: true })
    const promoted = await registry.executeTool('mark_pull_request_ready_for_review', { repoPath: dir, number: 12 }, ctx)
    expect(promoted.isError).toBeFalsy()
    expect(github.markPullRequestReadyForReview).toHaveBeenLastCalledWith(dir, 12)
    expect(promoted.text).toContain('GitHub PR #12 is ready for review')
    expect(promoted.details).toMatchObject({
      repoPath: dir,
      number: 12,
      ready: true,
      pullRequest: { number: 12, state: 'open', draft: false },
    })

    // Already ready open PR (idempotent).
    const alreadyReady = await registry.executeTool('mark_pull_request_ready_for_review', { repoPath: dir, number: 12 }, ctx)
    expect(alreadyReady.isError).toBeFalsy()
    expect(alreadyReady.details).toMatchObject({ ready: true })

    // Closed / merged PR rejects cleanly.
    github.state.pr = makePullRequest({ number: 12, state: 'closed', draft: true })
    const closedErr = await registry.executeTool('mark_pull_request_ready_for_review', { repoPath: dir, number: 12 }, ctx)
    expect(closedErr.isError).toBe(true)
    expect(closedErr.text).toContain('not open')

    const audit = activityLog('bot')
    expect(audit).toHaveLength(3)
    expect(audit[0]).toMatchObject({
      scope: 'bot',
      botId: 'release-bot',
      label: 'Bot (Release Bot): Mark pull request ready for review',
      repoPath: path.normalize(dir),
      ok: true,
    })
    expect(audit[2]).toMatchObject({ ok: false })

    const preAborted = new AbortController()
    preAborted.abort()
    expect(
      (await registry.executeTool('mark_pull_request_ready_for_review', { repoPath: dir, number: 12 }, makeCtx({ signal: preAborted.signal }))).details,
    ).toMatchObject({ aborted: true })
  })
})
