import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setGitEnv } from '@opengit/core/git'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { applyGitCredentials, gitCredentialEnv, withdrawGitCredential } from '../src/main/gitCredentials'
import type { GitHubAccountStore, StoredGitHubAccount } from '../src/main/githubAccounts'
import {
  apiRoot,
  uploadRoot,
  gitCredentialUrl,
  graphqlUrl,
  issueSearch,
  listIssues,
  listPullRequests,
  listRepositories,
  listForks,
  listOwners,
  createIssue,
  createPullRequest,
  createRepository,
  addSshKey,
  addPullRequestExtras,
  reviewPullRequest,
  mergePullRequest,
  setPullRequestState,
  markPullRequestReadyForReview,
  GitHubRequestError,
  viewPullRequestDetails,
  pullRequestParts,
  checkOf,
  noreplyAvatar,
  commitAvatars,
  repositoryNameFor,
  tokenRequester,
  listWorkflowRuns,
  viewWorkflowRun,
  pollDeviceToken,
  pullRequestSearch,
  refreshOAuthToken,
  requestDeviceCode,
  toGhIssue,
  toGhPullRequest,
  toRepository,
  tokenOwner,
  repositoryAccessError,
  hasGitHubAttachmentUrl,
  resolveGitHubAttachmentUrls,
  updateIssue,
  deleteIssue,
  listIssueEditOptions,
} from '../src/main/githubClient'
import {
  checkStoredTokens,
  createGitHubApi,
  findGitHubAccessHint,
  findPullRequestTemplate,
  findRefusedAccessHint,
  findRefusedSignInHint,
  ghAttachSpec,
  ghRestArgs,
  issueCreateArgs,
  parseRepositoryLines,
  pullRequestCreateArgs,
  readWorkflowRuns,
  repositoryListArgs,
  rewriteBodyForLocalAttachments,
  stopTokenRefreshTimer,
  toWorkflowRunDetails,
} from '../src/main/github'
import { mkdirSync } from 'node:fs'

const grant = { url: 'https://github.com', username: 'ada', token: 'gho_secret' }

describe('gitCredentialEnv', () => {
  it('empties the helper list for the address, then adds the helper, with the token in a variable of its own', () => {
    const env = gitCredentialEnv([grant], {})
    expect(env.GIT_CONFIG_COUNT).toBe('2')
    expect(env.GIT_CONFIG_KEY_0).toBe('credential.https://github.com.helper')
    expect(env.GIT_CONFIG_VALUE_0).toBe('')
    expect(env.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper')
    expect(env.GIT_CONFIG_VALUE_1).toContain('$OPENGIT_GIT_TOKEN_0')
    // The token is never part of the helper's command line.
    expect(env.GIT_CONFIG_VALUE_1).not.toContain('gho_secret')
    expect(env.OPENGIT_GIT_TOKEN_0).toBe('gho_secret')
    expect(env.OPENGIT_GIT_USERNAME_0).toBe('ada')
  })

  it('numbers its config after what the environment already gives git, and leaves that alone', () => {
    const env = gitCredentialEnv([grant, { url: 'https://ghe.example.com/', username: 'ada-at-work', token: 'ghp_work' }], { GIT_CONFIG_COUNT: '1' })
    expect(env.GIT_CONFIG_COUNT).toBe('5')
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined()
    expect(env.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper')
    expect(env.GIT_CONFIG_KEY_3).toBe('credential.https://ghe.example.com.helper')
    expect(env.OPENGIT_GIT_TOKEN_1).toBe('ghp_work')
  })

  it('without a grant, gives nothing and keeps what the environment gives', () => {
    expect(gitCredentialEnv([], {})).toEqual({ GIT_CONFIG_COUNT: undefined })
    expect(gitCredentialEnv([], { GIT_CONFIG_COUNT: '3' })).toEqual({ GIT_CONFIG_COUNT: '3' })
  })

  it('once signed out, removes every variable it set before', () => {
    const calls: Record<string, string | undefined>[] = []
    applyGitCredentials([grant], (env) => calls.push(env), {})
    applyGitCredentials([], (env) => calls.push(env), {})
    expect(Object.keys(calls[1]).sort()).toEqual(Object.keys(calls[0]).sort())
    expect(Object.values(calls[1]).every((value) => value === undefined)).toBe(true)
  })

  it('withdraws a refused token alone, leaving git the other grants and the user its own helpers for that host', () => {
    const calls: Record<string, string | undefined>[] = []
    const work = { url: 'https://ghe.example.com', username: 'ada-at-work', token: 'ghp_work' }
    applyGitCredentials([grant, work], (env) => calls.push(env), {})
    expect(withdrawGitCredential('gho_unknown')).toBe(false)
    expect(withdrawGitCredential('gho_secret')).toBe(true)
    const last = calls.at(-1)!
    expect(last.GIT_CONFIG_KEY_0).toBe('credential.https://ghe.example.com.helper')
    expect(last.GIT_CONFIG_COUNT).toBe('2')
    expect(Object.values(last)).not.toContain('gho_secret')
    // What only the withdrawn grant set is removed.
    expect('GIT_CONFIG_KEY_3' in last && last.GIT_CONFIG_KEY_3 === undefined).toBe(true)
    expect(withdrawGitCredential('gho_secret')).toBe(false)
    applyGitCredentials([], () => undefined, {})
  })
})

describe('the credential helper, as git runs it', () => {
  let home = ''
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'opengit-credential-'))
    // The user's own helper, which answers for every host.
    writeFileSync(join(home, '.gitconfig'), '[credential]\n\thelper = "!f() { cat >/dev/null; echo username=mine; echo password=from-my-keychain; }; f"\n')
  })
  afterAll(() => rmSync(home, { recursive: true, force: true }))

  /** What `git credential fill` answered for `url`, with the grants given as opengit gives them. */
  const fill = (url: string): Record<string, string> => {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries({
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_GLOBAL: undefined,
      GIT_CONFIG_SYSTEM: undefined,
      GIT_CONFIG_PARAMETERS: undefined,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      ...gitCredentialEnv([grant], {}),
    })) {
      if (value !== undefined) env[key] = value
    }
    const { protocol, host, pathname } = new URL(url)
    const answer = execFileSync('git', ['credential', 'fill'], { cwd: home, env, input: `protocol=${protocol.slice(0, -1)}\nhost=${host}\npath=${pathname.slice(1)}\n\n`, encoding: 'utf8' })
    return Object.fromEntries(answer.trim().split('\n').map((line) => line.split('=', 2) as [string, string]))
  }

  it("answers for GitHub with opengit's token instead of the user's own helper", () => {
    const answer = fill('https://github.com/octocat/demo.git')
    expect(answer.username).toBe('ada')
    expect(answer.password).toBe('gho_secret')
  })

  it("leaves every other host to the user's own helper", () => {
    const answer = fill('https://gitlab.com/octocat/demo.git')
    expect(answer.password).toBe('from-my-keychain')
  })

  it('overrides a host-specific GitHub helper such as gh auth git-credential with the active profile token', () => {
    const gitconfig = join(home, '.gitconfig')
    const previous = readFileSync(gitconfig, 'utf8')
    writeFileSync(
      gitconfig,
      `${previous}[credential "https://github.com"]\n\thelper =\n\thelper = "!f() { cat >/dev/null; echo username=other-gh-user; echo password=gho_other; }; f"\n`,
    )
    try {
      const answer = fill('https://github.com/octocat/demo.git')
      expect(answer.username).toBe('ada')
      expect(answer.password).toBe('gho_secret')
    } finally {
      writeFileSync(gitconfig, previous)
    }
  })

  it('overrides a host-specific GitHub helper even when credential.https://github.com.username is also set', () => {
    const gitconfig = join(home, '.gitconfig')
    const previous = readFileSync(gitconfig, 'utf8')
    writeFileSync(
      gitconfig,
      `${previous}[credential "https://github.com"]\n\tusername = other-user\n\thelper =\n\thelper = "!f() { cat >/dev/null; echo username=other-gh-user; echo password=gho_other; }; f"\n`,
    )
    try {
      const answer = fill('https://github.com/octocat/demo.git')
      expect(answer.username).toBe('ada')
      expect(answer.password).toBe('gho_secret')
    } finally {
      writeFileSync(gitconfig, previous)
    }
  })

  it('ignores an inherited GIT_CONFIG_GLOBAL pointing at another helper', () => {
    const hostConfig = join(home, 'host-gitconfig')
    writeFileSync(hostConfig, '[credential]\n\thelper =\n\thelper = "!f() { cat >/dev/null; echo username=host; echo password=leaked-from-host; }; f"\n')
    const previous = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = hostConfig
    try {
      const answer = fill('https://gitlab.com/octocat/demo.git')
      expect(answer.password).toBe('from-my-keychain')
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = previous
    }
  })
})

describe('the GitHub API, asked with a token', () => {
  let server: Server
  let url = ''
  /** What the stand-in was asked: method, path, the Authorization header, content-type, raw bytes, and parsed JSON/form body. */
  const asked: {
    method: string
    path: string
    authorization: string
    contentType: string
    rawBody: Buffer
    body: Record<string, unknown>
  }[] = []
  /** What it answers, by `METHOD path`, or by `graphql` for the GraphQL endpoint. */
  const answers = new Map<
    string,
    (body: Record<string, unknown>, req: { path: string; rawBody: Buffer; contentType: string; authorization: string }) => {
      status?: number
      headers?: Record<string, string>
      json: unknown
    }
  >()

  const readBody = async (request: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    return Buffer.concat(chunks)
  }

  beforeAll(async () => {
    server = createServer((request, response) => {
      void readBody(request).then((rawBody) => {
        const path = request.url ?? ''
        const text = rawBody.toString('utf8')
        let body: Record<string, unknown> = {}
        try {
          body = text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(text))
        } catch {
          body = {}
        }
        const entry = {
          method: request.method ?? '',
          path,
          authorization: String(request.headers.authorization ?? ''),
          contentType: String(request.headers['content-type'] ?? ''),
          rawBody,
          body,
        }
        asked.push(entry)
        const answer =
          answers.get(path === '/graphql' ? 'graphql' : `${request.method} ${path.split('?')[0]}`)?.(body, entry) ?? {
            status: 404,
            json: { message: 'Not Found' },
          }
        response.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json', ...answer.headers })
        response.end(JSON.stringify(answer.json))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    process.env.OPENGIT_GITHUB_API_URL = url
    process.env.OPENGIT_GITHUB_LOGIN_URL = url
    process.env.OPENGIT_GITHUB_UPLOAD_URL = url
  })
  afterEach(() => {
    asked.length = 0
    answers.clear()
  })
  afterAll(async () => {
    delete process.env.OPENGIT_GITHUB_API_URL
    delete process.env.OPENGIT_GITHUB_LOGIN_URL
    delete process.env.OPENGIT_GITHUB_UPLOAD_URL
    await new Promise((resolve) => server.close(resolve))
  })

  const credential = { host: 'github.com', token: 'gho_secret' }

  it('names the API of github.com and of an Enterprise Server, and the address git is given the token for', () => {
    expect(apiRoot('ghe.example.com')).toBe('https://ghe.example.com/api/v3')
    expect(graphqlUrl('ghe.example.com')).toBe('https://ghe.example.com/api/graphql')
    expect(graphqlUrl('github.com')).toBe(`${url}/graphql`)
    expect(gitCredentialUrl('ghe.example.com')).toBe('https://ghe.example.com')
  })

  it('reads whom a token is of, and its scopes; a token GitHub refuses is said to need signing in again', async () => {
    answers.set('GET /user', () => ({ headers: { 'X-OAuth-Scopes': 'repo, read:org, workflow' }, json: { login: 'ada' } }))
    expect(await tokenOwner(credential)).toEqual({ login: 'ada', scopes: ['repo', 'read:org', 'workflow'] })
    expect(asked[0].authorization).toBe('Bearer gho_secret')
    answers.set('GET /user', () => ({ status: 401, json: { message: 'Bad credentials' } }))
    await expect(tokenOwner(credential)).rejects.toThrow(/Sign in again in Preferences/)
  })

  it('lists pull requests from the repository, with the states gh asks for, and the checks of the last commit in the shape gh prints', async () => {
    answers.set('graphql', () => ({
      json: {
        data: {
          repository: {
            pullRequests: {
              nodes: [{ number: 1, title: 'Answer', commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } }],
            },
          },
        },
      },
    }))
    const listed = await listPullRequests(credential, 'octocat/demo', 'closed', '')
    expect(listed[0].statusCheckRollup).toEqual([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }])
    expect(listed[0]).not.toHaveProperty('commits')
    expect(asked[0].body.variables).toEqual({ owner: 'octocat', name: 'demo', states: ['CLOSED', 'MERGED'], first: 50 })
  })

  it("a search goes to GitHub's search, narrowed to the repository and the state", async () => {
    expect(pullRequestSearch('ghe.example.com/octocat/demo', 'merged', ' author:linus ')).toBe('repo:octocat/demo is:pr is:merged author:linus')
    expect(pullRequestSearch('octocat/demo', 'all', '')).toBe('repo:octocat/demo is:pr')
    expect(issueSearch('octocat/demo', { state: 'open', search: 'label:bug', mine: true })).toBe('repo:octocat/demo is:issue is:open assignee:@me label:bug')
    answers.set('graphql', () => ({ json: { data: { search: { nodes: [{ number: 7, title: 'Nothing works', labels: { nodes: [{ name: 'bug' }] }, assignees: { nodes: [] } }, {}] } } } }))
    const listed = await listIssues(credential, 'octocat/demo', 'ada', { state: 'all', search: 'no:assignee', mine: false })
    expect(listed.map((issue) => issue.number)).toEqual([7])
    expect(listed[0].labels).toEqual([{ name: 'bug' }])
    expect((asked[0].body.variables as { q: string }).q).toBe('repo:octocat/demo is:issue no:assignee')
  })

  it('lists the issues assigned to the signed-in user by their login, without a search', async () => {
    answers.set('graphql', () => ({ json: { data: { repository: { issues: { nodes: [] } } } } }))
    await listIssues(credential, 'octocat/demo', 'ada', { state: 'open', search: '', mine: true })
    expect(asked[0].body.variables).toEqual({ owner: 'octocat', name: 'demo', states: ['OPEN'], assignee: 'ada', first: 50 })
  })

  it('reads the GraphQL errors GitHub answers with', async () => {
    answers.set('graphql', () => ({ json: { errors: [{ message: "Could not resolve to a Repository with the name 'octocat/gone'." }] } }))
    await expect(listPullRequests(credential, 'octocat/gone', 'open', '')).rejects.toThrow(/Could not resolve/)
  })

  it('explains organization OAuth restrictions and token access errors when GitHub hides a repository', async () => {
    answers.set('graphql', () => ({ json: { errors: [{ message: "Could not resolve to a Repository with the name 'Cymonz/turborepo'." }] } }))
    const oauthCred = { ...credential, login: 'DanCymonz', method: 'oauth' as const }
    await expect(listPullRequests(oauthCred, 'Cymonz/turborepo', 'open', '')).rejects.toThrow(
      /Could not access "Cymonz\/turborepo" as DanCymonz.*OAuth App access restrictions.*Preferences › GitHub/,
    )

    const tokenCred = { ...credential, login: 'DanCymonz', method: 'token' as const }
    await expect(listPullRequests(tokenCred, 'Cymonz/turborepo', 'open', '')).rejects.toThrow(
      /Could not access "Cymonz\/turborepo" with DanCymonz's token.*Preferences › GitHub/,
    )

    answers.set('GET /repos/Cymonz/turborepo/actions/runs', () => ({ status: 404, json: { message: 'Not Found' } }))
    await expect(listWorkflowRuns(oauthCred, 'Cymonz/turborepo', 20)).rejects.toThrow(/OAuth App access restrictions/)

    answers.set('GET /repos/Cymonz/turborepo/actions/runs', () => ({
      status: 403,
      headers: { 'X-GitHub-SSO': 'required; url=https://github.com/orgs/Cymonz/sso' },
      json: { message: 'Resource protected by organization SAML enforcement.' },
    }))
    await expect(listWorkflowRuns(oauthCred, 'Cymonz/turborepo', 20)).rejects.toThrow(/SAML SSO authorization for "Cymonz"/)

    expect(repositoryAccessError('Cymonz/turborepo', credential)).toBeNull()
  })

  it('produces git HTTPS access hints for OAuth org restrictions and SAML SSO, but skips personal missing repos', () => {
    const accounts = [{ host: 'github.com', login: 'DanCymonz', method: 'oauth' as const }]
    expect(
      findGitHubAccessHint("remote: Repository not found.\nfatal: repository 'https://github.com/Cymonz/turborepo.git/' not found\n", accounts),
    ).toMatch(/OAuth App access restrictions/)
    expect(
      findGitHubAccessHint("remote: Repository not found.\nfatal: repository 'https://DanCymonz@github.com/Cymonz/turborepo.git/' not found\n", accounts),
    ).toMatch(/OAuth App access restrictions/)
    expect(
      findGitHubAccessHint("remote: Repository not found.\nfatal: repository 'https://github.com/DanCymonz/missing.git/' not found\n", accounts),
    ).toBeUndefined()
    expect(
      findGitHubAccessHint(
        "remote: The `Cymonz' organization has enabled or enforced SAML SSO.\nfatal: unable to access 'https://github.com/Cymonz/turborepo.git/': The requested URL returned error: 403\n",
        accounts,
      ),
    ).toMatch(/SAML SSO authorization for "Cymonz"/)
  })

  it('matches refused-token sign-in hints with or without a username in the remote URL and rejects lookalike hosts', () => {
    const refused = [
      { host: 'github.com', login: 'danyo1399' },
      { host: 'ghe.example.com', login: 'ada' },
    ]
    expect(
      findRefusedSignInHint("fatal: could not read Password for 'https://danyo1399@github.com': terminal prompts disabled\n", refused),
    ).toContain('danyo1399 signed in to github.com')
    expect(
      findRefusedSignInHint("fatal: could not read Username for 'https://github.com': terminal prompts disabled\n", refused),
    ).toContain('danyo1399 signed in to github.com')
    expect(
      findRefusedSignInHint("fatal: Authentication failed for 'https://danyo1399@github.com/danyo1399/opengit.git/'\n", refused),
    ).toContain('danyo1399 signed in to github.com')
    expect(
      findRefusedSignInHint("fatal: could not read Password for 'https://ada@ghe.example.com': terminal prompts disabled\n", refused),
    ).toContain('ada signed in to ghe.example.com')
    expect(
      findRefusedSignInHint("fatal: could not read Password for 'https://github.com.evil.com/': terminal prompts disabled\n", refused),
    ).toBeUndefined()
  })

  it('explains refused-token fallback when git fails with 403 or repository not found using another helper', () => {
    const refused = [{ host: 'github.com', login: 'danyo1399' }]
    expect(
      findRefusedAccessHint(
        "remote: Permission to danyo1399/opengit.git denied to DanCymonz.\nfatal: unable to access 'https://github.com/danyo1399/opengit.git/': The requested URL returned error: 403\n",
        refused,
      ),
    ).toContain('danyo1399 signed in to github.com, so git fell back to your own credentials')
    expect(
      findRefusedAccessHint(
        "remote: Repository not found.\nfatal: repository 'https://danyo1399@github.com/danyo1399/opengit.git/' not found\n",
        refused,
      ),
    ).toContain('Preferences › GitHub')
    expect(
      findRefusedAccessHint("fatal: unable to access 'https://gitlab.com/danyo1399/opengit.git/': The requested URL returned error: 403\n", refused),
    ).toBeUndefined()
    expect(
      findRefusedAccessHint("fatal: could not resolve host: github.com\n", refused),
    ).toBeUndefined()
  })

  it('reads the runs of the REST API as gh prints them', async () => {
    answers.set('GET /repos/octocat/demo/actions/runs', () => ({
      json: {
        workflow_runs: [
          {
            id: 9,
            run_number: 48,
            run_attempt: 1,
            name: 'CI',
            display_title: 'Answer',
            status: 'completed',
            conclusion: 'success',
            event: 'push',
            head_branch: 'main',
            head_sha: 'abc',
            actor: { login: 'ada', avatar_url: 'https://example.com/ada.png' },
            run_started_at: '2026-11-01T10:01:00Z',
            created_at: '2026-11-01T10:00:00Z',
            updated_at: '2026-11-01T10:05:00Z',
            html_url: 'https://github.com/octocat/demo/actions/runs/9',
          },
        ],
      },
    }))
    const runs = readWorkflowRuns(await listWorkflowRuns(credential, 'octocat/demo', 20, 'main'))
    expect(runs).toEqual([
      {
        id: 9,
        runNumber: 48,
        attempt: 1,
        name: 'CI',
        title: 'Answer',
        status: 'completed',
        conclusion: 'success',
        event: 'push',
        branch: 'main',
        sha: 'abc',
        actor: 'ada',
        actorAvatarUrl: 'https://example.com/ada.png',
        startedAt: Date.parse('2026-11-01T10:01:00Z'),
        createdAt: Date.parse('2026-11-01T10:00:00Z'),
        updatedAt: Date.parse('2026-11-01T10:05:00Z'),
        url: 'https://github.com/octocat/demo/actions/runs/9',
      },
    ])
    expect(asked[0].path).toBe('/repos/octocat/demo/actions/runs?per_page=20&branch=main')
  })

  it('reads a workflow run and its jobs from the REST API', async () => {
    answers.set('GET /repos/octocat/demo/actions/runs/9', () => ({
      json: {
        id: 9,
        run_number: 48,
        run_attempt: 2,
        name: 'CI',
        display_title: 'Answer',
        status: 'completed',
        conclusion: 'failure',
        event: 'push',
        head_branch: 'main',
        head_sha: 'abc',
        actor: { login: 'ada', avatar_url: 'https://example.com/ada.png' },
        run_started_at: '2026-11-01T10:01:00Z',
        created_at: '2026-11-01T10:00:00Z',
        updated_at: '2026-11-01T10:05:00Z',
        html_url: 'https://github.com/octocat/demo/actions/runs/9',
      },
    }))
    answers.set('GET /repos/octocat/demo/actions/runs/9/jobs', () => ({
      json: {
        jobs: [
          {
            id: 50,
            name: 'test',
            status: 'completed',
            conclusion: 'failure',
            started_at: '2026-11-01T10:01:10Z',
            completed_at: '2026-11-01T10:04:50Z',
            runner_name: 'GitHub Actions 2',
            html_url: 'https://github.com/octocat/demo/actions/runs/9/job/50',
            steps: [{ name: 'Test', number: 1, status: 'completed', conclusion: 'failure', started_at: '2026-11-01T10:02:00Z', completed_at: '2026-11-01T10:04:45Z' }],
          },
        ],
      },
    }))
    const raw = await viewWorkflowRun(tokenRequester(credential), 'octocat/demo', 9)
    const details = toWorkflowRunDetails(raw.run, raw.jobs)
    expect(details.runNumber).toBe(48)
    expect(details.attempt).toBe(2)
    expect(details.actor).toBe('ada')
    expect(details.jobs).toHaveLength(1)
    expect(details.jobs[0]).toMatchObject({ id: 50, name: 'test', runnerName: 'GitHub Actions 2', conclusion: 'failure' })
    expect(details.jobs[0].steps[0]).toMatchObject({ number: 1, name: 'Test', conclusion: 'failure' })
  })

  it('lists every page of the repositories the user can reach, most recently pushed first, and stops at a short page', async () => {
    const repo = (index: number) => ({ full_name: `octocat/repo-${index}`, name: `repo-${index}`, owner: { login: 'octocat' }, clone_url: `https://github.com/octocat/repo-${index}.git`, ssh_url: `git@github.com:octocat/repo-${index}.git` })
    answers.set('GET /user/repos', () => {
      const page = Number(new URL(asked.at(-1)?.path ?? '', 'http://x').searchParams.get('page'))
      return { json: page === 1 ? Array.from({ length: 100 }, (_, index) => repo(index)) : [repo(100), { full_name: 'broken' }] }
    })
    const listed = await listRepositories(credential)
    expect(listed).toHaveLength(101)
    expect(listed[100]).toMatchObject({ fullName: 'octocat/repo-100', httpsUrl: 'https://github.com/octocat/repo-100.git', sshUrl: 'git@github.com:octocat/repo-100.git' })
    expect(asked).toHaveLength(2)
    const query = new URL(asked[0].path, 'http://x').searchParams
    expect(Object.fromEntries(query)).toEqual({ affiliation: 'owner,collaborator,organization_member', sort: 'pushed', direction: 'desc', per_page: '100', page: '1' })
    expect(asked[0].authorization).toBe('Bearer gho_secret')
  })

  it('reads a repository as the REST API lists it, and leaves out one without a name or an address', () => {
    expect(
      toRepository({ full_name: 'acme/site', name: 'site', owner: { login: 'acme' }, description: null, private: true, fork: false, archived: true, pushed_at: '2026-11-01T10:00:00Z', clone_url: 'https://github.com/acme/site.git', ssh_url: 'git@github.com:acme/site.git' }),
    ).toEqual({ fullName: 'acme/site', owner: 'acme', name: 'site', description: '', private: true, fork: false, archived: true, pushedAt: Date.parse('2026-11-01T10:00:00Z'), httpsUrl: 'https://github.com/acme/site.git', sshUrl: 'git@github.com:acme/site.git' })
    expect(toRepository({ full_name: 'acme/site' })).toBeNull()
    expect(toRepository({ clone_url: 'https://github.com/acme/site.git' })).toBeNull()
    expect(toRepository({ full_name: 'acme/site', clone_url: 'https://github.com/acme/site.git', pushed_at: null })?.pushedAt).toBe(0)
  })

  it('lists repositories through gh a line each, on an Enterprise Server by its name, and skips a line that is not one', () => {
    expect(repositoryListArgs('github.com')).not.toContain('--hostname')
    expect(repositoryListArgs('ghe.example.com').slice(0, 4)).toEqual(['api', '--paginate', '--hostname', 'ghe.example.com'])
    const output = [JSON.stringify({ full_name: 'acme/site', clone_url: 'https://github.com/acme/site.git' }), '', 'not json', JSON.stringify({ full_name: 'nameless' })].join('\n')
    expect(parseRepositoryLines(output).map((repo) => repo.fullName)).toEqual(['acme/site'])
  })

  it('reads a pull request with its conversation, reviews, checks by name and the merge methods its repository allows', async () => {
    answers.set('graphql', () => ({
      json: {
        data: {
          repository: {
            mergeCommitAllowed: false,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            pullRequest: {
              number: 4,
              title: 'Answer',
              comments: { nodes: [{ author: { login: 'linus', avatarUrl: 'a.png' }, body: 'Why?', createdAt: '2026-11-01T10:00:00Z', url: 'u' }, { author: null, body: 'hidden', isMinimized: true }] },
              reviews: { nodes: [{ author: { login: 'grace' }, state: 'APPROVED', body: '', submittedAt: '2026-11-02T10:00:00Z', url: 'r' }] },
              reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'Team', name: 'core' } }, { requestedReviewer: { __typename: 'User', login: 'ada' } }] },
              assignees: { nodes: [{ login: 'ada' }] },
              labels: { nodes: [{ name: 'bug' }] },
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://ci/build' },
                            { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: null },
                            { __typename: 'StatusContext', context: 'deploy', state: 'ERROR', targetUrl: 'https://ci/deploy' },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    }))
    const read = await viewPullRequestDetails(tokenRequester(credential), 'octocat/demo', 4)
    expect(read.mergeMethods).toEqual(['squash', 'rebase'])
    expect(asked[0].body.variables).toEqual({ owner: 'octocat', name: 'demo', number: 4 })
    const parts = pullRequestParts(read.node)
    expect(parts.comments).toEqual([{ author: 'linus', authorAvatarUrl: 'a.png', body: 'Why?', createdAt: Date.parse('2026-11-01T10:00:00Z'), url: 'u' }])
    expect(parts.reviews.map((review) => [review.author, review.state])).toEqual([['grace', 'APPROVED']])
    expect(parts.requestedReviewers).toEqual(['core', 'ada'])
    expect(parts.checkRuns).toEqual([
      { name: 'build', status: 'success', url: 'https://ci/build' },
      { name: 'lint', status: 'pending', url: '' },
      { name: 'deploy', status: 'failure', url: 'https://ci/deploy' },
    ])
    expect(parts.assignees).toEqual(['ada'])
    expect(parts.labels).toEqual(['bug'])
  })

  it('reads every outcome of a check', () => {
    const run = (conclusion: string) => checkOf({ __typename: 'CheckRun', name: 'x', status: 'COMPLETED', conclusion })?.status
    expect(['SUCCESS', 'NEUTRAL', 'SKIPPED', 'STALE', 'FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].map(run)).toEqual(['success', 'neutral', 'skipped', 'skipped', 'failure', 'failure', 'failure', 'failure'])
    expect(checkOf({ __typename: 'StatusContext', context: 'ci', state: 'PENDING' })?.status).toBe('pending')
    expect(checkOf({ __typename: 'Other' })).toBeNull()
  })

  it('reviews, merges, closes and adds reviewers, assignees and labels with the requests GitHub takes', async () => {
    for (const key of ['POST /repos/octocat/demo/pulls/4/reviews', 'PUT /repos/octocat/demo/pulls/4/merge', 'PATCH /repos/octocat/demo/pulls/4', 'POST /repos/octocat/demo/pulls/4/requested_reviewers', 'POST /repos/octocat/demo/issues/4/assignees', 'POST /repos/octocat/demo/issues/4/labels']) {
      answers.set(key, () => ({ json: {} }))
    }
    const requester = tokenRequester(credential)
    await reviewPullRequest(requester, 'octocat/demo', 4, { event: 'APPROVE', body: '  ' })
    await reviewPullRequest(requester, 'octocat/demo', 4, { event: 'REQUEST_CHANGES', body: 'Fix it' })
    await mergePullRequest(requester, 'octocat/demo', 4, 'squash')
    await setPullRequestState(requester, 'octocat/demo', 4, 'closed')
    await addPullRequestExtras(requester, 'octocat/demo', 4, { reviewers: ['grace'], assignees: [], labels: ['bug'] })
    expect(asked.map((item) => [item.method, item.path, item.body])).toEqual([
      ['POST', '/repos/octocat/demo/pulls/4/reviews', { event: 'APPROVE' }],
      ['POST', '/repos/octocat/demo/pulls/4/reviews', { event: 'REQUEST_CHANGES', body: 'Fix it' }],
      ['PUT', '/repos/octocat/demo/pulls/4/merge', { merge_method: 'squash' }],
      ['PATCH', '/repos/octocat/demo/pulls/4', { state: 'closed' }],
      ['POST', '/repos/octocat/demo/pulls/4/requested_reviewers', { reviewers: ['grace'] }],
      ['POST', '/repos/octocat/demo/issues/4/labels', { labels: ['bug'] }],
    ])
  })

  it('marks a draft pull request ready for review via GraphQL using a provided node ID', async () => {
    answers.set('graphql', () => ({
      json: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } },
    }))
    await markPullRequestReadyForReview(tokenRequester(credential), 'octocat/demo', 4, 'PR_kwDO123')
    expect(asked).toHaveLength(1)
    expect(asked[0].path).toBe('/graphql')
    expect(String(asked[0].body.query)).toContain('markPullRequestReadyForReview')
    expect(asked[0].body.variables).toEqual({ pullRequestId: 'PR_kwDO123' })
  })

  it('looks up the pull request node ID before marking ready when none is provided', async () => {
    answers.set('graphql', (body) => {
      if (String(body.query).includes('markPullRequestReadyForReview')) {
        return { json: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } } }
      }
      return { json: { data: { repository: { pullRequest: { id: 'PR_lookup_4' } } } } }
    })
    await markPullRequestReadyForReview(tokenRequester(credential), 'octocat/demo', 4)
    expect(asked).toHaveLength(2)
    expect(asked[0].body.variables).toEqual({ owner: 'octocat', name: 'demo', number: 4 })
    expect(String(asked[1].body.query)).toContain('markPullRequestReadyForReview')
    expect(asked[1].body.variables).toEqual({ pullRequestId: 'PR_lookup_4' })
  })

  it('throws a 404 GitHubRequestError when looking up a missing pull request to mark ready', async () => {
    answers.set('graphql', () => ({
      json: { data: { repository: { pullRequest: null } } },
    }))
    await expect(markPullRequestReadyForReview(tokenRequester(credential), 'octocat/demo', 404)).rejects.toSatisfy(
      (error: unknown) => error instanceof GitHubRequestError && error.status === 404,
    )
  })

  it('propagates GraphQL errors when marking a pull request ready for review fails', async () => {
    answers.set('graphql', () => ({
      json: { errors: [{ message: 'Viewer does not have permission.' }] },
    }))
    await expect(markPullRequestReadyForReview(tokenRequester(credential), 'octocat/demo', 4, 'PR_kwDO123')).rejects.toSatisfy(
      (error: unknown) => error instanceof GitHubRequestError && error.message.includes('Viewer does not have permission.'),
    )
  })

  it('deletes an issue via GraphQL by looking up its node ID and invoking deleteIssue', async () => {
    answers.set('graphql', (body) => {
      if (String(body.query).includes('mutation($issueId: ID!)')) {
        return { json: { data: { deleteIssue: { repository: { nameWithOwner: 'octocat/demo' } } } } }
      }
      return { json: { data: { repository: { issue: { id: 'I_kwDOissue7' } } } } }
    })
    await deleteIssue(tokenRequester(credential), 'octocat/demo', 7)
    expect(asked).toHaveLength(2)
    expect(asked[0].path).toBe('/graphql')
    expect(asked[0].body.variables).toEqual({ owner: 'octocat', name: 'demo', number: 7 })
    expect(String(asked[1].body.query)).toContain('deleteIssue(input: { issueId: $issueId })')
    expect(asked[1].body.variables).toEqual({ issueId: 'I_kwDOissue7' })
  })

  it('throws a 404 GitHubRequestError when deleting a missing issue and propagates GraphQL permission errors', async () => {
    answers.set('graphql', () => ({
      json: { data: { repository: { issue: null } } },
    }))
    await expect(deleteIssue(tokenRequester(credential), 'octocat/demo', 404)).rejects.toSatisfy(
      (error: unknown) => error instanceof GitHubRequestError && error.status === 404,
    )

    answers.set('graphql', () => ({
      json: { errors: [{ message: 'Viewer does not have permission to delete issue.' }] },
    }))
    await expect(deleteIssue(tokenRequester(credential), 'octocat/demo', 7, 'I_kwDOissue7')).rejects.toSatisfy(
      (error: unknown) => error instanceof GitHubRequestError && error.message.includes('Viewer does not have permission to delete issue.'),
    )
  })

  it('lists forks and owners, makes a repository under the user or an organisation, and adds an SSH key', async () => {
    const repo = (fullName: string) => ({ full_name: fullName, clone_url: `https://github.com/${fullName}.git`, ssh_url: `git@github.com:${fullName}.git` })
    answers.set('GET /repos/octocat/demo/forks', () => ({ json: [repo('linus/demo'), { full_name: 'broken' }] }))
    answers.set('GET /user', () => ({ json: { login: 'ada' } }))
    answers.set('GET /user/orgs', () => ({ json: [{ login: 'acme' }] }))
    answers.set('POST /user/repos', () => ({ json: repo('ada/notes') }))
    answers.set('POST /orgs/acme/repos', () => ({ json: repo('acme/site') }))
    answers.set('POST /user/keys', () => ({ json: { id: 1 } }))
    const requester = tokenRequester(credential)
    expect((await listForks(requester, 'octocat/demo')).map((item) => item.fullName)).toEqual(['linus/demo'])
    expect(await listOwners(requester)).toEqual([
      { login: 'ada', kind: 'user' },
      { login: 'acme', kind: 'organization' },
    ])
    expect((await createRepository(requester, { owner: 'ada', ownerKind: 'user', name: 'notes', description: 'Mine', private: true })).fullName).toBe('ada/notes')
    expect((await createRepository(requester, { owner: 'acme', ownerKind: 'organization', name: 'site', description: '', private: false })).fullName).toBe('acme/site')
    await addSshKey(requester, { title: 'laptop', key: 'ssh-ed25519 AAAA me@mac\n' })
    const posted = asked.filter((item) => item.method === 'POST').map((item) => [item.path, item.body])
    expect(posted).toEqual([
      ['/user/repos', { name: 'notes', description: 'Mine', private: true, auto_init: false }],
      ['/orgs/acme/repos', { name: 'site', description: '', private: false, auto_init: false }],
      ['/user/keys', { title: 'laptop', key: 'ssh-ed25519 AAAA me@mac' }],
    ])
    expect(asked[0].path).toBe('/repos/octocat/demo/forks?sort=newest&per_page=100')
    expect(repositoryNameFor('  My new repo! ')).toBe('My-new-repo')
  })

  it('surfaces GitHub 422 validation reasons from the errors array on a single line', async () => {
    const prInput = { base: 'main', head: 'feature', title: 'T', body: 'B', draft: false }

    answers.set('POST /repos/octocat/demo/pulls', () => ({
      status: 422,
      json: {
        message: 'Validation Failed',
        errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists\nfor octocat:feature.' }],
      },
    }))
    await expect(createPullRequest(credential, 'octocat/demo', prInput)).rejects.toThrow(
      'GitHub answered 422: A pull request already exists for octocat:feature.',
    )

    answers.set('POST /repos/octocat/demo/pulls', () => ({
      status: 422,
      json: {
        message: 'Validation Failed',
        errors: [{ resource: 'PullRequest', code: 'custom', message: 'No commits between main and feature' }],
      },
    }))
    await expect(createPullRequest(credential, 'octocat/demo', prInput)).rejects.toThrow(
      'GitHub answered 422: No commits between main and feature',
    )

    answers.set('POST /repos/octocat/demo/pulls', () => ({
      status: 422,
      json: {
        message: 'Validation Failed',
        errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }],
      },
    }))
    await expect(createPullRequest(credential, 'octocat/demo', prInput)).rejects.toThrow(
      'GitHub answered 422: Pull request head branch is invalid (make sure it has been pushed to GitHub)',
    )

    answers.set('POST /repos/octocat/demo/pulls', () => ({
      status: 422,
      json: {
        message: 'Validation Failed',
        errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid' }],
      },
    }))
    await expect(createPullRequest(credential, 'octocat/demo', prInput)).rejects.toThrow(
      'GitHub answered 422: Pull request base branch is invalid (make sure it exists on GitHub)',
    )

    answers.set('POST /repos/octocat/demo/pulls', () => ({
      status: 422,
      json: {
        message: 'Validation Failed',
        errors: [
          { resource: 'PullRequest', field: 'body', code: 'custom', message: 'is too long (maximum is 65536 characters)' },
          { resource: 'PullRequest', field: 'title', code: 'missing_field' },
          'Head sha cannot be blank',
        ],
      },
    }))
    await expect(createPullRequest(credential, 'octocat/demo', prInput)).rejects.toThrow(
      'GitHub answered 422: body is too long (maximum is 65536 characters); title is required; Head sha cannot be blank',
    )

    answers.set('POST /user/repos', () => ({
      status: 422,
      json: {
        message: 'Repository creation failed.',
        errors: [
          { resource: 'Repository', field: 'name', code: 'custom', message: 'name already exists on this account' },
          { resource: 'Repository', field: 'slug', code: 'already_exists' },
        ],
      },
    }))
    await expect(
      createRepository(tokenRequester(credential), { owner: 'ada', ownerKind: 'user', name: 'notes', description: '', private: true }),
    ).rejects.toThrow('GitHub answered 422: Repository creation failed: name already exists on this account; slug already exists')

    answers.set('POST /repos/octocat/demo/pulls', () => ({
      status: 422,
      json: { message: 'Validation Failed', errors: [] },
    }))
    await expect(createPullRequest(credential, 'octocat/demo', prInput)).rejects.toThrow('GitHub answered 422: Validation Failed')

    answers.set('POST /repos/octocat/demo/pulls', () => ({
      status: 422,
      json: { message: 'Validation Failed' },
    }))
    await expect(createPullRequest(credential, 'octocat/demo', prInput)).rejects.toThrow('GitHub answered 422: Validation Failed')
  })

  it('finds avatars of noreply addresses without asking, and of others through one of their commits', async () => {
    expect(noreplyAvatar('123+ada@users.noreply.github.com')).toBe('https://avatars.githubusercontent.com/u/123?s=64&v=4')
    expect(noreplyAvatar('ada@users.noreply.github.com')).toBe('https://github.com/ada.png?size=64')
    expect(noreplyAvatar('ada@example.com')).toBeNull()
    answers.set('graphql', () => ({ json: { data: { repository: { a0: { author: { user: { avatarUrl: 'https://avatars/ada' } } }, a1: null } } } }))
    const sha = (digit: string) => digit.repeat(40)
    const found = await commitAvatars(tokenRequester(credential), 'octocat/demo', [
      { email: 'ada@example.com', sha: sha('a') },
      { email: 'gone@example.com', sha: sha('b') },
      { email: 'bad@example.com', sha: 'not-a-sha' },
    ])
    expect(found).toEqual({ 'ada@example.com': 'https://avatars/ada' })
    expect(asked).toHaveLength(1)
    expect(asked[0].body.variables).toEqual({ owner: 'octocat', name: 'demo', o0: sha('a'), o1: sha('b') })
  })

  it('puts what GraphQL answers for an issue in the shape gh prints', () => {
    const issue = toGhIssue({ number: 3, stateReason: null, labels: { nodes: [{ name: 'bug' }] }, assignees: { nodes: [{ login: 'ada' }] }, comments: { nodes: [{ body: 'Hi', author: null }] } })
    expect(issue.stateReason).toBe('')
    expect(issue.assignees).toEqual([{ login: 'ada' }])
    expect(issue.comments).toEqual([{ body: 'Hi', author: null }])
    expect(toGhPullRequest({ number: 1 }).statusCheckRollup).toEqual([])

    const coloredIssue = toGhIssue({
      number: 4,
      labels: { nodes: [{ name: 'bug', color: 'd73a4a' }] },
      assignees: { nodes: [{ login: 'ada', avatarUrl: 'https://avatars/ada' }] },
    })
    expect(coloredIssue.labels).toEqual([{ name: 'bug', color: 'd73a4a' }])
    expect(coloredIssue.assignees).toEqual([{ login: 'ada', avatarUrl: 'https://avatars/ada' }])

    const pr = toGhPullRequest({
      number: 12,
      labels: { nodes: [{ name: 'enhancement', color: 'a2eeef' }] },
      milestone: { title: 'v1.0' },
      assignees: { nodes: [{ login: 'ada', avatarUrl: 'https://avatars/ada' }] },
      reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'linus', avatarUrl: 'https://avatars/linus' } }] },
      latestReviews: { nodes: [{ author: { login: 'grace', avatarUrl: 'https://avatars/grace' }, state: 'APPROVED' }] },
    })
    expect(pr.labels).toEqual([{ name: 'enhancement', color: 'a2eeef' }])
    expect(pr.milestone).toEqual({ title: 'v1.0' })
    expect(pr.assignees).toEqual([{ login: 'ada', avatarUrl: 'https://avatars/ada' }])
    expect(pr.reviewRequests).toEqual([{ __typename: 'User', login: 'linus', avatarUrl: 'https://avatars/linus' }])
    expect(pr.latestReviews).toEqual([{ author: { login: 'grace', avatarUrl: 'https://avatars/grace' }, state: 'APPROVED' }])
  })

  it('resolves private GitHub attachment URLs from bodyHTML in issue/PR bodies, comments, and reviews', () => {
    const uuid1 = '2f6aa922-cae2-48d3-9192-5ba4281b68ab'
    const uuid2 = '7f08a61d-a0db-4488-b5ff-7d1452d7484d'
    const uuid3 = '4f807507-a73d-468e-aa0e-c35f3f7068cc'
    const asset1 = `https://github.com/user-attachments/assets/${uuid1}`
    const asset2 = `https://github.com/octocat/demo/assets/45319227/${uuid2}`
    const asset3 = `https://github.com/user-attachments/assets/${uuid3}`
    const signed1 = `https://private-user-images.githubusercontent.com/45319227/733063624-${uuid1}.png?jwt=tok1&sig=1`
    const signed2 = `https://private-user-images.githubusercontent.com/45319227/733063909-${uuid2}.png?jwt=tok2`
    const signed3 = `https://private-user-images.githubusercontent.com/45319227/733064218-${uuid3}.png?jwt=tok3`

    expect(hasGitHubAttachmentUrl(asset1)).toBe(true)
    expect(hasGitHubAttachmentUrl(asset2)).toBe(true)
    expect(hasGitHubAttachmentUrl('https://example.com/image.png')).toBe(false)

    const body = `<img width="1393" height="505" alt="Shot 1" src="${asset1}" />\n\n![Shot 2](${asset2})`
    const bodyHTML = `<p><img src="${signed1.replace(/&/g, '&amp;')}" alt="Shot 1" /></p><p><img data-canonical-src="${asset2}" src="${signed2}" alt="Shot 2" /></p>`
    const resolved = resolveGitHubAttachmentUrls(body, bodyHTML)
    expect(resolved).toContain(`src="${signed1}"`)
    expect(resolved).toContain(`![Shot 2](${signed2})`)
    expect(resolveGitHubAttachmentUrls(body, null)).toBe(body)
    expect(resolveGitHubAttachmentUrls('No attachments', bodyHTML)).toBe('No attachments')

    const issue = toGhIssue({
      number: 21,
      title: 'Screenshots',
      state: 'OPEN',
      stateReason: null,
      body: `<img src="${asset1}" alt="Issue shot" />`,
      bodyHTML: `<p><img src="${signed1}" /></p>`,
      labels: { nodes: [] },
      assignees: { nodes: [] },
      comments: {
        nodes: [
          {
            author: { login: 'ada' },
            body: `![Comment shot](${asset3})`,
            bodyHTML: `<p><img src="${signed3}" /></p>`,
            createdAt: '2026-12-08T00:00:00Z',
            url: 'https://github.com/octocat/demo/issues/21#issuecomment-1',
          },
        ],
      },
    })
    expect(issue.body).toBe(`<img src="${signed1}" alt="Issue shot" />`)
    expect(issue.comments?.[0].body).toBe(`![Comment shot](${signed3})`)
    expect(issue).not.toHaveProperty('bodyHTML')
    expect(issue.comments?.[0]).not.toHaveProperty('bodyHTML')

    const pr = toGhPullRequest({
      number: 9,
      body: `<img src="${asset1}" />`,
      bodyHTML: `<p><img src="${signed1}" /></p>`,
    })
    expect(pr.body).toBe(`<img src="${signed1}" />`)
    expect(pr).not.toHaveProperty('bodyHTML')

    const parts = pullRequestParts({
      comments: {
        nodes: [
          {
            author: { login: 'ada', avatarUrl: '' },
            body: `<img src="${asset2}" />`,
            bodyHTML: `<p><img src="${signed2}" /></p>`,
            createdAt: '2026-12-08T00:00:00Z',
            url: 'u',
            isMinimized: false,
          },
        ],
      },
      reviews: {
        nodes: [
          {
            author: { login: 'linus', avatarUrl: '' },
            state: 'COMMENTED',
            body: `![Review shot](${asset3})`,
            bodyHTML: `<p><img src="${signed3}" /></p>`,
            submittedAt: '2026-12-08T00:00:00Z',
            url: 'r',
          },
        ],
      },
    })
    expect(parts.comments[0].body).toBe(`<img src="${signed2}" />`)
    expect(parts.reviews[0].body).toBe(`![Review shot](${signed3})`)
  })

  it('updates issue fields via PATCH and lists available labels and assignees sorted', async () => {
    await expect(updateIssue(tokenRequester(credential), 'octocat/demo', 7, { title: '   ' })).rejects.toThrow('Issue title cannot be empty.')
    expect(asked).toHaveLength(0)

    answers.set('PATCH /repos/octocat/demo/issues/7', () => ({ json: { number: 7 } }))
    await updateIssue(tokenRequester(credential), 'octocat/demo', 7, {
      title: '  Updated title  ',
      body: 'Updated body',
      labels: ['bug', 'ui'],
      assignees: ['ada'],
    })
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({
      method: 'PATCH',
      path: '/repos/octocat/demo/issues/7',
      body: { title: 'Updated title', body: 'Updated body', labels: ['bug', 'ui'], assignees: ['ada'] },
    })

    // Empty patch makes no network call.
    await updateIssue(tokenRequester(credential), 'octocat/demo', 7, {})
    expect(asked).toHaveLength(1)

    answers.set('GET /repos/octocat/demo/labels', () => ({
      json: [
        { name: 'enhancement', color: '#a2eeef', description: 'New feature' },
        { name: 'bug', color: 'd73a4a', description: '' },
      ],
    }))
    answers.set('GET /repos/octocat/demo/assignees', () => ({
      json: [
        { login: 'linus', avatar_url: 'https://avatars/linus' },
        { login: 'ada', avatar_url: 'https://avatars/ada' },
      ],
    }))
    const options = await listIssueEditOptions(tokenRequester(credential), 'octocat/demo')
    expect(options).toEqual({
      labels: [
        { name: 'bug', color: 'd73a4a' },
        { name: 'enhancement', color: 'a2eeef', description: 'New feature' },
      ],
      assignees: [
        { id: 'ada', label: 'ada', avatarUrl: 'https://avatars/ada' },
        { id: 'linus', label: 'linus', avatarUrl: 'https://avatars/linus' },
      ],
      singleAssignee: false,
      allowCustomLabels: false,
      allowCustomAssignees: false,
    })

    // Partial failure: assignees forbidden, labels still returned.
    answers.set('GET /repos/octocat/demo/assignees', () => ({ status: 403, json: { message: 'Forbidden' } }))
    expect(await listIssueEditOptions(tokenRequester(credential), 'octocat/demo')).toEqual({
      labels: [
        { name: 'bug', color: 'd73a4a' },
        { name: 'enhancement', color: 'a2eeef', description: 'New feature' },
      ],
      assignees: [],
      singleAssignee: false,
      allowCustomLabels: false,
      allowCustomAssignees: false,
    })
  })

  it('creates an issue with optional labels and assignees and omits empty arrays', async () => {
    answers.set('POST /repos/octocat/demo/issues', () => ({ json: { number: 42 } }))

    expect(await createIssue(credential, 'octocat/demo', { title: 'Plain', body: 'Details' })).toBe(42)
    expect(asked[0].body).toEqual({ title: 'Plain', body: 'Details' })

    expect(
      await createIssue(credential, 'octocat/demo', {
        title: 'With meta',
        body: 'Body',
        labels: ['bug', 'ui'],
        assignees: ['ada'],
      }),
    ).toBe(42)
    expect(asked[1].body).toEqual({ title: 'With meta', body: 'Body', labels: ['bug', 'ui'], assignees: ['ada'] })
  })

  it('uploads staged issue images before creating the issue and embeds returned asset URLs', async () => {
    expect(uploadRoot('github.com')).toBe(url)
    expect(uploadRoot('tenant.ghe.com')).toBe('https://uploads.tenant.ghe.com')
    expect(() => uploadRoot('ghe.example.com')).toThrow(/not supported on GitHub Enterprise Server/i)

    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

    answers.set('GET /repos/octocat/demo', () => ({ json: { id: 12345 } }))
    let uploadIndex = 0
    answers.set('POST /user-attachments/assets', () => {
      uploadIndex += 1
      return { json: { url: `https://github.com/user-attachments/assets/00000000-0000-0000-0000-00000000000${uploadIndex}` } }
    })
    answers.set('POST /repos/octocat/demo/issues', () => ({ json: { number: 77 } }))

    const progressEvents: { phase: string; current: number; total: number; fileName?: string }[] = []
    const createdNumber = await createIssue(
      credential,
      'octocat/demo',
      {
        title: 'Visual bug',
        body: 'Before:\n\n![Login state](attachment:img-1)\n\nAfter.',
        images: [
          { id: 'img-1', name: 'shot1.png', mimeType: 'image/png', data: pngBytes.toString('base64'), alt: 'shot1' },
          { id: 'img-2', name: 'shot2.jpg', mimeType: 'image/jpeg', data: jpgBytes.toString('base64'), alt: 'shot2' },
        ],
      },
      (progress) => progressEvents.push(progress),
    )

    expect(createdNumber).toBe(77)
    expect(progressEvents).toEqual([
      { phase: 'uploading', current: 1, total: 2, fileName: 'shot1.png' },
      { phase: 'uploading', current: 2, total: 2, fileName: 'shot2.jpg' },
      { phase: 'creating', current: 2, total: 2 },
    ])

    expect(asked.map((req) => `${req.method} ${req.path.split('?')[0]}`)).toEqual([
      'GET /repos/octocat/demo',
      'POST /user-attachments/assets',
      'POST /user-attachments/assets',
      'POST /repos/octocat/demo/issues',
    ])

    const firstUpload = asked[1]
    expect(firstUpload.authorization).toBe('Bearer gho_secret')
    expect(firstUpload.contentType).toBe('application/octet-stream')
    expect(firstUpload.rawBody).toEqual(pngBytes)
    expect(new URLSearchParams(firstUpload.path.split('?')[1]).toString()).toBe(
      'name=shot1.png&content_type=image%2Fpng&repository_id=12345',
    )

    const secondUpload = asked[2]
    expect(secondUpload.rawBody).toEqual(jpgBytes)
    expect(new URLSearchParams(secondUpload.path.split('?')[1]).toString()).toBe(
      'name=shot2.jpg&content_type=image%2Fjpeg&repository_id=12345',
    )

    expect(asked[3].body).toEqual({
      title: 'Visual bug',
      body: 'Before:\n\n![Login state](https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001)\n\nAfter.\n\n![shot2](https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000002)',
    })
  })

  it('reports actionable upload errors and does not create an orphan issue when upload fails', async () => {
    const pngBase64 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64').toString('base64')
    answers.set('GET /repos/octocat/demo', () => ({ json: { id: 12345 } }))
    answers.set('POST /repos/octocat/demo/issues', () => ({ json: { number: 999 } }))

    const input = {
      title: 'Broken upload',
      body: '![shot](attachment:img-1)',
      images: [{ id: 'img-1', name: 'shot.png', mimeType: 'image/png', data: pngBase64 }],
    }

    answers.set('POST /user-attachments/assets', () => ({ status: 404, json: { message: 'Not Found' } }))
    await expect(createIssue(credential, 'octocat/demo', input)).rejects.toThrow(/requires write access to the repository/i)

    answers.set('POST /user-attachments/assets', () => ({ status: 413, json: { message: 'Payload Too Large' } }))
    await expect(createIssue(credential, 'octocat/demo', input)).rejects.toThrow(/maximum 10 MB/i)

    answers.set('POST /user-attachments/assets', () => ({ status: 422, json: { message: 'Validation Failed', errors: [{ message: 'Invalid content_type' }] } }))
    await expect(createIssue(credential, 'octocat/demo', input)).rejects.toThrow(/Invalid content_type/)

    answers.set('POST /user-attachments/assets', () => ({ status: 429, json: { message: 'Rate limited' } }))
    await expect(createIssue(credential, 'octocat/demo', input)).rejects.toThrow(/rate limited/i)

    expect(asked.some((req) => req.path.startsWith('/repos/octocat/demo/issues'))).toBe(false)
  })

  it('signs in through the device flow: waits while the code is pending, slows down when told to, and keeps the token', async () => {
    answers.set('POST /login/device/code', (body) => ({ json: { device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900, echoed: body } }))
    let polls = 0
    answers.set('POST /login/oauth/access_token', () => {
      polls += 1
      return {
        json:
          polls === 1
            ? { error: 'authorization_pending' }
            : polls === 2
              ? { error: 'slow_down', interval: 10 }
              : { access_token: 'gho_fresh', refresh_token: 'ghr_fresh', expires_in: 28800, refresh_token_expires_in: 15897600, token_type: 'bearer' },
      }
    })
    const code = await requestDeviceCode('client-1')
    expect(code.userCode).toBe('ABCD-1234')
    expect(asked[0].body).toEqual({ client_id: 'client-1', scope: 'repo read:org workflow write:public_key' })
    const waits: number[] = []
    const before = Date.now()
    const grantResult = await pollDeviceToken('client-1', code, new AbortController().signal, async (ms) => void waits.push(ms))
    const after = Date.now()
    expect(grantResult.token).toBe('gho_fresh')
    expect(grantResult.refreshToken).toBe('ghr_fresh')
    expect(grantResult.expiresAt).toBeGreaterThanOrEqual(before + 28800 * 1000)
    expect(grantResult.expiresAt).toBeLessThanOrEqual(after + 28800 * 1000)
    expect(grantResult.refreshExpiresAt).toBeGreaterThanOrEqual(before + 15897600 * 1000)
    expect(waits).toEqual([5000, 5000, 10000])
    expect(asked[1].body).toEqual({ client_id: 'client-1', device_code: 'dev-1', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
  })

  it('refreshes an expiring OAuth token without a client secret and classifies permanent vs server errors', async () => {
    answers.set('POST /login/oauth/access_token', () => ({
      json: { access_token: 'gho_rotated', refresh_token: 'ghr_rotated', expires_in: 28800, refresh_token_expires_in: 15897600, token_type: 'bearer' },
    }))
    const refreshed = await refreshOAuthToken('client-1', 'ghr_old')
    expect(refreshed.token).toBe('gho_rotated')
    expect(refreshed.refreshToken).toBe('ghr_rotated')
    expect(refreshed.expiresAt).toBeGreaterThan(Date.now())
    expect(asked[0].body).toEqual({ client_id: 'client-1', grant_type: 'refresh_token', refresh_token: 'ghr_old' })
    expect(asked[0].body).not.toHaveProperty('client_secret')

    answers.set('POST /login/oauth/access_token', () => ({ json: { error: 'bad_refresh_token' } }))
    await expect(refreshOAuthToken('client-1', 'ghr_bad')).rejects.toMatchObject({ status: 401, message: expect.stringContaining('Preferences › GitHub') })

    answers.set('POST /login/oauth/access_token', () => ({ status: 500, json: { error: 'server_error' } }))
    await expect(refreshOAuthToken('client-1', 'ghr_old')).rejects.toMatchObject({ status: 500 })
  })

  it('says so when the sign-in is declined in the browser, or cancelled', async () => {
    answers.set('POST /login/oauth/access_token', () => ({ json: { error: 'access_denied' } }))
    const code = { deviceCode: 'dev-1', userCode: 'ABCD-1234', verificationUri: '', interval: 0, expiresAt: Date.now() + 60_000 }
    await expect(pollDeviceToken('client-1', code, new AbortController().signal, async () => undefined)).rejects.toThrow('The sign-in was declined in the browser.')
    const abort = new AbortController()
    abort.abort()
    await expect(pollDeviceToken('client-1', code, abort.signal, async () => undefined)).rejects.toThrow('The sign-in was cancelled.')
  })

  describe('automatic OAuth token refresh through createGitHubApi', () => {
    const memoryStore = (initial: StoredGitHubAccount[] = []): GitHubAccountStore & { items: StoredGitHubAccount[] } => {
      const items = [...initial]
      return {
        items,
        async list() {
          return [...items]
        },
        async save(account) {
          const stored: StoredGitHubAccount = { ...account, encrypted: true }
          const next = [...items.filter((item) => item.host !== account.host), stored]
          items.splice(0, items.length, ...next)
          return stored
        },
        async remove(host) {
          const next = items.filter((item) => item.host !== host)
          items.splice(0, items.length, ...next)
        },
      }
    }

    afterEach(() => {
      stopTokenRefreshTimer()
      createGitHubApi()
      applyGitCredentials([], setGitEnv)
    })

    it('stores refreshToken and expiresAt during device sign-in while stripping secrets from public accounts', async () => {
      answers.set('POST /login/device/code', () => ({
        json: { device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 0, expires_in: 900 },
      }))
      answers.set('POST /login/oauth/access_token', () => ({
        json: { access_token: 'gho_initial', refresh_token: 'ghr_initial', expires_in: 28800, refresh_token_expires_in: 15897600 },
      }))
      answers.set('GET /user', () => ({ headers: { 'X-OAuth-Scopes': 'repo, read:org' }, json: { login: 'ada' } }))

      const store = memoryStore()
      const api = createGitHubApi({ accounts: store })
      await api.startDeviceSignIn()
      const signedIn = await api.finishDeviceSignIn()

      expect(signedIn).toEqual({ host: 'github.com', login: 'ada', method: 'oauth', encrypted: true, scopes: ['repo', 'read:org'] })
      expect(signedIn).not.toHaveProperty('token')
      expect(signedIn).not.toHaveProperty('refreshToken')
      expect(signedIn).not.toHaveProperty('expiresAt')

      expect(store.items).toHaveLength(1)
      expect(store.items[0]).toMatchObject({ host: 'github.com', login: 'ada', token: 'gho_initial', refreshToken: 'ghr_initial' })
      expect(store.items[0].expiresAt).toBeGreaterThan(Date.now())

      const listed = await api.accounts()
      expect(listed.accounts[0]).not.toHaveProperty('token')
      expect(listed.accounts[0]).not.toHaveProperty('refreshToken')
      expect(listed.accounts[0]).not.toHaveProperty('expiresAt')
    })

    it('deduplicates concurrent 401 refreshes into one refresh_token request and retries all callers', async () => {
      let refreshCalls = 0
      answers.set('POST /login/oauth/access_token', () => {
        refreshCalls += 1
        return { json: { access_token: 'gho_refreshed', refresh_token: 'ghr_rotated', expires_in: 28800 } }
      })
      const authed = (handler: () => unknown) => () =>
        asked.at(-1)?.authorization === 'Bearer gho_refreshed' ? { json: handler() } : { status: 401, json: { message: 'Bad credentials' } }
      answers.set('GET /user/repos', authed(() => []))
      answers.set('GET /user', authed(() => ({ login: 'ada' })))
      answers.set('GET /user/orgs', authed(() => []))

      const store = memoryStore([
        { host: 'github.com', login: 'ada', method: 'oauth', scopes: ['repo'], encrypted: true, token: 'gho_expired', refreshToken: 'ghr_1', expiresAt: Date.now() + 60 * 60_000 },
      ])
      const api = createGitHubApi({ accounts: store })

      const [repos, owners] = await Promise.all([api.listRepositories('github.com'), api.listOwners('github.com')])
      expect(repos).toEqual([])
      expect(owners).toEqual([{ login: 'ada', kind: 'user' }])
      expect(refreshCalls).toBe(1)
      expect(store.items[0]).toMatchObject({ token: 'gho_refreshed', refreshToken: 'ghr_rotated' })
    })

    it('proactively refreshes expiring tokens in checkStoredTokens and marks refused only on 401 refresh failure', async () => {
      const store = memoryStore([
        { host: 'github.com', login: 'ada', method: 'oauth', scopes: ['repo'], encrypted: true, token: 'gho_due', refreshToken: 'ghr_due', expiresAt: Date.now() + 60_000 },
      ])
      const api = createGitHubApi({ accounts: store })

      // Transient 500 during refresh leaves the account usable (not refused).
      answers.set('POST /login/oauth/access_token', () => ({ status: 500, json: { error: 'server_error' } }))
      expect(await checkStoredTokens()).toBe(false)
      expect((await api.accounts()).accounts[0].refused).toBeUndefined()

      // Successful refresh rotates both tokens and reports true.
      answers.set('POST /login/oauth/access_token', () => ({
        json: { access_token: 'gho_new', refresh_token: 'ghr_new', expires_in: 28800 },
      }))
      expect(await checkStoredTokens()).toBe(true)
      expect(store.items[0]).toMatchObject({ token: 'gho_new', refreshToken: 'ghr_new' })
      expect((await api.accounts()).accounts[0].refused).toBeUndefined()

      // Force token due again and fail refresh with bad_refresh_token -> marked refused.
      store.items[0] = { ...store.items[0], expiresAt: Date.now() - 1000 }
      answers.set('POST /login/oauth/access_token', () => ({ json: { error: 'bad_refresh_token' } }))
      expect(await checkStoredTokens()).toBe(true)
      expect((await api.accounts()).accounts[0].refused).toBe(true)
    })
  })
})

describe('pull requests through gh, and the template', () => {
  it('asks gh api for the REST path, on an Enterprise Server by its name, with a body on standard input', () => {
    expect(ghRestArgs('github.com', 'POST', '/repos/o/r/pulls/1/reviews', true)).toEqual(['api', '--method', 'POST', 'repos/o/r/pulls/1/reviews', '--input', '-'])
    expect(ghRestArgs('ghe.example.com', 'GET', '/user/orgs', false)).toEqual(['api', '--method', 'GET', '--hostname', 'ghe.example.com', 'user/orgs'])
  })

  it('gives gh the reviewers, assignees and labels of a new pull request', () => {
    const args = pullRequestCreateArgs('o/r', { base: 'main', head: 'feature', title: 'T', body: 'B', draft: true, reviewers: ['grace', 'acme/core'], assignees: ['ada'], labels: ['bug'] })
    expect(args.slice(-9)).toEqual(['--draft', '--reviewer', 'grace', '--reviewer', 'acme/core', '--assignee', 'ada', '--label', 'bug'])
  })

  it('gives gh the labels, assignees, and attachments of a new issue only when provided', () => {
    expect(issueCreateArgs('o/r', { title: 'Bug', body: 'Details' })).toEqual(['issue', 'create', '--repo', 'o/r', '--title', 'Bug', '--body', 'Details'])
    expect(issueCreateArgs('o/r', { title: 'Bug', body: 'Details', labels: ['bug', 'ui'], assignees: ['ada'] }, ['/tmp/shot.png#Login screen'])).toEqual([
      'issue',
      'create',
      '--repo',
      'o/r',
      '--title',
      'Bug',
      '--body',
      'Details',
      '--label',
      'bug',
      '--label',
      'ui',
      '--assignee',
      'ada',
      '--attach',
      '/tmp/shot.png#Login screen',
    ])
    expect(ghAttachSpec('/tmp/a.png', 'Bug #1\nview')).toBe('/tmp/a.png#Bug 1 view')
    expect(rewriteBodyForLocalAttachments('Look: ![alt](attachment:img-1)', [{ id: 'img-1', filePath: '/tmp/a.png' }])).toBe(
      'Look: ![alt](/tmp/a.png)',
    )
  })

  it('finds the template where GitHub looks, whatever the case of its name, and none where there is none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opengit-template-'))
    try {
      expect(await findPullRequestTemplate(root)).toBe('')
      mkdirSync(join(root, '.github', 'PULL_REQUEST_TEMPLATE'), { recursive: true })
      writeFileSync(join(root, '.github', 'PULL_REQUEST_TEMPLATE', 'b.md'), 'second')
      writeFileSync(join(root, '.github', 'PULL_REQUEST_TEMPLATE', 'a.md'), 'first')
      expect(await findPullRequestTemplate(root)).toBe('first')
      writeFileSync(join(root, 'PULL_REQUEST_TEMPLATE.md'), 'root')
      expect(await findPullRequestTemplate(root)).toBe('root')
      writeFileSync(join(root, '.github', 'Pull_Request_Template.md'), '## Why\n')
      expect(await findPullRequestTemplate(root)).toBe('## Why\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
