import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGitHubApi } from '../src/main/github'
import { createFixture, cleanupFixtures } from './fixture'
import { ensureSectionOpen, launchApp } from './harness'
import { expect, test } from 'vitest'

/**
 * Talks to GitHub through the signed-in `gh` CLI, so it is opt-in:
 *   OPENGIT_LIVE_GITHUB=1 npx vitest run --config vitest.e2e.config.ts tests/live-github.e2e.ts
 * It only reads public data.
 */
test.skipIf(!process.env.OPENGIT_LIVE_GITHUB)('lists the pull requests of a public GitHub repository', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'opengit-live-github-'))
  const git = (args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', ...env } })
  git(['init', '-q'])
  git(['remote', 'add', 'origin', 'https://github.com/octocat/Spoon-Knife.git'])
  writeFileSync(path.join(dir, 'README.md'), '# live check\n')
  git(['add', 'README.md'])
  git(['-c', 'user.name=opengit', '-c', 'user.email=opengit@example.com', 'commit', '-q', '-m', 'Initial commit'])

  const github = createGitHubApi()
  try {
    const connection = await github.connection(dir)
    expect(connection.ready, connection.reason).toBe(true)
    expect(connection.slug).toBe('octocat/Spoon-Knife')
    expect(connection.login).toMatch(/^[\w-]+$/)

    // The hosts gh is signed in to, as `gh auth status` tells them: GitHub, with the account in use; any other is an Enterprise server.
    const hosts = await github.hosts()
    expect(hosts[0]).toEqual({ host: 'github.com', login: connection.login })
    for (const host of hosts.slice(1)) expect(host.host).toMatch(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/)

    const pullRequests = await github.listPullRequests(dir, 'open')
    expect(pullRequests.length).toBeGreaterThan(0)
    const first = pullRequests[0]
    expect(first).toMatchObject({ state: 'open', base: { repo: 'octocat/Spoon-Knife' } })
    expect(first.url).toMatch(/^https:\/\/github\.com\/octocat\/Spoon-Knife\/pull\/\d+$/)
    expect(['SUCCESS', 'FAILURE', 'PENDING', 'NONE']).toContain(first.checks)
    expect(first.author).not.toBe('')

    const across = await github.listPullRequestsAcross([dir], 'open')
    expect(across.map((pr) => pr.number).sort()).toEqual(pullRequests.map((pr) => pr.number).sort())

    const closed = await github.listPullRequests(dir, 'closed')
    expect(closed.every((pr) => pr.state === 'closed' || pr.state === 'merged')).toBe(true)

    // The repository's recent workflow runs, as `gh run list` reports them; only a finished one has an outcome.
    const runs = await github.listWorkflowRuns(dir)
    for (const workflowRun of runs) {
      expect(workflowRun.url).toMatch(/^https:\/\/github\.com\/octocat\/Spoon-Knife\/actions\/runs\/\d+$/)
      expect(workflowRun.status === 'completed' ? workflowRun.conclusion !== null : workflowRun.conclusion === null).toBe(true)
      expect(workflowRun.updatedAt).toBeGreaterThan(0)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A folder that tracks a public GitHub repository by its address; nothing of it reaches GitHub until asked. */
function checkoutOf(address: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'opengit-live-github-'))
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' } })
  git(['init', '-q'])
  git(['remote', 'add', 'origin', address])
  writeFileSync(path.join(dir, 'README.md'), '# live check\n')
  git(['add', 'README.md'])
  git(['-c', 'user.name=opengit', '-c', 'user.email=opengit@example.com', 'commit', '-q', '-m', 'Initial commit'])
  return dir
}

/** Reads only: the issues of a repository with many, as `gh` tells them, and one of them with what it says. */
test.skipIf(!process.env.OPENGIT_LIVE_GITHUB)("lists a public GitHub repository's issues, and reads one with what was said about it", async () => {
  const dir = checkoutOf('https://github.com/cli/cli.git')
  const github = createGitHubApi()
  try {
    const open = await github.listIssues(dir, { state: 'open', search: '', mine: false })
    expect(open.length).toBeGreaterThan(0)
    for (const issue of open) {
      expect(issue.state).toBe('open')
      expect(issue.stateReason).toBeNull()
      expect(issue.author).not.toBe('')
      expect(issue.url).toMatch(/^https:\/\/github\.com\/cli\/cli\/issues\/\d+$/)
      expect(issue.createdAt).toBeGreaterThan(0)
    }

    // A filter in GitHub's own search syntax is handed on, and brings back only what it says.
    const bugs = await github.listIssues(dir, { state: 'open', search: 'label:bug', mine: false })
    expect(bugs.length).toBeGreaterThan(0)
    for (const issue of bugs) expect(issue.labels, issue.url).toContain('bug')

    // The closed ones say why they were closed, where GitHub says.
    const closed = await github.listIssues(dir, { state: 'closed', search: '', mine: false })
    expect(closed.length).toBeGreaterThan(0)
    for (const issue of closed) {
      expect(issue.state).toBe('closed')
      expect(['completed', 'not planned', null]).toContain(issue.stateReason)
    }

    // One with its text: what it says and what was said about it, each saying who.
    const first = open[0]
    const details = await github.viewIssue(dir, first.number)
    expect(details.title).toBe(first.title)
    expect(details.body).toBeTypeOf('string')
    expect(typeof details.isAuthor).toBe('boolean')
    expect(typeof details.isAssignee).toBe('boolean')
    for (const comment of details.comments) {
      expect(comment.author).not.toBe('')
      expect(comment.body).toBeTypeOf('string')
      expect(comment.url).toMatch(/#issuecomment-\d+$/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * In the app itself: the form for a new pull request, filled in from the branch. It is only
 * looked at and then cancelled: the test must create nothing on GitHub.
 */
test.skipIf(!process.env.OPENGIT_LIVE_GITHUB)('offers to open a pull request from the branch, filled in from its latest commit', async () => {
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# live check\n')
    f.commit('Add a readme for the live check')
    await f.git(['remote', 'add', 'origin', 'https://github.com/octocat/Spoon-Knife.git'])
  })
  const app = await launchApp({ openPath: fixture.dir })
  try {
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('button', { name: 'Create pull request' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'Create a pull request' }).waitFor()
    // Where it would go, and a title to start from: the branch's latest commit.
    expect(await dialog.innerText()).toContain('octocat/Spoon-Knife')
    await expect.poll(() => dialog.getByLabel('Title', { exact: true }).inputValue()).toBe('Add a readme for the live check')
    expect(await dialog.getByLabel('Base branch').inputValue()).toBe('main')
    await screenshot('live-pull-request-form')

    // Cancelled, so GitHub is asked for nothing.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
  } finally {
    await app.close()
    await cleanupFixtures()
  }
})

/** In the app itself: pull requests in the panel and on the Launchpad, through the same `gh` login. */
test.skipIf(!process.env.OPENGIT_LIVE_GITHUB)('lists a GitHub repository\'s pull requests in the app', { timeout: 120_000 }, async () => {
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# live check\n')
    f.commit('Initial commit')
    await f.git(['remote', 'add', 'origin', 'https://github.com/octocat/Spoon-Knife.git'])
  })
  const app = await launchApp({ openPath: fixture.dir })
  try {
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'pull-requests')

    // The panel lists the repository's open pull requests.
    const pullRequests = page.locator('[data-section="pull requests"] [data-testid^="pull-request-"]')
    await pullRequests.first().waitFor({ timeout: 60_000 })
    const count = await pullRequests.count()
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(50)
    await page.locator('[data-section="pull requests"]').screenshot({ path: path.join(import.meta.dirname, '.screenshots', 'live-pull-requests.png') })

    // The Launchpad only shows pull requests of the user's own: for a repository they are not
    // involved in, it says so explicitly once GitHub has answered.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    const launchpad = page.getByTestId('launchpad')
    await expect
      .poll(() => launchpad.innerText(), { timeout: 60_000 })
      .toMatch(/Nothing is waiting for your review|You have no open pull requests|#\d+/)
    expect(await launchpad.innerText()).not.toMatch(/sign in|not installed|not hosted/i)
    await app.screenshot('live-launchpad')
  } finally {
    await app.close()
    await cleanupFixtures()
  }
})

/** In the app itself: a repository's issues in the panel, and one of them opened in the app. */
test.skipIf(!process.env.OPENGIT_LIVE_GITHUB)("lists a GitHub repository's issues in the app, and opens one there", { timeout: 120_000 }, async () => {
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# live check\n')
    f.commit('Initial commit')
    await f.git(['remote', 'add', 'origin', 'https://github.com/cli/cli.git'])
  })
  const app = await launchApp({ openPath: fixture.dir })
  try {
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    const panel = page.locator('[data-section="issues"]')
    const rows = panel.locator('.og-row[data-testid^="issue-"]')

    // Every issue of the repository once asked for those; for one the user has no part in, none are assigned to them.
    await panel.getByRole('radio', { name: 'All', exact: true }).click()
    await rows.first().waitFor({ timeout: 60_000 })
    expect(await rows.count()).toBeGreaterThan(0)
    const title = (await rows.first().innerText()).replace(/^#\d+\s*/, '').split('\n')[0]
    await page.locator('[data-section="issues"]').screenshot({ path: path.join(import.meta.dirname, '.screenshots', 'live-issues.png') })

    // Opened in the app, with what it says.
    await rows.first().click()
    const view = page.getByTestId('issue-view')
    await view.waitFor({ timeout: 60_000 })
    expect(await page.getByTestId('issue-state').innerText()).toMatch(/^(Open|Closed)/)
    expect(await page.getByTestId('issue-title').innerText()).toContain(title)
    expect(await view.innerText()).not.toMatch(/sign in|not installed|not hosted/i)
    await app.screenshot('live-issue')
  } finally {
    await app.close()
    await cleanupFixtures()
  }
})
