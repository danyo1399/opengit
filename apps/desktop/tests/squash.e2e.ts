import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
/** The key that adds a commit to the selection without replacing it. */
const TOGGLE = MAC ? 'Meta' : 'Control'
const subjects = (fixture: Fixture) => fixture.git(['log', '--format=%s']).split('\n').filter(Boolean)
const tipMessage = (fixture: Fixture) => fixture.git(['log', '-1', '--format=%B']).trim()
const tree = (fixture: Fixture) => fixture.git(['rev-parse', 'HEAD^{tree}']).trim()

describe('squashing commits', () => {
  test('combines the commits at the tip of the branch into one, their messages included; both it and the amended message can be undone', async () => {
    const shas: Record<string, string> = {}
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T09:00:00Z')
      await f.write('a.txt', 'a\n')
      shas.a = f.commit('Add a', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'b\n')
      shas.b = f.commit('Add b\n\nwith a body', '2026-11-01T11:00:00Z')
      await f.write('c.txt', 'c\n')
      shas.c = f.commit('Add c', '2026-11-01T12:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = await app
    await page.getByTestId('repo-view').waitFor()
    const row = (name: string) => page.locator(`[data-testid="graph-row"][data-sha="${shas[name]}"]`)
    await row('c').waitFor()
    const treeBefore = tree(fixture)
    const squash = (count: number) => page.getByRole('menuitem', { name: `Squash ${count} commits` })

    // Two consecutive commits that are not at the tip are left to an interactive rebase: the command is there, and not available.
    await row('a').click({ modifiers: [TOGGLE] })
    await row('b').click({ modifiers: [TOGGLE] })
    await row('b').click({ button: 'right' })
    await squash(2).waitFor()
    expect(await squash(2).getAttribute('aria-disabled')).toBe('true')
    await page.keyboard.press('Escape')

    // The two at the tip can be squashed.
    await row('a').click({ modifiers: [TOGGLE] })
    await row('b').click({ modifiers: [TOGGLE] })
    await row('c').click({ modifiers: [TOGGLE] })
    await row('b').click({ modifiers: ['Shift'] })
    await row('b').click({ button: 'right' })
    await squash(2).click()
    await waitFor(() => subjects(fixture).join(), (log) => log === 'Add b,Add a,Base', 'the two commits to become one')
    // The branch's content is what it was: only its history changed.
    expect(tree(fixture)).toBe(treeBefore)
    // Git's way of squashing keeps both messages, the older commit's first; the commit panel holds them, with amending on.
    const combined = 'Add b\n\nwith a body\n\nAdd c'
    expect(tipMessage(fixture)).toBe(combined)
    // The panel splits it into its summary and the description under it.
    const message = page.getByRole('textbox', { name: 'Commit summary' })
    await expect.poll(() => message.inputValue()).toBe('Add b')
    expect(await page.getByRole('textbox', { name: 'Commit description' }).inputValue()).toBe('with a body\n\nAdd c')
    expect(await page.getByTestId('commit-panel').getByRole('checkbox', { name: 'Amend previous commit' }).isChecked()).toBe(true)

    // Edited, and committed over the squashed commit.
    await message.fill('Add b and c')
    await page.getByRole('textbox', { name: 'Commit description' }).fill('')
    await page.getByTestId('commit-button').click()
    await waitFor(() => tipMessage(fixture), (text) => text === 'Add b and c', 'the message to be amended')
    expect(subjects(fixture)).toEqual(['Add b and c', 'Add a', 'Base'])
    await page.locator('[data-testid="graph-row"]', { hasText: 'Add b and c' }).waitFor()
    await expect.poll(() => message.inputValue()).toBe('')

    // Undone in turn: the amended message, then the squash itself.
    const undo = async () => {
      await page.getByRole('button', { name: 'Undo', exact: true }).first().click()
      await page.getByRole('dialog').getByRole('button', { name: 'Undo', exact: true }).click()
      // The confirmation goes before the next one can be asked.
      await page.getByRole('dialog').waitFor({ state: 'detached' })
    }
    await undo()
    await waitFor(() => tipMessage(fixture), (text) => text === combined, 'the amended message to be undone')
    await undo()
    await waitFor(() => fixture.git(['rev-parse', 'HEAD']).trim(), (sha) => sha === shas.c, 'the squash to be undone')
    await row('b').waitFor()
    expect(tree(fixture)).toBe(treeBefore)
  })
})
