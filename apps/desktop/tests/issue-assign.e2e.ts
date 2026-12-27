import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { AI_KEY, configureAi, ensureSectionOpen, launchApp, standInAi, waitFor, type LaunchedApp } from './harness'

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
  const file = fixture.path('fake-assign-agent')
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
        body: 'Initial **issue** description.',
        comments: [
          {
            author: { login: 'ada' },
            createdAt: ago(10),
            url: 'https://github.com/octocat/demo/issues/7#issuecomment-1',
            body: 'Reproduced on main.',
          },
        ],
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
        description: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Broken flow.' }] }],
        },
      },
    }
    await fs.writeFile(f.path('search-mine.json'), JSON.stringify({ issues: [item], total: 1, startAt: 0 }))
    await fs.writeFile(f.path('item-TEAM-7.json'), JSON.stringify(item))
    await fs.writeFile(f.path('comments-TEAM-7.json'), JSON.stringify({ comments: [] }))

    const acliScript = `#!/bin/sh
D='${f.root}'
case "$1 $2 $3" in
  'jira workitem search') cat "$D/search-mine.json" ;;
  'jira workitem view')
    if [ -f "$D/fail-view" ]; then
      echo "view failed" >&2
      exit 1
    fi
    cat "$D/item-$4.json"
    ;;
  'jira workitem comment') cat "$D/comments-$6.json" ;;
  *) echo '{}' ;;
esac
`
    await fs.writeFile(path.join(f.path('bin'), 'acli'), acliScript, { mode: 0o755 })
  })
}

describe('assign issue to agent', () => {
  test('opens pre-filled dialog from GitHub without AI, starts session in worktree, handles cancel and branch collisions', async () => {
    const fixture = await setupGitHubFixture()
    const agent = await fakePromptAgent(fixture)
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')

    // 1. Context menu shows Assign to agent… directly under Triage with agent…
    const row = page.getByTestId('issue-7')
    await row.waitFor()
    await row.click({ button: 'right' })
    const items = await page.getByRole('menuitem').allInnerTexts()
    const triageIndex = items.findIndex((text) => text.includes('Triage with agent…'))
    const assignIndex = items.findIndex((text) => text.includes('Assign to agent…'))
    expect(triageIndex).toBeGreaterThanOrEqual(0)
    expect(assignIndex).toBe(triageIndex + 1)

    await page.getByRole('menuitem', { name: 'Assign to agent…' }).click()

    let dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByRole('heading').innerText()).toBe('Assign #7 to agent')
    expect(await dialog.getByTestId('session-issue-context').innerText()).toContain('GitHub')
    expect(await dialog.getByTestId('session-issue-context').innerText()).toContain('#7')
    expect(await dialog.getByTestId('session-new-worktree').isChecked()).toBe(true)
    expect(await dialog.getByTestId('session-name').inputValue()).toBe('Nothing works')
    expect(await dialog.getByTestId('session-new-branch').inputValue()).toBe('issue-7-nothing-works')
    const menuPrompt = await dialog.getByTestId('session-prompt').inputValue()
    expect(menuPrompt).toContain('Complete the work described in this GitHub issue (#7): Nothing works')
    expect(menuPrompt).toContain('URL: https://github.com/octocat/demo/issues/7')
    expect(menuPrompt).toContain('Issue description:\nInitial **issue** description.')
    expect(menuPrompt).toContain('Comments to consider:\nada:\nReproduced on main.')
    expect(menuPrompt).toContain('gh issue view 7 --repo octocat/demo')
    // Silent fallback when AI is unconfigured: no progress toast and no warning notice toast.
    expect(await page.locator('.og-toast--warning').count()).toBe(0)
    expect(await page.locator('.og-toast').filter({ hasText: 'Summarizing #7…' }).count()).toBe(0)

    // Cancelling closes the dialog and creates no worktree or terminal.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    expect(await exists(await worktreeOf(fixture, 'issue-7-nothing-works'))).toBe(false)
    expect(await page.getByTestId('terminal-tab').count()).toBe(0)

    // 2. IssueView renders Assign to agent next to Triage with agent and launches session in worktree.
    await row.click()
    await page.getByTestId('issue-view').waitFor()
    await page.getByTestId('issue-triage-agent').waitFor()
    await page.getByTestId('issue-assign-agent').click()

    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByTestId('session-name').inputValue()).toBe('Nothing works')
    // User can edit the prefilled preset session name before starting.
    await dialog.getByTestId('session-name').fill('Fix #7 login crash')
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
    await dialog.getByLabel('Command', { exact: true }).fill(agent)
    await dialog.getByRole('button', { name: 'Start Session' }).click()

    const worktree = await worktreeOf(fixture, 'issue-7-nothing-works')
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'assign agent to finish')
    const receivedPrompt = await fs.readFile(path.join(worktree, 'agent-prompt.txt'), 'utf8')
    expect(receivedPrompt).toContain('Complete the work described in this GitHub issue (#7): Nothing works')
    expect(receivedPrompt).toContain('Initial **issue** description.')
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('Fix #7 login crash')

    // 3. Re-opening Assign auto-suffixes the branch name when issue-7-nothing-works is already taken.
    // Starting the session switches the repo tab in-place to the new worktree, so reopen issue #7.
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').click()
    await page.getByTestId('issue-assign-agent').waitFor()
    await page.getByTestId('issue-assign-agent').click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByTestId('session-name').inputValue()).toBe('Nothing works')
    expect(await dialog.getByTestId('session-new-branch').inputValue()).toBe('issue-7-nothing-works-2')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  })

  test('summarizes issue with configured AI (showing and dismissing progress toast) and falls back with a warning notice when AI fails', async () => {
    const fixture = await setupGitHubFixture()
    let mode: 'ok' | 'fail' = 'ok'
    let releaseSummary: () => void = () => undefined
    let holdSummary = new Promise<void>((resolve) => {
      releaseSummary = resolve
    })
    const endpoint = await standInAi(async () => {
      await holdSummary
      if (mode === 'fail') return ''
      return '- Fix broken login flow\n- Acceptance: unit & e2e pass\n- Areas: src/auth.ts'
    }, 'openai')
    try {
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)
      await ensureSectionOpen(page, 'issues')

      const row = page.getByTestId('issue-7')
      await row.waitFor()
      await row.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Assign to agent…' }).click()

      // Slow summarization (>250ms) displays the sticky progress toast while waiting for the endpoint.
      const progressToast = page.locator('.og-toast--info').filter({ hasText: 'Summarizing #7…' })
      await progressToast.waitFor()

      // Release the held AI response: progress toast is dismissed and dialog opens with the AI summary.
      releaseSummary()
      let dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await expect.poll(() => progressToast.count()).toBe(0)
      const aiPrompt = await dialog.getByTestId('session-prompt').inputValue()
      expect(aiPrompt).toContain('URL: https://github.com/octocat/demo/issues/7')
      expect(aiPrompt).toContain('Task brief:\n- Fix broken login flow')
      expect(aiPrompt).not.toContain('Issue description:')
      expect(endpoint.asked).toHaveLength(1)
      expect(endpoint.asked[0].system.toLowerCase()).toContain('do not include the issue url')
      expect(endpoint.asked[0].prompt).toContain('Initial **issue** description.')
      expect(endpoint.asked[0].prompt).toContain('Reproduced on main.')
      await dialog.getByRole('button', { name: 'Cancel' }).click()

      // Slow summarization failure: shows progress toast, dismisses it on failure, shows fallback warning, and uses verbatim issue text.
      mode = 'fail'
      holdSummary = new Promise<void>((resolve) => {
        releaseSummary = resolve
      })
      await row.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Assign to agent…' }).click()

      await progressToast.waitFor()
      releaseSummary()

      dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await expect.poll(() => progressToast.count()).toBe(0)
      const fallbackPrompt = await dialog.getByTestId('session-prompt').inputValue()
      expect(fallbackPrompt).toContain('Issue description:\nInitial **issue** description.')
      expect(fallbackPrompt).toContain('Comments to consider:\nada:\nReproduced on main.')
      await page
        .locator('.og-toast--warning')
        .getByText('The issue could not be summarized — the full issue text was used instead.')
        .waitFor()
      await dialog.getByRole('button', { name: 'Cancel' }).click()
    } finally {
      releaseSummary()
      await endpoint.close().catch(() => undefined)
    }
  })

  test('supports Jira tracker context menu, non-fatal detail fetch failure, and Launchpad My Issues', async () => {
    const fixture = await setupJiraFixture()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'tracker:jira')

    // 1. TrackerSection context menu opens Assign dialog for TEAM-7.
    const row = page.getByTestId('jira-TEAM-7')
    await row.waitFor()
    await row.click({ button: 'right' })
    const menuItems = await page.getByRole('menuitem').allInnerTexts()
    const triageIdx = menuItems.findIndex((text) => text.includes('Triage with agent…'))
    const assignIdx = menuItems.findIndex((text) => text.includes('Assign to agent…'))
    expect(triageIdx).toBeGreaterThanOrEqual(0)
    expect(assignIdx).toBe(triageIdx + 1)

    await page.getByRole('menuitem', { name: 'Assign to agent…' }).click()
    let dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.getByRole('heading').innerText()).toBe('Assign TEAM-7 to agent')
    expect(await dialog.getByTestId('session-new-branch').inputValue()).toBe('team-7-nothing-works')
    const jiraPrompt = await dialog.getByTestId('session-prompt').inputValue()
    expect(jiraPrompt).toContain('Issue description:\nBroken flow.')
    expect(jiraPrompt).toContain('acli jira workitem view TEAM-7')
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // 2. Non-fatal detail fetch failure omits Issue description while preserving list-level prompt.
    await fs.writeFile(fixture.path('fail-view'), '1')
    await row.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Assign to agent…' }).click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    const degradedPrompt = await dialog.getByTestId('session-prompt').inputValue()
    expect(degradedPrompt).toContain('Complete the work described in this Jira work item (TEAM-7): Nothing works')
    expect(degradedPrompt).toContain('Labels: bug')
    expect(degradedPrompt).not.toContain('Issue description:')
    expect(degradedPrompt).toContain('Requirements:')
    await dialog.getByRole('button', { name: 'Cancel' }).click()

    // 3. Launchpad "My issues" tab offers Assign to agent… directly under Triage with agent….
    await fs.rm(fixture.path('fail-view'), { force: true })
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('launchpad').waitFor()
    await page.getByTestId('launchpad-tab-issues').click()
    await page.getByTestId('launchpad-issue-TEAM-7').waitFor()
    await page.getByTestId('launchpad-issue-actions-TEAM-7').click()
    const lpItems = await page.getByRole('menuitem').allInnerTexts()
    const lpTriageIdx = lpItems.findIndex((text) => text.includes('Triage with agent…'))
    const lpAssignIdx = lpItems.findIndex((text) => text.includes('Assign to agent…'))
    expect(lpTriageIdx).toBeGreaterThanOrEqual(0)
    expect(lpAssignIdx).toBe(lpTriageIdx + 1)
  })
})
