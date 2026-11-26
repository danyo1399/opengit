import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { applyGitCredentials, gitCredentialEnv } from '../src/main/gitCredentials'
import {
  apiRoot,
  gitCredentialUrl,
  graphqlUrl,
  issueSearch,
  listIssues,
  listPullRequests,
  listRepositories,
  listForks,
  listOwners,
  createRepository,
  addSshKey,
  addPullRequestExtras,
  reviewPullRequest,
  mergePullRequest,
  setPullRequestState,
  viewPullRequestDetails,
  pullRequestParts,
  checkOf,
  noreplyAvatar,
  commitAvatars,
  repositoryNameFor,
  tokenRequester,
  listWorkflowRuns,
  pollDeviceToken,
  pullRequestSearch,
  requestDeviceCode,
  toGhIssue,
  toGhPullRequest,
  toRepository,
  tokenOwner,
} from '../src/main/githubClient'
import { findPullRequestTemplate, ghRestArgs, parseRepositoryLines, pullRequestCreateArgs, readWorkflowRuns, repositoryListArgs } from '../src/main/github'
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
})

describe('the credential helper, as git runs it', () => {
  let home = ''
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'opengit-credential-'))
    // The user's own helper, which answers for every host.
    writeFileSync(join(home, '.gitconfig'), '[credential]\n\thelper = "!f() { cat >/dev/null; echo username=mine; echo password=from-my-keychain; }; f"\n')
  })
  afterAll(() => rmSync(home, { recursive: true, force: true }))

  /** What `git credential fill` answers for `url`, with the grants given as opengit gives them. */
  const fill = (url: string): Record<string, string> => {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries({ ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...gitCredentialEnv([grant], {}) })) {
      if (value !== undefined) env[key] = value
    }
    const { protocol, host, pathname } = new URL(url)
    const answer = execFileSync('git', ['credential', 'fill'], { env, input: `protocol=${protocol.slice(0, -1)}\nhost=${host}\npath=${pathname.slice(1)}\n\n`, encoding: 'utf8' })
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
})

describe('the GitHub API, asked with a token', () => {
  let server: Server
  let url = ''
  /** What the stand-in was asked: method, path, the Authorization header, and the JSON body. */
  const asked: { method: string; path: string; authorization: string; body: Record<string, unknown> }[] = []
  /** What it answers, by `METHOD path`, or by `graphql` for the GraphQL endpoint. */
  const answers = new Map<string, (body: Record<string, unknown>) => { status?: number; headers?: Record<string, string>; json: unknown }>()

  const readBody = async (request: IncomingMessage): Promise<string> => {
    let text = ''
    for await (const chunk of request) text += String(chunk)
    return text
  }

  beforeAll(async () => {
    server = createServer((request, response) => {
      void readBody(request).then((text) => {
        const path = request.url ?? ''
        let body: Record<string, unknown> = {}
        try {
          body = text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(text))
        } catch {
          body = {}
        }
        asked.push({ method: request.method ?? '', path, authorization: String(request.headers.authorization ?? ''), body })
        const answer = answers.get(path === '/graphql' ? 'graphql' : `${request.method} ${path.split('?')[0]}`)?.(body) ?? { status: 404, json: { message: 'Not Found' } }
        response.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json', ...answer.headers })
        response.end(JSON.stringify(answer.json))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    process.env.OPENGIT_GITHUB_API_URL = url
    process.env.OPENGIT_GITHUB_LOGIN_URL = url
  })
  afterEach(() => {
    asked.length = 0
    answers.clear()
  })
  afterAll(async () => {
    delete process.env.OPENGIT_GITHUB_API_URL
    delete process.env.OPENGIT_GITHUB_LOGIN_URL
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

  it('reads the runs of the REST API as gh prints them', async () => {
    answers.set('GET /repos/octocat/demo/actions/runs', () => ({
      json: {
        workflow_runs: [
          { id: 9, name: 'CI', display_title: 'Answer', status: 'completed', conclusion: 'success', event: 'push', head_branch: 'main', head_sha: 'abc', created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:05:00Z', html_url: 'https://github.com/octocat/demo/actions/runs/9' },
        ],
      },
    }))
    const runs = readWorkflowRuns(await listWorkflowRuns(credential, 'octocat/demo', 20, 'main'))
    expect(runs).toEqual([
      { id: 9, name: 'CI', title: 'Answer', status: 'completed', conclusion: 'success', event: 'push', branch: 'main', sha: 'abc', createdAt: Date.parse('2026-11-01T10:00:00Z'), updatedAt: Date.parse('2026-11-01T10:05:00Z'), url: 'https://github.com/octocat/demo/actions/runs/9' },
    ])
    expect(asked[0].path).toBe('/repos/octocat/demo/actions/runs?per_page=20&branch=main')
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
  })

  it('signs in through the device flow: waits while the code is pending, slows down when told to, and keeps the token', async () => {
    answers.set('POST /login/device/code', (body) => ({ json: { device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900, echoed: body } }))
    let polls = 0
    answers.set('POST /login/oauth/access_token', () => {
      polls += 1
      return { json: polls === 1 ? { error: 'authorization_pending' } : polls === 2 ? { error: 'slow_down', interval: 10 } : { access_token: 'gho_fresh', token_type: 'bearer' } }
    })
    const code = await requestDeviceCode('client-1')
    expect(code.userCode).toBe('ABCD-1234')
    expect(asked[0].body).toEqual({ client_id: 'client-1', scope: 'repo read:org workflow write:public_key' })
    const waits: number[] = []
    const token = await pollDeviceToken('client-1', code, new AbortController().signal, async (ms) => void waits.push(ms))
    expect(token).toBe('gho_fresh')
    expect(waits).toEqual([5000, 5000, 10000])
    expect(asked[1].body).toEqual({ client_id: 'client-1', device_code: 'dev-1', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
  })

  it('says so when the sign-in is declined in the browser, or cancelled', async () => {
    answers.set('POST /login/oauth/access_token', () => ({ json: { error: 'access_denied' } }))
    const code = { deviceCode: 'dev-1', userCode: 'ABCD-1234', verificationUri: '', interval: 0, expiresAt: Date.now() + 60_000 }
    await expect(pollDeviceToken('client-1', code, new AbortController().signal, async () => undefined)).rejects.toThrow('The sign-in was declined in the browser.')
    const abort = new AbortController()
    abort.abort()
    await expect(pollDeviceToken('client-1', code, abort.signal, async () => undefined)).rejects.toThrow('The sign-in was cancelled.')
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
