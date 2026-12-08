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

const subjects = (fixture: Fixture) => fixture.git(['log', '--format=%s']).split('\n').filter(Boolean).join()
const tag = (fixture: Fixture) => fixture.git(['tag', '--list']).trim()

/** Confirm an undo, and wait for its confirmation to go. */
async function undo(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Undo', exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  const title = (await dialog.innerText()).split('\n')[0]
  await dialog.getByRole('button', { name: 'Undo', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  return title
}

describe('undo and redo', () => {
  test('go back through several actions in reverse order, each undone once, and forward again', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Base', '2026-11-01T09:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const undoBtn = page.getByRole('button', { name: 'Undo', exact: true }).first()
    const redoBtn = page.getByRole('button', { name: 'Redo', exact: true }).first()

    // Two actions in a row: a commit, then a tag on it.
    // The change is staged from the panel the graph's WIP row opens.
    await fixture.write('a.txt', 'a\n')
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').waitFor()
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Add a')
    await page.getByTestId('commit-button').click()
    await waitFor(() => subjects(fixture), (log) => log === 'Add a,Base', 'the commit to be made')
    await page.getByTestId('graph-row').first().click()
    await page.getByTestId('commit-title').waitFor()
    await page.getByRole('button', { name: 'Tag', exact: true }).click()
    const createTag = page.getByRole('dialog')
    await createTag.getByLabel('Tag name').fill('v1.0.0')
    await createTag.getByRole('button', { name: 'Create tag' }).click()
    await waitFor(() => tag(fixture), (tags) => tags === 'v1.0.0', 'the tag to be made')
    await expect.poll(() => undoBtn.getAttribute('data-tip')).toContain('tag')

    // Undo takes the tag off first, and the commit stays.
    const first = await undo(page)
    expect(first).toContain('tag')
    await waitFor(() => tag(fixture), (tags) => tags === '', 'the tag to be gone')
    expect(subjects(fixture)).toBe('Add a,Base')
    await expect.poll(() => redoBtn.getAttribute('data-tip')).toContain('tag')

    // Then the commit, leaving its change staged as it was before it: the one before was not
    // dropped from the history, and the one just undone is not left on it.
    const second = await undo(page)
    expect(second).not.toContain('tag')
    await waitFor(() => subjects(fixture), (log) => log === 'Base', 'the commit to be undone')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('A  a.txt')
    await expect.poll(() => redoBtn.getAttribute('data-tip')).toMatch(/^Redo: (?!.*tag)/i)

    // Nothing is left to undo, and redoing goes forward through both in order.
    expect(await undoBtn.isDisabled()).toBe(true)
    await redoBtn.click()
    await waitFor(() => subjects(fixture), (log) => log === 'Add a,Base', 'the commit to come back')
    expect(tag(fixture)).toBe('')
    await expect.poll(() => undoBtn.isEnabled()).toBe(true)
    await redoBtn.click()
    await waitFor(() => tag(fixture), (tags) => tags === 'v1.0.0', 'the tag to come back')
  })
})
