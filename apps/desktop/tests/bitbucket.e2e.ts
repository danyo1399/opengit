import { promises as fs } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
/** The API stand-ins of a test, closed with its fixtures. */
const servers: Server[] = []

afterEach(async () => {
  await app?.close()
  app = null
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }),
  )
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const SLUG = 'bitbucket.org/acme/widget'
const TOKEN = 'ada@example.com:a-token'
const AUTH = `Basic ${Buffer.from(TOKEN).toString('base64')}`
const ada = { type: 'user', uuid: '{ada}', display_name: 'Ada Lovelace', account_id: 'ada', links: { avatar: { href: '' } } }
const linus = { type: 'user', uuid: '{linus}', display_name: 'Linus T' }
const end = (name: string, hash: string) => ({ branch: { name }, commit: { hash }, repository: { full_name: 'acme/widget' } })
const pullRequest = (number: number, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'pullrequest',
  id: number,
  title,
  description: '',
  summary: { raw: '', markup: 'markdown', html: '' },
  state: 'OPEN',
  author: ada,
  source: end('feature/answer', '1'.repeat(40)),
  destination: end('main', '2'.repeat(40)),
  created_on: ago(300),
  updated_on: ago(20),
  draft: false,
  participants: [],
  comment_count: 0,
  task_count: 0,
  links: { html: { href: `https://bitbucket.org/acme/widget/pull-requests/${number}` } },
  ...extra,
})
const OPEN = [
  pullRequest(1, 'Answer the question'),
  pullRequest(2, 'Rewrite everything', { draft: true, author: linus, participants: [{ user: ada, role: 'REVIEWER', approved: false, state: null }] }),
]
const MERGED = [pullRequest(5, 'Long since merged', { state: 'MERGED' })]

/** What the stand-in is to answer where it would refuse: the status, in place of an answer. */
interface Api {
  /** Where the app is told the API is. */
  url: string
  asked: () => string[]
  /** What was asked to be made, once something was. */
  made: () => Record<string, unknown> | null
}

/**
 * A stand-in for the API of Bitbucket Cloud, on this machine. It answers as
 * the service's definition of its pull requests says, by what it is asked and
 * by who asks: `ada@example.com:a-token` is signed in, anything else is not.
 * It records each request with its authorization, and the body of what is
 * made. `refuseWith` has it refuse everything with that status instead.
 */
async function standIn(options: { refuseWith?: number; wrongPassword?: boolean; noToken?: boolean } = {}): Promise<Api> {
  const asked: string[] = []
  let made: Record<string, unknown> | null = null
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      const url = new URL(request.url ?? '/', 'http://stand-in')
      const auth = request.headers.authorization ?? ''
      asked.push(`${request.method} ${url.pathname}${url.search} ${auth}`)
      const answer = (status: number, data: unknown): void => {
        response.writeHead(status, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(data))
      }
      if (options.refuseWith) return answer(options.refuseWith, { type: 'error', error: { message: 'Access denied' } })
      if (auth !== AUTH) return answer(401, { type: 'error', error: { message: 'Invalid credentials' } })
      if (url.pathname === '/2.0/user') return answer(200, ada)
      if (url.pathname === '/2.0/repositories/acme/widget/pullrequests') {
        if (request.method === 'POST') {
          made = JSON.parse(body) as Record<string, unknown>
          return answer(201, pullRequest(9, String(made.title), { description: made.description, draft: made.draft, source: end(String((made.source as { branch: { name: string } }).branch.name), '3'.repeat(40)) }))
        }
        const states = url.searchParams.getAll('state')
        // Every state asked for, as a filter naming one does: the merged ones are what it brings.
        if (states.includes('MERGED')) return answer(200, { size: MERGED.length, page: 1, pagelen: 50, values: MERGED })
        if (url.searchParams.has('q')) return answer(200, { size: 1, page: 1, pagelen: 50, values: [pullRequest(4, 'Fix the login screen')] })
        return answer(200, { size: OPEN.length + 3, page: 1, pagelen: 50, values: OPEN })
      }
      return answer(404, { type: 'error', error: { message: 'Not found' } })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/2.0`,
    asked: () => asked,
    made: () => made,
  }
}

/** A repository that tracks acme/widget on Bitbucket, where git is told to answer for its credentials from a file of the fixture's. */
async function repository(credentials: { noToken?: boolean; wrongPassword?: boolean } = {}): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://ada@example.com@bitbucket.org/acme/widget.git'])
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    f.git(['update-ref', 'refs/remotes/origin/feature/answer', first])
    // The helper that stands in for git's credential store.
    await fs.writeFile(
      path.join(f.root, 'git-credential-standin'),
      [
        '#!/bin/sh',
        `D='${f.root}'`,
        // Asked of git: the question kept, as the answer is only where one is stored.
        'cat >> "$D/credential-asked.txt"',
        "if [ \"$1\" = get ] && [ -f \"$D/credential.txt\" ]; then cat \"$D/credential.txt\"; fi",
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    f.git(['config', 'credential.helper', path.join(f.root, 'git-credential-standin')])
    if (!credentials.noToken) await fs.writeFile(path.join(f.root, 'credential.txt'), `username=ada@example.com\npassword=${credentials.wrongPassword ? 'not-the-token' : 'a-token'}\n`)
  })
}

/** The app, told where the API is. */
async function launch(fixture: Fixture, api: Api): Promise<LaunchedApp> {
  return launchApp({ openPath: fixture.dir, env: { OPENGIT_BITBUCKET_API_URL: api.url } })
}
const section = (page: Page, title: string) => page.locator(`[data-section="${title}"]`)
/** A section of the Launchpad, by the title of its heading. */
const launchpadSection = (page: Page, title: string) => page.locator('section', { has: page.getByRole('heading', { name: title }) })

describe('Bitbucket pull requests, through the REST API', () => {
  test('the panel lists the pull requests with what stands out about each, narrows them in the API’s own query language, checks one out, and opens a new one', async () => {
    const api = await standIn()
    const fixture = await repository()
    app = await launch(fixture, api)
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await ensureSectionOpen(page, 'pull-requests')

    const panel = section(page, 'pull requests')
    const own = page.getByTestId('pull-request-1')
    await own.waitFor()
    expect(await own.innerText()).toContain('Answer the question')
    const review = page.getByTestId('pull-request-2')
    await review.getByText('Draft', { exact: true }).waitFor()
    await review.getByRole('img', { name: 'Waiting for your review' }).waitFor()
    expect(await panel.getByText(SLUG, { exact: true }).count()).toBe(1)
    expect(await page.getByRole('button', { name: 'Create pull request' }).count()).toBe(1)
    // The API has no issues: none are listed.
    expect(await page.locator('[data-section="issues"]').count()).toBe(0)

    // Its menu checks the branch out, from the remote's copy of it.
    await own.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Check out feature/answer' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === 'feature/answer', 'the branch of the pull request to be checked out')
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: feature/answer')

    // A new one from the branch, made by the API as its definition takes it.
    await page.getByRole('button', { name: 'Create pull request' }).click()
    const form = page.getByRole('dialog')
    await form.getByRole('heading', { name: 'Create a pull request' }).waitFor()
    expect(await form.innerText()).toContain('From feature/answer on bitbucket.org/acme/widget.')
    await form.getByLabel('Title', { exact: true }).fill('Answer it properly')
    await form.getByLabel('Description').fill('It does now.')
    await form.getByRole('checkbox', { name: 'Create as a draft' }).check()
    await form.getByRole('button', { name: 'Create pull request' }).click()
    await page.getByText('Pull request #9 created').waitFor()

    // The filter is the API's query language: a state named has every state listed, and the query say which.
    const filter = page.getByTestId('pull-request-filter')
    await filter.fill('state = "MERGED"')
    await page.getByTestId('pull-request-5').waitFor()
    expect(await page.getByTestId('pull-request-1').count()).toBe(0)
    await filter.fill('destination.branch.name = main login')
    await expect.poll(() => page.getByTestId('pull-request-summary').innerText()).toContain('destination.branch.name = main login')
    await page.getByTestId('pull-request-4').waitFor()
    await filter.fill('')
    // The open ones again.
    await page.getByTestId('pull-request-1').waitFor()

    // Asked of the API with the token git gave, for this repository and no other.
    const prefix = '/2.0/repositories/acme/widget/pullrequests'
    expect(api.asked()).toEqual([
      `GET /2.0/user ${AUTH}`,
      `GET ${prefix}?state=OPEN&pagelen=50 ${AUTH}`,
      `POST ${prefix} ${AUTH}`,
      // Listed anew once it is made, so that it is there.
      `GET ${prefix}?state=OPEN&pagelen=50 ${AUTH}`,
      `GET ${prefix}?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&q=state+%3D+%22MERGED%22&pagelen=50 ${AUTH}`,
      `GET ${prefix}?state=OPEN&q=destination.branch.name+%3D+%22main%22+AND+title+%7E+%22login%22&pagelen=50 ${AUTH}`,
      `GET ${prefix}?state=OPEN&pagelen=50 ${AUTH}`,
    ])
    expect(api.made()).toEqual({ title: 'Answer it properly', description: 'It does now.', source: { branch: { name: 'feature/answer' } }, destination: { branch: { name: 'main' } }, draft: true })
    // What was made is opened in the browser: written down under test, and it is the pull request's own page.
    expect(await fs.readFile(path.join(app!.userDataDir, 'opened-links.txt'), 'utf8')).toBe('https://bitbucket.org/acme/widget/pull-requests/9\n')
    // Asked of git once for the service's credential, and of nobody: the question is on record.
    expect(await fs.readFile(fixture.path('credential-asked.txt'), 'utf8')).toMatch(/^protocol=https\nhost=bitbucket\.org\n+$/)
  })

  test('the Launchpad gathers the repository and its pull requests, and lists no issues, as the API has none', async () => {
    const api = await standIn()
    const fixture = await repository()
    app = await launch(fixture, api)
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    // Once the panel has asked for its own list.
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    // The user's own pull request, and the one waiting for their review.
    const own = launchpadSection(page, 'Your pull requests').getByTestId('launchpad-pr-1')
    await own.waitFor()
    expect(await own.innerText()).toContain('feature/answer → main')
    await launchpadSection(page, 'Pull requests to review').getByTestId('launchpad-pr-2').waitFor()
    // No section of issues: there are none to gather.
    expect(await page.getByRole('heading', { name: 'Issues assigned to you' }).count()).toBe(0)
    expect(await page.getByTestId('launchpad-unavailable').count()).toBe(0)
    // Asked of the API with the token git gave: once for the panel, once for the Launchpad.
    expect(api.asked().filter((request) => request.includes('/pullrequests?state=OPEN&pagelen=50'))).toHaveLength(2)
  })

  test('says how to sign in where git holds no token for the service, or one the API does not know, and what scope is missing where it refuses', async () => {
    const SIGN_IN =
      'Sign in to Bitbucket: store an API token for https://bitbucket.org where git keeps credentials, as for pushing over HTTPS (`git credential approve` does), with the scope read:pullrequest:bitbucket.'
    const cases: { credentials: { noToken?: boolean; wrongPassword?: boolean }; refuseWith?: number; expected: string }[] = [
      { credentials: { noToken: true }, expected: SIGN_IN },
      { credentials: { wrongPassword: true }, expected: SIGN_IN },
      { credentials: {}, refuseWith: 403, expected: 'Bitbucket refused: the API token has not the scope this needs, read:pullrequest:bitbucket, or write:pullrequest:bitbucket to open one.' },
    ]
    for (const { credentials, refuseWith, expected } of cases) {
      const api = await standIn({ refuseWith })
      const fixture = await repository(credentials)
      app = await launch(fixture, api)
      await app.page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(app.page, 'pull-requests')
      // Not known to be Bitbucket's until git and the API have answered for it.
      await expect.poll(() => section(app!.page, 'pull requests').innerText(), { timeout: 15_000 }).toContain(expected)
      await app.close()
      app = null
    }
  })
})
