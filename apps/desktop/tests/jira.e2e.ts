import { promises as fs } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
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

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const SITE = 'https://acme.atlassian.net'
const linus = { displayName: 'Linus T', avatarUrls: { '48x48': `${SITE}/rest/api/2/useravatar?username=linus` } }
const ada = { displayName: 'Ada Lovelace' }
const paragraph = (text: string): unknown => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const said = (...content: unknown[]): unknown => ({ type: 'doc', version: 1, content })
const work = (key: string, summary: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  key,
  id: String(1000 + Number(key.split('-')[1])),
  self: `${SITE}/rest/api/3/issue/${1000 + Number(key.split('-')[1])}`,
  fields: {
    summary,
    status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
    creator: linus,
    assignee: ada,
    labels: ['bug'] as string[],
    created: ago(4000),
    updated: ago(50),
    ...fields,
  },
})
const OPEN = [
  work('TEAM-7', 'Nothing works', { description: said(paragraph('It does not work at all.'), { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('reproduce it')] }] }) }),
  work('TEAM-12', 'Fix the login screen', { assignee: null, labels: ['enhancement'] }),
]

/**
 * What acme's TEAM has, as the REST API has its work items: one assigned to
 * the user, with a description and a discussion, and one more; and what
 * making one brings.
 */
async function fixtureData(f: Fixture): Promise<void> {
  const write = (name: string, data: unknown): Promise<void> => fs.writeFile(f.path(name), JSON.stringify(data))
  await Promise.all([
    fs.mkdir(f.path('bin'), { recursive: true }),
    // A search answers as the REST API's envelope of work items; where in its answer the items are is not shown, so this is one shape.
    write('search-mine.json', { issues: [OPEN[0]], total: 1, startAt: 0 }),
    write('search-login.json', { issues: [OPEN[1]], total: 1, startAt: 0 }),
    write('search-open.json', { issues: OPEN, total: 2, startAt: 0 }),
    write('item-TEAM-7.json', OPEN[0]),
    write('item-TEAM-8.json', work('TEAM-8', 'Add a dark theme', { description: said(paragraph('Preferably **blue**.')), assignee: null })),
    write('created.json', { key: 'TEAM-8' }),
    fs.writeFile(
      f.path('comments-TEAM-7.jsonl'),
      [
        JSON.stringify({ id: '100', body: said(paragraph('Can you share the log?')), author: linus, created: ago(3000) }),
        JSON.stringify({ id: 101, body: 'Plain text, as an older Jira keeps it', createdBy: ada, created: ago(2000) }),
      ].join('\n') + '\n',
    ),
  ])
}

/** A stand-in for `acli`, answering from what `fixtureData` wrote on the commands its reference documents, and recording all it is asked. */
async function standIn(f: Fixture, refuseWith?: string): Promise<void> {
  await fixtureData(f)
  if (refuseWith) await fs.writeFile(f.path('refuse'), `${refuseWith}\n`)
  const script = [
    '#!/bin/sh',
    `D='${f.root}'`,
    'echo "acli $*" >> "$D/acli.log"',
    'if [ -f "$D/refuse" ]; then cat "$D/refuse" >&2; exit 1; fi',
    'case "$1 $2 $3" in',
    // Searched by JQL: answered by what the query asks for.
    '  "jira workitem search")',
    '    case "$*" in',
    '      *login*) cat "$D/search-login.json" ;;',
    '      *currentUser*) cat "$D/search-mine.json" ;;',
    '      *) cat "$D/search-open.json" ;;',
    '    esac ;;',
    '  "jira workitem view") cat "$D/item-$4.json" ;;',
    '  "jira workitem comment")',
    '    case "$4" in',
    // The discussion, with what was said on the work item since, as the REST API lists comments.
    '      list) printf \'{"comments":[%s]}\' "$(cat "$D/comments-$6.jsonl" "$D/notes-$6.jsonl" 2>/dev/null | paste -sd, -)" ;;',
    // A comment added: kept, to be listed with the rest.
    '      create)',
    '        key=""; body=""',
    '        shift 4',
    '        while [ $# -gt 0 ]; do case "$1" in --key) key="$2"; shift ;; --body) body="$2"; shift ;; esac; shift; done',
    '        printf \'{"id":900,"body":"%s","author":{"displayName":"Ada Lovelace"},"created":"2026-11-27T10:00:00.000+0000"}\\n\' "$body" >> "$D/notes-$key.jsonl"',
    '        echo \'{}\' ;;',
    '    esac ;;',
    '  "jira workitem create") cat "$D/created.json" ;;',
    '  *) echo "acli: unknown command: $*" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n')
  await fs.writeFile(path.join(f.path('bin'), 'acli'), script, { mode: 0o755 })
}

/** A repository on no known host: Jira's section stands on its own there. */
async function repository(setup: (f: Fixture) => Promise<void> = async () => {}): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://git.example.com/acme/widget.git'])
    await setup(f)
  })
}

const asked = (fixture: Fixture): Promise<string> => fs.readFile(fixture.path('acli.log'), 'utf8').catch(() => '')
const section = (page: Page, title: string) => page.locator(`[data-section="${title}"]`)

describe('Jira work items, through the acli CLI', () => {
  test('a section of its own lists the work items assigned to the user, narrows them in JQL, and one opens in the app with what it says, the discussion under it, a branch made for it, and another made new', async () => {
    const fixture = await repository((f) => standIn(f))
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'tracker:jira')

    // Not tied to the repository's host: it is listed for any repository, beside the sections on that host.
    const own = page.getByTestId('jira-TEAM-7')
    await own.waitFor()
    expect(await own.innerText()).toContain('Nothing works')
    expect(await page.getByTestId('jira-TEAM-12').count()).toBe(0)
    expect(await page.getByTestId('jira-summary').innerText()).toBe('Assigned to you')
    expect(await page.locator('[data-section="issues"]').count()).toBe(0)

    // The filter is JQL: words are looked for in the summaries, a query is asked as written.
    const filter = page.getByTestId('jira-filter')
    await filter.fill('login')
    await expect.poll(() => page.getByTestId('jira-summary').innerText()).toBe('login')
    expect(await page.getByTestId('jira-TEAM-12').count()).toBe(1)
    expect(await page.getByTestId('jira-TEAM-7').count()).toBe(0)
    await filter.fill('project = TEAM AND status = "In Progress"')
    await expect.poll(() => page.getByTestId('jira-summary').innerText()).toContain('project = TEAM')
    await page.getByTestId('jira-TEAM-7').waitFor()

    // Opened where the graph was: by its key, with who opened it, its text read from Atlassian Document Format, and the discussion under it.
    await page.getByTestId('jira-TEAM-7').click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('TEAM-7')
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Open')
    expect(await view.innerText()).toContain('Linus T opened this')
    const body = view.locator('.og-markdown').first()
    expect(await body.locator('li').innerText()).toBe('reproduce it')
    const comments = view.getByTestId('issue-comment')
    expect(await comments.count()).toBe(2)
    expect(await comments.first().innerText()).toContain('Can you share the log?')
    expect(await comments.last().innerText()).toContain('Plain text, as an older Jira keeps it')

    // A comment added, and read back with the rest.
    await page.getByLabel('Write a comment').fill('Same here.')
    await page.getByTestId('issue-comment-send').click()
    await waitFor(() => page.getByTestId('issue-comment').count(), (count) => count === 3, 'the comment to be listed')

    // A branch made for it, named for its key and summary.
    await page.getByTestId('issue-branch').click()
    const dialog = page.getByRole('dialog')
    await expect.poll(() => dialog.getByLabel('Name', { exact: true }).inputValue()).toBe('team-7-nothing-works')
    await dialog.getByRole('button', { name: 'Create branch' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === 'team-7-nothing-works', 'the branch made for the work item')

    // And one made new, in a project and of a type, shown as it stands.
    await page.getByTestId('close-view').click()
    await page.getByRole('button', { name: 'Create work item' }).click()
    const form = page.getByRole('dialog')
    await form.getByLabel('Project key', { exact: true }).fill('TEAM')
    await form.getByLabel('Summary', { exact: true }).fill('Add a dark theme')
    await form.getByLabel('Description').fill('Preferably **blue**.')
    await form.getByRole('button', { name: 'Create work item' }).click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('TEAM-8')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Add a dark theme')

    // Asked of the tool as its reference documents it.
    const log = await asked(fixture)
    expect(log).toContain(`acli jira workitem search --jql assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC --limit 50 --json`)
    expect(log).toContain('acli jira workitem search --jql text ~ "login" ORDER BY updated DESC --limit 50 --json')
    expect(log).toContain('acli jira workitem search --jql project = TEAM AND status = "In Progress" ORDER BY updated DESC --limit 50 --json')
    expect(log).toContain('acli jira workitem view TEAM-7 --json')
    expect(log).toContain('acli jira workitem comment list --key TEAM-7 --json')
    expect(log).toContain('acli jira workitem comment create --key TEAM-7 --body Same here. --json')
    expect(log).toContain('acli jira workitem create --project TEAM --type Task --summary Add a dark theme --description Preferably **blue**. --json')
  })

  test('says what the tool said where it is not signed in, and nothing is listed where there is no tool at all', async () => {
    const refusal = 'You are not logged in to any Jira site.\nRun: acli jira auth login'
    const signedOut = await repository(async (f) => void (await standIn(f, refusal)))
    app = await launchApp({ openPath: signedOut.dir, path: signedOut.path('bin') })
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'tracker:jira')
    // Not asked until a repository is open: the tool is there, so its word for it is shown.
    await expect.poll(() => section(app!.page, 'jira').innerText(), { timeout: 15_000 }).toContain('You are not logged in to any Jira site.')
    await app.close()
    app = null

    const none = await repository()
    app = await launchApp({ openPath: none.dir })
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'pull-requests')
    // Once everything else about the repository has settled, no section of Jira's has appeared.
    await expect.poll(() => section(app!.page, 'pull requests').innerText(), { timeout: 15_000 }).toContain('Available for repositories')
    await new Promise((resolve) => setTimeout(resolve, 750))
    expect(await app.page.locator('[data-section="jira"]').count()).toBe(0)
  })
})

const readRequestBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

async function standInJiraServer(token: string) {
  let baseUrl = ''
  const comments: Record<string, unknown>[] = [
    { id: '100', body: 'Initial server note', author: linus, created: ago(3000) },
  ]
  let statusName = 'In Progress'
  let statusCategoryKey = 'indeterminate'
  const items = new Map<string, Record<string, unknown>>()

  const team7 = () => ({
    key: 'TEAM-7',
    id: '1007',
    self: `${baseUrl}/rest/api/2/issue/1007`,
    fields: {
      summary: 'Nothing works',
      status: { name: statusName, statusCategory: { key: statusCategoryKey, name: statusName } },
      creator: linus,
      assignee: { displayName: 'Ada Lovelace', name: 'ada' },
      labels: ['bug'],
      created: ago(4000),
      updated: ago(50),
      description: 'It does not work at all.',
      comment: { total: comments.length },
    },
  })

  const server: Server = createServer((req, res) => {
    void readRequestBody(req).then((raw) => {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(data))
      }
      const url = req.url ?? ''
      const method = req.method ?? 'GET'
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { message: 'Unauthorized' })
      // Simulate Jira Data Center / Server (REST API v2 only)
      if (url.startsWith('/rest/api/3/')) return json(404, { message: 'Not Found' })
      if (url === '/rest/api/2/myself') return json(200, { name: 'ada', key: 'ada', displayName: 'Ada Lovelace' })
      if (url === '/rest/api/2/search' && method === 'POST') {
        return json(200, { issues: [team7(), ...items.values()] })
      }
      if (url === '/rest/api/2/issue/TEAM-7' && method === 'GET') return json(200, team7())
      if (url === '/rest/api/2/issue/TEAM-7/comment?maxResults=200' && method === 'GET') return json(200, { comments })
      if (url === '/rest/api/2/issue/TEAM-7/comment' && method === 'POST') {
        const parsed = JSON.parse(raw) as { body: string }
        comments.push({ id: String(100 + comments.length), body: parsed.body, author: { displayName: 'Ada Lovelace' }, created: new Date().toISOString() })
        return json(201, { id: String(100 + comments.length) })
      }
      if (url === '/rest/api/2/issue/TEAM-7/transitions' && method === 'GET') {
        return json(200, {
          transitions: [
            { id: '11', name: 'In Progress', to: { name: 'In Progress' } },
            { id: '21', name: 'Done', to: { name: 'Done' } },
          ],
        })
      }
      if (url === '/rest/api/2/issue/TEAM-7/transitions' && method === 'POST') {
        const parsed = JSON.parse(raw) as { transition: { id: string } }
        if (parsed.transition.id === '21') {
          statusName = 'Done'
          statusCategoryKey = 'done'
        }
        return json(204, {})
      }
      if (url === '/rest/api/2/issue' && method === 'POST') {
        const parsed = JSON.parse(raw) as { fields: { summary: string; description?: string } }
        const createdItem = {
          key: 'TEAM-8',
          id: '1008',
          self: `${baseUrl}/rest/api/2/issue/1008`,
          fields: {
            summary: parsed.fields.summary,
            status: { name: 'To Do', statusCategory: { key: 'new', name: 'To Do' } },
            creator: { displayName: 'Ada Lovelace', name: 'ada' },
            assignee: { displayName: 'Ada Lovelace', name: 'ada' },
            labels: [],
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
            description: parsed.fields.description ?? '',
          },
        }
        items.set('TEAM-8', createdItem)
        return json(201, { key: 'TEAM-8' })
      }
      if (url === '/rest/api/2/issue/TEAM-8' && method === 'GET') return json(200, items.get('TEAM-8'))
      if (url === '/rest/api/2/issue/TEAM-8/comment?maxResults=200' && method === 'GET') return json(200, { comments: [] })
      if (url === '/rest/api/2/issue/TEAM-8/transitions' && method === 'GET') return json(200, { transitions: [] })
      return json(404, { message: 'Not Found' })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return { baseUrl }
}

const openJiraPreferences = async (page: Page): Promise<void> => {
  await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: 'Jira', exact: true }).click()
  await page.getByTestId('preferences-jira').waitFor()
}

describe('Jira work items, through a PAT token', () => {
  test('signs in with a PAT in Preferences, loads Jira in the sidebar, IssueView, and Launchpad My issues, and signs out', async () => {
    const PAT = 'jira-pat-e2e-secret'
    const jira = await standInJiraServer(PAT)
    const fixture = await repository()
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    // Initially no acli and no PAT: no Jira section.
    await ensureSectionOpen(page, 'pull-requests')
    await expect.poll(() => section(page, 'pull requests').innerText(), { timeout: 15_000 }).toContain('Available for repositories')
    expect(await page.locator('[data-section="jira"]').count()).toBe(0)

    // Sign in via Preferences > Jira using the PAT.
    await openJiraPreferences(page)
    await page.getByTestId('preferences-jira').getByText('Not signed in').waitFor()
    await page.getByTestId('jira-sign-in-token').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Site URL').fill(jira.baseUrl)
    await dialog.getByLabel('Token').fill(PAT)
    await dialog.getByRole('button', { name: 'Sign in' }).click()

    await page.getByTestId('jira-account').waitFor()
    expect(await page.getByTestId('preferences-jira').innerText()).toContain('Ada Lovelace')
    expect(await page.getByTestId('preferences-jira').innerText()).toContain(jira.baseUrl)

    // Token is never left in settings.json; stored in jira-accounts.json.
    const stored = await fs.readFile(path.join(app.userDataDir, 'jira-accounts.json'), 'utf8')
    expect(stored.includes(PAT)).toBe(!stored.includes('tokenEncrypted'))
    expect(await fs.readFile(path.join(app.userDataDir, 'settings.json'), 'utf8').catch(() => '')).not.toContain(PAT)

    // Switch back to the repository: Jira section appears automatically and lists TEAM-7.
    await page.getByRole('tab', { name: 'repo' }).click()
    await ensureSectionOpen(page, 'tracker:jira')
    const own = page.getByTestId('jira-TEAM-7')
    await own.waitFor()
    expect(await own.innerText()).toContain('Nothing works')

    // Open TEAM-7 in IssueView, add a comment, and transition its status.
    await own.click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('TEAM-7')
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')
    expect(await view.innerText()).toContain('It does not work at all.')
    await page.getByLabel('Write a comment').fill('Verified via PAT')
    await page.getByTestId('issue-comment-send').click()
    await waitFor(() => page.getByTestId('issue-comment').count(), (count) => count === 2, 'the PAT comment to appear')

    await page.getByTestId('issue-move-to').selectOption('Done')
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Closed')

    // Create a new work item.
    await page.getByTestId('close-view').click()
    await page.getByRole('button', { name: 'Create work item' }).click()
    const createDialog = page.getByRole('dialog')
    await createDialog.getByLabel('Project key', { exact: true }).fill('TEAM')
    await createDialog.getByLabel('Summary', { exact: true }).fill('Add PAT support')
    await createDialog.getByLabel('Description').fill('Created from E2E test')
    await createDialog.getByRole('button', { name: 'Create work item' }).click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('TEAM-8')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Add PAT support')

    // Check Launchpad > My issues tab lists Jira issues.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    await page.getByTestId('launchpad-tab-issues').click()
    await page.getByTestId('launchpad-my-issues').waitFor()
    await page.getByTestId('launchpad-issues-provider').waitFor()
    expect(await page.getByTestId('launchpad-issues-provider').innerText()).toContain('Jira')
    await page.getByTestId('launchpad-issues-table').getByText('TEAM-7').waitFor()

    // Sign out in Preferences > Jira: Jira section disappears from the repository sidebar.
    await openJiraPreferences(page)
    await page.getByTestId('jira-account').getByRole('button', { name: 'Sign out' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click()
    await page.getByTestId('preferences-jira').getByText('Not signed in').waitFor()

    await page.getByRole('tab', { name: 'repo' }).click()
    await waitFor(() => page.locator('[data-section="jira"]').count(), (count) => count === 0, 'Jira section to disappear after sign-out')
  })
})
