import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

const repoTab = (page: Page) => page.locator('[data-tab-id^="repo:"]').first()

async function preferences(page: Page, section: string): Promise<void> {
  if (await page.getByRole('tab', { name: 'Preferences' }).count()) await page.getByRole('tab', { name: 'Preferences' }).click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: section, exact: true }).click()
}

/** Change a file outside the app, stage it and commit it from the commit panel, opened from the graph's WIP row. */
async function commit(page: Page, fixture: Fixture, file: string, content: string, message: string): Promise<void> {
  await fixture.write(file, content)
  await openChanges(page)
  await page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`).waitFor()
  await page.getByTestId('stage-all').click()
  await page.getByRole('textbox', { name: 'Commit summary' }).fill(message)
  await page.getByTestId('commit-button').click()
  await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === message, `the commit "${message}" to be made`)
}

const current = (fixture: Fixture): string => fixture.git(['branch', '--show-current']).trim()
const subjectsOf = (fixture: Fixture, ref: string): string[] => fixture.git(['log', '--format=%s', ref]).split('\n').filter(Boolean)
const branchExists = (fixture: Fixture, branch: string): boolean => fixture.git(['branch', '--list', branch]).trim() !== ''

/** Open the Gitflow section's actions and start a branch of a kind, by its name. */
async function start(page: Page, kind: string, name: string): Promise<void> {
  // The actions stay open after a start, until asked for again.
  if (!(await page.getByTestId('gitflow-start').count())) await page.getByTestId('gitflow-actions').click()
  await page.getByTestId(`gitflow-start-${kind}`).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Name', { exact: true }).fill(name)
  await dialog.getByRole('button', { name: `Start ${kind}` }).click()
  await dialog.waitFor({ state: 'detached' })
}

describe('Gitflow', () => {
  test('is initialized from the preferences, and features, releases and hotfixes are started and finished from the left panel', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const { page } = await open(fixture)
    const main = fixture.git(['rev-parse', 'main']).trim()

    // Not initialized: nothing of it in the left panel.
    expect(await page.locator('[data-section="gitflow"]').count()).toBe(0)
    await preferences(page, 'Gitflow')
    await page.getByRole('button', { name: 'Initialize Gitflow' }).waitFor()
    // The names are git-flow's, and are checked before anything is made of them.
    expect(await page.getByLabel('Develop branch', { exact: true }).inputValue()).toBe('develop')
    await page.getByLabel('Develop branch', { exact: true }).fill('main')
    await page.getByRole('button', { name: 'Initialize Gitflow' }).click()
    await page.getByText('The main branch and the develop branch cannot be the same branch.').waitFor()
    await page.getByLabel('Develop branch', { exact: true }).fill('develop')
    await page.getByLabel('Version tag prefix', { exact: true }).fill('v')
    await page.getByRole('button', { name: 'Initialize Gitflow' }).click()
    await page.getByText('Gitflow configured').waitFor()
    await page.getByText('Gitflow initialized', { exact: true }).waitFor()
    // Kept as git-flow keeps it, and develop is made from main.
    expect(fixture.git(['config', '--get', 'gitflow.branch.develop']).trim()).toBe('develop')
    expect(fixture.git(['config', '--get', 'gitflow.prefix.versiontag']).trim()).toBe('v')
    expect(fixture.git(['rev-parse', 'develop']).trim()).toBe(main)

    // The left panel has a Gitflow section, with nothing in it yet.
    await repoTab(page).click()
    const section = page.locator('[data-section="gitflow"]')
    await section.getByText(/No branches of Gitflow's kinds/).waitFor()

    // A feature starts on develop and is checked out; it is listed as a feature, not among the local branches.
    await start(page, 'feature', 'login')
    await waitFor(() => current(fixture), (branch) => branch === 'feature/login', 'the feature to be checked out')
    expect(fixture.git(['rev-parse', 'feature/login']).trim()).toBe(main)
    await section.getByTestId('gitflow-features').locator('[data-branch="feature/login"]').waitFor()
    expect(await page.locator('[data-section="local"] [data-branch="feature/login"]').count()).toBe(0)
    await commit(page, fixture, 'login.txt', 'a login form\n', 'Add a login form')
    const feature = fixture.git(['rev-parse', 'feature/login']).trim()

    // Finished: merged into develop with a merge commit, and deleted; the work goes on there.
    await section.locator('[data-branch="feature/login"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Finish feature/login…' }).click()
    const finish = page.getByRole('dialog')
    await finish.getByText('Its work is merged into develop.', { exact: false }).waitFor()
    expect(await finish.getByLabel('Delete feature/login afterwards').isChecked()).toBe(true)
    await finish.getByRole('button', { name: 'Finish' }).click()
    await page.getByText('Finished feature/login').waitFor()
    await waitFor(() => branchExists(fixture, 'feature/login'), (exists) => !exists, 'the feature to be deleted')
    expect(subjectsOf(fixture, 'develop')).toContain('Add a login form')
    expect(fixture.git(['rev-list', '--parents', '-n', '1', 'develop']).trim().split(' ')).toHaveLength(3)
    expect(fixture.git(['rev-parse', 'develop^2']).trim()).toBe(feature)
    await waitFor(() => current(fixture), (branch) => branch === 'develop', 'develop to be checked out')
    expect(await section.locator('[data-branch="feature/login"]').count()).toBe(0)

    // A release too, which is tagged on main with the prefix when finished.
    await start(page, 'release', '1.0.0')
    await waitFor(() => current(fixture), (branch) => branch === 'release/1.0.0', 'the release to be checked out')
    await commit(page, fixture, 'release.txt', 'the release\n', 'Prepare the release')
    await section.locator('[data-branch="release/1.0.0"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Finish release/1.0.0…' }).click()
    expect(await finish.getByLabel('Tag message').inputValue()).toBe('v1.0.0')
    await finish.getByRole('button', { name: 'Finish' }).click()
    await page.getByText('Finished release/1.0.0').waitFor()
    await waitFor(() => branchExists(fixture, 'release/1.0.0'), (exists) => !exists, 'the release to be deleted')
    expect(subjectsOf(fixture, 'main')).toContain('Prepare the release')
    expect(subjectsOf(fixture, 'develop')).toContain('Prepare the release')
    expect(fixture.git(['rev-parse', 'v1.0.0^{commit}']).trim()).toBe(fixture.git(['rev-parse', 'main']).trim())
    // The tag's message is its name, as git-flow records it.
    expect(fixture.git(['tag', '-l', '--format=%(contents:subject)', 'v1.0.0']).trim()).toBe('v1.0.0')

    // A hotfix starts from main, where the release now is.
    await start(page, 'hotfix', 'typo')
    await waitFor(() => current(fixture), (branch) => branch === 'hotfix/typo', 'the hotfix to be checked out')
    expect(fixture.git(['rev-parse', 'hotfix/typo']).trim()).toBe(fixture.git(['rev-parse', 'main']).trim())
    await commit(page, fixture, 'fix.txt', 'the fix\n', 'Fix the typo')
    await section.locator('[data-branch="hotfix/typo"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Finish hotfix/typo…' }).click()
    await finish.getByRole('button', { name: 'Finish' }).click()
    await page.getByText('Finished hotfix/typo').waitFor()
    expect(subjectsOf(fixture, 'main')).toContain('Fix the typo')
    expect(fixture.git(['tag', '--list']).split('\n').filter(Boolean).sort()).toEqual(['v1.0.0', 'vtypo'])
  })

  test('stops on a conflict, and completes when finished again after the merge is resolved and committed in the app', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      await f.write('shared.txt', 'the original\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['config', '--local', 'gitflow.branch.develop', 'develop'])
      f.git(['config', '--local', 'gitflow.branch.master', 'main'])
      f.git(['config', '--local', 'gitflow.prefix.feature', 'feature/'])
      f.git(['config', '--local', 'gitflow.prefix.release', 'release/'])
      f.git(['config', '--local', 'gitflow.prefix.hotfix', 'hotfix/'])
      f.git(['config', '--local', 'gitflow.prefix.versiontag', 'v'])
      f.git(['branch', 'develop', 'main'])
      f.git(['branch', 'feature/rewrite', 'develop'])
    })
    // The feature changes the line first, in the app.
    fixture.git(['checkout', '-q', 'feature/rewrite'])
    await fixture.write('shared.txt', 'the feature\n')
    const { page } = await open(fixture)
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="shared.txt"]').waitFor()
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('The feature')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'The feature', 'the feature to be committed')
    // Then develop changes it differently.
    await page.locator('[data-section="local"] [data-branch="develop"]').dblclick()
    await waitFor(() => current(fixture), (branch) => branch === 'develop', 'develop to be checked out')
    await commit(page, fixture, 'shared.txt', 'develop\n', 'Develop')

    const section = page.locator('[data-section="gitflow"]')
    await section.locator('[data-branch="feature/rewrite"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Finish feature/rewrite…' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Finish' }).click()
    // Stopped: the merge is left in develop, with the file in conflict.
    await page.getByText('Finishing feature/rewrite stopped on conflicts').waitFor()
    await waitFor(() => current(fixture), (branch) => branch === 'develop', 'develop to be where it stopped')
    await page.locator('[data-testid="conflicted-files"] [data-file="shared.txt"]').waitFor()
    expect(branchExists(fixture, 'feature/rewrite')).toBe(true)

    // Resolved for the feature, and the merge committed, as any merge would be.
    const conflicted = page.locator('[data-testid="conflicted-files"] [data-file="shared.txt"]')
    // The side buttons of a file show when it is hovered.
    await conflicted.hover()
    await conflicted.getByRole('button', { name: 'Theirs' }).click()
    await page.locator('[data-testid="staged-files"] [data-file="shared.txt"]').waitFor()
    await page.locator('[data-testid="conflicted-files"]').waitFor({ state: 'detached' })
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Merge feature/rewrite into develop')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['status', '--porcelain']).trim(), (status) => status === '', 'the merge to be committed')

    // Finishing again completes the rest: nothing is left to merge, and the branch goes.
    await section.locator('[data-branch="feature/rewrite"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Finish feature/rewrite…' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Finish' }).click()
    await page.getByText('Finished feature/rewrite').waitFor()
    await waitFor(() => branchExists(fixture, 'feature/rewrite'), (exists) => !exists, 'the feature to be deleted')
    expect(await fixture.read('shared.txt')).toBe('the feature\n')
  })
})
