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

const run = (
  id: number,
  runNumber: number,
  name: string,
  title: string,
  status: string,
  conclusion: string | null,
  branch: string,
  minutesAgo: number,
  sha = 'a8cd387' + '0'.repeat(33),
  actor = '',
) => ({
  databaseId: id,
  number: runNumber,
  attempt: 1,
  workflowName: name,
  displayTitle: title,
  status,
  conclusion,
  event: 'push',
  headBranch: branch,
  headSha: sha,
  ...(actor ? { actor } : {}),
  startedAt: new Date(Date.now() - (minutesAgo + 2) * 60_000).toISOString(),
  createdAt: new Date(Date.now() - (minutesAgo + 3) * 60_000).toISOString(),
  updatedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  url: `https://github.com/octocat/demo/actions/runs/${id}`,
})

/**
 * A stand-in for the GitHub CLI, first on the app's PATH: signed in as anyone, it answers the
 * requests opengit makes for workflow runs and run details, and records what it was asked.
 */
async function standInGh(fixture: Fixture, allRuns: unknown[], onMain: unknown[], onFeature: unknown[]): Promise<string> {
  const bin = fixture.path('bin')
  const log = fixture.path('gh.log')
  const allFile = fixture.path('runs-all.json')
  const mainFile = fixture.path('runs-main.json')
  const featureFile = fixture.path('runs-feature.json')
  const runDetailFile = fixture.path('run-detail.json')
  const jobsFile = fixture.path('run-jobs.json')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(allFile, JSON.stringify(allRuns))
  await fs.writeFile(mainFile, JSON.stringify(onMain))
  await fs.writeFile(featureFile, JSON.stringify(onFeature))
  await fs.writeFile(
    runDetailFile,
    JSON.stringify({
      id: 2,
      run_number: 6,
      run_attempt: 1,
      name: 'Release',
      display_title: 'Switch macOS workflows to macos-26-intel runner',
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      head_branch: 'v0.1.1',
      head_sha: 'a8cd387' + '0'.repeat(33),
      actor: { login: 'danyo1399', avatar_url: '' },
      run_started_at: new Date(Date.now() - 8 * 60_000).toISOString(),
      created_at: new Date(Date.now() - 9 * 60_000).toISOString(),
      updated_at: new Date(Date.now() - 5 * 60_000).toISOString(),
      html_url: 'https://github.com/octocat/demo/actions/runs/2',
    }),
  )
  await fs.writeFile(
    jobsFile,
    JSON.stringify({
      jobs: [
        {
          id: 201,
          name: 'Build macOS',
          status: 'completed',
          conclusion: 'failure',
          started_at: new Date(Date.now() - 8 * 60_000).toISOString(),
          completed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
          runner_name: 'macos-26-intel',
          html_url: 'https://github.com/octocat/demo/actions/runs/2/job/201',
          steps: [
            {
              name: 'Checkout',
              number: 1,
              status: 'completed',
              conclusion: 'success',
              started_at: new Date(Date.now() - 8 * 60_000).toISOString(),
              completed_at: new Date(Date.now() - 7 * 60_000).toISOString(),
            },
            {
              name: 'Package DMG',
              number: 2,
              status: 'completed',
              conclusion: 'failure',
              started_at: new Date(Date.now() - 7 * 60_000).toISOString(),
              completed_at: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
          ],
        },
        {
          id: 202,
          name: 'Verify checksums',
          status: 'completed',
          conclusion: 'success',
          started_at: new Date(Date.now() - 8 * 60_000).toISOString(),
          completed_at: new Date(Date.now() - 6 * 60_000).toISOString(),
          runner_name: 'ubuntu-latest',
          html_url: 'https://github.com/octocat/demo/actions/runs/2/job/202',
          steps: [
            {
              name: 'Check SHA256',
              number: 1,
              status: 'completed',
              conclusion: 'success',
              started_at: new Date(Date.now() - 8 * 60_000).toISOString(),
              completed_at: new Date(Date.now() - 6 * 60_000).toISOString(),
            },
          ],
        },
      ],
    }),
  )
  await fs.writeFile(
    path.join(bin, 'gh'),
    [
      '#!/bin/sh',
      `echo "gh $*" >> '${log}'`,
      'case "$1 $2" in',
      '  "api user") echo ada ;;',
      '  "api --method")',
      '    case "$4" in',
      `      repos/*/actions/runs/*/jobs*) cat '${jobsFile}' ;;`,
      `      repos/*/actions/runs/*) cat '${runDetailFile}' ;;`,
      '      *) echo "unexpected api: $*" >&2; exit 1 ;;',
      '    esac ;;',
      '  "pr list") echo "[]" ;;',
      `  "run list") case "$*" in *--branch\\ feature*) cat '${featureFile}' ;; *--branch\\ main*) cat '${mainFile}' ;; *) cat '${allFile}' ;; esac ;;`,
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
  test('lists all repository runs by default, filters by branch on request, opens run details, and refreshes', async () => {
    const fixture = await repository()
    const ciMain = run(1, 48, 'CI', 'Switch macOS workflows to macos-26-intel runner', 'in_progress', null, 'main', 3)
    const releaseTag = run(2, 6, 'Release', 'Switch macOS workflows to macos-26-intel runner', 'completed', 'failure', 'v0.1.1', 5)
    const ciOlder = run(3, 47, 'CI', 'Fix build cache', 'completed', 'success', 'main', 60)
    const featureRun = run(4, 12, 'Deploy', 'Ship the feature', 'completed', 'success', 'feature', 30)

    const bin = await standInGh(fixture, [ciMain, releaseTag, ciOlder], [ciMain, ciOlder], [featureRun])
    const { page } = await open(fixture, { path: bin })
    await ensureSectionOpen(page, 'actions')
    const section = page.locator('[data-section="actions"]')
    await section.waitFor()

    // By default (All), both the main CI run and the tag-triggered Release run appear with rich metadata.
    const first = section.getByTestId('workflow-run-1')
    const second = section.getByTestId('workflow-run-2')
    await first.waitFor()
    await second.waitFor()
    expect(await section.locator('[data-testid^="workflow-run-"]').count()).toBe(3)

    const firstText = await first.innerText()
    expect(firstText).toContain('Switch macOS workflows to macos-26-intel runner')
    expect(firstText).toContain('CI #48')
    expect(firstText).toContain('main')
    expect(firstText).toContain('a8cd387')
    expect(await first.getAttribute('data-state')).toBe('running')

    const secondText = await second.innerText()
    expect(secondText).toContain('Release #6')
    expect(secondText).toContain('v0.1.1')
    expect(secondText).toContain('a8cd387')
    expect(await second.getAttribute('data-state')).toBe('failed')

    expect(await first.getAttribute('data-tip')).toBeNull()
    await expect.poll(() => section.locator('.og-side__foot').innerText()).toContain('octocat/demo')

    const initialLog = await fs.readFile(fixture.path('gh.log'), 'utf8')
    expect(initialLog.split('\n').filter(Boolean)[0]).toBe('gh api user --jq .login')
    expect(initialLog).toContain(
      'gh run list --repo octocat/demo --limit 30 --json databaseId,number,attempt,workflowName,displayTitle,status,conclusion,event,headBranch,headSha,startedAt,createdAt,updatedAt,url',
    )
    expect(initialLog).not.toContain('--branch main')

    // Clicking a run opens its details view in the centre pane with jobs and steps.
    await second.click()
    const detailsView = page.getByTestId('workflow-run-view')
    await detailsView.waitFor()
    const failedJob = page.getByTestId('workflow-job-201')
    await failedJob.waitFor()
    expect(await page.getByTestId('workflow-run-title').innerText()).toContain('Release #6')
    expect(await page.getByTestId('workflow-run-state').innerText()).toContain('Failed')
    expect(await detailsView.innerText()).toContain('danyo1399')
    expect(await detailsView.innerText()).toContain('v0.1.1')
    expect(await detailsView.innerText()).toContain('a8cd387')
    expect(await failedJob.innerText()).toContain('Build macOS')
    expect(await failedJob.innerText()).toContain('macos-26-intel')
    expect(await failedJob.innerText()).toContain('Package DMG')
    await page.getByTestId('workflow-job-202').waitFor()

    await page.getByTestId('close-view').click()
    await detailsView.waitFor({ state: 'detached' })

    // Switching scope to This branch filters by the current branch.
    await section.getByRole('radio', { name: 'This branch' }).click()
    await waitFor(
      () => section.locator('[data-testid^="workflow-run-"]').count(),
      (count) => count === 2,
      'only main runs to be listed',
    )
    expect(await section.getByTestId('workflow-run-2').count()).toBe(0)
    await expect.poll(() => section.locator('.og-side__foot').innerText()).toContain('octocat/demo · main')

    // On another branch, This branch follows the change of branch.
    await page.locator('[data-branch="feature"]').dblclick()
    await section.getByTestId('workflow-run-4').waitFor()
    expect(await section.locator('[data-testid^="workflow-run-"]').count()).toBe(1)
    expect(await section.getByTestId('workflow-run-4').innerText()).toContain('Deploy #12')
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
    await ensureSectionOpen(page, 'actions')
    const section = page.locator('[data-section="actions"]')
    await section.waitFor()
    await section.getByText('Sign in to GitHub in Preferences › GitHub, or run "gh auth login" in a terminal.').waitFor()
    expect(await section.locator('[data-testid^="workflow-run-"]').count()).toBe(0)
  })

  test('places workflow run hover popovers to the right of the left panel without covering neighboring runs', async () => {
    const fixture = await repository()
    const longTitle = 'feat(commit): add smart amend hint, commit message checks, and diff TODO scan'
    const run1 = run(1, 219, 'CI', 'First run above the hovered workflow run', 'in_progress', null, 'main', 1, '1111111' + '0'.repeat(33), 'danyo1399')
    const run2 = run(2, 218, 'CI', longTitle, 'completed', 'success', 'develop', 4, 'e353be2' + '0'.repeat(33), 'danyo1399')
    const run3 = run(3, 217, 'Release', 'Third run below the hovered workflow run', 'completed', 'failure', 'main', 12, 'abcdef0' + '0'.repeat(33), 'ada')

    const bin = await standInGh(fixture, [run1, run2, run3], [run1, run3], [])
    const { page, screenshot } = await open(fixture, { path: bin })
    await ensureSectionOpen(page, 'actions')
    const section = page.locator('[data-section="actions"]')
    await section.waitFor()

    const first = section.getByTestId('workflow-run-1')
    const second = section.getByTestId('workflow-run-2')
    const third = section.getByTestId('workflow-run-3')
    await first.waitFor()
    await second.waitFor()
    await third.waitFor()

    const firstBox = (await first.boundingBox())!
    const secondBox = (await second.boundingBox())!
    const thirdBox = (await third.boundingBox())!
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))

    const overlaps = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

    const ghCallsBeforeHover = (await fs.readFile(fixture.path('gh.log'), 'utf8')).split('\n').filter(Boolean).length

    // Hovering the middle run shows its popover wholly to the right, top-aligned, without overlapping adjacent rows.
    await second.hover()
    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.count()).toBe(1)
    expect(await second.getAttribute('data-tip')).toBeNull()
    expect(await tooltip.getAttribute('data-side')).toBe('right')

    const secondTipText = await tooltip.locator('.og-tooltip__text').innerText()
    expect(secondTipText).toContain(longTitle)
    expect(secondTipText).toContain('CI #218 · Succeeded (2m) · ')
    expect(secondTipText).toContain('develop · e353be2 · Push · by danyo1399')

    const portalInfo = await tooltip.evaluate((el) => ({
      parentTag: el.parentElement?.tagName,
      position: getComputedStyle(el).position,
    }))
    expect(portalInfo).toEqual({ parentTag: 'BODY', position: 'fixed' })

    const tooltip2Box = (await tooltip.boundingBox())!
    expect(tooltip2Box.x).toBeGreaterThanOrEqual(secondBox.x + secondBox.width)
    expect(Math.abs(tooltip2Box.y - secondBox.y)).toBeLessThanOrEqual(2)
    expect(overlaps(tooltip2Box, firstBox)).toBe(false)
    expect(overlaps(tooltip2Box, secondBox)).toBe(false)
    expect(overlaps(tooltip2Box, thirdBox)).toBe(false)
    expect(tooltip2Box.x + tooltip2Box.width).toBeLessThanOrEqual(viewport.width - 7.5)
    expect(tooltip2Box.y).toBeGreaterThanOrEqual(7.5)
    expect(tooltip2Box.y + tooltip2Box.height).toBeLessThanOrEqual(viewport.height - 7.5)

    await screenshot('actions-panel-tooltip-right')

    // Moving hover to another run updates content and keeps right-side, non-overlapping placement.
    await third.hover()
    await expect.poll(() => tooltip.locator('.og-tooltip__text').innerText()).toContain('Release #217 · Failed (2m) · ')
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.count()).toBe(1)
    expect(await tooltip.getAttribute('data-side')).toBe('right')
    expect(await tooltip.locator('.og-tooltip__text').innerText()).toContain('main · abcdef0 · Push · by ada')

    const tooltip3Box = (await tooltip.boundingBox())!
    expect(tooltip3Box.x).toBeGreaterThanOrEqual(thirdBox.x + thirdBox.width)
    expect(Math.abs(tooltip3Box.y - thirdBox.y)).toBeLessThanOrEqual(2)
    expect(overlaps(tooltip3Box, secondBox)).toBe(false)
    expect(overlaps(tooltip3Box, thirdBox)).toBe(false)

    // Hovering triggers zero additional gh CLI calls.
    const ghCallsAfterHover = (await fs.readFile(fixture.path('gh.log'), 'utf8')).split('\n').filter(Boolean).length
    expect(ghCallsAfterHover).toBe(ghCallsBeforeHover)

    // Escape dismisses the hover popover.
    await page.keyboard.press('Escape')
    await tooltip.waitFor({ state: 'detached' })

    // Under "This branch", hovering a filtered workflow run also opens the popover to the right without overlapping neighbors.
    await section.getByRole('radio', { name: 'This branch' }).click()
    await waitFor(
      () => section.locator('[data-testid^="workflow-run-"]').count(),
      (count) => count === 2,
      'only main runs to be listed',
    )
    const branchFirst = section.getByTestId('workflow-run-1')
    const branchSecond = section.getByTestId('workflow-run-3')
    const branchFirstBox = (await branchFirst.boundingBox())!
    const branchSecondBox = (await branchSecond.boundingBox())!
    await branchFirst.hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.getAttribute('data-side')).toBe('right')
    const branchTipBox = (await tooltip.boundingBox())!
    expect(branchTipBox.x).toBeGreaterThanOrEqual(branchFirstBox.x + branchFirstBox.width)
    expect(overlaps(branchTipBox, branchFirstBox)).toBe(false)
    expect(overlaps(branchTipBox, branchSecondBox)).toBe(false)
  })
})
