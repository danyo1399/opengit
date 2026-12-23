import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, serveRemote, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const ADDRESS = 'https://gitlab.com/acme/widget'
const mr = (number: number): string => `${ADDRESS}/-/merge_requests/${number}`
const issue = (number: number): string => `${ADDRESS}/-/issues/${number}`
const ada = { username: 'ada', name: 'Ada Lovelace', avatar_url: '' }

/**
 * What acme/widget has on GitLab, as the GitLab API's entities say, which is what `glab` prints as
 * JSON: a merge request of the user's own whose pipeline passed, a draft waiting for their review
 * that conflicts and failed its pipeline, and an issue assigned to them.
 */
async function fixtureData(f: Fixture): Promise<void> {
  const mergeRequest = (number: number, title: string, extra: Record<string, unknown>): Record<string, unknown> => ({
    iid: number,
    title,
    state: 'opened',
    draft: false,
    description: '',
    author: ada,
    assignees: [],
    reviewers: [],
    labels: [],
    source_branch: 'feature/answer',
    target_branch: 'main',
    sha: '1'.repeat(40),
    created_at: ago(300),
    updated_at: ago(20),
    web_url: mr(number),
    detailed_merge_status: 'mergeable',
    has_conflicts: false,
    head_pipeline: { status: 'success' },
    ...extra,
  })
  const theIssue = (number: number, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    iid: number,
    title,
    state: 'opened',
    description: '',
    author: ada,
    assignees: [],
    labels: [],
    created_at: ago(400),
    updated_at: ago(50),
    closed_at: null,
    web_url: issue(number),
    ...extra,
  })
  const write = (name: string, data: unknown): Promise<void> => fs.writeFile(f.path(name), JSON.stringify(data))
  await Promise.all([
    fs.mkdir(f.path('bin'), { recursive: true }),
    fs.mkdir(f.path('mr'), { recursive: true }),
    fs.mkdir(f.path('issue'), { recursive: true }),
  ])
  await Promise.all([
    // Lists: the open ones, and what the tool answers to each narrowing.
    write('mr-opened.json', [
      mergeRequest(1, 'Answer the question', {}),
      mergeRequest(2, 'Rewrite everything', { draft: true, author: { username: 'linus' }, reviewers: [ada], detailed_merge_status: 'conflict', has_conflicts: true, head_pipeline: { status: 'failed' } }),
      // One from somewhere else, whose branch is on no remote of this repository’s.
      mergeRequest(3, 'From a fork', { source_branch: 'feature/forked', web_url: mr(3) }),
    ]),
    write('mr-merged.json', [mergeRequest(5, 'Long since merged', { state: 'merged' })]),
    write('mr-labeled.json', [mergeRequest(7, 'Labelled a bug', { labels: ['bug'] })]),
    write('issue-opened.json', [theIssue(7, 'Nothing works', { assignees: [ada], labels: ['bug'] }), theIssue(12, 'Add a dark theme', { author: { username: 'guy' }, labels: ['enhancement'] })]),
    write('issue-mine.json', [theIssue(7, 'Nothing works', { assignees: [ada], labels: ['bug'] })]),
    write('issue-labeled.json', [theIssue(12, 'Add a dark theme', { labels: ['enhancement'] })]),
    write('issue-closed.json', [theIssue(3, 'The button is grey', { state: 'closed' })]),
    // One read on its own. Its comments are kept apart, as notes the tool hands back under `Notes`.
    write('mr/9.json', mergeRequest(9, 'Answer it properly', { description: 'It does now.' })),
    write('issue/3.json', theIssue(3, 'The button is grey', { state: 'closed', description: 'Already fixed.' })),
    write('issue/7.json', theIssue(7, 'Nothing works', { author: { username: 'linus' }, assignees: [ada], labels: ['bug'], description: 'It does not work at all.\n\n- [ ] reproduce\n- [ ] then **fix** it' })),
    write('issue/8.json', theIssue(8, 'Add a dark theme', { description: 'Preferably **blue**.' })),
    fs.writeFile(
      f.path('notes-7.txt'),
      [1, 2, 3]
        .map((id) => JSON.stringify({ id, body: ['Can you share the log?', 'changed the description', 'Here it is: nothing was printed.'][id - 1], author: id === 3 ? ada : { username: 'linus' }, created_at: ago(3000 - id * 100), system: id === 2 }))
        .join('\n') + '\n',
    ),
  ])
}

/**
 * A stand-in for `glab`, answering from what `fixtureData` wrote, by what it is asked:
 * the open ones unless told which, and what was done to an issue kept in the fixture's
 * folder. It records all it is asked.
 */
function standInScript(f: Fixture, hosts: { host: string; state: string; user?: string }[]): Promise<void> {
  const script = [
    '#!/bin/sh',
    'D="__ROOT__"',
    'NODE="__NODE__"',
    'echo "glab $*" >> "$D/glab.log"',
    'case "$1 $2" in',
    '  "auth status") cat "$D/hosts.json" ;;',
    '  "mr list")',
    '    case "$*" in',
    '      *--merged*) cat "$D/mr-merged.json" ;;',
    '      *--label*) cat "$D/mr-labeled.json" ;;',
    '      *) cat "$D/mr-opened.json" ;;',
    '    esac ;;',
    '  "mr view") cat "$D/mr/$3.json" ;;',
    '  "mr create") echo "__MR9__" ;;',
    '  "issue list")',
    '    case "$*" in',
    '      *--search*#3*) echo \'[]\' ;;',
    '      *--assignee*) cat "$D/issue-mine.json" ;;',
    '      *--label*) cat "$D/issue-labeled.json" ;;',
    '      *--closed*) cat "$D/issue-closed.json" ;;',
    '      *) cat "$D/issue-opened.json" ;;',
    '    esac ;;',
    '  "issue view")',
    // The issue as it stands, closed while a marker says so, with the notes made on it since.
    '    sed="s/}\\$/,\\\"Notes\\":[$(paste -sd, - "$D/notes-$3.txt" 2>/dev/null)]}/"',
    '    [ -f "$D/closed-$3" ] && sed="$sed; s/\\"state\\":\\"opened\\"/\\"state\\":\\"closed\\"/"',
    '    sed -e "$sed" "$D/issue/$3.json" ;;',
    '  "issue note") last=""; for arg in "$@"; do last="$arg"; done',
    '    echo "{\\"id\\":9,\\"body\\":\\"$last\\",\\"author\\":{\\"username\\":\\"ada\\"},\\"created_at\\":\\"__NOW__\\",\\"system\\":false}" >> "$D/notes-$3.txt" ;;',
    '  "issue close") touch "$D/closed-$3" ;;',
    '  "issue reopen") rm -f "$D/closed-$3" ;;',
    '  "issue create")',
    '    "$NODE" -e \'',
    '      const fs = require("node:fs");',
    '      const path = require("node:path");',
    '      const dir = process.argv[1];',
    '      const args = process.argv.slice(2);',
    '      let title = "";',
    '      let desc = "";',
    '      for (let i = 0; i < args.length; i++) {',
    '        if (args[i] === "--title") title = args[++i] ?? "";',
    '        else if (args[i] === "--description") desc = args[++i] ?? "";',
    '      }',
    '      if (desc.includes("/uploads/")) {',
    '        const file = path.join(dir, "issue", "8.json");',
    '        const current = JSON.parse(fs.readFileSync(file, "utf8"));',
    '        current.title = title;',
    '        current.description = desc;',
    '        fs.writeFileSync(file, JSON.stringify(current));',
    '      }',
    '    \' "$D" "$@"',
    '    echo "__ISSUE8__" ;;',
    '  "api "*)',
    '    "$NODE" -e \'',
    '      const fs = require("node:fs");',
    '      const path = require("node:path");',
    '      const args = process.argv.slice(1);',
    '      const formIdx = args.indexOf("--form");',
    '      const spec = formIdx >= 0 ? (args[formIdx + 1] ?? "") : "";',
    '      const filePath = spec.replace(/^file=@/, "");',
    '      const st = fs.statSync(filePath);',
    '      if (!st.isFile() || st.size <= 0) process.exit(1);',
    '      const base = path.basename(filePath);',
    '      const url = "/uploads/abc123/" + base;',
    '      process.stdout.write(JSON.stringify({ url, markdown: "![img](" + url + ")" }));',
    '    \' "$@" ;;',
    '  *) echo "glab: unknown command: $*" >&2; exit 1 ;;',
    'esac',
    '',
  ]
    .join('\n')
    .replaceAll('__ROOT__', f.root)
    .replaceAll('__NODE__', process.execPath)
    .replaceAll('__MR9__', mr(9))
    .replaceAll('__ISSUE8__', issue(8))
    .replaceAll('__NOW__', ago(0))
  return fs.writeFile(f.path('hosts.json'), JSON.stringify({ hosts: hosts.map((host) => ({ ...host, api_endpoint: `https://${host.host}/api/v4` })) })).then(() =>
    fs.writeFile(path.join(f.path('bin'), 'glab'), script, { mode: 0o755 }),
  )
}

/** The stand-in for `glab`, first on the path, signed in as `hosts` say. */
async function standIn(f: Fixture, hosts: { host: string; state: string; user?: string }[]): Promise<void> {
  await fixtureData(f)
  await standInScript(f, hosts)
}

/** A repository that tracks acme/widget on GitLab, by the address named. */
async function repository(host: string, setup: (f: Fixture) => Promise<void>, scheme = 'https'): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', `${scheme}://${host}/acme/widget.git`])
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    await setup(f)
  })
}

const asked = (fixture: Fixture): Promise<string> => fs.readFile(fixture.path('glab.log'), 'utf8').catch(() => '')
const section = (page: Page, title: string) => page.locator(`[data-section="${title}"]`)
/** A section of the Launchpad, by the title of its heading. */
const launchpadSection = (page: Page, title: string) => page.locator('section', { has: page.getByRole('heading', { name: title }) })
const signedIn = (host = 'gitlab.com', user = 'ada'): { host: string; state: string; user: string } => ({ host, state: 'success', user })

describe('GitLab merge requests, through the glab CLI', () => {
  test('the panel lists the merge requests with what stands out about each, narrows them by GitLab’s own filter syntax, checks one out, and opens a new one', async () => {
    const fixture = await repository('gitlab.com', async (f) => {
      await standIn(f, [signedIn()])
      // The branch the first merge request comes from, as a fetch would have left it.
      f.git(['update-ref', 'refs/remotes/origin/feature/answer', f.git(['rev-parse', 'HEAD']).trim()])
    })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await ensureSectionOpen(page, 'pull-requests')

    // Called merge requests there, and listed with what stands out about each.
    const panel = section(page, 'merge requests')
    const own = page.getByTestId('pull-request-1')
    await own.waitFor()
    expect(await own.innerText()).toContain('Answer the question')
    const review = page.getByTestId('pull-request-2')
    await review.getByText('Draft', { exact: true }).waitFor()
    await review.getByRole('img', { name: 'Waiting for your review' }).waitFor()
    await review.getByRole('img', { name: 'Has merge conflicts' }).waitFor()
    expect(await panel.getByText(ADDRESS, { exact: true }).count()).toBe(1)
    expect(await page.getByRole('button', { name: 'Create merge request' }).count()).toBe(1)
    expect(await page.locator('[data-section="issues"]').count()).toBe(1)

    // Its menu checks the branch out, from the remote's copy of it.
    await own.click({ button: 'right' })
    for (const item of ['Open in browser', 'Check out feature/answer', 'Copy link']) await page.getByRole('menuitem', { name: item }).waitFor()
    await page.getByRole('menuitem', { name: 'Check out feature/answer' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === 'feature/answer', 'the branch of the merge request to be checked out')

    // A new one from the branch: the tool is given every input as flags, and asked no question.
    await page.getByRole('button', { name: 'Create merge request' }).click()
    const form = page.getByRole('dialog')
    await form.getByRole('heading', { name: 'Create a merge request' }).waitFor()
    expect(await form.innerText()).toContain('From feature/answer on https://gitlab.com/acme/widget.')
    await expect.poll(() => form.getByLabel('Title', { exact: true }).inputValue()).toBe('First')
    await form.getByLabel('Title', { exact: true }).fill('Answer it properly')
    await form.getByLabel('Description').fill('It does now.')
    await form.getByRole('checkbox', { name: 'Create as a draft' }).check()
    await form.getByRole('button', { name: 'Create merge request' }).click()
    await page.getByText('Merge request #9 created').waitFor()

    // The filter is GitLab's own: each attribute becomes the option the tool takes for it, and the state says which to list.
    const filter = page.getByTestId('pull-request-filter')
    await filter.fill('Label = bug')
    await page.getByTestId('pull-request-7').waitFor()
    expect(await page.getByTestId('pull-request-1').count()).toBe(0)
    await filter.fill('Status = merged')
    await page.getByTestId('pull-request-5').waitFor()
    expect(await page.getByTestId('pull-request-5').innerText()).toContain('Long since merged')
    await filter.fill('assignee:@me draft = yes')
    await expect.poll(() => page.getByTestId('pull-request-summary').innerText()).toContain('assignee:@me draft = yes')
    // What GitLab's list filters by but the tool has no option for is said so, not dropped.
    await filter.fill('Epic = 42')
    await page.getByTestId('pull-request-unsupported').waitFor()
    expect(await page.getByTestId('pull-request-unsupported').innerText()).toBe("GitLab’s list can filter by Epic, its command-line tool cannot.")
    await filter.fill('')

    // Asked of the CLI, by the repository's address, in GitLab's own JSON.
    const log = await asked(fixture)
    expect(log).toContain('glab auth status --all --output json')
    expect(log).toContain(`glab mr list --repo ${ADDRESS} --output json --per-page 50 --label bug`)
    expect(log).toContain(`glab mr list --repo ${ADDRESS} --output json --per-page 50 --merged`)
    expect(log).toContain(`glab mr list --repo ${ADDRESS} --output json --per-page 50 --assignee @me --draft`)
    expect(log).toContain(`glab mr create --repo ${ADDRESS} --source-branch feature/answer --target-branch main --title Answer it properly --description It does now. --draft --yes`)
    expect(log).toContain(`glab mr view 9 --repo ${ADDRESS} --output json`)
    // Nothing is asked of GitHub's tool for a repository on GitLab, and nothing but.
    expect(log.match(/glab auth status/g)).toHaveLength(1)
  })

  test('checks out a merge request whose branch is not on the remote, from the ref GitLab keeps for it, as for one from a fork', async () => {
    const fixture = await repository(
      'gitlab.com',
      async (f) => {
        await standIn(f, [signedIn()])
        await serveRemote(f, 'refs/heads/main', 'refs/merge-requests/3/head')
      f.git(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
      },
      // Over plain HTTP, as the stand-in for GitLab's server answers.
      'http',
    )
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-3').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Check out feature/forked' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === 'feature/forked', 'the merge request to be checked out')
    expect(fixture.git(['rev-parse', 'refs/remotes/origin/feature/forked']).trim()).toBe(fixture.git(['rev-parse', 'HEAD']).trim())
  })

  test('the Launchpad gathers the repository, its merge requests and its issues', async () => {
    const fixture = await repository('gitlab.com', async (f) => void (await standIn(f, [signedIn()])))
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await ensureSectionOpen(page, 'issues')
    // Once the panel has asked for its own list.
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    // The user's own merge request, and the one waiting for their review; and the issue assigned to them.
    const own = launchpadSection(page, 'Your pull requests').getByTestId('launchpad-pr-1')
    await own.waitFor()
    expect(await own.innerText()).toContain('feature/answer → main')
    const review = launchpadSection(page, 'Pull requests to review').getByTestId('launchpad-pr-2')
    await review.waitFor()
    expect(await review.innerText()).toContain('Checks failing')
    expect(await launchpadSection(page, 'Issues assigned to you').innerText()).toContain('Nothing works')
    expect(await page.getByTestId('launchpad-unavailable').count()).toBe(0)
    // Asked of the CLI for the open ones, and for the issues assigned to the user.
    const log = await asked(fixture)
    expect(log).toContain(`glab mr list --repo ${ADDRESS} --output json --per-page 50`)
    expect(log).toContain(`glab issue list --repo ${ADDRESS} --output json --per-page 50 --assignee @me`)
  })

  test('a server of GitLab’s own counts once the tool says it is signed in to it, and is left alone while it does not', async () => {
    const there = await repository('gitlab.example.com', async (f) => {
      await standIn(f, [signedIn('gitlab.com'), signedIn('gitlab.example.com', 'ada-at-work')])
    })
    app = await launchApp({ openPath: there.dir, path: there.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await page.getByTestId('pull-request-1').waitFor()
    expect(await page.getByTestId('pull-request-summary').innerText()).toContain('https://gitlab.example.com/acme/widget')
    expect(await asked(there)).toContain('glab mr list --repo https://gitlab.example.com/acme/widget --output json --per-page 50')
    await app.close()
    app = null

    // Not a server the tool knows: not GitLab to the app, whatever it looks like.
    const elsewhere = await repository('gitlab.example.com', async (f) => {
      await standIn(f, [signedIn()])
    })
    app = await launchApp({ openPath: elsewhere.dir, path: elsewhere.path('bin') })
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'pull-requests')
    // Not GitLab to the app: the panel keeps its default title. Once both tools have said the address is not theirs; GitHub's takes a moment for a server it does not know.
    await expect.poll(() => section(app!.page, 'pull requests').innerText(), { timeout: 15_000 }).toContain('Available for repositories on GitHub, GitLab, Azure DevOps or Bitbucket.')
    expect(await app.page.locator('[data-section="issues"]').count()).toBe(0)
  })

  test('says to sign in when the tool is not, and to install it when it is not there', async () => {
    const signedOut = await repository('gitlab.com', async (f) => {
      await standIn(f, [{ host: 'gitlab.com', state: 'error' }])
    })
    app = await launchApp({ openPath: signedOut.dir, path: signedOut.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await expect.poll(() => section(page, 'merge requests').innerText(), { timeout: 15_000 }).toContain('Sign in to GitLab: run "glab auth login" in a terminal.')
    await app.close()
    app = null

    const missing = await repository('gitlab.com', async () => {})
    app = await launchApp({ openPath: missing.dir })
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'pull-requests')
    await expect.poll(() => section(app!.page, 'merge requests').innerText(), { timeout: 15_000 }).toContain('Install the GitLab CLI (glab)')
  })
})

describe('GitLab issues, through the glab CLI', () => {
  test('the panel lists the issues from whichever list is asked for, and one opens in the app with what it says and what was said about it', async () => {
    const fixture = await repository('gitlab.com', async (f) => {
      await standIn(f, [signedIn()])
    })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')

    // Those assigned to the signed-in user to start with.
    const own = page.getByTestId('issue-7')
    await own.waitFor()
    expect(await own.innerText()).toContain('Nothing works')
    expect(await page.getByTestId('issue-12').count()).toBe(0)
    expect(await page.getByTestId('issue-summary').innerText()).toBe(ADDRESS)

    // Every issue of the project when asked, narrowed by a label and by a state.
    await section(page, 'issues').getByRole('radio', { name: 'All', exact: true }).click()
    await page.getByTestId('issue-12').waitFor()
    const filter = page.getByTestId('issue-filter')
    await filter.fill('Label = enhancement')
    // The filter as typed is shown under the list once the list for it is in: then the other is gone.
    await expect.poll(() => page.getByTestId('issue-summary').innerText()).toContain('Label = enhancement')
    expect(await page.getByTestId('issue-7').count()).toBe(0)
    expect(await page.getByTestId('issue-12').count()).toBe(1)
    await filter.fill('status = closed')
    await page.getByTestId('issue-3').waitFor()
    await filter.fill('#3')
    await page.getByTestId('issue-3').waitFor()
    await page.getByTestId('issue-3').click()
    await page.getByTestId('issue-view').waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('#3')
    expect(await page.getByTestId('issue-title').innerText()).toBe('The button is grey')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Closed')
    await page.getByTestId('close-view').click()
    await filter.fill('')

    // Opened where the graph was: its state, who opened it, its labels, its text, and the comments under it.
    await own.waitFor()
    await own.click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('#7')
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Open')
    expect(await view.innerText()).toContain('linus opened this')
    const body = view.locator('.og-markdown').first()
    expect(await body.locator('input[type="checkbox"]').count()).toBe(2)
    expect(await body.locator('strong').innerText()).toBe('fix')
    const comments = view.getByTestId('issue-comment')
    expect(await comments.count()).toBe(2)
    expect(await comments.first().innerText()).toContain('Can you share the log?')
    expect(await comments.last().innerText()).toContain('nothing was printed')

    // A comment added, the issue closed and reopened: each asked of the tool, and read again after.
    await page.getByLabel('Write a comment').fill('Same here.')
    await page.getByTestId('issue-comment-send').click()
    await waitFor(() => page.getByTestId('issue-comment').count(), (count) => count === 3, 'the comment to be listed')
    await page.getByRole('button', { name: 'Close issue' }).click()
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Closed')
    await page.getByRole('button', { name: 'Reopen issue' }).click()
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Open')

    // And one made new, shown as it stands.
    await page.getByTestId('close-view').click()
    await page.getByTestId('create-issue-button').click()
    const form = page.getByTestId('create-issue-view')
    await form.getByLabel('Title', { exact: true }).fill('Add a dark theme')
    await form.getByLabel('Description').fill('Preferably **blue**.')
    await form.getByRole('button', { name: 'Create issue' }).click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('#8')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Add a dark theme')

    const log = await asked(fixture)
    expect(log).toContain(`glab issue list --repo ${ADDRESS} --output json --per-page 50 --assignee @me`)
    expect(log).toContain(`glab issue list --repo ${ADDRESS} --output json --per-page 50 --all --label enhancement`)
    expect(log).toContain(`glab issue list --repo ${ADDRESS} --output json --per-page 50 --closed`)
    expect(log).toContain(`glab issue view 3 --repo ${ADDRESS} --comments --output json`)
    expect(log).toContain(`glab issue view 7 --repo ${ADDRESS} --comments --output json`)
    expect(log).toContain(`glab issue note 7 --repo ${ADDRESS} --message Same here.`)
    expect(log).toContain(`glab issue close 7 --repo ${ADDRESS}`)
    expect(log).toContain(`glab issue reopen 7 --repo ${ADDRESS}`)
    expect(log).toContain(`glab issue create --repo ${ADDRESS} --title Add a dark theme --description Preferably **blue**. --yes`)
  })

  test('a branch is made for an issue, named for it', async () => {
    const fixture = await repository('gitlab.com', async (f) => {
      await standIn(f, [signedIn()])
    })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').click()
    await page.getByTestId('issue-view').waitFor()
    await page.getByTestId('issue-branch').click()
    const dialog = page.getByRole('dialog')
    await expect.poll(() => dialog.getByLabel('Name', { exact: true }).inputValue()).toBe('7-nothing-works')
    await dialog.getByRole('button', { name: 'Create branch' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === '7-nothing-works', 'the branch made for the issue')
  })

  test('attaches images when creating a GitLab issue and renders them inline', async () => {
    const fixture = await repository('gitlab.com', async (f) => {
      await standIn(f, [{ host: 'gitlab.com', state: 'success', user: 'ada' }])
    })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
    const shotPath = fixture.path('screen.png')
    await fs.writeFile(shotPath, png)

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.route('https://gitlab.com/acme/widget/uploads/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: png }),
    )

    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('create-issue-button').click()
    const form = page.getByTestId('create-issue-view')
    await form.waitFor()

    await form.getByLabel('Title', { exact: true }).fill('GitLab screenshot')
    await form.getByLabel('Description').fill('Look:')
    await form.getByTestId('create-issue-image-input').setInputFiles([shotPath])
    await expect.poll(() => form.getByTestId('create-issue-image-chip').count()).toBe(1)

    await form.getByTestId('create-issue-submit').click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('#8')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('GitLab screenshot')

    const img = page.getByTestId('issue-view').locator('img.og-markdown__image')
    await img.waitFor({ state: 'attached' })
    expect(await img.getAttribute('src')).toBe('https://gitlab.com/acme/widget/uploads/abc123/screen.png')
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)

    const log = await asked(fixture)
    expect(log).toContain('glab api --method POST projects/acme%2Fwidget/uploads --form file=@')
  })
})
