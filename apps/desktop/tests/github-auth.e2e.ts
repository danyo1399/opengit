import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  await Promise.all(closers.splice(0).map((close) => close()))
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const bodyOf = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

/** The tokens the stand-in for GitHub accepts: the one the device flow hands out, and one pasted. */
const DEVICE_TOKEN = 'gho_from_the_device_flow'
const PASTED_TOKEN = 'ghp_pasted_by_hand'

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const pullRequest = (number: number, title: string, author: string, extra: Record<string, unknown> = {}) => ({
  number,
  title,
  state: 'OPEN',
  isDraft: false,
  author: { login: author, avatarUrl: '' },
  headRefName: `branch-${number}`,
  headRefOid: String(number).repeat(40),
  headRepository: { name: 'demo' },
  headRepositoryOwner: { login: 'octocat' },
  isCrossRepository: false,
  baseRefName: 'main',
  reviewDecision: 'REVIEW_REQUIRED',
  mergeable: 'MERGEABLE',
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  createdAt: ago(300),
  updatedAt: ago(20),
  url: `https://github.com/octocat/demo/pull/${number}`,
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] },
  ...extra,
})
const ISSUE = {
  number: 7,
  title: 'Nothing works',
  state: 'OPEN',
  stateReason: null,
  author: { login: 'linus', avatarUrl: '' },
  url: 'https://github.com/octocat/demo/issues/7',
  createdAt: ago(400),
  updatedAt: ago(50),
  labels: { nodes: [{ name: 'bug' }] },
  assignees: { nodes: [{ login: 'ada' }] },
}

/**
 * A stand-in for github.com: its sign-in pages for the device flow, and its
 * API, answering as GitHub would about octocat/demo for "ada". It writes down
 * every request, and refuses one without a token it handed out.
 */
async function standInGitHub() {
  const asked: { method: string; path: string; authorization: string; query: string; variables: Record<string, unknown>; body: Record<string, unknown> }[] = []
  /** What `/user/repos` lists, as the REST API does. */
  const repositories: Record<string, unknown>[] = []
  /** What is made with `POST /user/repos`: its address to clone, by name. */
  const created = new Map<string, string>()
  /** What has been done to issues, by number, as GitHub would keep it. */
  const issueMap = new Map<
    number,
    {
      title: string
      body: string
      bodyHTML: string
      state: string
      labels: { name: string; color?: string }[]
      assignees: { login: string; avatarUrl?: string }[]
      comments: Record<string, unknown>[]
    }
  >()
  const labelCatalog = [
    { name: 'bug', color: 'd73a4a', description: 'Something is broken' },
    { name: 'enhancement', color: 'a2eeef', description: 'New feature' },
    { name: 'ui', color: '0e8a16', description: 'User interface' },
  ]
  const issueOf = (number: number) => {
    if (!issueMap.has(number)) {
      issueMap.set(number, {
        title: ISSUE.title,
        body: 'Initial issue body.',
        bodyHTML: '<p>Initial issue body.</p>',
        state: 'OPEN',
        labels: [{ name: 'bug', color: 'd73a4a' }],
        assignees: [{ login: 'ada', avatarUrl: '' }],
        comments: [],
      })
    }
    return issueMap.get(number)!
  }
  const issueDetails = (number: number) => {
    const current = issueOf(number)
    return {
      ...ISSUE,
      number,
      title: current.title,
      state: current.state,
      body: current.body,
      bodyHTML: current.bodyHTML,
      labels: { nodes: current.labels },
      assignees: { nodes: current.assignees },
      comments: { nodes: current.comments },
    }
  }
  /** What has been done to the pull requests, by number, as GitHub would keep it. */
  const said = new Map<number, { title?: string; isDraft?: boolean; comments: Record<string, unknown>[]; reviews: Record<string, unknown>[]; state: string; checks: Record<string, unknown>[] }>()
  const of = (number: number) => {
    if (!said.has(number)) {
      said.set(number, {
        comments: [{ author: { login: 'linus', avatarUrl: '' }, body: 'Looks fine to me.', createdAt: ago(30), url: 'https://github.com/octocat/demo/pull/1#c1', isMinimized: false }],
        reviews: [],
        state: 'OPEN',
        checks: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/octocat/demo/actions/runs/1' }],
      })
    }
    return said.get(number)!
  }
  const details = (number: number) => {
    const base =
      number === 1
        ? pullRequest(1, 'Answer the question', 'ada')
        : pullRequest(2, 'Rewrite everything', 'linus', { isDraft: true })
    const current = of(number)
    return {
      ...base,
      id: `PR_${number}`,
      ...(current.title ? { title: current.title } : {}),
      isDraft: current.isDraft ?? base.isDraft,
      state: current.state,
      body: 'This answers **the question**.',
      comments: { nodes: current.comments },
      reviews: { nodes: current.reviews },
      reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'grace' } }] },
      assignees: { nodes: [{ login: 'ada' }] },
      labels: { nodes: [{ name: 'bug' }] },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: current.checks } } } }] },
    }
  }
  let approved = false
  let failNextDetails = false
  let failNextMarkReady: string | null = null
  let allowedMergeMethods = { merge: true, squash: true, rebase: false }
  /** Tokens revoked since they were handed out, which are refused as GitHub refuses them. */
  const revoked = new Set<string>()
  const server = createServer((request, response) => {
    void bodyOf(request).then((raw) => {
      const text = raw.toString('utf8')
      const url = request.url ?? ''
      const json = (status: number, value: unknown, headers: Record<string, string> = {}): void => {
        response.writeHead(status, { 'Content-Type': 'application/json', ...headers })
        response.end(JSON.stringify(value))
      }
      if (url === '/login/device/code') return json(200, { device_code: 'device-1', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', interval: 1, expires_in: 900 })
      // Waits for the user, until the test says they have approved the code in the browser.
      if (url === '/login/oauth/access_token') return json(200, approved ? { access_token: DEVICE_TOKEN, token_type: 'bearer', scope: 'repo,read:org,workflow' } : { error: 'authorization_pending' })
      const authorization = String(request.headers.authorization ?? '')
      const parsed = text.startsWith('{') ? (JSON.parse(text) as { query?: string; variables?: Record<string, unknown> } & Record<string, unknown>) : {}
      const method = request.method ?? 'GET'
      asked.push({ method, path: url, authorization, query: parsed.query ?? '', variables: parsed.variables ?? {}, body: parsed })
      const bearer = authorization.replace(/^Bearer /, '')
      if ((bearer !== DEVICE_TOKEN && bearer !== PASTED_TOKEN) || revoked.has(bearer)) return json(401, { message: 'Bad credentials' })
      if (url === '/user') return json(200, { login: 'ada' }, { 'X-OAuth-Scopes': 'repo, read:org, workflow' })
      if (url.startsWith('/user/repos?')) return json(200, new URL(url, 'http://localhost').searchParams.get('page') === '1' ? repositories : [])
      if (url.startsWith('/user/orgs')) return json(200, [{ login: 'acme' }])
      if (url === '/user/keys' && method === 'POST') return json(201, { id: 1, title: parsed.title, key: parsed.key })
      if ((url === '/user/repos' || url === '/orgs/acme/repos') && method === 'POST') {
        const owner = url === '/user/repos' ? 'ada' : 'acme'
        const name = String(parsed.name)
        return json(201, { full_name: `${owner}/${name}`, name, owner: { login: owner }, private: parsed.private, clone_url: created.get(name) ?? `https://github.com/${owner}/${name}.git`, ssh_url: `git@github.com:${owner}/${name}.git` })
      }
      if (url.startsWith('/repos/octocat/demo/forks')) return json(200, [{ full_name: 'linus/demo', name: 'demo', owner: { login: 'linus' }, clone_url: 'https://github.com/linus/demo.git', ssh_url: 'git@github.com:linus/demo.git' }])
      if (url.startsWith('/repos/octocat/demo/labels') && method === 'GET') return json(200, labelCatalog)
      if (url.startsWith('/repos/octocat/demo/assignees') && method === 'GET') {
        return json(200, [
          { login: 'ada', avatar_url: '' },
          { login: 'grace', avatar_url: '' },
          { login: 'linus', avatar_url: '' },
        ])
      }
      const acting = /^\/repos\/octocat\/demo\/(issues|pulls)\/(\d+)(\/\w+)?$/.exec(url)
      if (acting && method !== 'GET') {
        const number = Number(acting[2])
        if (acting[1] === 'issues' && method === 'PATCH' && !acting[3]) {
          const item = issueOf(number)
          if (typeof parsed.title === 'string') item.title = parsed.title
          if (typeof parsed.body === 'string') {
            item.body = parsed.body
            item.bodyHTML = `<p>${parsed.body}</p>`
          }
          if (Array.isArray(parsed.labels)) {
            item.labels = parsed.labels
              .filter((name): name is string => typeof name === 'string')
              .map((name) => {
                const found = labelCatalog.find((entry) => entry.name === name)
                return found ? { name: found.name, color: found.color } : { name }
              })
          }
          if (Array.isArray(parsed.assignees)) {
            item.assignees = parsed.assignees
              .filter((login): login is string => typeof login === 'string')
              .map((login) => ({ login, avatarUrl: '' }))
          }
          if (parsed.state) item.state = parsed.state === 'closed' ? 'CLOSED' : 'OPEN'
          return json(200, {})
        }
        const pr = of(number)
        if (acting[3] === '/comments') pr.comments.push({ author: { login: 'ada', avatarUrl: '' }, body: parsed.body, createdAt: new Date().toISOString(), url: 'u', isMinimized: false })
        if (acting[3] === '/reviews') pr.reviews.push({ author: { login: 'ada', avatarUrl: '' }, state: parsed.event === 'APPROVE' ? 'APPROVED' : parsed.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED', body: parsed.body ?? '', submittedAt: new Date().toISOString(), url: 'r' })
        if (acting[3] === '/merge') pr.state = 'MERGED'
        if (!acting[3] && parsed.state) pr.state = parsed.state === 'closed' ? 'CLOSED' : 'OPEN'
        return json(200, {})
      }
      if (url !== '/graphql') return json(404, { message: 'Not Found' })
      const query = parsed.query ?? ''
      if (query.includes('issue(number')) {
        if (failNextDetails) {
          failNextDetails = false
          return json(500, { message: 'Temporary failure' })
        }
        const number = Number(parsed.variables?.number)
        return json(200, { data: { repository: { issue: issueDetails(number) } } })
      }
      if (query.includes('markPullRequestReadyForReview')) {
        if (failNextMarkReady) {
          const message = failNextMarkReady
          failNextMarkReady = null
          return json(200, { errors: [{ message }] })
        }
        const pullRequestId = String(parsed.variables?.pullRequestId ?? '')
        const match = /^PR_(\d+)$/.exec(pullRequestId)
        if (!match) return json(200, { errors: [{ message: `Unknown pull request id: ${pullRequestId}` }] })
        of(Number(match[1])).isDraft = false
        return json(200, { data: { markPullRequestReadyForReview: { pullRequest: { id: pullRequestId, isDraft: false } } } })
      }
      if (query.includes('pullRequest(number')) {
        if (failNextDetails) {
          failNextDetails = false
          return json(500, { message: 'Temporary failure' })
        }
        const number = Number(parsed.variables?.number)
        return json(200, {
          data: {
            repository: {
              mergeCommitAllowed: allowedMergeMethods.merge,
              squashMergeAllowed: allowedMergeMethods.squash,
              rebaseMergeAllowed: allowedMergeMethods.rebase,
              pullRequest: details(number),
            },
          },
        })
      }
      if (query.includes('object(oid')) return json(200, { data: { repository: { a0: { author: { user: { avatarUrl: 'https://avatars.example/ada.png' } } } } } })
      if (query.includes('pullRequests(')) {
        return json(200, {
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  pullRequest(1, 'Answer the question', 'ada', { isDraft: said.get(1)?.isDraft ?? false }),
                  pullRequest(2, 'Rewrite everything', 'linus', { isDraft: said.get(2)?.isDraft ?? true }),
                ],
              },
            },
          },
        })
      }
      if (query.includes('search(')) {
        const q = String(parsed.variables?.q ?? '')
        return json(200, { data: { search: { nodes: q.includes('review-requested:@me') ? [{ number: 2 }] : [] } } })
      }
      if (query.includes('issues(')) {
        const current = issueOf(7)
        return json(200, {
          data: {
            repository: {
              issues: {
                nodes: [
                  {
                    ...ISSUE,
                    title: current.title,
                    state: current.state,
                    labels: { nodes: current.labels },
                    assignees: { nodes: current.assignees },
                  },
                ],
              },
            },
          },
        })
      }
      return json(200, { data: { repository: null } })
    })
  })
  const url = await listen(server)
  return {
    url,
    asked,
    repositories,
    created,
    revoked,
    approve: () => void (approved = true),
    pullRequest: of,
    issue: issueOf,
    failNextDetails: () => void (failNextDetails = true),
    failNextMarkReady: (message: string) => void (failNextMarkReady = message),
    setAllowedMergeMethods: (next: { merge: boolean; squash: boolean; rebase: boolean }) => void (allowedMergeMethods = next),
  }
}

/**
 * A git server over smart HTTP, as GitHub's is: `git http-backend` serving the
 * bare repositories under `root`, to whoever gives `user` and `token` with
 * basic authentication, and a 401 to anyone else, as GitHub answers.
 */
async function serveGitOverHttp(root: string, user: string, token: string) {
  const refused: string[] = []
  /** What each refused request gave, as `user:token`; empty for none, as git's first request gives. */
  const refusedWith: string[] = []
  /** The username and token pairs let in, as `user:token`; another can be let in, or this one shut out. */
  const accepted = new Set([`${user}:${token}`])
  const server = createServer((request, response) => {
    const given = Buffer.from(String(request.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8')
    if (!accepted.has(given)) {
      refused.push(request.url ?? '')
      refusedWith.push(given)
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }).end()
      return
    }
    const address = new URL(request.url ?? '/', 'http://localhost')
    const backend = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: address.pathname,
        QUERY_STRING: address.search.slice(1),
        REQUEST_METHOD: request.method ?? 'GET',
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
        ...(request.headers['content-length'] ? { CONTENT_LENGTH: request.headers['content-length'] } : {}),
        GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''),
        // Who pushes, without which `git http-backend` takes no push.
        REMOTE_USER: user,
        REMOTE_ADDR: '127.0.0.1',
      },
    })
    request.pipe(backend.stdin)
    // What a CGI program writes: its headers, a blank line, then the body.
    let head = Buffer.alloc(0)
    let started = false
    backend.stdout.on('data', (chunk: Buffer) => {
      if (started) return void response.write(chunk)
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      started = true
      const headers: Record<string, string> = {}
      let status = 200
      for (const line of head.subarray(0, end).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':')
        const name = line.slice(0, colon).trim()
        const value = line.slice(colon + 1).trim()
        if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10)
        else headers[name] = value
      }
      response.writeHead(status, headers)
      response.write(head.subarray(end + 4))
    })
    backend.on('close', () => response.end())
  })
  const url = await listen(server)
  return { url, refused, refusedWith, accepted }
}

/** A script in the place of `gh`, signed in nowhere, that writes down whatever it is asked. */
async function signedOutGh(f: Fixture): Promise<string> {
  await fs.mkdir(f.path('bin'), { recursive: true })
  await fs.writeFile(path.join(f.path('bin'), 'gh'), `#!/bin/sh\necho "gh $*" >> '${f.path('gh.log')}'\necho 'You are not logged into any GitHub hosts.' >&2\nexit 1\n`, { mode: 0o755 })
  return f.path('bin')
}

const openGitHubPreferences = async (page: Page): Promise<void> => {
  await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: 'GitHub', exact: true }).click()
  await page.getByTestId('preferences-github').waitFor()
}

/** The upstream of a branch, or empty while it has none. */
const upstreamOf = (f: Fixture, branch: string): string => {
  try {
    return f.git(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]).trim()
  } catch {
    return ''
  }
}

const invoke = (page: Page, method: string, args: unknown[]) => page.evaluate(([name, rest]) => window.opengit.invoke(name, rest), [method, args] as const)

describe('signing in to GitHub in Preferences, instead of with the gh CLI', () => {
  test('signs in through the browser with the device flow, then lists pull requests and issues with the token alone, and signs out', async () => {
    const github = await standInGitHub()
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    const bin = await signedOutGh(fixture)
    app = await launchApp({
      openPath: fixture.dir,
      path: bin,
      env: { OPENGIT_GITHUB_API_URL: github.url, OPENGIT_GITHUB_LOGIN_URL: github.url, OPENGIT_GITHUB_CLIENT_ID: 'opengit-test-client' },
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    // Neither signed in here nor with gh: the panel says where to sign in once expanded.
    await ensureSectionOpen(page, 'pull-requests')
    await page.locator('[data-section="pull requests"]').getByText(/Sign in to GitHub in Preferences › GitHub/).waitFor()

    await openGitHubPreferences(page)
    await page.getByTestId('preferences-github').getByText('Not signed in').waitFor()
    await page.getByRole('button', { name: 'Sign in with GitHub…' }).click()
    // The code to enter is shown, and GitHub's page for it opened in the browser.
    const code = page.getByTestId('github-device-code')
    await code.getByText('WDJB-MJHT').waitFor()
    await waitFor(
      () => fs.readFile(path.join(app!.userDataDir, 'opened-links.txt'), 'utf8').catch(() => ''),
      (links) => links.includes('https://github.com/login/device'),
      'the device page to be opened',
    )
    // Approved in the browser: the account is signed in.
    github.approve()
    const account = page.getByTestId('github-account-github.com')
    await account.waitFor()
    expect(await page.getByTestId('preferences-github').innerText()).toContain('ada')
    expect(await page.getByTestId('preferences-github').innerText()).toContain('signed in through the browser')
    await code.waitFor({ state: 'detached' })

    // Kept encrypted where the OS has a keychain; never otherwise in the settings.
    const stored = await fs.readFile(path.join(app.userDataDir, 'github-accounts.json'), 'utf8')
    expect(stored.includes(DEVICE_TOKEN)).toBe(!stored.includes('tokenEncrypted'))
    expect(await fs.readFile(path.join(app.userDataDir, 'settings.json'), 'utf8').catch(() => '')).not.toContain(DEVICE_TOKEN)

    // Back in the repository, the pull requests and the issue come from the API, asked with the token.
    await page.getByRole('tab', { name: 'repo' }).click()
    await ensureSectionOpen(page, 'pull-requests')
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('pull-request-1').waitFor()
    expect(await page.getByTestId('pull-request-2').innerText()).toContain('Rewrite everything')
    await page.getByTestId('pull-request-2').getByRole('img', { name: 'Waiting for your review' }).waitFor()
    await page.getByTestId('issue-7').waitFor()
    const graphql = github.asked.filter((item) => item.path === '/graphql')
    expect(graphql.length).toBeGreaterThan(0)
    expect(graphql.every((item) => item.authorization === `Bearer ${DEVICE_TOKEN}`)).toBe(true)
    expect(graphql.some((item) => item.query.includes('issues(') && item.variables.assignee === 'ada')).toBe(true)
    // gh was never asked for them.
    const log = await fs.readFile(fixture.path('gh.log'), 'utf8').catch(() => '')
    expect(log).not.toMatch(/^gh (pr|issue|run) /m)

    // Signed out, the token is forgotten and the panel asks to sign in again.
    await openGitHubPreferences(page)
    await account.getByRole('button', { name: 'Sign out' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click()
    await page.getByTestId('preferences-github').getByText('Not signed in').waitFor()
    expect(await fs.readFile(path.join(app.userDataDir, 'github-accounts.json'), 'utf8')).not.toContain('ada')
    await page.getByRole('tab', { name: 'repo' }).click()
    await page.locator('[data-section="pull requests"]').getByText(/Sign in to GitHub in Preferences › GitHub/).waitFor()
  })

  test("pushes and pulls over HTTPS with a pasted token given to opengit's own git, leaving the git configuration alone", async () => {
    const github = await standInGitHub()
    let git: Awaited<ReturnType<typeof serveGitOverHttp>> | null = null
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      const first = f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '-q', '--bare', '--initial-branch=main', 'demo.git'])
      f.git(['push', '-q', f.path('demo.git'), 'main'])
      git = await serveGitOverHttp(f.root, 'ada', PASTED_TOKEN)
      f.git(['remote', 'add', 'origin', `${git.url}/demo.git`])
      f.git(['update-ref', 'refs/remotes/origin/main', first])
      f.git(['branch', '--set-upstream-to=origin/main', 'main'])
      await f.write('answer.txt', '42\n')
      f.commit('Answer', '2026-11-02T10:00:00Z')
    })
    const served = git!
    app = await launchApp({
      openPath: fixture.dir,
      path: await signedOutGh(fixture),
      // github.com's git, for this test, is the server above.
      env: { OPENGIT_GITHUB_API_URL: github.url, OPENGIT_GITHUB_GIT_URL: served.url },
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const globalConfig = path.join(app.userDataDir, 'gitconfig')
    const configBefore = await fs.readFile(globalConfig, 'utf8')

    // Not signed in, git has nothing to give the server, which refuses it.
    const refused = (await invoke(page, 'git.push', [fixture.dir, {}])) as { ok: boolean; error?: { message: string } }
    expect(refused.ok).toBe(false)
    expect(served.refused.length).toBeGreaterThan(0)

    await openGitHubPreferences(page)
    await page.getByRole('button', { name: 'Sign in with a token…' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Token').fill(PASTED_TOKEN)
    await dialog.getByRole('button', { name: 'Sign in' }).click()
    await page.getByTestId('github-account-github.com').waitFor()
    expect(await page.getByTestId('preferences-github').innerText()).toContain('signed in with a token')
    expect(github.asked.some((item) => item.path === '/user' && item.authorization === `Bearer ${PASTED_TOKEN}`)).toBe(true)

    // Signed in, the push goes through with the token.
    expect(await invoke(page, 'git.push', [fixture.dir, {}])).toMatchObject({ ok: true })
    expect(fixture.gitIn(fixture.path('demo.git'), ['log', '--format=%s', '-1']).trim()).toBe('Answer')

    // Someone else pushes; the pull brings it in, over the same server.
    const other = fixture.path('other')
    fixture.gitIn(fixture.root, ['clone', '-q', fixture.path('demo.git'), other])
    await fs.writeFile(path.join(other, 'later.txt'), 'later\n')
    fixture.gitIn(other, ['add', '-A'])
    fixture.gitIn(other, ['commit', '-q', '-m', 'Later'])
    fixture.gitIn(other, ['push', '-q', 'origin', 'main'])
    expect(await invoke(page, 'git.pull', [fixture.dir, {}])).toMatchObject({ ok: true })
    expect(fixture.git(['log', '--format=%s', '-1']).trim()).toBe('Later')

    // Neither the global git configuration nor the repository's was written to.
    expect(await fs.readFile(globalConfig, 'utf8')).toBe(configBefore)
    expect(await fixture.read('.git/config')).not.toContain('credential')

    // Signed out, git has the token no more.
    await page.getByTestId('github-account-github.com').getByRole('button', { name: 'Sign out' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click()
    await page.getByTestId('preferences-github').getByText('Not signed in').waitFor()
    const before = served.refused.length
    expect(await invoke(page, 'git.fetch', [fixture.dir, {}])).toMatchObject({ ok: false })
    expect(served.refused.length).toBeGreaterThan(before)
  })

  test("sets aside a token GitHub has revoked: the push is tried again with the user's own git credentials, and Preferences says to sign in again", async () => {
    const github = await standInGitHub()
    let git: Awaited<ReturnType<typeof serveGitOverHttp>> | null = null
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      const first = f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '-q', '--bare', '--initial-branch=main', 'demo.git'])
      f.git(['push', '-q', f.path('demo.git'), 'main'])
      git = await serveGitOverHttp(f.root, 'ada', PASTED_TOKEN)
      f.git(['remote', 'add', 'origin', `${git.url}/demo.git`])
      f.git(['update-ref', 'refs/remotes/origin/main', first])
      f.git(['branch', '--set-upstream-to=origin/main', 'main'])
      await f.write('answer.txt', '42\n')
      f.commit('Answer', '2026-11-02T10:00:00Z')
    })
    const served = git!
    app = await launchApp({
      openPath: fixture.dir,
      path: await signedOutGh(fixture),
      env: { OPENGIT_GITHUB_API_URL: github.url, OPENGIT_GITHUB_GIT_URL: served.url },
    })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const globalConfig = path.join(app.userDataDir, 'gitconfig')
    const configBefore = await fs.readFile(globalConfig, 'utf8')

    await openGitHubPreferences(page)
    await page.getByRole('button', { name: 'Sign in with a token…' }).click()
    await page.getByRole('dialog').getByLabel('Token').fill(PASTED_TOKEN)
    await page.getByRole('dialog').getByRole('button', { name: 'Sign in' }).click()
    await page.getByTestId('github-account-github.com').waitFor()
    expect(await invoke(page, 'git.push', [fixture.dir, {}])).toMatchObject({ ok: true })

    // GitHub revokes the token. The user's own git credentials (gh's, say) still let them in.
    github.revoked.add(PASTED_TOKEN)
    served.accepted.clear()
    served.accepted.add('ada:gho_from_gh')
    await fs.writeFile(globalConfig, `${configBefore}[credential]\n\thelper = "!f() { cat >/dev/null; echo username=ada; echo password=gho_from_gh; }; f"\n`)
    await fixture.write('later.txt', 'later\n')
    fixture.commit('Later', '2026-11-03T10:00:00Z')

    // The push is refused with the revoked token, which is found out and set aside, and goes through on the second try.
    const refusedBefore = served.refused.length
    expect(await invoke(page, 'git.push', [fixture.dir, {}])).toMatchObject({ ok: true })
    expect(served.refusedWith.slice(refusedBefore)).toContain(`ada:${PASTED_TOKEN}`)
    expect(fixture.gitIn(fixture.path('demo.git'), ['log', '--format=%s', '-1']).trim()).toBe('Later')
    expect(github.asked.some((item) => item.path === '/user' && item.authorization === `Bearer ${PASTED_TOKEN}` && github.revoked.has(PASTED_TOKEN))).toBe(true)

    // Later commands go straight to the user's credentials: the revoked token is not tried again.
    const refusedAfter = served.refused.length
    expect(await invoke(page, 'git.fetch', [fixture.dir, {}])).toMatchObject({ ok: true })
    expect(served.refusedWith.slice(refusedAfter)).not.toContain(`ada:${PASTED_TOKEN}`)

    // Preferences keeps the account, says the token is no longer accepted, and offers to sign in through the browser again.
    await page.locator('.og-pref__nav').getByRole('button', { name: 'General', exact: true }).click()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'GitHub', exact: true }).click()
    await page.getByTestId('preferences-github').getByText('GitHub no longer accepts this token', { exact: false }).waitFor()
    expect(await page.getByTestId('github-account-github.com').innerText()).toContain('Sign in again')

    // With nothing else to sign in with, the failure says what to do.
    await fs.writeFile(globalConfig, configBefore)
    const failed = (await invoke(page, 'git.fetch', [fixture.dir, {}])) as { ok: boolean; error?: { name: string; details?: { hint?: string } } }
    expect(failed.ok).toBe(false)
    expect(failed.error?.name).toBe('AuthError')
    expect(failed.error?.details?.hint).toContain('Sign in again in Preferences › GitHub')

    // Signing in again brings a token that is used.
    github.revoked.delete(PASTED_TOKEN)
    served.accepted.add(`ada:${PASTED_TOKEN}`)
    await page.getByRole('button', { name: 'Sign in with a token…' }).click()
    await page.getByRole('dialog').getByLabel('Token').fill(PASTED_TOKEN)
    await page.getByRole('dialog').getByRole('button', { name: 'Sign in' }).click()
    await page.getByTestId('preferences-github').getByText('signed in with a token', { exact: false }).waitFor()
    expect(await invoke(page, 'git.fetch', [fixture.dir, {}])).toMatchObject({ ok: true })
  })

  test("clones one of the signed-in account's repositories, picked from the list in the Clone dialog, over HTTPS with the token", async () => {
    const github = await standInGitHub()
    let git: Awaited<ReturnType<typeof serveGitOverHttp>> | null = null
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '-q', '--bare', '--initial-branch=main', 'demo.git'])
      f.git(['push', '-q', f.path('demo.git'), 'main'])
      git = await serveGitOverHttp(f.root, 'ada', PASTED_TOKEN)
      await fs.mkdir(f.path('clones'))
    })
    const served = git!
    github.repositories.push(
      { full_name: 'acme/website', name: 'website', owner: { login: 'acme' }, description: 'The marketing site', private: false, pushed_at: ago(60 * 24 * 3), clone_url: 'https://github.com/acme/website.git', ssh_url: 'git@github.com:acme/website.git' },
      { full_name: 'octocat/demo', name: 'demo', owner: { login: 'octocat' }, description: 'A demonstration', private: true, pushed_at: ago(90), clone_url: `${served.url}/demo.git`, ssh_url: 'git@github.com:octocat/demo.git' },
    )
    app = await launchApp({ path: await signedOutGh(fixture), env: { OPENGIT_GITHUB_API_URL: github.url, OPENGIT_GITHUB_GIT_URL: served.url } })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()

    // Not signed in, the dialog offers to sign in, and the URL can still be pasted.
    await page.getByRole('button', { name: /Clone a repository/ }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText('Sign in to GitHub to choose from your repositories').waitFor()
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })

    // Signed in, the account's repositories are listed, and the search narrows them.
    await page.getByRole('button', { name: /Clone a repository/ }).click()
    const picker = dialog.getByTestId('github-repository-picker')
    await picker.getByRole('option', { name: 'octocat/demo, private' }).waitFor()
    expect(await picker.getByRole('option').count()).toBe(2)
    expect(github.asked.some((item) => item.path.startsWith('/user/repos?') && item.authorization === `Bearer ${PASTED_TOKEN}`)).toBe(true)
    await picker.getByRole('textbox', { name: 'Search repositories' }).fill('demo')
    await expect.poll(() => picker.getByRole('option').count()).toBe(1)

    // Enter picks it, which fills in its address; SSH and back changes the address with it.
    await picker.getByRole('textbox', { name: 'Search repositories' }).press('Enter')
    const address = dialog.getByLabel('URL', { exact: true })
    await expect.poll(() => address.inputValue()).toBe(`${served.url}/demo.git`)
    await picker.getByRole('radio', { name: 'SSH' }).click()
    await expect.poll(() => address.inputValue()).toBe('git@github.com:octocat/demo.git')
    await picker.getByRole('radio', { name: 'HTTPS' }).click()
    await expect.poll(() => address.inputValue()).toBe(`${served.url}/demo.git`)

    // Cloned with the token git is given, it opens in a tab.
    await dialog.getByRole('textbox', { name: 'Destination folder' }).fill(fixture.path('clones'))
    await dialog.getByRole('button', { name: 'Clone', exact: true }).click()
    const clone = path.join(await fs.realpath(fixture.path('clones')), 'demo')
    await page.locator(`[data-tab-id="repo:${clone}"]`).waitFor()
    expect(fixture.gitIn(clone, ['log', '--format=%s', '-1']).trim()).toBe('First')
  })

  test('reads, reviews and merges a pull request in the app, from the list and from its branch in the graph, with avatars and forks from GitHub', async () => {
    const github = await standInGitHub()
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['branch', 'branch-1'])
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    app = await launchApp({ openPath: fixture.dir, path: await signedOutGh(fixture), env: { OPENGIT_GITHUB_API_URL: github.url } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })
    // Signed in after the repository opened: the panel is asked again, as a refresh does.
    await page.locator('[data-section="pull requests"]').getByRole('button', { name: 'Refresh pull requests' }).click()

    // The branch with a pull request is marked in the graph; its mark opens it in the app.
    const mark = page.locator('[data-ref-name="branch-1"] [data-pull-request="1"]')
    await page.getByRole('tab', { name: 'repo' }).click()
    await page.keyboard.press('Escape')
    await mark.waitFor()
    // The author's avatar is looked up through one of their commits.
    await expect.poll(() => page.getByTestId('graph-node').first().getAttribute('data-avatar')).toBe('https://avatars.example/ada.png')
    await mark.click()
    const view = page.getByTestId('pull-request-view')
    await view.waitFor()
    expect(await page.getByTestId('pull-request-title').innerText()).toContain('Answer the question')
    expect(await page.getByTestId('pull-request-checks').innerText()).toContain('build')
    expect(await page.getByTestId('pull-request-reviewers').innerText()).toContain('grace')
    expect(await view.innerText()).toContain('Looks fine to me.')
    // Its own author is not offered to approve it.
    expect(await page.getByTestId('pull-request-approve').count()).toBe(0)

    await view.getByRole('textbox', { name: 'Write a comment or review' }).fill('Thanks!')
    await page.getByTestId('pull-request-comment-send').click()
    await expect.poll(() => view.innerText()).toContain('Thanks!')
    expect(github.asked.some((item) => item.method === 'POST' && item.path === '/repos/octocat/demo/issues/1/comments' && item.body.body === 'Thanks!')).toBe(true)

    // Merged the way chosen, of those the repository allows, once confirmed.
    expect(await page.getByRole('combobox', { name: 'Merge method' }).locator('option').allInnerTexts()).toEqual(['Create a merge commit', 'Squash and merge'])
    await page.getByRole('combobox', { name: 'Merge method' }).selectOption('squash')
    await page.getByTestId('pull-request-merge-button').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Squash and merge' }).click()
    await expect.poll(() => page.getByTestId('pull-request-state').innerText()).toBe('Merged')
    expect(github.asked.find((item) => item.method === 'PUT')).toMatchObject({ path: '/repos/octocat/demo/pulls/1/merge', body: { merge_method: 'squash' } })

    // Another, from the list: someone else's, which can be approved.
    await page.getByTestId('pull-request-2').click()
    await expect.poll(() => page.getByTestId('pull-request-title').innerText()).toContain('Rewrite everything')
    await page.getByTestId('pull-request-approve').click()
    await expect.poll(() => page.getByTestId('pull-request-reviewers').innerText()).toContain('ada approved')
    expect(github.asked.some((item) => item.path === '/repos/octocat/demo/pulls/2/reviews' && item.body.event === 'APPROVE')).toBe(true)

    // Adding a remote offers the forks of the repository, named after their owner when picked.
    await page.locator('[data-section="remote"]').getByRole('button', { name: 'Add remote' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('option', { name: 'linus/demo' }).click()
    await expect.poll(() => dialog.getByLabel('URL', { exact: true }).inputValue()).toBe('https://github.com/linus/demo.git')
    expect(await dialog.getByLabel('Name', { exact: true }).inputValue()).toBe('linus')
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // A public key is added to the account; the key never shows in the activity log.
    const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOpengitTestKey ada@mac'
    expect(await invoke(page, 'github.addSshKey', [{ host: 'github.com', title: 'laptop', key }])).toMatchObject({ ok: true })
    expect(github.asked.find((item) => item.path === '/user/keys')?.body).toEqual({ title: 'laptop', key })
    expect(await invoke(page, 'github.addSshKey', [{ host: 'github.com', title: 'x', key: 'not a key' }])).toMatchObject({ ok: false })
  })

  test('publishes a repository with no remote to GitHub, under the user, and pushes its branch there', async () => {
    const github = await standInGitHub()
    let git: Awaited<ReturnType<typeof serveGitOverHttp>> | null = null
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# notes\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '-q', '--bare', '--initial-branch=main', 'notes.git'])
      git = await serveGitOverHttp(f.root, 'ada', PASTED_TOKEN)
    })
    const served = git!
    // What GitHub would make is, for this test, the empty repository on the server above.
    github.created.set('notes', `${served.url}/notes.git`)
    app = await launchApp({ openPath: fixture.dir, path: await signedOutGh(fixture), env: { OPENGIT_GITHUB_API_URL: github.url, OPENGIT_GITHUB_GIT_URL: served.url } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })

    await page.getByTestId('publish-to-github').click()
    const dialog = page.getByRole('dialog')
    expect(await dialog.getByRole('combobox', { name: 'Owner' }).locator('option').allInnerTexts()).toEqual(['ada', 'acme'])
    await dialog.getByLabel('Name', { exact: true }).fill('notes')
    await dialog.getByLabel('Description', { exact: true }).fill('My notes')
    await dialog.getByRole('button', { name: 'Publish' }).click()
    await dialog.waitFor({ state: 'detached' })
    await expect.poll(() => fixture.gitIn(fixture.path('notes.git'), ['log', '--format=%s', '-1']).trim()).toBe('First')
    expect(github.asked.find((item) => item.path === '/user/repos' && item.method === 'POST')?.body).toEqual({ name: 'notes', description: 'My notes', private: true, auto_init: false })
    expect(fixture.git(['remote', 'get-url', 'origin']).trim()).toBe(`${served.url}/notes.git`)
    // The upstream is set once the push is through, just after the server has the commit.
    await expect.poll(() => upstreamOf(fixture, 'main')).toBe('origin/main')
  })

  test('refreshes pull request details manually and automatically in the background', async () => {
    const github = await standInGitHub()
    github.pullRequest(1).checks = [
      { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: 'https://github.com/octocat/demo/actions/runs/1' },
    ]
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    app = await launchApp({ openPath: fixture.dir, path: await signedOutGh(fixture), env: { OPENGIT_GITHUB_API_URL: github.url } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })
    await page.locator('[data-section="pull requests"]').getByRole('button', { name: 'Refresh pull requests' }).click()
    await page.getByTestId('pull-request-1').waitFor()

    await page.clock.install()
    await page.getByTestId('pull-request-1').click()
    const view = page.getByTestId('pull-request-view')
    await view.waitFor()
    expect(await page.getByTestId('pull-request-checks').innerText()).toContain('build')

    // Manual refresh updates the PR while preserving an unsent comment draft.
    const composer = view.getByRole('textbox', { name: 'Write a comment or review' })
    await composer.fill('Draft still being written')
    github.pullRequest(1).comments.push({
      author: { login: 'grace', avatarUrl: '' },
      body: 'Manual refresh comment',
      createdAt: ago(1),
      url: 'https://github.com/octocat/demo/pull/1#c2',
      isMinimized: false,
    })
    github.pullRequest(1).checks.push({
      __typename: 'CheckRun',
      name: 'lint',
      status: 'IN_PROGRESS',
      conclusion: null,
      detailsUrl: 'https://github.com/octocat/demo/actions/runs/2',
    })
    const refreshButton = page.getByTestId('pull-request-refresh')
    expect(await refreshButton.getAttribute('aria-label')).toBe('Refresh pull request')
    await refreshButton.click()
    await expect.poll(() => view.innerText()).toContain('Manual refresh comment')
    expect(await page.getByTestId('pull-request-checks').innerText()).toContain('lint')
    expect(await composer.inputValue()).toBe('Draft still being written')

    // Manual refresh failure surfaces an error toast without clearing the open PR view.
    github.failNextDetails()
    await refreshButton.click()
    await page.locator('.og-toast--error', { hasText: 'Could not refresh pull request' }).waitFor()
    expect(await view.innerText()).toContain('Manual refresh comment')

    // Background auto-refresh picks up new comments and check state after the active interval.
    github.pullRequest(1).checks = [
      { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/octocat/demo/actions/runs/1' },
      { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/octocat/demo/actions/runs/2' },
    ]
    github.pullRequest(1).comments.push({
      author: { login: 'grace', avatarUrl: '' },
      body: 'Arrived in background',
      createdAt: ago(0),
      url: 'https://github.com/octocat/demo/pull/1#c3',
      isMinimized: false,
    })
    await page.clock.fastForward(16_000)
    await expect.poll(() => view.innerText()).toContain('Arrived in background')

    // Background refresh failure stays silent and recovers on the backed-off retry.
    const toastsBefore = await page.locator('.og-toast--error').count()
    const detailsQueriesBefore = github.asked.filter((item) => item.query.includes('pullRequest(number')).length
    github.failNextDetails()
    await page.clock.fastForward(31_000)
    await expect.poll(() => github.asked.filter((item) => item.query.includes('pullRequest(number')).length).toBe(detailsQueriesBefore + 1)
    // Allow the IPC error reply to reach the renderer so the backed-off 60s timer is scheduled before fast-forwarding.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await page.locator('.og-toast--error').count()).toBe(toastsBefore)
    expect(await view.innerText()).toContain('Arrived in background')

    github.pullRequest(1).comments.push({
      author: { login: 'grace', avatarUrl: '' },
      body: 'Recovered after blip',
      createdAt: ago(0),
      url: 'https://github.com/octocat/demo/pull/1#c4',
      isMinimized: false,
    })
    await page.clock.fastForward(61_000)
    await expect.poll(() => view.innerText()).toContain('Recovered after blip')

    // Window focus refreshes immediately once the loaded snapshot is stale.
    github.pullRequest(1).comments.push({
      author: { login: 'grace', avatarUrl: '' },
      body: 'Updated while away',
      createdAt: ago(0),
      url: 'https://github.com/octocat/demo/pull/1#c5',
      isMinimized: false,
    })
    await page.clock.fastForward(6_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => view.innerText()).toContain('Updated while away')
  })

  test('renders GitHub issue screenshots via bodyHTML and refreshes issues manually, automatically, and on focus while syncing the sidebar', async () => {
    const github = await standInGitHub()
    const uuidBody = '2f6aa922-cae2-48d3-9192-5ba4281b68ab'
    const uuidComment = '7f08a61d-a0db-4488-b5ff-7d1452d7484d'
    const assetBody = `https://github.com/user-attachments/assets/${uuidBody}`
    const assetComment = `https://github.com/user-attachments/assets/${uuidComment}`
    const signedBody = `https://private-user-images.githubusercontent.com/45319227/733063624-${uuidBody}.png?jwt=tok-body`
    const signedComment = `https://private-user-images.githubusercontent.com/45319227/733063909-${uuidComment}.png?jwt=tok-comment`

    github.issue(7).body = `Reference:\n\n<img width="1393" height="505" alt="Issue Screenshot" src="${assetBody}" />`
    github.issue(7).bodyHTML = `<p>Reference:</p><p><img src="${signedBody}" alt="Issue Screenshot" /></p>`
    github.issue(7).comments.push({
      author: { login: 'grace' },
      body: `<img width="488" height="154" alt="Comment Screenshot" src="${assetComment}" />`,
      bodyHTML: `<p><img src="${signedComment}" alt="Comment Screenshot" /></p>`,
      createdAt: ago(10),
      url: 'https://github.com/octocat/demo/issues/7#issuecomment-1',
      isMinimized: false,
    })

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    app = await launchApp({ openPath: fixture.dir, path: await signedOutGh(fixture), env: { OPENGIT_GITHUB_API_URL: github.url } })
    const { page } = app
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
    await page.route('https://private-user-images.githubusercontent.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: png }),
    )
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })
    await page.locator('[data-section="issues"]').getByRole('button', { name: 'Refresh issues' }).click()
    await page.getByTestId('issue-7').waitFor()

    await page.clock.install()
    await page.getByTestId('issue-7').click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()

    // Screenshots in both the issue body and comment render as <img> elements with signed URLs, not raw HTML text.
    const bodyImg = view.locator('img.og-markdown__image[alt="Issue Screenshot"]')
    await bodyImg.waitFor({ state: 'attached' })
    expect(await bodyImg.getAttribute('src')).toBe(signedBody)
    expect(await bodyImg.getAttribute('width')).toBe('1393')
    await expect.poll(() => bodyImg.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)

    const commentImg = view.locator('img.og-markdown__image[alt="Comment Screenshot"]')
    await commentImg.waitFor({ state: 'attached' })
    expect(await commentImg.getAttribute('src')).toBe(signedComment)
    expect(await commentImg.getAttribute('width')).toBe('488')
    await expect.poll(() => commentImg.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
    expect(await view.innerText()).not.toContain('<img')

    // Manual refresh picks up a renamed title and new comment while preserving an unsent comment draft, and updates the sidebar.
    const composer = view.getByRole('textbox', { name: 'Write a comment' })
    await composer.fill('Draft still being written')
    github.issue(7).title = 'Title edited on GitHub'
    github.issue(7).comments.push({
      author: { login: 'ada' },
      body: 'Manual refresh comment',
      bodyHTML: '<p>Manual refresh comment</p>',
      createdAt: ago(1),
      url: 'https://github.com/octocat/demo/issues/7#issuecomment-2',
      isMinimized: false,
    })
    const refreshButton = page.getByTestId('issue-refresh')
    expect(await refreshButton.getAttribute('aria-label')).toBe('Refresh issue')
    await refreshButton.click()
    expect(await page.getByTestId('issue-key').innerText()).toBe('#7')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Title edited on GitHub')
    await expect.poll(() => page.getByTestId('issue-7').innerText()).toContain('Title edited on GitHub')
    await expect.poll(() => view.innerText()).toContain('Manual refresh comment')
    expect(await composer.inputValue()).toBe('Draft still being written')

    // Manual refresh failure shows an error toast without clearing the open issue view.
    github.failNextDetails()
    await refreshButton.click()
    await page.locator('.og-toast--error', { hasText: 'Could not refresh issue' }).waitFor()
    expect(await view.innerText()).toContain('Manual refresh comment')

    // Background auto-refresh picks up updates after the open-issue poll interval (30s).
    github.issue(7).title = 'Title synced in background'
    github.issue(7).comments.push({
      author: { login: 'linus' },
      body: 'Arrived in background',
      bodyHTML: '<p>Arrived in background</p>',
      createdAt: ago(0),
      url: 'https://github.com/octocat/demo/issues/7#issuecomment-3',
      isMinimized: false,
    })
    await page.clock.fastForward(31_000)
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Title synced in background')
    await expect.poll(() => page.getByTestId('issue-7').innerText()).toContain('Title synced in background')
    await expect.poll(() => view.innerText()).toContain('Arrived in background')

    // Background refresh failure stays silent and recovers on the backed-off 60s retry.
    const toastsBefore = await page.locator('.og-toast--error').count()
    const issueQueriesBefore = github.asked.filter((item) => item.query.includes('issue(number')).length
    github.failNextDetails()
    await page.clock.fastForward(31_000)
    await expect.poll(() => github.asked.filter((item) => item.query.includes('issue(number')).length).toBe(issueQueriesBefore + 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await page.locator('.og-toast--error').count()).toBe(toastsBefore)

    github.issue(7).comments.push({
      author: { login: 'grace' },
      body: 'Recovered after blip',
      bodyHTML: '<p>Recovered after blip</p>',
      createdAt: ago(0),
      url: 'https://github.com/octocat/demo/issues/7#issuecomment-4',
      isMinimized: false,
    })
    await page.clock.fastForward(61_000)
    await expect.poll(() => view.innerText()).toContain('Recovered after blip')

    // Window focus refreshes immediately once the loaded snapshot is stale.
    github.issue(7).title = 'Title updated while away'
    await page.clock.fastForward(6_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Title updated while away')
    await expect.poll(() => page.getByTestId('issue-7').innerText()).toContain('Title updated while away')
  })

  test('edits issue title, description, labels, and assignees inline while protecting drafts on Escape and background refresh', async () => {
    const github = await standInGitHub()
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    app = await launchApp({ openPath: fixture.dir, path: await signedOutGh(fixture), env: { OPENGIT_GITHUB_API_URL: github.url } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })
    await page.locator('[data-section="issues"]').getByRole('button', { name: 'Refresh issues' }).click()
    await page.getByTestId('issue-7').waitFor()

    await page.clock.install()
    await page.getByTestId('issue-7').click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()

    // Pressing Escape while editing title cancels the inline edit without closing IssueView.
    await page.getByTestId('issue-edit-title').click()
    const titleInput = page.getByTestId('issue-title-input')
    await titleInput.fill('Unsaved draft title')
    await page.keyboard.press('Escape')
    await titleInput.waitFor({ state: 'detached' })
    await view.waitFor()
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')

    // Editing title and saving updates IssueView and the sidebar.
    await page.getByTestId('issue-edit-title').click()
    await page.getByTestId('issue-title-input').fill('Everything works now')
    await page.getByTestId('issue-title-save').click()
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Everything works now')
    await expect.poll(() => page.getByTestId('issue-7').innerText()).toContain('Everything works now')

    // Background refresh while editing description does not overwrite the in-progress draft.
    await page.getByTestId('issue-edit-body').click()
    const bodyInput = page.getByTestId('issue-body-input')
    await bodyInput.fill('Updated **markdown** description')
    github.issue(7).body = 'Remote change while editing'
    await page.clock.fastForward(31_000)
    expect(await bodyInput.inputValue()).toBe('Updated **markdown** description')

    // Preview tab renders markdown before saving; saving updates the rendered description.
    await view.getByRole('radio', { name: 'Preview', exact: true }).click()
    expect(await page.getByTestId('issue-body-preview').locator('strong').innerText()).toBe('markdown')
    await page.getByTestId('issue-body-save').click()
    await expect.poll(() => view.locator('.og-issue__description strong').innerText()).toBe('markdown')

    // Edit labels via sidebar picker.
    await page.getByTestId('issue-edit-labels').click()
    const labelsPicker = page.getByTestId('issue-labels-picker')
    await labelsPicker.getByRole('option', { name: 'ui' }).click()
    await page.getByTestId('issue-labels-save').click()
    await expect.poll(() => page.getByTestId('issue-labels').innerText()).toContain('ui')
    expect(await page.getByTestId('issue-labels').innerText()).toContain('bug')

    // Edit assignees via sidebar picker.
    await page.getByTestId('issue-edit-assignees').click()
    const assigneesPicker = page.getByTestId('issue-assignees-picker')
    await assigneesPicker.getByRole('option', { name: 'grace' }).click()
    await page.getByTestId('issue-assignees-save').click()
    await expect.poll(() => page.getByTestId('issue-assignees').innerText()).toContain('grace')
    expect(await page.getByTestId('issue-assignees').innerText()).toContain('ada')
  })

  test('remembers the selected pull request merge method per profile across views, restricted repos, and restarts', async () => {
    const github = await standInGitHub()
    github.setAllowedMergeMethods({ merge: true, squash: true, rebase: true })
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    const bin = await signedOutGh(fixture)
    const dataDir = fixture.path('data')
    await fs.mkdir(dataDir, { recursive: true })
    const defaultSettingsPath = path.join(dataDir, 'settings.json')
    const readMergePref = async (file: string): Promise<string | undefined> => {
      const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { pullRequestMergeMethod?: string }
      return raw.pullRequestMergeMethod
    }

    // 1. Selecting a merge method in PullRequestView persists immediately without merging and survives relaunch.
    app = await launchApp({ userDataDir: dataDir, openPath: fixture.dir, path: bin, env: { OPENGIT_GITHUB_API_URL: github.url } })
    let page = app.page
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })
    await ensureSectionOpen(page, 'pull-requests')
    await page.locator('[data-section="pull requests"]').getByRole('button', { name: 'Refresh pull requests' }).click()
    await page.getByTestId('pull-request-1').click()
    await page.getByTestId('pull-request-view').waitFor()

    const methodSelect = page.getByRole('combobox', { name: 'Merge method' })
    expect(await methodSelect.inputValue()).toBe('merge')
    await methodSelect.selectOption('rebase')
    expect(await methodSelect.inputValue()).toBe('rebase')
    await expect.poll(() => readMergePref(defaultSettingsPath).catch(() => undefined)).toBe('rebase')

    await app.close()
    app = null

    app = await launchApp({ userDataDir: dataDir, openPath: fixture.dir, path: bin, env: { OPENGIT_GITHUB_API_URL: github.url } })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByTestId('pull-request-1').click()
    await page.getByTestId('pull-request-view').waitFor()
    expect(await page.getByRole('combobox', { name: 'Merge method' }).inputValue()).toBe('rebase')

    // 2. When a repository disallows the remembered method, the UI falls back without overwriting the profile preference.
    github.setAllowedMergeMethods({ merge: true, squash: true, rebase: false })
    await page.getByTestId('pull-request-refresh').click()
    await expect.poll(() => page.getByRole('combobox', { name: 'Merge method' }).inputValue()).toBe('merge')
    expect(await readMergePref(defaultSettingsPath)).toBe('rebase')

    github.setAllowedMergeMethods({ merge: true, squash: true, rebase: true })
    await page.getByTestId('pull-request-refresh').click()
    await expect.poll(() => page.getByRole('combobox', { name: 'Merge method' }).inputValue()).toBe('rebase')

    // 3. Launchpad merge dialog preselects the remembered method and persists when the user picks another and merges.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    await page.getByTestId('launchpad-tab-mine').click()
    await page.getByTestId('launchpad-my-pull-requests').waitFor()
    await page.getByTestId('launchpad-mypr-menu-1').click()
    await page.getByRole('menuitem', { name: 'Merge pull request…' }).click()
    const mergeDialog = page.getByRole('dialog')
    await mergeDialog.waitFor()
    const dialogSelect = mergeDialog.getByLabel('Merge method')
    expect(await dialogSelect.inputValue()).toBe('rebase')
    await dialogSelect.selectOption('squash')
    await mergeDialog.getByRole('button', { name: 'Merge pull request' }).click()
    await mergeDialog.waitFor({ state: 'detached' })
    expect(github.asked.find((item) => item.method === 'PUT' && item.path === '/repos/octocat/demo/pulls/1/merge')?.body).toEqual({ merge_method: 'squash' })
    await expect.poll(() => readMergePref(defaultSettingsPath)).toBe('squash')

    // 4. A separate profile starts at 'merge' and keeps its own merge method isolated from the default profile.
    await invoke(page, 'app.createProfile', [{ name: 'Work', authorName: '', email: '', syncGitconfig: false }])
    await app.close()
    app = null

    github.pullRequest(1).state = 'OPEN'
    app = await launchApp({ userDataDir: dataDir, profile: 'work', openPath: fixture.dir, path: bin, env: { OPENGIT_GITHUB_API_URL: github.url } })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })
    await ensureSectionOpen(page, 'pull-requests')
    await page.locator('[data-section="pull requests"]').getByRole('button', { name: 'Refresh pull requests' }).click()
    await page.getByTestId('pull-request-1').click()
    await page.getByTestId('pull-request-view').waitFor()

    const workSelect = page.getByRole('combobox', { name: 'Merge method' })
    expect(await workSelect.inputValue()).toBe('merge')
    await workSelect.selectOption('rebase')
    const workSettingsPath = path.join(dataDir, 'profiles', 'work', 'settings.json')
    await expect.poll(() => readMergePref(workSettingsPath).catch(() => undefined)).toBe('rebase')
    expect(await readMergePref(defaultSettingsPath)).toBe('squash')
  })

  test('marks draft pull requests ready for review from detail view, sidebar menu, and Launchpad', async () => {
    const github = await standInGitHub()
    github.pullRequest(1).isDraft = true
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    })
    app = await launchApp({ openPath: fixture.dir, path: await signedOutGh(fixture), env: { OPENGIT_GITHUB_API_URL: github.url } })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    expect(await invoke(page, 'github.signInWithToken', [{ host: 'github.com', token: PASTED_TOKEN }])).toMatchObject({ ok: true })
    await ensureSectionOpen(page, 'pull-requests')
    await page.locator('[data-section="pull requests"]').getByRole('button', { name: 'Refresh pull requests' }).click()

    // 1. PullRequestView: draft shows Ready for review, surfaces errors, unlocks merge on success, and updates sidebar.
    const pr1Row = page.getByTestId('pull-request-1')
    await pr1Row.waitFor()
    expect(await pr1Row.innerText()).toContain('Draft')
    await pr1Row.click()
    await page.getByTestId('pull-request-view').waitFor()
    expect(await page.getByTestId('pull-request-state').innerText()).toBe('Draft')
    const readyButton = page.getByTestId('pull-request-ready-button')
    await readyButton.waitFor()
    expect(await page.getByTestId('pull-request-merge-button').count()).toBe(0)

    github.failNextMarkReady('Viewer does not have permission to mark this pull request ready for review.')
    await readyButton.click()
    const errorToast = page.getByRole('alert').filter({ hasText: 'Could not mark the pull request ready for review' })
    await errorToast.waitFor()
    await errorToast.getByRole('button', { name: 'Details' }).click()
    await errorToast.getByText(/Viewer does not have permission to mark this pull request ready for review\./).waitFor()
    expect(await page.getByTestId('pull-request-state').innerText()).toBe('Draft')
    expect(await readyButton.isEnabled()).toBe(true)

    await readyButton.click()
    await expect.poll(() => page.getByTestId('pull-request-state').innerText()).toBe('Open')
    await readyButton.waitFor({ state: 'detached' })
    await page.getByTestId('pull-request-merge-button').waitFor()
    await expect.poll(() => pr1Row.innerText()).not.toContain('Draft')
    expect(
      github.asked.some(
        (item) =>
          item.path === '/graphql' &&
          item.query.includes('markPullRequestReadyForReview') &&
          item.variables.pullRequestId === 'PR_1',
      ),
    ).toBe(true)

    // 2. Sidebar context menu: omitted for non-draft PR #1, shown for draft PR #2 and clears its draft state.
    await pr1Row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open', exact: true }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Mark ready for review' }).count()).toBe(0)
    await page.keyboard.press('Escape')

    const pr2Row = page.getByTestId('pull-request-2')
    expect(await pr2Row.innerText()).toContain('Draft')
    await pr2Row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Mark ready for review' }).click()
    await expect.poll(() => pr2Row.innerText()).not.toContain('Draft')
    expect(
      github.asked.some(
        (item) =>
          item.path === '/graphql' &&
          item.query.includes('markPullRequestReadyForReview') &&
          item.variables.pullRequestId === 'PR_2',
      ),
    ).toBe(true)

    // 3. Launchpad My pull requests: draft PR #1 moves out of DRAFT and enables merge action.
    github.pullRequest(1).isDraft = true
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    await page.getByTestId('launchpad-tab-mine').click()
    await page.getByTestId('launchpad-my-pull-requests').waitFor()
    const draftGroup = page.getByTestId('launchpad-mypr-group-draft')
    await draftGroup.getByTestId('launchpad-mypr-row-1').waitFor()

    await page.getByTestId('launchpad-mypr-menu-1').click()
    expect(await page.getByRole('menuitem', { name: 'Merge pull request…' }).isDisabled()).toBe(true)
    await page.getByRole('menuitem', { name: 'Mark ready for review' }).click()
    await draftGroup.waitFor({ state: 'detached' })
    await page.getByTestId('launchpad-mypr-row-1').waitFor()

    await page.getByTestId('launchpad-mypr-menu-1').click()
    expect(await page.getByRole('menuitem', { name: 'Mark ready for review' }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Merge pull request…' }).isEnabled()).toBe(true)
  })
})
