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

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const worktreeOf = async (fixture: Fixture, branch: string): Promise<string> =>
  path.join(await fs.realpath(fixture.root), 'repo.worktrees', branch)
const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false)

/** Fake coding agent that writes its received prompt argument and a completion marker into the worktree. */
async function fakePromptAgent(fixture: Fixture): Promise<string> {
  const file = fixture.path('fake-triage-agent')
  await fs.writeFile(
    file,
    ['#!/bin/sh', 'printf "%s" "$1" > agent-prompt.txt', 'echo done > agent-done.txt', ''].join('\n'),
    { mode: 0o755 },
  )
  return file
}

async function setupGitHubFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    f.git(['branch', '--set-upstream-to=origin/main', 'main'])

    await fs.mkdir(f.path('bin'), { recursive: true })
    await fs.writeFile(
      f.path('issues.json'),
      JSON.stringify([
        {
          number: 7,
          title: 'Nothing works',
          state: 'OPEN',
          stateReason: '',
          author: { login: 'linus' },
          url: 'https://github.com/octocat/demo/issues/7',
          createdAt: ago(400),
          updatedAt: ago(50),
          labels: [{ name: 'bug' }],
          assignees: [{ login: 'ada' }],
        },
      ]),
    )
    await fs.writeFile(
      f.path('issue-7.json'),
      JSON.stringify({
        number: 7,
        title: 'Nothing works',
        state: 'OPEN',
        stateReason: '',
        author: { login: 'linus' },
        url: 'https://github.com/octocat/demo/issues/7',
        createdAt: ago(400),
        updatedAt: ago(50),
        labels: [{ name: 'bug' }],
        assignees: [{ login: 'ada' }],
        body: 'Initial issue description.',
        comments: [],
      }),
    )

    const ghScript = `#!/bin/sh
D='${f.root}'
case "$1 $2" in
  'api user') echo ada ;;
  'auth status') echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"ada"}]}}' ;;
  'pr list') echo '[]' ;;
  'run list') echo '[]' ;;
  'issue list') cat "$D/issues.json" ;;
  'issue view') cat "$D/issue-$3.json" ;;
  *) echo '[]' ;;
esac
`
    await fs.writeFile(path.join(f.path('bin'), 'gh'), ghScript, { mode: 0o755 })
  })
}

async function setupJiraFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', 'https://git.example.com/acme/widget.git'])

    await fs.mkdir(f.path('bin'), { recursive: true })
    const item = {
      key: 'TEAM-7',
      id: '1007',
      self: 'https://acme.atlassian.net/rest/api/3/issue/1007',
      fields: {
        summary: 'Nothing works',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate', name: 'In Progress' } },
        creator: { displayName: 'Linus T' },
        assignee: { displayName: 'Ada Lovelace' },
        labels: ['bug'],
        created: ago(4000),
        updated: ago(50),
        description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Broken flow.' }] }] },
      },
    }
    await fs.writeFile(f.path('search-mine.json'), JSON.stringify({ issues: [item], total: 1, startAt: 0 }))
    await fs.writeFile(f.path('item-TEAM-7.json'), JSON.stringify(item))
    await fs.writeFile(f.path('comments-TEAM-7.json'), JSON.stringify({ comments: [] }))

    const acliScript = `#!/bin/sh
D='${f.root}'
case "$1 $2 $3" in
  'jira workitem search') cat "$D/search-mine.json" ;;
  'jira workitem view') cat "$D/item-$4.json" ;;
  'jira workitem comment') cat "$D/comments-$6.json" ;;
  *) echo '{}' ;;
esac
`
    await fs.writeFile(path.join(f.path('bin'), 'acli'), acliScript, { mode: 0o755 })
  })
}

describe('send issue to agent to triage and refine', () => {
  test('supports GitHub context menu, IssueView refresh, IssueView triage button, staged prompt, and branch collision suffixing', async () => {
    const fixture = await setupGitHubFixture()
    const agent = await fakePromptAgent(fixture)
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')

    // 1. Sidebar context menu opens the pre-populated triage dialog.
    const row = page.getByTestId('issue-7')
    await row.waitFor()
    await row.click({ button: 'right' })
    const menuItem = page.getByRole('menuitem', { name: 'Triage with agent…' })
    await menuItem.waitFor()
    await menuItem.click()

    let dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByRole('heading').innerText()).toBe('Triage #7')
    expect(await dialog.getByTestId('session-issue-context').innerText()).toContain('GitHub')
    expect(await dialog.getByTestId('session-issue-context').innerText()).toContain('#7')
    expect(await dialog.getByTestId('session-new-worktree').isChecked()).toBe(true)
    expect(await dialog.getByTestId('session-new-branch').inputValue()).toBe('triage-issue-7')
    const menuPrompt = await dialog.getByTestId('session-prompt').inputValue()
    expect(menuPrompt).toContain('GitHub issue (#7): Nothing works')
    expect(menuPrompt).toContain('gh issue view 7 --repo octocat/demo')
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // 2. IssueView renders Triage with agent and Refresh; Refresh picks up newly added comments.
    await row.click()
    await page.getByTestId('issue-view').waitFor()
    await page.getByTestId('issue-triage-agent').waitFor()
    await page.getByTestId('issue-refresh').waitFor()
    expect(await page.getByTestId('issue-comment').count()).toBe(0)

    await fs.writeFile(
      fixture.path('issue-7.json'),
      JSON.stringify({
        number: 7,
        title: 'Nothing works',
        state: 'OPEN',
        stateReason: '',
        author: { login: 'linus' },
        url: 'https://github.com/octocat/demo/issues/7',
        createdAt: ago(400),
        updatedAt: ago(50),
        labels: [{ name: 'bug' }],
        assignees: [{ login: 'ada' }],
        body: 'Initial issue description.',
        comments: [{ author: { login: 'ada' }, createdAt: ago(1), url: 'https://github.com/octocat/demo/issues/7#issuecomment-1', body: 'Agent triage comment.' }],
      }),
    )
    await page.getByTestId('issue-refresh').click()
    await waitFor(() => page.getByTestId('issue-comment').count(), (count) => count === 1, 'refreshed comment to appear')
    expect(await page.getByTestId('issue-comment').first().innerText()).toContain('Agent triage comment.')

    // 3. Launching from IssueView stages the prompt and runs the agent in the triage worktree.
    await page.getByTestId('issue-triage-agent').click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByTestId('session-prompt').inputValue()).toContain('Existing comments: 1')
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
    await dialog.getByLabel('Command', { exact: true }).fill(agent)
    await dialog.getByRole('button', { name: 'Start Triage Session' }).click()

    const worktree = await worktreeOf(fixture, 'triage-issue-7')
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'triage agent to finish')
    const receivedPrompt = await fs.readFile(path.join(worktree, 'agent-prompt.txt'), 'utf8')
    expect(receivedPrompt).toContain('GitHub issue (#7): Nothing works')
    expect(receivedPrompt).toContain('gh issue comment 7 --repo octocat/demo')
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('Triage #7')

    // 4. Re-opening triage auto-suffixes the branch name when triage-issue-7 already exists.
    await page.getByTestId('issue-triage-agent').click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByTestId('session-new-branch').inputValue()).toBe('triage-issue-7-2')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  })

  test('supports Jira work items from TrackerSection context menu and IssueView', async () => {
    const fixture = await setupJiraFixture()
    const agent = await fakePromptAgent(fixture)
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'tracker:jira')

    // 1. TrackerSection right-click menu opens triage dialog for TEAM-7.
    const row = page.getByTestId('jira-TEAM-7')
    await row.waitFor()
    await row.click({ button: 'right' })
    const menuItem = page.getByRole('menuitem', { name: 'Triage with agent…' })
    await menuItem.waitFor()
    await menuItem.click()

    let dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByRole('heading').innerText()).toBe('Triage TEAM-7')
    expect(await dialog.getByTestId('session-issue-context').innerText()).toContain('Jira')
    expect(await dialog.getByTestId('session-issue-context').innerText()).toContain('TEAM-7')
    expect(await dialog.getByTestId('session-new-branch').inputValue()).toBe('triage-team-7')
    expect(await dialog.getByTestId('session-prompt').inputValue()).toContain('acli jira workitem view TEAM-7')
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // 2. IssueView triage button launches the fake agent in repo.worktrees/triage-team-7.
    await row.click()
    await page.getByTestId('issue-view').waitFor()
    await page.getByTestId('issue-triage-agent').click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
    await dialog.getByLabel('Command', { exact: true }).fill(agent)
    await dialog.getByRole('button', { name: 'Start Triage Session' }).click()

    const worktree = await worktreeOf(fixture, 'triage-team-7')
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'Jira triage agent to finish')
    const receivedPrompt = await fs.readFile(path.join(worktree, 'agent-prompt.txt'), 'utf8')
    expect(receivedPrompt).toContain('Jira work item (TEAM-7): Nothing works')
    expect(receivedPrompt).toContain('acli jira workitem comment create --key TEAM-7')
  })
})
