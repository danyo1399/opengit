import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const ORG = 'https://dev.azure.com/acme'
const ada = {
  displayName: 'Ada Lovelace',
  id: 'ada-id',
  uniqueName: 'ada@example.com',
  imageUrl: 'https://dev.azure.com/acme/_api/_common/identityImage?id=ada-id',
  descriptor: 'aad.ada',
}
const linus = { displayName: 'Linus T', id: 'linus-id', uniqueName: 'linus@example.com' }
/** What the service says of the Task type, as it answered for a public project: the states it allows, each in a category, and which lead where from each. */
const TASK_TYPE = {
  name: 'Task',
  referenceName: 'Microsoft.VSTS.WorkItemTypes.Task',
  states: [
    { name: 'Backlog', color: 'ec008c', category: 'Proposed' },
    { name: 'In Progress', color: '292e6b', category: 'InProgress' },
    { name: 'Tracking (blocked)', color: 'e60017', category: 'InProgress' },
    { name: 'Waiting for Rollout', color: 'aaaaaa', category: 'InProgress' },
    { name: 'Done', color: '4E9D5D', category: 'Completed' },
  ],
  transitions: {
    '': [{ to: 'Backlog', actions: null }],
    'In Progress': ['Backlog', 'In Progress', 'Tracking (blocked)', 'Waiting for Rollout', 'Done'].map((to) => ({ to, actions: null })),
  },
}

/**
 * What acme/Fabrikam's widget has, as the REST API of Azure DevOps answers
 * it, which is what `az` prints: a pull request of the user's own, and a
 * draft waiting on their review that conflicts; work items by the reference's
 * own shape.
 */
async function fixtureData(f: Fixture): Promise<void> {
  const pullRequest = (number: number, title: string, extra: Record<string, unknown>): Record<string, unknown> => ({
    repository: { id: 'cc34ec63', name: 'widget', project: { id: '2972bb5c', name: 'Fabrikam' }, url: `${ORG}/2972bb5c/_apis/git/repositories/cc34ec63` },
    pullRequestId: number,
    codeReviewId: number,
    status: 'active',
    createdBy: ada,
    creationDate: ago(300),
    title,
    description: '',
    sourceRefName: 'refs/heads/user/gardener/audit',
    targetRefName: 'refs/heads/main',
    mergeStatus: 'succeeded',
    isDraft: false,
    reviewers: [],
    lastMergeSourceCommit: { commitId: '1'.repeat(40), url: `${ORG}/_apis/git/repositories/cc34ec63/commits/${'1'.repeat(40)}` },
    ...extra,
  })
  const workItem = (number: number, title: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: number,
    rev: 1,
    fields: {
      'System.AreaPath': 'Fabrikam',
      'System.TeamProject': 'Fabrikam',
      'System.WorkItemType': 'Task',
      'System.State': 'In Progress',
      'System.AssignedTo': ada,
      'System.CreatedDate': ago(400),
      'System.CreatedBy': ada,
      'System.ChangedDate': ago(50),
      'System.Title': title,
      ...fields,
    },
  })
  const write = (name: string, data: unknown): Promise<void> => fs.writeFile(f.path(name), JSON.stringify(data))
  await Promise.all([fs.mkdir(f.path('bin'), { recursive: true }), fs.mkdir(f.path('wi'), { recursive: true })])
  await Promise.all([
    write('me.json', {
      authenticatedUser: { id: 'ada-id', providerDisplayName: 'Ada Lovelace', customDisplayName: 'Ada Lovelace', isActive: true, properties: { Account: { $type: 'System.String', $value: 'ada@example.com' } } },
      deploymentType: 'hosted',
    }),
    write('pr-active.json', [
      pullRequest(1, 'Enable the audit attribute', {}),
      pullRequest(2, 'Rewrite everything', { isDraft: true, createdBy: linus, mergeStatus: 'conflicts', reviewers: [{ ...ada, isRequired: true, vote: 0 }] }),
    ]),
    write('pr-completed.json', [pullRequest(5, 'Long since completed', { status: 'completed', closedDate: ago(20) })]),
    write('pr-created.json', pullRequest(9, 'Answer it properly', { description: 'It does now.', isDraft: true })),
    write('wi-mine.json', [workItem(7, 'Nothing works', { 'System.Tags': 'client; sample', 'System.CreatedBy': linus })]),
    write('wi-open.json', [workItem(7, 'Nothing works', { 'System.Tags': 'client; sample', 'System.CreatedBy': linus }), workItem(12, 'Add a login screen', { 'System.AssignedTo': null, 'System.CreatedBy': linus })]),
    write('wi-login.json', [workItem(12, 'Add a login screen', { 'System.AssignedTo': null, 'System.CreatedBy': linus })]),
    write('wi-done.json', [workItem(3, 'The button is grey', { 'System.State': 'Done', 'System.AssignedTo': null, 'System.CreatedBy': linus })]),
    write('wi/3.json', workItem(3, 'The button is grey', { 'System.State': 'Done', 'System.AssignedTo': null, 'System.CreatedBy': linus, 'System.Description': '<p>Done.</p>' })),
    write('wi-created.json', workItem(8, 'Add a dark theme', { 'System.AssignedTo': null, 'System.Description': 'Preferably **blue**.' })),
    // The same one, read again once it is opened.
    write('wi/8.json', workItem(8, 'Add a dark theme', { 'System.AssignedTo': null, 'System.Description': 'Preferably **blue**.' })),
    // Read on its own, with a place holder where its state goes: in whatever state it was last moved to.
    fs.writeFile(
      f.path('wi/7.json'),
      JSON.stringify(
        workItem(7, 'Nothing works', {
          'System.Tags': 'client; sample',
          'System.CreatedBy': linus,
          'System.Description': '<div><p>It does not <b>work</b> at all.</p><ul><li>reproduce it</li><li>then fix it</li></ul></div>',
        }),
      ).replace('"System.State":"In Progress"', '"System.State":"__STATE__"'),
    ),
    write('type-Task.json', TASK_TYPE),
    // One comment of the reference's own shape, and one deleted, as the Comments resource lists them.
    fs.writeFile(
      f.path('comments-7.jsonl'),
      [
        JSON.stringify({ workItemId: 7, commentId: 45, version: 1, text: 'Can you share the log?', createdBy: linus, createdDate: ago(3000), modifiedBy: linus, modifiedDate: ago(3000), isDeleted: false }),
        JSON.stringify({ workItemId: 7, commentId: 44, version: 1, text: 'Deleted since', createdBy: linus, createdDate: ago(2900), isDeleted: true }),
        JSON.stringify({ workItemId: 7, commentId: 43, version: 1, text: '<p>Was <b>html</b>.</p>', format: 'html', createdBy: ada, createdDate: ago(2000), isDeleted: false }),
      ].join('\n') + '\n',
    ),
  ])
}

/**
 * A stand-in for `az`, answering from what `fixtureData` wrote, by what it is
 * asked. What is said on a work item is kept in the fixture's folder, to be
 * listed with its comments after. It records all it is asked. `refusal` is
 * what it writes instead, and how it ends, when it is to refuse everything.
 */
async function standIn(f: Fixture, refusal?: { text: string; code: number }): Promise<void> {
  await fixtureData(f)
  const script = [
    '#!/bin/sh',
    'D="__ROOT__"',
    'echo "az $*" >> "$D/az.log"',
    ...((refusal ? [`echo "__TEXT__" >&2; exit ${refusal.code}`] : []) as string[]),
    // Dispatched on its first three words, as its commands are that long.
    'case "$1 $2 $3" in',
    '  "devops invoke --org")',
    '    case "$*" in',
    '      *connectionData*) cat "$D/me.json" ;;',
    // What the service says of a work item type: the states it allows.
    '      *workitemtypes*) cat "$D/type-Task.json" ;;',
    // The comments of a work item, with what was said on it since; refusing, while a marker says so.
    '      *)',
    '        [ -f "$D/comments-fail" ] && { echo "ERROR: The resource cannot be found." >&2; exit 1; }',
    '        said="$D/said-$(echo "$*" | sed -e "s/.*workItemId=\\([0-9]*\\).*/\\1/").jsonl"',
    '        all=$(cat "$D/comments-7.jsonl" "$said" 2>/dev/null | paste -sd, -)',
    '        count=$(cat "$D/comments-7.jsonl" "$said" 2>/dev/null | grep -c .)',
    // printf, not echo: it prints what it is given, where this shell's echo reads escapes.
    '        printf \'%s\\n\' "{\\"totalCount\\": $count, \\"count\\": $count, \\"continuation_token\\": null, \\"comments\\": [$all]}" ;;',
    '    esac ;;',
    '  "repos pr list")',
    '    case "$*" in',
    '      *"--status completed"*) cat "$D/pr-completed.json" ;;',
    '      *) cat "$D/pr-active.json" ;;',
    '    esac ;;',
    '  "repos pr create") cat "$D/pr-created.json" ;;',
    '  "boards query --wiql")',
    '    case "$*" in',
    "      *\"CONTAINS '#3'\"*) echo '[]' ;;",
    "      *\"= 'Done'\"*) cat \"$D/wi-done.json\" ;;",
    '      *"CONTAINS \'login\'"*) cat "$D/wi-login.json" ;;',
    '      *@me*) cat "$D/wi-mine.json" ;;',
    '      *) cat "$D/wi-open.json" ;;',
    '    esac ;;',
    // Read as it stands: in the state it was moved to, where it was, in place of the one written in its file.
    '  "boards work-item show")',
    '    state="$(cat "$D/state-$5" 2>/dev/null || echo "In Progress")"',
    '    sed "s/__STATE__/$state/" "$D/wi/$5.json" ;;',
    // A comment is a discussion added to the item: kept, to be read back with the rest.
    '  "boards work-item update")',
    '    id=""; body=""; state=""',
    '    while [ $# -gt 0 ]; do',
    '      case "$1" in',
    '        --id) id="$2"; shift ;;',
    '        --discussion) body="$2"; shift ;;',
    '        --state) state="$2"; shift ;;',
    '      esac',
    '      shift',
    '    done',
    '    [ -n "$state" ] && printf "%s" "$state" > "$D/state-$id"',
    '    [ -z "$body" ] && exit 0',
    '    printf "{\\"commentId\\":901,\\"text\\":\\"%s\\",\\"createdBy\\":{\\"displayName\\":\\"Ada Lovelace\\"},\\"createdDate\\":\\"__NOW__\\",\\"isDeleted\\":false}" "$body" > "$D/said-$id.jsonl"',
    '    echo "$body" >> "$D/az-discussions.txt" ;;',
    '  "boards work-item create") cat "$D/wi-created.json" ;;',
    '  *) echo "az: unknown command: $*" >&2; exit 1 ;;',
    'esac',
    '',
  ]
    .join('\n')
    .replaceAll('__ROOT__', f.root)
    .replaceAll('__NOW__', ago(0))
    // Within the shell's double quotes a single quote is itself.
    .replaceAll('__TEXT__', refusal?.text ?? '')
  await fs.writeFile(path.join(f.path('bin'), 'az'), script, { mode: 0o755 })
}

/** A repository that tracks acme/Fabrikam's widget on Azure DevOps. */
async function repository(setup: (f: Fixture) => Promise<void>): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://dev.azure.com/acme/Fabrikam/_git/widget.git'])
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    f.git(['update-ref', 'refs/remotes/origin/user/gardener/audit', first])
    await setup(f)
  })
}

const asked = (fixture: Fixture): Promise<string> => fs.readFile(fixture.path('az.log'), 'utf8').catch(() => '')
/** A section of the Launchpad, by the title of its heading. */
const launchpadSection = (page: Page, title: string) => page.locator('section', { has: page.getByRole('heading', { name: title }) })
const section = (page: Page, title: string) => page.locator(`[data-section="${title}"]`)

const SIGNED_OUT =
  'ERROR: Before you can run Azure DevOps commands, you need to run the login command(az login if using AAD/MSA identity else az devops login if using PAT token) to setup credentials.  Please see https://aka.ms/azure-devops-cli-auth for more information.'

describe('Azure DevOps pull requests and work items, through the az CLI', () => {
  test('the panel lists the pull requests with what stands out about each, narrows them as the web list does, checks one out, and opens a new one', async () => {
    const fixture = await repository(async (f) => void (await standIn(f)))
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await ensureSectionOpen(page, 'pull-requests')

    const panel = section(page, 'pull requests')
    const own = page.getByTestId('pull-request-1')
    await own.waitFor()
    expect(await own.innerText()).toContain('Enable the audit attribute')
    const review = page.getByTestId('pull-request-2')
    await review.getByText('Draft', { exact: true }).waitFor()
    await review.getByRole('img', { name: 'Waiting for your review' }).waitFor()
    await review.getByRole('img', { name: 'Has merge conflicts' }).waitFor()
    expect(await panel.getByText('dev.azure.com/acme/Fabrikam/_git/widget', { exact: true }).count()).toBe(1)
    expect(await page.getByRole('button', { name: 'Create pull request' }).count()).toBe(1)
    expect(await page.locator('[data-section="issues"]').count()).toBe(1)

    // Its menu checks the branch out, from the remote's copy of it.
    await own.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Check out user/gardener/audit' }).click()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (name) => name === 'user/gardener/audit', 'the branch of the pull request to be checked out')
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: user/gardener/audit')

    // A new one from the branch: every input given as an option, and answered with the pull request itself.
    await page.getByRole('button', { name: 'Create pull request' }).click()
    const form = page.getByRole('dialog')
    await form.getByRole('heading', { name: 'Create a pull request' }).waitFor()
    expect(await form.innerText()).toContain('From user/gardener/audit on dev.azure.com/acme/Fabrikam/_git/widget.')
    await expect.poll(() => form.getByLabel('Title', { exact: true }).inputValue()).toBe('First')
    await form.getByLabel('Title', { exact: true }).fill('Answer it properly')
    await form.getByLabel('Description').fill('It does now.')
    await form.getByRole('checkbox', { name: 'Create as a draft' }).check()
    await form.getByRole('button', { name: 'Create pull request' }).click()
    await page.getByText('Pull request #9 created').waitFor()

    // The filter names what the web list filters by, as the tool does; other words are looked for in titles.
    const filter = page.getByTestId('pull-request-filter')
    await filter.fill('status = completed')
    await page.getByTestId('pull-request-5').waitFor()
    expect(await page.getByTestId('pull-request-5').innerText()).toContain('Long since completed')
    await filter.fill('rewrite')
    await expect.poll(() => page.getByTestId('pull-request-summary').innerText()).toContain('rewrite')
    expect(await page.getByTestId('pull-request-2').count()).toBe(1)
    expect(await page.getByTestId('pull-request-1').count()).toBe(0)
    await filter.fill('')

    // Asked of the tool by the organization, the project and the repository read from the remote, never to find them itself.
    const log = await asked(fixture)
    expect(log).toContain('az devops invoke --org https://dev.azure.com/acme --area location --resource connectionData --api-version 7.1-preview.1 --output json')
    expect(log).toContain('az repos pr list --org https://dev.azure.com/acme --project Fabrikam --repository widget --status active --top 50 --output json')
    expect(log).toContain('az repos pr list --org https://dev.azure.com/acme --project Fabrikam --repository widget --status completed --top 50 --output json')
    expect(log).toContain(
      'az repos pr create --org https://dev.azure.com/acme --project Fabrikam --repository widget --source-branch user/gardener/audit --target-branch main --title Answer it properly --description It does now. --draft --output json',
    )
    expect(log).not.toMatch(/--detect/)
    // Asked who is signed in once, however many lists follow.
    expect(log.match(/connectionData/g)).toHaveLength(1)
  })

  test('the issues panel lists work items from whichever list is asked for, in WIQL, and one opens in the app with its text and the discussion under it', async () => {
    const fixture = await repository(async (f) => void (await standIn(f)))
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')

    // Those assigned to the signed-in user to start with.
    const own = page.getByTestId('issue-7')
    await own.waitFor()
    expect(await own.innerText()).toContain('Nothing works')
    expect(await page.getByTestId('issue-12').count()).toBe(0)

    // Every work item of the project when asked, narrowed by a word of the title and by a state.
    await section(page, 'issues').getByRole('radio', { name: 'All', exact: true }).click()
    await page.getByTestId('issue-12').waitFor()
    const filter = page.getByTestId('issue-filter')
    await filter.fill('login')
    await expect.poll(() => page.getByTestId('issue-summary').innerText()).toContain('login')
    expect(await page.getByTestId('issue-7').count()).toBe(0)
    expect(await page.getByTestId('issue-12').count()).toBe(1)
    await filter.fill('state = Done')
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

    // Opened where the graph was: its state, who opened it, its tags, its description read from HTML, and the discussion under it.
    await own.waitFor()
    await own.click()
    const view = page.getByTestId('issue-view')
    await view.waitFor()
    expect(await page.getByTestId('issue-key').innerText()).toBe('#7')
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')
    expect(await page.getByTestId('issue-state').innerText()).toBe('Open')
    expect(await view.innerText()).toContain('Linus T opened this')
    const body = view.locator('.og-markdown').first()
    expect(await body.locator('strong').innerText()).toBe('work')
    expect(await body.locator('li').count()).toBe(2)
    const comments = view.getByTestId('issue-comment')
    // One of the three was deleted, and is not listed.
    expect(await comments.count()).toBe(2)
    expect(await comments.first().innerText()).toContain('Can you share the log?')
    expect(await comments.last().locator('strong').innerText()).toBe('html')
    // What closes a work item is named by the process of a project, and is not the app's to change.
    expect(await page.getByRole('button', { name: 'Close issue' }).count()).toBe(0)

    // A comment is a discussion added to the item, read back with the rest.
    await page.getByLabel('Write a comment').fill('Same here.')
    await page.getByTestId('issue-comment-send').click()
    await waitFor(() => page.getByTestId('issue-comment').count(), (count) => count === 3, 'the comment to be listed')
    expect(await page.getByTestId('issue-comment').last().innerText()).toContain('Same here.')

    // And one made new, of the type every process has, shown as it stands.
    await page.getByTestId('close-view').click()
    await page.getByTestId('create-issue-button').click()
    const form = page.getByTestId('create-issue-view')
    expect(await form.getByTestId('create-issue-attach-image').count()).toBe(0)
    await form.getByLabel('Title', { exact: true }).fill('Add a dark theme')
    await form.getByLabel('Description').fill('Preferably **blue**.')
    await form.getByRole('button', { name: 'Create issue' }).click()
    await expect.poll(() => page.getByTestId('issue-key').innerText()).toBe('#8')
    await expect.poll(() => page.getByTestId('issue-title').innerText()).toBe('Add a dark theme')

    const columns =
      'SELECT [System.Id], [System.Title], [System.State], [System.WorkItemType], [System.AssignedTo], [System.CreatedBy], [System.CreatedDate], [System.ChangedDate], [System.Tags] FROM WorkItems'
    const open = "[System.State] <> 'Closed' AND [System.State] <> 'Done' AND [System.State] <> 'Removed' AND [System.State] <> 'Completed'"
    const order = 'ORDER BY [System.ChangedDate] DESC'
    const tail = '--org https://dev.azure.com/acme --project Fabrikam --output json'
    const log = await asked(fixture)
    expect(log).toContain(`az boards query --wiql ${columns} WHERE [System.TeamProject] = 'Fabrikam' AND [System.AssignedTo] = @me AND ${open} ${order} ${tail}`)
    expect(log).toContain(`az boards query --wiql ${columns} WHERE [System.TeamProject] = 'Fabrikam' AND ${open} ${order} ${tail}`)
    expect(log).toContain(`AND [System.Title] CONTAINS 'login' ${order} ${tail}`)
    expect(log).toContain(`az boards query --wiql ${columns} WHERE [System.TeamProject] = 'Fabrikam' AND [System.State] = 'Done' ${order} ${tail}`)
    expect(log).toContain('az boards work-item show --id 3 --org https://dev.azure.com/acme --output json')
    expect(log).toContain('az boards work-item show --id 7 --org https://dev.azure.com/acme --output json')
    expect(log).toContain(
      'az devops invoke --org https://dev.azure.com/acme --area wit --resource comments --route-parameters project=Fabrikam workItemId=7 --query-parameters order=asc $top=200 --api-version 7.2-preview.4 --output json',
    )
    expect(log).toContain('az boards work-item update --id 7 --discussion Same here. --org https://dev.azure.com/acme --output none')
    expect(log).toContain('az boards work-item create --type Task --title Add a dark theme --description Preferably **blue**. --org https://dev.azure.com/acme --project Fabrikam --output json')
  })

  test('a work item is moved to another state its type allows, read from what the service says of the type', async () => {
    const fixture = await repository(async (f) => void (await standIn(f)))
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').click()
    await page.getByTestId('issue-view').waitFor()

    // Offered the states its type leads to from the one it is in, and not that one; not a closing, which is the service's to name.
    const moveTo = page.getByTestId('issue-move-to')
    await moveTo.waitFor()
    expect(await moveTo.locator('option').allInnerTexts()).toEqual(['Move to…', 'Backlog', 'Tracking (blocked)', 'Waiting for Rollout', 'Done'])
    expect(await page.getByRole('button', { name: 'Close issue' }).count()).toBe(0)
    expect(await page.getByTestId('issue-state').innerText()).toBe('Open')

    // Moved to the one that is over, and read again: in it, and over by the category the service puts it in.
    await moveTo.selectOption('Done')
    await page.getByText('Work item #7 moved to Done').waitFor()
    await expect.poll(() => page.getByTestId('issue-state').innerText()).toBe('Closed')
    expect(await moveTo.locator('option').allInnerTexts()).toEqual(['Move to…', 'Backlog', 'In Progress', 'Tracking (blocked)', 'Waiting for Rollout'])

    const log = await asked(fixture)
    expect(log).toContain(
      'az devops invoke --org https://dev.azure.com/acme --area wit --resource workitemtypes --route-parameters project=Fabrikam type=Task --api-version 7.1 --output json',
    )
    expect(log).toContain('az boards work-item update --id 7 --state Done --org https://dev.azure.com/acme --output none')
  })

  test('the Launchpad gathers the repository, its pull requests and its work items', async () => {
    const fixture = await repository(async (f) => void (await standIn(f)))
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')
    await ensureSectionOpen(page, 'issues')
    // Once the panel has asked for its own list.
    await page.getByTestId('pull-request-1').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    const own = launchpadSection(page, 'Your pull requests').getByTestId('launchpad-pr-1')
    await own.waitFor()
    expect(await own.innerText()).toContain('user/gardener/audit → main')
    await launchpadSection(page, 'Pull requests to review').getByTestId('launchpad-pr-2').waitFor()
    expect(await launchpadSection(page, 'Issues assigned to you').innerText()).toContain('Nothing works')
    expect(await page.getByTestId('launchpad-unavailable').count()).toBe(0)
  })

  test('says so when the discussion of a work item cannot be read, and shows the rest of it', async () => {
    const fixture = await repository(async (f) => {
      await standIn(f)
      await fs.writeFile(f.path('comments-fail'), '')
    })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').click()
    await page.getByTestId('issue-view').waitFor()
    await page.getByTestId('issue-comments-unavailable').waitFor()
    expect(await page.getByTestId('issue-comments-unavailable').innerText()).toBe('The comments could not be read: ERROR: The resource cannot be found.')
    expect(await page.getByTestId('issue-key').innerText()).toBe('#7')
    expect(await page.getByTestId('issue-title').innerText()).toBe('Nothing works')
  })

  test('says to sign in when the tool is not, and to add its extension when it is not there, in each case from what the tool wrote', async () => {
    const signedOut = await repository(async (f) => void (await standIn(f, { text: SIGNED_OUT, code: 1 })))
    app = await launchApp({ openPath: signedOut.dir, path: signedOut.path('bin') })
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'pull-requests')
    // It is not known to be Azure DevOps's until the tool has answered for it.
    await expect.poll(() => section(app!.page, 'pull requests').innerText(), { timeout: 15_000 }).toContain('Sign in to Azure DevOps: run "az devops login" in a terminal.')
    await app.close()
    app = null

    const noExtension = await repository(async (f) => void (await standIn(f, { text: "ERROR: 'devops' is misspelled or not recognized by the system.", code: 2 })))
    app = await launchApp({ openPath: noExtension.dir, path: noExtension.path('bin') })
    await app.page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(app.page, 'pull-requests')
    await expect.poll(() => section(app!.page, 'pull requests').innerText(), { timeout: 15_000 }).toContain(
      'Add the Azure DevOps extension to the Azure CLI: run "az extension add --name azure-devops" in a terminal.',
    )
  })
})
