import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, openChanges, releaseDataFolder, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

/** A control in the toolbar above the panels. */
const toolbar = (page: LaunchedApp['page']) => page.getByRole('toolbar', { name: 'Repository actions' })

async function openRepo(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  // Rows of the left panel are clicked below: wait until GitHub has answered and nothing in it moves.
  await expect.poll(() => app!.page.locator('[data-section="pull requests"]').innerText()).not.toContain('Looking up')
  return app
}

/**
 * Edit a file outside the app, open the working tree's changes from the graph's WIP row, and wait
 * until the app lists the file there as an unstaged change.
 */
async function editOnDisk(page: LaunchedApp['page'], fixture: Fixture, file: string, content: string): Promise<void> {
  await fixture.write(file, content)
  await openChanges(page)
  await page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`).waitFor()
}

const real = (folder: string) => fs.realpath(folder)

describe('from the welcome screen', () => {
  test('opens the repository chosen in the folder picker', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ picks: [fixture.dir] })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()

    await page.getByRole('button', { name: /Open a repository/ }).click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    expect(await page.getByTestId('graph-row').first().innerText()).toContain('First')
  })

  test('creates a repository in an empty folder, and its first commit lands on the branch named', async () => {
    // The fixture's own folder is empty: with `init: false` no repository is made in it.
    const fixture = await createFixture(undefined, { init: false })
    const folder = path.join(fixture.dir, 'new-project')
    await fs.mkdir(folder)
    app = await launchApp({ picks: [folder] })
    const { page, screenshot } = app
    await page.getByTestId('welcome-view').waitFor()

    await page.getByRole('button', { name: /Create a repository/ }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name of the first branch').fill('trunk')
    await dialog.getByRole('button', { name: 'Create repository' }).click()
    await page.locator(`[data-tab-id="repo:${await real(folder)}"]`).waitFor()
    await page.getByTestId('repo-view').waitFor()

    // A repository without commits says so, and the branch is there from the start.
    await expect.poll(() => page.locator('[data-branch="trunk"]').count()).toBe(1)
    await screenshot('empty-repository')

    // The first file is a change of the working tree like any other, shown from its WIP row.
    await fixture.write('new-project/README.md', '# new project\n')
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="README.md"]').waitFor()
    await page.getByTestId('stage-all').click()
    await page.locator('[data-testid="staged-files"] [data-file="README.md"]').waitFor()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('First commit')
    await page.getByTestId('commit-button').click()
    // Until the commit exists, git has no log to show.
    await waitFor(
      () => {
        try {
          return fixture.gitIn(folder, ['log', '--format=%s', '-1']).trim()
        } catch {
          return ''
        }
      },
      (subject) => subject === 'First commit',
      'the first commit',
    )
    expect(fixture.gitIn(folder, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('trunk')
    // A repository of one's own, with nothing else set up.
    expect(fixture.gitIn(folder, ['remote']).trim()).toBe('')
  })

  test('clones a remote repository into the chosen folder and opens it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.git(['init', '--bare', '-q', '-b', 'main', f.path('upstream.git')])
      await f.git(['push', '-q', f.path('upstream.git'), 'main'])
      // Where the clones go: beside the repository, not inside it.
      await fs.mkdir(f.path('clones'))
    })
    app = await launchApp()
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()

    await page.getByRole('button', { name: /Clone a repository/ }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('URL', { exact: true }).fill(fixture.path('upstream.git'))
    await dialog.getByRole('textbox', { name: 'Destination folder' }).fill(fixture.path('clones'))
    await dialog.getByRole('button', { name: 'Clone', exact: true }).click()

    // It is named after the remote and opens in a tab once it has arrived.
    const clone = path.join(await real(fixture.path('clones')), 'upstream')
    await page.locator(`[data-tab-id="repo:${clone}"]`).waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    expect(fixture.gitIn(clone, ['log', '--format=%s', '-1']).trim()).toBe('First')
    expect(await fs.readFile(path.join(clone, 'a.txt'), 'utf8')).toBe('one\n')

    // Cloning the same thing into the same place again is refused, and says why.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByRole('button', { name: /Clone a repository/ }).click()
    await dialog.getByLabel('URL', { exact: true }).fill(fixture.path('upstream.git'))
    await dialog.getByRole('textbox', { name: 'Destination folder' }).fill(fixture.path('clones'))
    await dialog.getByRole('button', { name: 'Clone', exact: true }).click()
    await expect.poll(() => dialog.innerText()).toContain('already contains a repository')
    expect(fixture.gitIn(clone, ['log', '--format=%s', '-1']).trim()).toBe('First')
  })
})

describe('amending', () => {
  test('replaces the last commit, message and all, and undo brings the original back', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'two\n')
      f.commit('Add b', '2026-11-02T10:00:00Z')
    })
    const { page, screenshot } = await openRepo(fixture)
    const original = fixture.git(['rev-parse', 'HEAD']).trim()
    const first = fixture.git(['rev-parse', 'HEAD~1']).trim()
    await editOnDisk(page, fixture, 'a.txt', 'ONE\n')

    await page.getByRole('checkbox', { name: 'Amend previous commit' }).check()
    const message = page.getByRole('textbox', { name: 'Commit summary' })
    // The message of the commit being replaced is where the new one starts.
    await expect.poll(() => message.inputValue()).toBe('Add b')
    await page.getByTestId('stage-all').click()
    await screenshot('amend')
    await message.fill('Add b, and capitalise a')
    await page.getByTestId('commit-button').click()

    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Add b, and capitalise a', 'the amended commit')
    // It took the commit's place rather than adding one after it.
    expect(fixture.git(['rev-parse', 'HEAD~1']).trim()).toBe(first)
    expect(await fixture.read('a.txt')).toBe('ONE\n')

    // Undo puts the original commit back, with the changes it would have replaced left staged.
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await waitFor(() => fixture.git(['rev-parse', 'HEAD']).trim(), (sha) => sha === original, 'the original commit to come back')
    expect(fixture.git(['status', '--porcelain'])).toBe('M  a.txt\n')
  })
})

describe('stashes', () => {
  test('explains why a stash cannot be applied over uncommitted changes, and changes nothing', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('shared.txt', 'the original line\nsecond line\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const { page } = await openRepo(fixture)

    await editOnDisk(page, fixture, 'shared.txt', 'the stashed line\nsecond line\n')
    await toolbar(page).getByRole('button', { name: 'Stash', exact: true }).click()
    // The message offered is one line that says what this is.
    const message = page.getByRole('dialog').getByLabel('Message')
    await expect.poll(() => message.inputValue()).toBe('WIP: update shared.txt')
    await page.getByRole('dialog').getByRole('button', { name: 'Stash', exact: true }).click()
    await expect.poll(() => page.getByTestId('unstaged-files').count()).toBe(0)
    expect(fixture.git(['stash', 'list']).trim()).toBe('stash@{0}: On main: WIP: update shared.txt')

    // The same line changes again, uncommitted.
    await editOnDisk(page, fixture, 'shared.txt', 'the newer line\nsecond line\n')
    await ensureSectionOpen(page, 'stash')
    await page.locator('[data-stash="0"]').hover()
    await page.locator('[data-stash="0"]').getByRole('button', { name: 'Pop stash' }).click()

    // git will not merge into a file with uncommitted changes; the app says so and what to do, in so many words.
    await page.getByText('The stash could not be applied: its files have uncommitted changes. Commit or discard those first, or save them to another stash.').waitFor()
    expect(await fixture.read('shared.txt')).toBe('the newer line\nsecond line\n')
    expect(fixture.git(['status', '--porcelain'])).toBe(' M shared.txt\n')
    expect(fixture.git(['stash', 'list']).trim()).toBe('stash@{0}: On main: WIP: update shared.txt')
  })

  test('keeps the stash and points at the conflict when a stashed change no longer fits', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('shared.txt', 'the original line\nsecond line\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const { page, screenshot } = await openRepo(fixture)

    await editOnDisk(page, fixture, 'shared.txt', 'the stashed line\nsecond line\n')
    await toolbar(page).getByRole('button', { name: 'Stash', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Stash', exact: true }).click()
    await expect.poll(() => page.getByTestId('unstaged-files').count()).toBe(0)

    // The same line changes differently, and that is committed.
    await editOnDisk(page, fixture, 'shared.txt', 'the newer line\nsecond line\n')
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Change the line')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Change the line', 'the newer change to be committed')

    await ensureSectionOpen(page, 'stash')
    await page.locator('[data-stash="0"]').hover()
    await page.locator('[data-stash="0"]').getByRole('button', { name: 'Pop stash' }).click()

    // The stash cannot be applied on top: the file conflicts, and the stash is kept rather than lost.
    await page.getByText('The stash did not apply cleanly').waitFor()
    const conflicted = page.locator('[data-testid="conflicted-files"] [data-file="shared.txt"]')
    await conflicted.waitFor()
    await expect.poll(() => page.locator('[data-stash="0"]').count()).toBe(1)
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('UU shared.txt')
    await screenshot('stash-conflict')

    // The merge tool resolves it against the stashed change, which is the other side there.
    await conflicted.click()
    await page.getByTestId('merge-tool').waitFor()
    await expect.poll(() => page.getByTestId('merge-tool').innerText()).toContain('stashed changes')
    await page.getByTestId('take-theirs').first().click()
    await page.getByTestId('merge-save').click()
    await waitFor(() => fixture.read('shared.txt'), (text) => text === 'the stashed line\nsecond line\n', 'the stashed change to win')
    await waitFor(() => fixture.git(['status', '--porcelain']).trim(), (status) => status === 'M  shared.txt', 'the file to be resolved and staged')
  })
})

describe('the repositories open last time', () => {
  test('are opened again, those the app was started with included, for as long as the setting is on', async () => {
    const first = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const second = await createFixture(async (f) => {
      await f.write('README.md', '# other\n')
      f.commit('Other', '2026-11-01T10:00:00Z')
    })
    const data = first.path('data')
    await fs.mkdir(data, { recursive: true })
    const tabs = (page: LaunchedApp['page']) => page.locator('[data-tab-id^="repo:"]')
    const openTabs = (page: LaunchedApp['page']) => tabs(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-tab-id')))

    // Started with both: the opening itself is what leaves them written down as the last open.
    app = await launchApp({ userDataDir: data, openPath: [first.dir, second.dir].join(path.delimiter) })
    await tabs(app.page).nth(1).waitFor()
    await app.close()
    app = null

    // Opened again the next time, without being named.
    app = await launchApp({ userDataDir: data })
    await tabs(app.page).nth(1).waitFor()
    expect(await openTabs(app.page)).toEqual([`repo:${await real(first.dir)}`, `repo:${await real(second.dir)}`])

    // Not once the setting is off.
    await app.page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await app.page.getByRole('switch', { name: 'Reopen the repositories from last time' }).click()
    await expect
      .poll(() => fs.readFile(path.join(data, 'settings.json'), 'utf8').then((text) => JSON.parse(text).reopenLastTabs as boolean))
      .toBe(false)
    await app.close()
    app = null
    app = await launchApp({ userDataDir: data })
    await app.page.getByTestId('welcome-view').waitFor()
    expect(await tabs(app.page).count()).toBe(0)
  })

  test('are opened again after the app was killed rather than quit', async () => {
    const first = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const second = await createFixture(async (f) => {
      await f.write('README.md', '# other\n')
      f.commit('Other', '2026-11-01T10:00:00Z')
    })
    const data = first.path('data')
    await fs.mkdir(data, { recursive: true })
    const tabs = (page: LaunchedApp['page']) => page.locator('[data-tab-id^="repo:"]')
    const firstPath = await real(first.dir)
    const secondPath = await real(second.dir)
    const expected = { repoPaths: [firstPath, secondPath], activeTab: { kind: 'repo', repoPath: firstPath } }

    app = await launchApp({ userDataDir: data, openPath: [first.dir, second.dir].join(path.delimiter) })
    await tabs(app.page).nth(1).waitFor()
    await tabs(app.page).nth(0).click()
    // Written down by the main process as they open and switch, not some time later.
    await waitFor(
      () => fs.readFile(path.join(data, 'open-tabs.json'), 'utf8').then((text) => JSON.parse(text) as unknown).catch(() => null),
      (saved) => JSON.stringify(saved) === JSON.stringify(expected),
      'the open tabs and active tab to be written down',
    )
    // No quit: nothing gets the chance to save anything on the way out.
    app.electron.process().kill('SIGKILL')
    app = null
    await releaseDataFolder(data)

    app = await launchApp({ userDataDir: data })
    await tabs(app.page).nth(1).waitFor()
    expect(await tabs(app.page).evaluateAll((els) => els.map((el) => el.getAttribute('data-tab-id')))).toEqual([`repo:${firstPath}`, `repo:${secondPath}`])
    expect(await tabs(app.page).nth(0).getAttribute('aria-selected')).toBe('true')
    expect(await tabs(app.page).nth(1).getAttribute('aria-selected')).toBe('false')
  })

  test('remembers the selected tab across restarts, including the Launchpad, and reads legacy tab lists', { timeout: 90_000 }, async () => {
    const first = await createFixture(async (f) => {
      await f.write('README.md', '# first\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const second = await createFixture(async (f) => {
      await f.write('README.md', '# second\n')
      f.commit('Second', '2026-11-01T10:00:00Z')
    })
    const third = await createFixture(async (f) => {
      await f.write('README.md', '# third\n')
      f.commit('Third', '2026-11-01T10:00:00Z')
    })
    const data = first.path('data')
    await fs.mkdir(data, { recursive: true })
    const tabs = (page: LaunchedApp['page']) => page.locator('[data-tab-id^="repo:"]')
    const openTabs = (page: LaunchedApp['page']) => tabs(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-tab-id')))
    const [firstPath, secondPath, thirdPath] = await Promise.all([real(first.dir), real(second.dir), real(third.dir)])
    const expectedIds = [`repo:${firstPath}`, `repo:${secondPath}`, `repo:${thirdPath}`]

    // Start with three repos, select the first, and restart: all three reopen with the first selected.
    app = await launchApp({ userDataDir: data, openPath: [first.dir, second.dir, third.dir].join(path.delimiter) })
    await tabs(app.page).nth(2).waitFor()
    await tabs(app.page).nth(0).click()
    await expect.poll(() => tabs(app!.page).nth(0).getAttribute('aria-selected')).toBe('true')
    await waitFor(
      () => fs.readFile(path.join(data, 'open-tabs.json'), 'utf8').then((text) => JSON.parse(text).activeTab?.repoPath as string | undefined).catch(() => undefined),
      (active) => active === firstPath,
      'the first tab to be saved as active',
    )
    await app.close()
    app = null

    app = await launchApp({ userDataDir: data })
    await tabs(app.page).nth(2).waitFor()
    expect(await openTabs(app.page)).toEqual(expectedIds)
    await expect.poll(() => tabs(app!.page).nth(0).getAttribute('aria-selected')).toBe('true')
    expect(await tabs(app.page).nth(2).getAttribute('aria-selected')).toBe('false')

    // Select the middle tab, then open Preferences (a transient tab) before quitting: the middle tab is restored.
    await tabs(app.page).nth(1).click()
    await waitFor(
      () => fs.readFile(path.join(data, 'open-tabs.json'), 'utf8').then((text) => JSON.parse(text).activeTab?.repoPath as string | undefined).catch(() => undefined),
      (active) => active === secondPath,
      'the second tab to be saved as active',
    )
    await app.page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await app.page.getByTestId('preferences').waitFor()
    await app.close()
    app = null

    app = await launchApp({ userDataDir: data })
    await tabs(app.page).nth(2).waitFor()
    expect(await openTabs(app.page)).toEqual(expectedIds)
    await expect.poll(() => tabs(app!.page).nth(1).getAttribute('aria-selected')).toBe('true')

    // Switch to the Launchpad while repos are open and restart: repos reopen with Launchpad selected.
    await app.page.getByRole('tab', { name: 'Launchpad' }).click()
    await app.page.getByTestId('launchpad').waitFor()
    await waitFor(
      () => fs.readFile(path.join(data, 'open-tabs.json'), 'utf8').then((text) => JSON.parse(text).activeTab?.kind as string | undefined).catch(() => undefined),
      (kind) => kind === 'launchpad',
      'the Launchpad tab to be saved as active',
    )
    await app.close()
    app = null

    app = await launchApp({ userDataDir: data })
    await tabs(app.page).nth(2).waitFor()
    expect(await openTabs(app.page)).toEqual(expectedIds)
    await app.page.getByTestId('launchpad').waitFor()
    expect(await app.page.getByRole('tab', { name: 'Launchpad' }).getAttribute('aria-selected')).toBe('true')
    await app.close()
    app = null

    // A legacy array-only open-tabs.json still reopens all repositories and falls back to the last one.
    await fs.writeFile(path.join(data, 'open-tabs.json'), `${JSON.stringify([firstPath, secondPath])}\n`, 'utf8')
    app = await launchApp({ userDataDir: data })
    await tabs(app.page).nth(1).waitFor()
    expect(await openTabs(app.page)).toEqual([`repo:${firstPath}`, `repo:${secondPath}`])
    await expect.poll(() => tabs(app!.page).nth(1).getAttribute('aria-selected')).toBe('true')
  })
})
