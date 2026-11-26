import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

const unstaged = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`)
const staged = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="staged-files"] [data-file="${file}"]`)
const conflicted = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="conflicted-files"] [data-file="${file}"]`)

/**
 * Create files outside the app, open the working tree's changes from the graph's WIP row, and wait
 * until each is listed there as an unstaged change.
 */
async function addOnDisk(page: LaunchedApp['page'], fixture: Fixture, files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) await fixture.write(file, content)
  await openChanges(page)
  for (const file of Object.keys(files)) await unstaged(page, file).waitFor()
}

/** Right-click a file and pick a rule from its Ignore submenu. */
async function ignore(page: LaunchedApp['page'], file: string, rule: string): Promise<void> {
  await unstaged(page, file).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Ignore' }).click()
  await page.getByRole('menuitem', { name: rule }).click()
}

describe('ignoring files', () => {
  test('ignores a file, an extension and a folder, each by a rule in the .gitignore at the root', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('.gitignore', 'node_modules')
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await addOnDisk(page, fixture, { 'build/a.log': 'a', 'build/c.txt': 'c', 'src/b.log': 'b', 'root.log': 'r' })

    // The file alone.
    await ignore(page, 'build/a.log', 'Ignore this file')
    await waitFor(() => fixture.read('.gitignore'), (text) => text.includes('/build/a.log\n'), 'the rule to be written')
    // The rule goes on a new line after a last line that had no newline of its own.
    expect(await fixture.read('.gitignore')).toBe('node_modules\n/build/a.log\n')
    await unstaged(page, 'build/a.log').waitFor({ state: 'detached' })
    for (const file of ['build/c.txt', 'src/b.log', 'root.log', '.gitignore']) await unstaged(page, file).waitFor()
    expect(fixture.git(['status', '--porcelain', '--untracked-files=all'])).not.toContain('build/a.log')

    // A file at the root has no folder to offer.
    await unstaged(page, 'root.log').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore' }).click()
    expect(await page.getByRole('menuitem', { name: 'Ignore the folder it is in' }).getAttribute('aria-disabled')).toBe('true')
    await page.keyboard.press('Escape')

    // Every file with the extension, wherever it is.
    await ignore(page, 'src/b.log', 'Ignore all *.log files')
    await waitFor(() => fixture.read('.gitignore'), (text) => text.includes('*.log\n'), 'the rule to be written')
    await unstaged(page, 'root.log').waitFor({ state: 'detached' })
    await unstaged(page, 'src/b.log').waitFor({ state: 'detached' })
    await unstaged(page, 'build/c.txt').waitFor()

    // Everything in the folder.
    await ignore(page, 'build/c.txt', 'Ignore the “build” folder')
    await waitFor(() => fixture.read('.gitignore'), (text) => text.includes('/build/\n'), 'the rule to be written')
    await unstaged(page, 'build/c.txt').waitFor({ state: 'detached' })
    expect(await fixture.read('.gitignore')).toBe('node_modules\n/build/a.log\n*.log\n/build/\n')
    // Only the changed .gitignore is left to commit.
    await expect.poll(() => page.locator('[data-testid="unstaged-files"] [data-file]').count()).toBe(1)
    await unstaged(page, '.gitignore').waitFor()
  })

  test('for a file git tracks, asks whether to stop tracking it; the file itself always stays', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('app.log', 'first\n')
      await f.write('keep.log', 'kept\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await addOnDisk(page, fixture, { 'app.log': 'second\n' })
    const ask = page.getByRole('dialog')

    // Declined: nothing is written.
    await ignore(page, 'app.log', 'Ignore this file')
    await ask.getByRole('heading', { name: 'Ignore "app.log"?' }).waitFor()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await ask.waitFor({ state: 'detached' })
    expect(await fixture.exists('.gitignore')).toBe(false)

    // Ignore alone: git goes on tracking the file, so its change is still listed.
    await ignore(page, 'app.log', 'Ignore this file')
    await ask.getByRole('button', { name: 'Ignore', exact: true }).click()
    await waitFor(() => fixture.read('.gitignore').catch(() => ''), (text) => text === '/app.log\n', 'the rule to be written')
    await unstaged(page, 'app.log').waitFor()
    await unstaged(page, '.gitignore').waitFor()
    expect(fixture.git(['ls-files', '--', 'app.log']).trim()).toBe('app.log')

    // The rule is there already; what is added now is the removal from the index.
    await ignore(page, 'app.log', 'Ignore this file')
    await ask.getByRole('button', { name: 'Ignore and stop tracking' }).click()
    await waitFor(() => fixture.git(['ls-files', '--', 'app.log']).trim(), (listed) => listed === '', 'the file to leave the index')
    // On disk all the same, and shown as a staged deletion, which can be undone by unstaging it.
    expect(await fixture.read('app.log')).toBe('second\n')
    await staged(page, 'app.log').waitFor()
    await unstaged(page, 'app.log').waitFor({ state: 'detached' })
    expect(await fixture.read('.gitignore')).toBe('/app.log\n')
    // The other file with that extension is not touched by a rule for one file.
    expect(fixture.git(['ls-files', '--', 'keep.log']).trim()).toBe('keep.log')
  })

  test('offers only the rule for a file in a merge conflict', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('shared.log', 'base\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      f.git(['checkout', '-q', '-b', 'other'])
      await f.write('shared.log', 'theirs\n')
      f.commit('Theirs', '2026-11-01T11:00:00Z')
      f.git(['checkout', '-q', 'main'])
      await f.write('shared.log', 'ours\n')
      f.commit('Ours', '2026-11-01T12:00:00Z')
    })
    // The conflicting merge is left for the app to find in progress.
    // Git fails on the conflict, which is the point here.
    try {
      fixture.git(['merge', 'other'])
    } catch {
      // The conflict is what the test needs.
    }
    const { page } = await open(fixture)
    // The conflict is listed with the working tree's changes, which the WIP row opens.
    await openChanges(page)
    await conflicted(page, 'shared.log').waitFor()

    await conflicted(page, 'shared.log').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore' }).click()
    await page.getByRole('menuitem', { name: 'Ignore this file' }).click()
    await waitFor(() => fixture.read('.gitignore').catch(() => ''), (text) => text === '/shared.log\n', 'the rule to be written')
    expect(await page.getByRole('dialog').count()).toBe(0)
    // Still in the conflict, which a rule does not resolve.
    await conflicted(page, 'shared.log').waitFor()
  })
})
