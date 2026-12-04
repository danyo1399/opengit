import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const run = (id: number, name: string, title: string, status: string, conclusion: string | null, minutesAgo: number) => ({
  databaseId: id,
  workflowName: name,
  displayTitle: title,
  status,
  conclusion,
  event: 'push',
  headBranch: 'main',
  headSha: 'a'.repeat(40),
  createdAt: new Date(Date.now() - (minutesAgo + 3) * 60_000).toISOString(),
  updatedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  url: `https://github.com/octocat/demo/actions/runs/${id}`,
})

/**
 * A stand-in for the GitHub CLI, first on the app's PATH: signed in as anyone, it answers the
 * one request opengit makes for workflow runs, and records what it was asked. It says nothing of
 * GitHub itself, only of opengit's side of the exchange.
 */
async function standInGh(fixture: Fixture, onMain: unknown[], onFeature: unknown[]): Promise<string> {
  const bin = fixture.path('bin')
  const log = fixture.path('gh.log')
  const main = fixture.path('runs-main.json')
  const feature = fixture.path('runs-feature.json')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(main, JSON.stringify(onMain))
  await fs.writeFile(feature, JSON.stringify(onFeature))
  await fs.writeFile(
    path.join(bin, 'gh'),
    [
      '#!/bin/sh',
      `echo "gh $*" >> '${log}'`,
      'case "$1 $2" in',
      '  "api user") echo ada ;;',
      '  "pr list") echo "[]" ;;',
      `  "run list") case "$*" in *--branch\\ feature*) cat '${feature}' ;; *) cat '${main}' ;; esac ;;`,
      '  *) echo "unexpected: $*" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
  )
  await fs.chmod(path.join(bin, 'gh'), 0o755)
  return bin
}

async function repository(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    f.commit('Base', '2026-11-01T10:00:00Z')
    // A GitHub remote, by name only: nothing here reaches GitHub.
    f.git(['remote', 'add', 'origin', 'https://github.com/octocat/demo.git'])
    f.git(['branch', 'feature'])
  })
}

async function open(fixture: Fixture, options: { path?: string } = {}): Promise<LaunchedApp> {
  app = await launchApp({ ...options, openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('GitHub Actions', () => {
  test('lists the workflow runs of the current branch, follows a change of branch, and refreshes on request', async () => {
    const fixture = await repository()
    const bin = await standInGh(
      fixture,
      [run(1, 'CI', 'Fix the answer', 'completed', 'success', 5), run(2, 'CI', 'Break the answer', 'completed', 'failure', 60), run(3, 'CI', 'Try again', 'in_progress', null, 1)],
      [run(4, 'Deploy', 'Ship the feature', 'completed', 'success', 30)],
    )
    const { page } = await open(fixture, { path: bin })
    const section = page.locator('[data-section="actions"]')
    await section.waitFor()

    // One run per row, with how it ended and when.
    const first = section.getByTestId('workflow-run-1')
    await first.waitFor()
    expect(await first.innerText()).toContain('CI')
    expect(await first.getAttribute('data-state')).toBe('succeeded')
    expect(await section.getByTestId('workflow-run-2').getAttribute('data-state')).toBe('failed')
    expect(await section.getByTestId('workflow-run-3').getAttribute('data-state')).toBe('running')
    expect(await section.locator('[data-testid^="workflow-run-"]').count()).toBe(3)
    // The run's commit message is in the row's tip, and the branch the list is of under the rows.
    expect(await first.getAttribute('data-tip')).toContain('Fix the answer')
    await expect.poll(() => section.locator('.og-side__foot').innerText()).toContain('octocat/demo · main')

    // Asked of the CLI for this branch, with the signed-in user known first.
    const log = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(log.split('\n').filter(Boolean)[0]).toBe('gh api user --jq .login')
    expect(log).toContain('gh run list --repo octocat/demo --limit 20 --json databaseId,workflowName,displayTitle,status,conclusion,event,headBranch,headSha,createdAt,updatedAt,url --branch main')

    // On another branch, the runs of that branch.
    await page.locator('[data-branch="feature"]').dblclick()
    await section.getByTestId('workflow-run-4').waitFor()
    expect(await section.locator('[data-testid^="workflow-run-"]').count()).toBe(1)
    expect(await section.getByTestId('workflow-run-4').innerText()).toContain('Deploy')
    await expect.poll(() => section.locator('.og-side__foot').innerText()).toContain('octocat/demo · feature')

    // Refreshed on request from the section header.
    const before = (await fs.readFile(fixture.path('gh.log'), 'utf8')).split('\n').filter(Boolean).length
    expect(await section.locator('.og-side__foot').getByRole('button', { name: 'Refresh workflow runs' }).count()).toBe(0)
    await section.locator('> header').getByRole('button', { name: 'Refresh workflow runs' }).click()
    await waitFor(
      () => fs.readFile(fixture.path('gh.log'), 'utf8'),
      (text) => text.split('\n').filter(Boolean).length === before + 1,
      'the runs to be asked for again',
    )
  })

  test('is offered only for a repository that has a GitHub remote', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Base')
    })
    const { page } = await open(fixture)
    // The pull requests are offered for every repository; workflow runs only for one on GitHub.
    await page.locator('[data-section="pull requests"]').waitFor()
    expect(await page.locator('[data-section="actions"]').count()).toBe(0)
  })

  test('says why there is nothing to show when the CLI cannot be used', async () => {
    const fixture = await repository()
    // A CLI that refuses everything: not signed in.
    const bin = fixture.path('bin')
    await fs.mkdir(bin, { recursive: true })
    await fs.writeFile(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n')
    await fs.chmod(path.join(bin, 'gh'), 0o755)
    const { page } = await open(fixture, { path: bin })
    const section = page.locator('[data-section="actions"]')
    await section.waitFor()
    await section.getByText('Sign in to GitHub in Preferences › GitHub, or run "gh auth login" in a terminal.').waitFor()
    expect(await section.locator('[data-testid^="workflow-run-"]').count()).toBe(0)
  })
})
