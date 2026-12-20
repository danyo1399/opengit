import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

/** Identity matching `harness.ts` (`opengit test <opengit-test@example.com>`). */
const APP_AUTHOR = ['opengit test', 'opengit-test@example.com'] as const

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

async function editOnDisk(page: LaunchedApp['page'], fixture: Fixture, file: string, content: string): Promise<void> {
  await fixture.write(file, content)
  await openChanges(page)
  await page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`).waitFor()
}

async function preferences(page: LaunchedApp['page'], section: string): Promise<void> {
  const prefTab = page.getByRole('tab', { name: 'Preferences' })
  if (await prefTab.count()) await prefTab.click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: section, exact: true }).click()
}

describe('commit panel smart amend hint, message checks, and TODO scan', () => {
  test('smart amend hint pre-checks amend for own unpushed HEAD, supports one-click undo, and respects Preferences toggle', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z', APP_AUTHOR)
      await f.write('b.txt', 'two\n')
      f.commit('Add b\n\nInitial implementation', '2026-11-02T10:00:00Z', APP_AUTHOR)
    })

    const { page } = await open(fixture)
    // Open the commit panel via Cmd+K (working tree is clean, HEAD is eligible).
    await page.keyboard.press('ControlOrMeta+k')
    const panel = page.getByTestId('commit-panel')
    await panel.waitFor()

    const amendCheckbox = panel.getByRole('checkbox', { name: 'Amend previous commit' })
    const summaryInput = panel.getByTestId('commit-summary')
    const descInput = panel.getByTestId('commit-description')
    const hint = panel.getByTestId('smart-amend-hint')

    // Pre-checks Amend, prefills HEAD's message, and shows the visible "Amending HEAD" hint.
    await hint.waitFor()
    expect(await hint.innerText()).toContain('Amending HEAD')
    await expect.poll(() => amendCheckbox.isChecked()).toBe(true)
    await expect.poll(() => summaryInput.inputValue()).toBe('Add b')
    expect(await descInput.inputValue()).toBe('Initial implementation')

    // One-click Undo immediately disables amend and clears the prefill with no confirmation dialog.
    await panel.getByTestId('smart-amend-undo').click()
    await hint.waitFor({ state: 'detached' })
    expect(await page.getByRole('dialog').count()).toBe(0)
    expect(await amendCheckbox.isChecked()).toBe(false)
    expect(await summaryInput.inputValue()).toBe('')
    expect(await descInput.inputValue()).toBe('')

    // Disable Smart amend hint in Preferences > Git.
    await preferences(page, 'Git')
    const smartAmendToggle = page.getByRole('switch', { name: 'Smart amend hint' })
    await smartAmendToggle.waitFor()
    expect(await smartAmendToggle.getAttribute('aria-checked')).toBe('true')
    await smartAmendToggle.click()
    await expect.poll(() => smartAmendToggle.getAttribute('aria-checked')).toBe('false')

    // Return to repo tab and create a new eligible commit externally; smart amend stays off.
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    await fixture.write('c.txt', 'three\n')
    fixture.commit('Add c', '2026-11-03T10:00:00Z', APP_AUTHOR)
    await waitFor(() => page.getByTestId('graph-row').first().innerText(), (text) => text.includes('Add c'), 'new commit in graph')

    // Wait briefly to confirm smart amend does not activate when disabled.
    await page.waitForTimeout(250)
    expect(await amendCheckbox.isChecked()).toBe(false)
    expect(await hint.count()).toBe(0)
    expect(await summaryInput.inputValue()).toBe('')
  })

  test('smart amend hint does not activate when HEAD is already contained in a remote branch', async () => {
    const fixture = await createFixture(async (f) => {
      const bare = f.path('origin.git')
      await f.mkdir('../origin.git')
      f.gitIn(bare, ['init', '-q', '--bare'])
      f.git(['remote', 'add', 'origin', bare])

      await f.write('a.txt', 'one\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z', APP_AUTHOR)
      await f.write('b.txt', 'two\n')
      f.commit('Pushed commit', '2026-11-02T10:00:00Z', APP_AUTHOR)
      f.git(['push', '-q', '-u', 'origin', 'main'])
    })

    const { page } = await open(fixture)
    await page.keyboard.press('ControlOrMeta+k')
    const panel = page.getByTestId('commit-panel')
    await panel.waitFor()
    await page.waitForTimeout(250)

    expect(await panel.getByRole('checkbox', { name: 'Amend previous commit' }).isChecked()).toBe(false)
    expect(await panel.getByTestId('smart-amend-hint').count()).toBe(0)
  })

  test('shows non-blocking amber warning for >72-char subject and subtle hint for empty description', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })

    const { page } = await open(fixture)
    await editOnDisk(page, fixture, 'a.txt', 'two\n')
    const panel = page.getByTestId('commit-panel')
    await panel.getByTestId('stage-all').click()
    await page.locator('[data-testid="staged-files"] [data-file="a.txt"]').waitFor()

    const summary = panel.getByTestId('commit-summary')
    const description = panel.getByTestId('commit-description')
    const subjectWarning = panel.getByTestId('commit-warning-subject-length')
    const noDescHint = panel.getByTestId('commit-hint-no-description')
    const commitBtn = panel.getByTestId('commit-button')

    // Empty message shows neither warning.
    expect(await subjectWarning.count()).toBe(0)
    expect(await noDescHint.count()).toBe(0)

    // Summary <= 72 chars with empty description shows only the subtle "No description" hint.
    await summary.fill('Short summary')
    await noDescHint.waitFor()
    expect(await noDescHint.innerText()).toBe('No description')
    expect(await subjectWarning.count()).toBe(0)

    // Adding a description clears the "No description" hint.
    await description.fill('Explains why the change was made.')
    await noDescHint.waitFor({ state: 'detached' })

    // Clearing description and exceeding 72 chars shows BOTH warnings, yet commit stays enabled.
    const longSubject = 'x'.repeat(75)
    await description.fill('')
    await summary.fill(longSubject)
    await subjectWarning.waitFor()
    await noDescHint.waitFor()
    expect(await subjectWarning.innerText()).toContain('75/72')
    expect(await panel.getByTestId('commit-summary-counter').innerText()).toBe('-3')
    expect(await commitBtn.isDisabled()).toBe(false)

    // Committing succeeds despite both warnings.
    await commitBtn.click()
    await waitFor(() => fixture.git(['log', '-1', '--format=%s']).trim(), (s) => s === longSubject, 'long-subject commit to succeed')
  })

  test('detects TODOs on changed lines inline in commit panel and via standalone Scan changes for TODOs utility', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write(
        'existing.ts',
        ['// TODO: pre-existing untouched line', 'export const a = 1', 'export const b = 2', '// TODO: will be deleted'].join('\n') + '\n',
      )
      await f.write('staged.ts', 'export const s = 1\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')

      // Staged TODO (and a FIXME that must be ignored in v1).
      await f.write('staged.ts', 'export const s = 1\n// TODO: staged follow-up\n// FIXME: not tracked in v1\n')
      f.git(['add', 'staged.ts'])

      // Unstaged modification introducing one TODO, keeping line 1 untouched, deleting line 4's TODO.
      await f.write('existing.ts', ['// TODO: pre-existing untouched line', 'export const a = 1', 'export const b = 3 // TODO: unstaged check'].join('\n') + '\n')

      // Untracked file introducing one TODO.
      await f.write('draft.ts', 'export const d = 1\n// TODO: finish draft\n')
    })

    const { page } = await open(fixture)

    // 1. Inline in commit panel (non-blocking).
    await openChanges(page)
    const panel = page.getByTestId('commit-panel')
    const inlineTodos = panel.getByTestId('commit-todos')
    await inlineTodos.waitFor()
    await expect.poll(() => panel.getByTestId('commit-todos-toggle').innerText()).toContain('3 TODOs in changed lines')

    // Expand inline TODO list and verify only the 3 changed-line TODOs appear.
    await panel.getByTestId('commit-todos-toggle').click()
    const inlineItems = panel.getByTestId('commit-todo-item')
    await expect.poll(() => inlineItems.count()).toBe(3)
    const inlineText = await panel.getByTestId('commit-todos-list').innerText()
    expect(inlineText).toContain('staged follow-up')
    expect(inlineText).toContain('unstaged check')
    expect(inlineText).toContain('finish draft')
    expect(inlineText).not.toContain('pre-existing untouched')
    expect(inlineText).not.toContain('will be deleted')
    expect(inlineText).not.toContain('not tracked in v1')

    // Commit button remains enabled when summary is typed (non-blocking).
    await panel.getByTestId('commit-summary').fill('Check non-blocking TODOs')
    expect(await panel.getByTestId('commit-button').isDisabled()).toBe(false)

    // Clicking an inline TODO opens the file's diff view.
    await inlineItems.filter({ hasText: 'staged follow-up' }).click()
    await page.getByTestId('diff-view').waitFor()
    await expect.poll(() => page.getByTestId('diff-title-path').innerText()).toContain('staged.ts')
    await page.getByTestId('close-view').click()

    // 2. Standalone "Scan changes for TODOs" utility independent of the commit panel.
    await panel.getByTestId('close-changes').click()
    await panel.waitFor({ state: 'detached' })

    // Trigger via command palette (Mod+P).
    await page.keyboard.press('ControlOrMeta+p')
    const fuzzyInput = page.locator('.og-fuzzy__input')
    await fuzzyInput.waitFor()
    await fuzzyInput.fill('Scan changes for TODOs')
    await page.locator('.og-fuzzy__item', { hasText: 'Scan changes for TODOs' }).first().click()

    const scanView = page.getByTestId('todo-scan-view')
    await scanView.waitFor()
    await expect.poll(() => page.getByTestId('todo-scan-count').innerText()).toBe('3 TODOs in 3 files')
    const scanMatches = scanView.getByTestId('todo-scan-match')
    expect(await scanMatches.count()).toBe(3)

    // Scope filtering works: Staged shows only staged.ts; Unstaged shows existing.ts + draft.ts.
    await page.getByRole('radio', { name: 'Staged', exact: true }).click()
    await expect.poll(() => scanMatches.count()).toBe(1)
    expect(await scanMatches.first().getAttribute('data-file')).toBe('staged.ts')

    await page.getByRole('radio', { name: 'Unstaged', exact: true }).click()
    await expect.poll(() => scanMatches.count()).toBe(2)

    await page.getByRole('radio', { name: 'All', exact: true }).click()
    await expect.poll(() => scanMatches.count()).toBe(3)

    // Rescan reflects edits made on disk.
    await fixture.write('draft.ts', 'export const d = 1\n// Done!\n')
    await page.getByTestId('todo-scan-rescan').click()
    await expect.poll(() => page.getByTestId('todo-scan-count').innerText()).toBe('2 TODOs in 2 files')

    // Clicking a match jumps directly to the file's diff.
    await scanMatches.filter({ hasText: 'unstaged check' }).click()
    await page.getByTestId('diff-view').waitFor()
    await expect.poll(() => page.getByTestId('diff-title-path').innerText()).toContain('existing.ts')
    await expect.poll(() => page.getByTestId('diff-view').innerText()).toContain('unstaged check')
  })
})
