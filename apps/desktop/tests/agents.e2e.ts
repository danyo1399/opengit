import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { AI_KEY, configureAi, crashApp, ensureSectionOpen, launchApp, standInAi, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
})

afterAll(async () => {
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

/**
 * A stand-in for a coding agent, outside the repository. It records where it
 * ran, and leaves a file behind like an agent leaves changes.
 */
async function fakeAgent(fixture: Fixture): Promise<string> {
  const file = fixture.path('fake-agent')
  await fs.writeFile(file, ['#!/bin/sh', 'echo "ran in $PWD" > agent-ran.txt', 'echo done > agent-done.txt', ''].join('\n'))
  await fs.chmod(file, 0o755)
  return file
}

/** Switch the left panel to the Agents view. */
async function showAgents(page: Page): Promise<void> {
  await page.getByRole('radio', { name: 'Agents' }).click()
  await page.getByTestId('agents-view').waitFor()
}

/** Open "Start an Agent Session" from the Agents view, set to start `command`. */
async function askForAgent(page: Page, command: string) {
  await showAgents(page)
  await page.getByTestId('start-agent-session').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
  await dialog.getByLabel('Command', { exact: true }).fill(command)
  return dialog
}

/** Where a session's worktree goes: `<repo>.worktrees/<branch>`, beside the repository. */
const worktreeOf = async (fixture: Fixture, branch: string): Promise<string> => path.join(await fs.realpath(fixture.root), 'repo.worktrees', branch)
const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false)
const cardOf = (page: Page, worktree: string) => page.locator(`[data-testid="agent-card"][data-checkout="${worktree}"]`)
const worktreeCount = (fixture: Fixture): number => fixture.git(['worktree', 'list']).split('\n').filter(Boolean).length

async function previewedBranch(dialog: ReturnType<Page['getByRole']>): Promise<string> {
  const hint = await dialog.getByTestId('session-branch-hint').innerText()
  const match = /\(e\.g\. ([a-z]+-[a-z]+)\)/.exec(hint)
  expect(match, `expected Docker-style branch hint, got: ${hint}`).not.toBeNull()
  return match![1]
}

describe('agent sessions', () => {
  describe('worktree creation and card management', () => {
    let fixture!: Fixture
    let sharedApp: LaunchedApp | null = null
    let agent!: string

    beforeAll(async () => {
      fixture = await createFixture(async (f) => {
        await f.write('README.md', '# demo\n')
        f.commit('First', '2026-11-01T10:00:00Z')
      })
      agent = await fakeAgent(fixture)
      sharedApp = await launchApp({ openPath: fixture.dir })
      await sharedApp.page.getByTestId('repo-view').waitFor()
      await sharedApp.page.getByTestId('graph-row').first().waitFor()
    })

    afterAll(async () => {
      await sharedApp?.close()
      sharedApp = null
    })

    test('shows every worktree as a card, with its agent, and manages it from there', async () => {
      const { page, screenshot } = sharedApp!
      await showAgents(page)

      // Just this checkout so far.
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
      expect(await page.getByTestId('agent-card-count').innerText()).toBe('1')
      expect(await page.getByTestId('agent-card').first().getAttribute('aria-pressed')).toBe('true')

      const dialog = await askForAgent(page, agent)
      const branch = await previewedBranch(dialog)
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
      const worktree = await worktreeOf(fixture, branch)
      await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
      const card = cardOf(page, worktree)
      await card.waitFor()
      // The card shows the branch, the folder, the files its agent left, and the agent at work; it is the one on show.
      await expect.poll(() => card.innerText()).toContain(branch)
      await expect.poll(() => card.getByTestId('worktree-badge-untracked').innerText(), { timeout: 15_000 }).toBe('+2 untracked')
      expect(await card.getByTestId('worktree-badge-tracked').count()).toBe(0)
      expect(await card.getByTestId('worktree-badge-unpushed').count()).toBe(0)
      expect(await card.getByTestId('agent-session').innerText()).toContain('Running')
      expect(await card.getAttribute('aria-pressed')).toBe('true')
      expect(await page.getByTestId('agent-card-count').innerText()).toBe('2')
      await screenshot('agents-view')

      // A click on this checkout's card hides the agent's terminal; one on the worktree's opens that worktree and shows its terminal.
      await cardOf(page, await fs.realpath(fixture.dir)).click()
      await expect.poll(() => card.getAttribute('aria-pressed')).toBe('false')
      await card.click()
      await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe(`worktree: ${branch}`)
      await expect.poll(() => card.getAttribute('aria-pressed')).toBe('true')
      await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain(branch)
      expect(await page.getByTestId('terminal-tab').first().innerText()).not.toContain('fake-agent · ')
      const firstTabIcon = page.getByTestId('terminal-tab').first().getByTestId('agent-harness-icon')
      expect(await firstTabIcon.getAttribute('data-agent-id')).toBe('custom')
      expect(await firstTabIcon.getAttribute('aria-label')).toBe('fake-agent')
      expect(await firstTabIcon.getAttribute('data-tip')).toBe('fake-agent')

      // The filters narrow the cards to what is going on.
      const filterTo = async (name: string) => {
        await page.getByTestId('agents-filter').click()
        await page.getByRole('menuitem', { name }).click()
      }
      await filterTo('With an agent session')
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
      await filterTo('This checkout')
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
      expect(await page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(worktree)
      await filterTo('All worktrees')
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
      // And the search, by branch, folder, or harness name.
      await page.getByTestId('agents-search').click()
      await page.getByLabel('Worktree name').fill(branch)
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
      await page.getByLabel('Worktree name').fill('fake-agent')
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
      await page.getByTestId('agents-search').click()
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)

      // Locked and unlocked from its menu.
      await card.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Lock this worktree' }).click()
      await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => /\nlocked/.test(list), 'the worktree to be locked')
      await card.getByLabel('Locked').waitFor()
      await card.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Unlock this worktree' }).click()
      await waitFor(() => fixture.git(['worktree', 'list', '--porcelain']), (list) => !/\nlocked/.test(list), 'the worktree to be unlocked')

      // Removed with its branch: the agent's shell there ends with it.
      await card.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Remove worktree and delete branch' }).click()
      const remove = page.getByRole('dialog')
      await remove.getByLabel('Remove it even if it has uncommitted or unpushed changes').check()
      await remove.getByRole('button', { name: 'Remove and delete branch' }).click()
      await waitFor(() => worktreeCount(fixture), (count) => count === 1, 'the worktree to be removed')
      await waitFor(() => fixture.git(['branch', '--list', branch]).trim(), (list) => list === '', 'the branch to be deleted')
      await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
      await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(0)
    })

    test('starts a session with a prompt and attached file in a new worktree and shows the session name', async () => {
      const { page } = sharedApp!
      const note = fixture.path('bug-notes.txt')
      await fs.writeFile(note, 'Login redirect fails\n', 'utf8')
      const promptAgent = fixture.path('prompt-agent')
      await fs.writeFile(
        promptAgent,
        ['#!/bin/sh', 'printf "%s" "$1" > received-prompt.txt', 'echo done > agent-done.txt', ''].join('\n'),
      )
      await fs.chmod(promptAgent, 0o755)

      const dialog = await askForAgent(page, promptAgent)
      await dialog.getByTestId('session-prompt').fill('Fix login redirect bug')
      await dialog.getByTestId('session-file-input').setInputFiles([note])
      await dialog.getByTestId('session-attachment-chip').waitFor()
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      const worktree = await worktreeOf(fixture, 'fix-login-redirect-bug')
      await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
      expect(fixture.git(['rev-parse', '--abbrev-ref', 'fix-login-redirect-bug']).trim()).toBe('fix-login-redirect-bug')

      const received = await fs.readFile(path.join(worktree, 'received-prompt.txt'), 'utf8')
      expect(received).toContain('Fix login redirect bug')
      expect(received).toContain(note)

      const card = cardOf(page, worktree)
      await card.waitFor()
      await expect.poll(() => card.getByTestId('agent-session-name').innerText()).toBe('Fix login redirect bug')
      const namedRow = card.getByTestId('agent-session')
      expect(await namedRow.getAttribute('data-agent-id')).toBe('custom')
      expect(await namedRow.locator('.og-wtcard__agent').count()).toBe(0)
      const namedIcon = namedRow.getByTestId('agent-harness-icon')
      expect(await namedIcon.getAttribute('data-agent-id')).toBe('custom')
      expect(await namedIcon.getAttribute('aria-label')).toBe('prompt-agent')
      expect(await namedIcon.getAttribute('data-tip')).toBe('prompt-agent')
      const namedIconBox = await namedIcon.boundingBox()
      const namedTitleBox = await namedRow.getByTestId('agent-session-name').boundingBox()
      const namedStateBox = await namedRow.getByTestId('agent-session-state').boundingBox()
      expect(namedIconBox).not.toBeNull()
      expect(namedTitleBox).not.toBeNull()
      expect(namedStateBox).not.toBeNull()
      expect(Math.abs(namedIconBox!.y - namedTitleBox!.y)).toBeLessThanOrEqual(4)
      expect(namedTitleBox!.x).toBeGreaterThan(namedIconBox!.x)
      expect(namedStateBox!.y).toBeGreaterThanOrEqual(namedTitleBox!.y + namedTitleBox!.height - 1)

      const firstTab = page.getByTestId('terminal-tab').first()
      await expect.poll(() => firstTab.innerText()).toContain('Fix login redirect bug')
      expect(await firstTab.innerText()).not.toContain('prompt-agent · ')
      const activeTabIcon = firstTab.getByTestId('agent-harness-icon')
      expect(await activeTabIcon.getAttribute('data-agent-id')).toBe('custom')
      expect(await activeTabIcon.getAttribute('data-tip')).toBe('prompt-agent')
      await activeTabIcon.hover()
      await expect.poll(() => page.locator('.og-tooltip').innerText().catch(() => '')).toContain('prompt-agent')
      await page.mouse.move(0, 0)

      // Close this terminal tab and return to main so the next test starts from main.
      await page.getByTestId('terminal-tab-close').first().click()
      await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(0)
      await page.getByTestId('toolbar-worktree-close').click()
      await page.getByTestId('toolbar-worktree-close').waitFor({ state: 'detached' })
    })

    test('starts an agent in a worktree of its own, in this tab’s terminal, after the setup commands', async () => {
      const { page, screenshot } = sharedApp!
      // Work in progress that the agent must not touch.
      await fixture.write('work.txt', 'half done\n')

      // The setup commands are the repository's, set in Preferences, where the dialog's link goes.
      let dialog = await askForAgent(page, agent)
      await dialog.getByTestId('configure-setup-commands').click()
      const setup = page.getByTestId('agent-setup-commands')
      await setup.fill('echo "set up in $PWD" > setup.txt\necho second >> setup.txt')
      await page.getByRole('heading', { name: 'Agents' }).click()
      // Saved once the field is left.
      const saved = () =>
        page.evaluate(async () => {
          const result = await window.opengit.invoke<{ agents: { setupCommands: Record<string, string> } }>('app.getSettings', [])
          return result.ok ? Object.values(result.value.agents.setupCommands).join() : ''
        })
      await expect.poll(saved).toContain('set up in')
      await page.locator('[data-tab-id^="repo:"]').first().click()

      // The dialog offers main as the branch, checked to create a new worktree, and the agent chosen.
      dialog = await askForAgent(page, agent)
      expect(await dialog.getByLabel('Branch', { exact: true }).innerText()).toBe('main')
      expect(await dialog.getByTestId('session-new-worktree').isChecked()).toBe(true)
      const branch = await previewedBranch(dialog)
      await screenshot('agent-session')
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      // The worktree goes beside the repository, on its branch; no tab opens for it.
      const worktree = await worktreeOf(fixture, branch)
      await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
      expect(fixture.git(['rev-parse', '--abbrev-ref', branch]).trim()).toBe(branch)
      expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
      // The agent ran there, after the setup commands, in turn.
      expect(await fs.readFile(path.join(worktree, 'agent-ran.txt'), 'utf8')).toBe(`ran in ${worktree}\n`)
      expect(await fs.readFile(path.join(worktree, 'setup.txt'), 'utf8')).toBe(`set up in ${worktree}\nsecond\n`)
      // In this tab's terminal panel, showing the harness icon beside the worktree label.
      const tab = page.getByTestId('terminal-tab').first()
      await expect.poll(() => tab.innerText()).toContain(branch)
      expect(await tab.innerText()).not.toContain('fake-agent · ')
      expect(await tab.getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('custom')
      expect(await tab.getByTestId('agent-harness-icon').getAttribute('data-tip')).toBe('fake-agent')

      // The work at hand is as it was.
      expect(await fixture.read('work.txt')).toBe('half done\n')
      expect(await fixture.exists('agent-ran.txt')).toBe(false)
      expect(await fixture.exists('setup.txt')).toBe(false)

      // The next blank session gets a fresh Docker-style branch.
      dialog = await askForAgent(page, agent)
      const nextBranch = await previewedBranch(dialog)
      expect(nextBranch).not.toBe(branch)
      await dialog.getByRole('button', { name: 'Cancel' }).click()
    })
  })

  describe('branching off main and existing branch checkout', () => {
    let fixture!: Fixture
    let sharedApp: LaunchedApp | null = null
    let agent!: string

    beforeAll(async () => {
      fixture = await createFixture(async (f) => {
        await f.write('README.md', '# demo\n')
        f.commit('First', '2026-11-01T10:00:00Z')
        f.git(['branch', 'audit-target'])
        f.git(['checkout', '-b', 'feature'])
        await f.write('feature.txt', 'feature\n')
        f.commit('Feature', '2026-11-02T10:00:00Z')
      })
      agent = await fakeAgent(fixture)
      sharedApp = await launchApp({ openPath: fixture.dir })
      await sharedApp.page.getByTestId('repo-view').waitFor()
      await sharedApp.page.getByTestId('graph-row').first().waitFor()
    })

    afterAll(async () => {
      await sharedApp?.close()
      sharedApp = null
    })

    test('branches off main by default, whichever branch is checked out', async () => {
      const { page } = sharedApp!
      const dialog = await askForAgent(page, agent)
      expect(await dialog.getByLabel('Branch', { exact: true }).innerText()).toBe('main')
      expect(await dialog.getByTestId('session-new-worktree').isChecked()).toBe(true)
      const branch = await previewedBranch(dialog)
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      const worktree = await worktreeOf(fixture, branch)
      await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
      expect(fixture.git(['rev-parse', branch]).trim()).toBe(fixture.git(['rev-parse', 'main']).trim())
      expect(await exists(path.join(worktree, 'feature.txt'))).toBe(false)

      await page.getByTestId('toolbar-worktree-close').click()
      await page.getByTestId('toolbar-worktree-close').waitFor({ state: 'detached' })
    })

    test('runs on a chosen existing branch without creating a worktree', async () => {
      const { page } = sharedApp!
      const branchAgent = fixture.path('branch-agent')
      await fs.writeFile(
        branchAgent,
        ['#!/bin/sh', 'printf "%s" "$1" > received-prompt.txt', 'echo done > agent-done.txt', ''].join('\n'),
      )
      await fs.chmod(branchAgent, 0o755)
      const beforeWorktrees = worktreeCount(fixture)

      const dialog = await askForAgent(page, branchAgent)
      await dialog.getByTestId('session-prompt').fill('Audit feature branch')
      await dialog.getByLabel('Branch', { exact: true }).click()
      await page.locator('.og-menu').getByRole('menuitem', { name: 'audit-target', exact: true }).click()
      await dialog.getByTestId('session-new-worktree').uncheck()
      await expect.poll(() => dialog.getByTestId('session-branch-hint').innerText()).toContain('Switches this checkout to audit-target')
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      await waitFor(() => fixture.exists('agent-done.txt'), (done) => done, 'the agent to finish in checkout')
      expect(worktreeCount(fixture)).toBe(beforeWorktrees)
      expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('audit-target')
      expect(await fixture.read('received-prompt.txt')).toBe('Audit feature branch')

      const mainCard = cardOf(page, await fs.realpath(fixture.dir))
      await expect.poll(() => mainCard.getByTestId('agent-session-name').innerText()).toBe('Audit feature branch')
    })
  })

  describe('start agent session dialog UI', () => {
    let fixture!: Fixture
    let sharedApp: LaunchedApp | null = null

    beforeAll(async () => {
      fixture = await createFixture(async (f) => {
        await f.write('README.md', '# demo\n')
        f.commit('First')
      })
      sharedApp = await launchApp({ openPath: fixture.dir })
      await sharedApp.page.getByTestId('repo-view').waitFor()
      await sharedApp.page.getByTestId('graph-row').first().waitFor()
    })

    afterEach(async () => {
      const page = sharedApp?.page
      if (!page) return
      const preview = page.getByTestId('image-preview-modal')
      if (await preview.count()) await page.keyboard.press('Escape').catch(() => undefined)
      const dialog = page.getByRole('dialog')
      if (await dialog.count()) {
        const cancel = dialog.getByRole('button', { name: 'Cancel' })
        if (await cancel.count()) await cancel.click().catch(() => undefined)
        else await page.keyboard.press('Escape').catch(() => undefined)
      }
    })

    afterAll(async () => {
      await sharedApp?.close()
      sharedApp = null
    })

    test('needs a command for an agent of the user’s own', async () => {
      const { page } = sharedApp!
      const dialog = await askForAgent(page, '')
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
      await expect.poll(() => dialog.getByText('Enter the command that starts the agent.').first().isVisible()).toBe(true)
      // Nothing has started.
      expect(worktreeCount(fixture)).toBe(1)
      await dialog.getByRole('button', { name: 'Cancel' }).click()
    })

    test('previews attached screenshots in the start agent session dialog', async () => {
      // 2x2 valid PNG bytes.
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==',
        'base64',
      )
      const firstShot = fixture.path('OpenSnap Screenshot first.png')
      const secondShot = fixture.path('OpenSnap Screenshot second.png')
      const notesFile = fixture.path('notes.txt')
      await fs.writeFile(firstShot, png)
      await fs.writeFile(secondShot, png)
      await fs.writeFile(notesFile, 'some notes\n', 'utf8')

      const { page } = sharedApp!
      await showAgents(page)
      await page.getByTestId('start-agent-session').click()
      const sessionDialog = page.getByRole('dialog', { name: 'Start an Agent Session' })
      await sessionDialog.waitFor()
      await sessionDialog.getByTestId('session-prompt').fill('Inspect these screenshots')
      await sessionDialog.getByTestId('session-file-input').setInputFiles([firstShot, secondShot, notesFile])

      await expect.poll(() => sessionDialog.getByTestId('session-attachment-chip').count()).toBe(3)
      expect(await sessionDialog.getByTestId('session-attachment-preview').count()).toBe(2)

      // Clicking the first screenshot chip opens the preview lightbox.
      await sessionDialog.getByTestId('session-attachment-preview').first().click()
      const preview = page.getByTestId('image-preview-modal')
      await preview.waitFor()
      expect(await preview.getByTestId('image-preview-name').innerText()).toBe('OpenSnap Screenshot first.png')
      expect(await preview.getByTestId('image-preview-detail').innerText()).toBe(firstShot)
      expect(await preview.getByTestId('image-preview-counter').innerText()).toBe('1 / 2')
      const img = preview.getByTestId('image-preview-img')
      await expect.poll(() => img.getAttribute('src')).toMatch(/^blob:/)
      await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)

      // Keyboard and button navigation move between attached screenshots.
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => preview.getByTestId('image-preview-counter').innerText()).toBe('2 / 2')
      expect(await preview.getByTestId('image-preview-name').innerText()).toBe('OpenSnap Screenshot second.png')
      await preview.getByTestId('image-preview-prev').click()
      await expect.poll(() => preview.getByTestId('image-preview-counter').innerText()).toBe('1 / 2')
      expect(await preview.getByTestId('image-preview-name').innerText()).toBe('OpenSnap Screenshot first.png')

      // Escape closes only the preview modal, leaving the session dialog and its prompt/attachments intact.
      await page.keyboard.press('Escape')
      await preview.waitFor({ state: 'detached' })
      expect(await sessionDialog.isVisible()).toBe(true)
      expect(await sessionDialog.getByTestId('session-prompt').inputValue()).toBe('Inspect these screenshots')
      expect(await sessionDialog.getByTestId('session-attachment-chip').count()).toBe(3)

      // Clicking the backdrop outside the frame closes the preview without closing the session dialog.
      await sessionDialog.getByTestId('session-attachment-preview').first().click()
      await preview.waitFor()
      await preview.click({ position: { x: 8, y: 8 } })
      await preview.waitFor({ state: 'detached' })
      expect(await sessionDialog.isVisible()).toBe(true)

      // Removing attachments from inside the preview advances to the remaining screenshot and closes when none remain.
      await sessionDialog.getByTestId('session-attachment-preview').first().click()
      await preview.waitFor()
      await preview.getByTestId('image-preview-remove').click()
      await expect.poll(() => preview.getByTestId('image-preview-name').innerText()).toBe('OpenSnap Screenshot second.png')
      expect(await preview.getByTestId('image-preview-counter').count()).toBe(0)
      expect(await sessionDialog.getByTestId('session-attachment-chip').count()).toBe(2)

      await preview.getByTestId('image-preview-remove').click()
      await preview.waitFor({ state: 'detached' })
      expect(await sessionDialog.isVisible()).toBe(true)
      expect(await sessionDialog.getByTestId('session-attachment-chip').count()).toBe(1)
      expect(await sessionDialog.getByTestId('session-attachment-preview').count()).toBe(0)

      await sessionDialog.getByRole('button', { name: 'Cancel' }).click()
    })

    test('auto-grows the session prompt on typing and pasting up to available dialog space before scrolling', async () => {
      const { page } = sharedApp!
      await showAgents(page)
      await page.getByTestId('start-agent-session').click()
      const sessionDialog = page.getByRole('dialog', { name: 'Start an Agent Session' })
      await sessionDialog.waitFor()

      const prompt = sessionDialog.getByTestId('session-prompt')
      const metrics = () =>
        sessionDialog.evaluate((dialog) => {
          const dialogBody = dialog.querySelector('.og-dialog__body') as HTMLElement
          const textarea = dialog.querySelector('[data-testid="session-prompt"]') as HTMLTextAreaElement
          const configure = dialog.querySelector('[data-testid="configure-setup-commands"]') as HTMLElement
          return {
            clientHeight: textarea.clientHeight,
            scrollHeight: textarea.scrollHeight,
            overflowY: getComputedStyle(textarea).overflowY,
            bodyClientHeight: dialogBody.clientHeight,
            bodyScrollHeight: dialogBody.scrollHeight,
            bodyBottom: dialogBody.getBoundingClientRect().bottom,
            configureBottom: configure.getBoundingClientRect().bottom,
          }
        })

      // Exercise the textarea's onPaste handler with plain text without touching the OS clipboard, then insert the pasted text.
      const pasteText = async (text: string) => {
        const prevented = await prompt.evaluate((el, value) => {
          const dt = new DataTransfer()
          dt.setData('text/plain', value)
          const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
          return !el.dispatchEvent(event)
        }, text)
        expect(prevented).toBe(false)
        await page.keyboard.insertText(text)
      }

      // 1. Initial empty state: >= 80px, no internal scrollbar, no outer dialog scrollbar.
      const initial = await metrics()
      expect(initial.clientHeight).toBeGreaterThanOrEqual(80)
      expect(initial.overflowY).toBe('hidden')
      expect(initial.scrollHeight).toBeLessThanOrEqual(initial.clientHeight)
      expect(initial.bodyScrollHeight).toBeLessThanOrEqual(initial.bodyClientHeight)

      // 2. Typing multi-line content grows the textarea without scrolling.
      await prompt.click()
      for (let i = 1; i <= 5; i++) {
        await page.keyboard.type(`Typed line ${i}`)
        if (i < 5) await page.keyboard.press('Enter')
      }
      const afterType = await metrics()
      expect(afterType.clientHeight).toBeGreaterThan(initial.clientHeight)
      expect(afterType.overflowY).toBe('hidden')
      expect(afterType.scrollHeight).toBeLessThanOrEqual(afterType.clientHeight)
      expect(afterType.bodyScrollHeight).toBeLessThanOrEqual(afterType.bodyClientHeight)

      // 3. Pasting medium content grows the textarea further without scrolling.
      const mediumPaste = Array.from({ length: 5 }, (_, idx) => `Pasted line ${idx + 1}`).join('\n')
      await pasteText(`\n${mediumPaste}`)
      await expect.poll(() => prompt.inputValue()).toContain('Pasted line 5')

      const afterMediumPaste = await metrics()
      expect(afterMediumPaste.clientHeight).toBeGreaterThan(afterType.clientHeight)
      expect(afterMediumPaste.overflowY).toBe('hidden')
      expect(afterMediumPaste.scrollHeight).toBeLessThanOrEqual(afterMediumPaste.clientHeight)
      expect(afterMediumPaste.bodyScrollHeight).toBeLessThanOrEqual(afterMediumPaste.bodyClientHeight)

      // 4. Pasting very long content grows past the old 180px cap up to available dialog space, then scrolls internally.
      const longPaste = Array.from({ length: 45 }, (_, idx) => `Long pasted paragraph line ${idx + 1} with extra detail`).join('\n')
      await pasteText(`\n${longPaste}`)
      await expect.poll(() => prompt.inputValue()).toContain('Long pasted paragraph line 45')

      const afterLongPaste = await metrics()
      expect(afterLongPaste.clientHeight).toBeGreaterThan(200)
      expect(afterLongPaste.overflowY).toBe('auto')
      expect(afterLongPaste.scrollHeight).toBeGreaterThan(afterLongPaste.clientHeight)
      expect(afterLongPaste.bodyScrollHeight).toBeLessThanOrEqual(afterLongPaste.bodyClientHeight)
      expect(afterLongPaste.configureBottom).toBeLessThanOrEqual(afterLongPaste.bodyBottom + 1)
      expect(await sessionDialog.getByTestId('configure-setup-commands').isVisible()).toBe(true)

      // 5. Freeing vertical space by unchecking "Work in a New Worktree" lets the textarea grow taller, and re-checking shrinks it back.
      const worktreeToggle = sessionDialog.getByTestId('session-new-worktree')
      await worktreeToggle.uncheck()
      await expect.poll(async () => (await metrics()).clientHeight).toBeGreaterThan(afterLongPaste.clientHeight)
      const afterUncheck = await metrics()
      expect(afterUncheck.bodyScrollHeight).toBeLessThanOrEqual(afterUncheck.bodyClientHeight)

      await worktreeToggle.check()
      await expect.poll(async () => (await metrics()).clientHeight).toBeLessThan(afterUncheck.clientHeight)
      const afterRecheck = await metrics()
      expect(afterRecheck.bodyScrollHeight).toBeLessThanOrEqual(afterRecheck.bodyClientHeight)

      // 6. Replacing with short text shrinks the textarea back to its initial height.
      await prompt.fill('Short prompt')
      await expect.poll(async () => (await metrics()).clientHeight).toBe(initial.clientHeight)
      const afterShrink = await metrics()
      expect(afterShrink.overflowY).toBe('hidden')
      expect(afterShrink.scrollHeight).toBeLessThanOrEqual(afterShrink.clientHeight)
      expect(afterShrink.bodyScrollHeight).toBeLessThanOrEqual(afterShrink.bodyClientHeight)

      await sessionDialog.getByRole('button', { name: 'Cancel' }).click()
    })
  })

  test('appends new agent session worktrees to the end of the worktree list in creation order', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const agent = await fakeAgent(fixture)
    const realMain = await fs.realpath(fixture.dir)
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Start zeta-session first, then alpha-session: alphabetically alpha < zeta, so creation order puts alpha last.
    const firstDialog = await askForAgent(page, agent)
    await firstDialog.getByTestId('session-new-branch').fill('zeta-session')
    await firstDialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const zetaWorktree = await worktreeOf(fixture, 'zeta-session')
    await waitFor(() => exists(path.join(zetaWorktree, 'agent-done.txt')), (done) => done, 'the zeta agent to finish')
    await cardOf(page, zetaWorktree).waitFor()

    const secondDialog = await askForAgent(page, agent)
    await secondDialog.getByTestId('session-new-branch').fill('alpha-session')
    await secondDialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const alphaWorktree = await worktreeOf(fixture, 'alpha-session')
    await waitFor(() => exists(path.join(alphaWorktree, 'agent-done.txt')), (done) => done, 'the alpha agent to finish')
    await cardOf(page, alphaWorktree).waitFor()

    // Main is always pinned at the top of Agents view, followed by worktrees needing attention; List view preserves git creation order.
    const expectedAgentsOrder = [realMain, zetaWorktree, alphaWorktree]
    const expectedListOrder = [realMain, zetaWorktree, alphaWorktree]
    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))), {
        timeout: 15_000,
      })
      .toEqual(expectedAgentsOrder)

    await page.getByRole('radio', { name: 'List' }).click()
    await ensureSectionOpen(page, 'worktrees')
    const sidebarWorktrees = page.locator('[data-section="worktrees"] [data-worktree]')
    await expect.poll(() => sidebarWorktrees.count()).toBe(3)
    expect(await sidebarWorktrees.evaluateAll((els) => els.map((el) => el.getAttribute('data-worktree')))).toEqual(expectedListOrder)
  })
})

/** An agent that changes a file of the project and adds one; with `commit`, it commits them in two commits. */
async function writingAgent(fixture: Fixture, options: { commit?: boolean } = {}): Promise<string> {
  const file = fixture.path(options.commit ? 'committing-agent' : 'writing-agent')
  await fs.writeFile(
    file,
    [
      '#!/bin/sh',
      "printf '\nhello from the agent\n' >> README.md",
      "printf 'a new file from the agent\n' > greeting.txt",
      ...(options.commit ? ['git add -A; git commit -q -m "Add a greeting"; printf "and a second file\\n" > second.txt; git add second.txt; git commit -q -m "Add a second file"'] : []),
      'echo done > agent-done.txt',
      '',
    ].join('\n'),
  )
  await fs.chmod(file, 0o755)
  return file
}

/** Wait until the agent says it is done in `worktree`. */
async function finishedWorktree(worktree: string): Promise<void> {
  await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
}

const tabOf = (page: Page, worktree: string) => page.locator(`[data-tab-id="repo:${worktree}"]`)
/** The subjects of `ref`'s commits, newest first, joined; empty while `dir` is not a repository yet. */
const subjects = (fixture: Fixture, dir: string, ref: string): string => {
  try {
    return fixture.gitIn(dir, ['log', '--format=%s', ref]).split('\n').filter(Boolean).join()
  } catch {
    return ''
  }
}

/** Switch the repository tab to a worktree's checkout from its card's menu. */
async function openFromCard(page: Page, worktree: string): Promise<void> {
  await cardOf(page, worktree).getByRole('button', { name: 'Worktree actions' }).click()
  await page.getByRole('menuitem', { name: 'Open worktree' }).click()
  await expect.poll(() => tabOf(page, worktree).getAttribute('aria-selected')).toBe('true')
  expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
}

/**
 * A stand-in for Claude Code, as its hooks reference says it behaves towards settings given with `--settings`:
 * at each moment of a session it runs the hook set for that moment, told on its input what the moment was, and
 * nothing where none is set. It insists that such a hook neither fails nor answers, as one that only takes notes
 * must not, and records how it was started. It takes its time between moments, as a session does, so that each
 * can be seen.
 */
const STAND_IN_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
fs.appendFileSync(path.join(__dirname, '..', 'claude.log'), args.join(' ') + '\\n')
const at = args.indexOf('--settings')
if (at < 0) { console.error('started without settings'); process.exit(2) }
const settings = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))
const base = { session_id: 'session-1', cwd: process.cwd(), transcript_path: '/nowhere.jsonl', permission_mode: 'default' }
const moments = [
  ['SessionStart', { source: 'startup' }],
  // The prompt the user types in the terminal, as a session started without a task is given one.
  ['UserPromptSubmit', { prompt: args[at + 2] ?? 'Add a greeting' }],
  ['PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(process.cwd(), 'src', 'greeting.ts') } }],
  ['PreToolUse', { tool_name: 'Bash', tool_input: { command: 'pnpm test 2>&1', description: 'Run the tests' } }],
  ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pnpm test', description: 'Run the tests' } }],
  ['PostToolUse', { tool_name: 'Bash', tool_input: { command: 'pnpm test' } }],
  ['Stop', { last_assistant_message: 'The greeting is added.\\n\\nNothing else was touched.' }],
  ['SessionEnd', { reason: 'other' }],
]
for (const [event, fields] of moments) {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  // As Claude Code does where no hook is set for a moment: nothing runs, and the session goes on.
  if (!hook) { console.log(event + ' without a hook'); spawnSync('sleep', ['0.6']); continue }
  const told = spawnSync(hook.command, hook.args ?? [], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
  if (told.status !== 0 || told.stdout !== '' || told.stderr !== '') { console.error('the hook for ' + event + ' failed or answered: ' + told.status + ' ' + told.stdout + told.stderr); process.exit(4) }
  console.log(event + ' told')
  spawnSync('sleep', ['0.6'])
}
`

describe('what the Agents view says of a session', () => {
  /** Start a session of Claude Code's stand-in in the checkout as it is, from its card's menu. */
  async function startClaude(page: Page): Promise<void> {
    await showAgents(page)
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()
  }

  test('a session that ends while its checkout is in the background is not left as running', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      // An agent that is done once told to: the test decides when, with the checkout elsewhere. It ends its shell
      // as it goes, as a session ends when the shell it ran in is closed.
      await fs.writeFile(f.path('agent'), ['#!/bin/sh', 'while [ ! -f go ]; do sleep 0.05; done', 'echo finished', ''].join('\n'))
      await fs.chmod(f.path('agent'), 0o755)
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // A session in a worktree of its own, with its terminal panel hidden while the work at hand goes on.
    const dialog = await askForAgent(page, `${fixture.path('agent')}; exit`)
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, branch)
    await waitFor(() => fs.readdir(worktree).catch(() => [] as string[]), (names) => names.includes('.git'), 'the checkout to be there')
    await page.getByTestId('agent-card').first().click()

    // The agent finishes, and its shell with it.
    await fs.writeFile(path.join(worktree, 'go'), '')
    const session = (): Promise<string> => cardOf(page, worktree).getByTestId('agent-session').innerText().catch(() => '')
    // Told at once that it has ended, and not left as running.
    await waitFor(session, (text) => /Ended/.test(text), 'the session to be shown as ended', 20_000)
    expect(await cardOf(page, worktree).getByTestId('agent-session').getAttribute('data-running')).toBe('false')
  })

  test('an agent that can tell what it is doing is given what makes it, and what it tells is shown as it works', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), STAND_IN_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      // An empty home for the app: its shells read no profile, so `claude` is the stand-in and never the real one,
      // whichever is installed on the machine the test runs on.
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page, userDataDir } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await startClaude(page)
    const card = page.getByTestId('agent-card').first()
    const row = card.getByTestId('agent-session')
    const activity = (): Promise<string | null> => row.getAttribute('data-activity')
    const says = (): Promise<string> => row.getByTestId('agent-session-state').innerText()

    // Each moment as it comes: ready for a task, on the task, at work with a tool, waiting for the user, then done with its turn.
    await expect.poll(activity, { timeout: 20_000 }).toBe('ready')
    // The row identifies the harness via its icon (with full name in tooltip) and renders state on a single line.
    expect(await row.getAttribute('data-agent-id')).toBe('claude')
    expect(await row.innerText()).not.toContain('Claude Code')
    expect(await says()).toBe('Ready')
    expect(await row.getAttribute('data-tip')).toBe('Claude Code: Waiting for a task')
    const icon = row.getByTestId('agent-harness-icon')
    expect(await icon.getAttribute('data-agent-id')).toBe('claude')
    expect(await icon.getAttribute('aria-label')).toBe('Claude Code')
    expect(await icon.getAttribute('data-tip')).toBe('Claude Code')
    const iconBox = await icon.boundingBox()
    const stateBox = await row.getByTestId('agent-session-state').boundingBox()
    expect(iconBox).not.toBeNull()
    expect(stateBox).not.toBeNull()
    expect(Math.abs(iconBox!.y - stateBox!.y)).toBeLessThanOrEqual(4)
    expect(stateBox!.x).toBeGreaterThan(iconBox!.x)
    await icon.hover()
    await expect.poll(() => page.locator('.og-tooltip').innerText().catch(() => '')).toContain('Claude Code')
    await page.mouse.move(0, 0)
    await expect.poll(says).toBe('On: Add a greeting')
    expect(await activity()).toBe('working')
    await expect.poll(() => row.getByTestId('agent-session-name').innerText()).toBe('Add a greeting')
    await expect.poll(says).toBe('Edit greeting.ts')
    await expect.poll(says).toBe('Bash: Run the tests')
    await expect.poll(says).toBe('Needs your permission: Bash: Run the tests')
    expect(await activity()).toBe('waiting')
    // Waiting for the user, the card shows a bell and the Agents tab a dot.
    expect(await card.getByLabel('Waiting for you').count()).toBe(1)
    expect(await page.getByRole('radio', { name: 'Agents' }).getByTestId('segment-dot').count()).toBe(1)
    // The whole of what it is waiting for is in the tooltip.
    await expect.poll(() => row.getAttribute('data-tip')).toBe('Add a greeting (Claude Code): Needs your permission: Bash: Run the tests')
    // Two hops after it asked: a moment without a hook, then the end of its turn. The wait is given the time that takes.
    await expect.poll(says, { timeout: 5_000 }).toBe('Done')
    expect(await row.getAttribute('data-tip')).toBe('Add a greeting (Claude Code): The greeting is added.')
    expect(await page.getByTestId('segment-dot').count()).toBe(0)

    // The session over, it says so, though its shell is still there to be typed in.
    await expect.poll(says, { timeout: 5_000 }).toBe('Ended')
    expect(await activity()).toBe('ended')
    expect(await row.getAttribute('data-running')).toBe('true')

    // The stand-in, and nothing else: it was started, as Claude Code takes settings beside the task, with a file of the app's.
    const started = (await fs.readFile(fixture.path('claude.log'), 'utf8')).trim()
    expect(started).toMatch(/^--settings \S+$/)
    const settings = JSON.parse(await fs.readFile(started.split(' ')[1], 'utf8')) as { hooks: Record<string, { hooks: { type: string; command: string; args: string[] }[] }[]> }
    expect(Object.keys(settings.hooks)).toEqual(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'])
    expect(settings.hooks.Stop[0].hooks[0]).toMatchObject({ type: 'command', command: '/bin/sh' })
    // The last note is where the app reads it, saying what the last moment was.
    const notes = path.join(userDataDir, 'agent-status')
    const [note] = (await fs.readdir(notes)).filter((name) => name.endsWith('.json') && !name.endsWith('.settings.json'))
    expect(JSON.parse(await fs.readFile(path.join(notes, note), 'utf8'))).toMatchObject({ hook_event_name: 'SessionEnd', reason: 'other' })

    // And once the shell is gone, the notes of the session are gone too.
    await page.evaluate((id: string) => window.opengit.invoke('terminal.close', [id]), note.slice(0, -'.json'.length))
    await waitFor(() => fs.readdir(notes), (left) => !left.some((name) => name.startsWith(note.slice(0, -'.json'.length))), 'the notes of the session to go')
  })
})

describe('the work an agent leaves behind', () => {
  let fixture!: Fixture
  let sharedApp: LaunchedApp | null = null

  beforeAll(async () => {
    fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    sharedApp = await launchApp({ openPath: fixture.dir })
    await sharedApp.page.getByTestId('repo-view').waitFor()
    await sharedApp.page.getByTestId('graph-row').first().waitFor()
  })

  afterAll(async () => {
    await sharedApp?.close()
    sharedApp = null
  })

  test('its changes are looked over where it made them, thrown away and brought back, and kept with a commit', async () => {
    const agent = await writingAgent(fixture)
    const { page } = sharedApp!

    // The agent runs in a worktree of its own and leaves changes behind, uncommitted.
    const dialog = await askForAgent(page, agent)
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, branch)
    await finishedWorktree(worktree)
    const card = cardOf(page, worktree)
    await card.waitFor()
    // The file it changed (tracked) and the two untracked files it created.
    await expect.poll(() => card.getByTestId('worktree-badge-tracked').innerText(), { timeout: 15_000 }).toBe('1 changed')
    await expect.poll(() => card.getByTestId('worktree-badge-untracked').innerText(), { timeout: 15_000 }).toBe('+2 untracked')
    // The work at hand is as it was.
    expect(await fixture.read('README.md')).toBe('# demo\n')
    expect(await fs.readdir(fixture.dir)).not.toContain('greeting.txt')

    // Starting the session already switched to the new worktree; the graph's row for uncommitted changes lists what it did.
    await expect.poll(() => tabOf(page, worktree).getAttribute('aria-selected')).toBe('true')
    await page.getByTestId('graph-wip').click()
    await page.locator('[data-testid="unstaged-files"] [data-file="README.md"]').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await expect.poll(() => diff.innerText()).toContain('hello from the agent')

    // Thrown away from the commit panel, and brought back with undo.
    await page.getByTestId('close-view').click()
    await page.getByRole('button', { name: 'Discard all changes' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard all' }).click()
    await waitFor(() => fs.readFile(path.join(worktree, 'README.md'), 'utf8'), (text) => text === '# demo\n', 'the change to be thrown away')
    await page.getByRole('button', { name: 'Undo', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo', exact: true }).click()
    await waitFor(() => fs.readFile(path.join(worktree, 'README.md'), 'utf8'), (text) => text.includes('hello from the agent'), 'the change to come back')
    // Kept, with a commit made in the app.
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Keep the greeting')
    await page.getByTestId('commit-button').click()
    await waitFor(() => subjects(fixture, worktree, '-1'), (subject) => subject === 'Keep the greeting', 'the commit to be made')
    expect((await fs.readFile(path.join(worktree, 'README.md'), 'utf8')).includes('hello from the agent')).toBe(true)

    // Return to the main checkout so the next test starts from clean main.
    await page.getByTestId('toolbar-worktree-close').click()
    await page.getByTestId('toolbar-worktree-close').waitFor({ state: 'detached' })
  })

  test('the commits it made are squashed into one from its checkout, and the work is brought into the main branch', async () => {
    const agent = await writingAgent(fixture, { commit: true })
    const { page } = sharedApp!

    // This time the agent commits as it goes.
    const dialog = await askForAgent(page, agent)
    const worktreeBranch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    const worktree = await worktreeOf(fixture, worktreeBranch)
    await waitFor(() => subjects(fixture, worktree, '-3'), (log) => log === 'Add a second file,Add a greeting,First', 'the agent to commit')
    const card = cardOf(page, worktree)
    await card.waitFor()
    // Two unpushed commits ahead of main, plus its untracked marker file.
    await expect.poll(() => card.getByTestId('worktree-badge-unpushed').innerText(), { timeout: 15_000 }).toBe('↑2')
    await expect.poll(() => card.getByTestId('worktree-badge-untracked').innerText(), { timeout: 15_000 }).toBe('+1 untracked')
    expect(await card.getByTestId('worktree-badge-tracked').count()).toBe(0)
    await expect.poll(() => tabOf(page, worktree).getAttribute('aria-selected')).toBe('true')

    // Tidied into one commit before it goes anywhere: the two at the tip, squashed from their menu.
    const branch = fixture.gitIn(worktree, ['branch', '--show-current']).trim()
    const row = (subject: string) => page.locator('[data-testid="graph-row"]', { hasText: subject })
    await row('Add a second file').waitFor()
    await row('Add a second file').click({ modifiers: ['Meta'] })
    await row('Add a greeting').click({ modifiers: ['Shift'] })
    await row('Add a greeting').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Squash 2 commits' }).click()
    await waitFor(() => subjects(fixture, worktree, '-2'), (log) => log.startsWith('Add a greeting'), 'the commits to be squashed')
    expect(fixture.gitIn(worktree, ['rev-list', '--count', 'HEAD']).trim()).toBe('2')
    expect((await fs.readFile(path.join(worktree, 'second.txt'), 'utf8')).includes('and a second file')).toBe(true)
    // The checkout is back on its branch.
    await waitFor(() => fixture.gitIn(worktree, ['branch', '--show-current']).trim(), (current) => current === branch, 'the checkout to be back on its branch')

    // Return to the main checkout in the same tab and merge the branch from its list of branches.
    await page.getByTestId('toolbar-worktree-close').click()
    await page.getByTestId('toolbar-worktree-close').waitFor({ state: 'detached' })
    await page.getByRole('radio', { name: 'List' }).click()
    await page.locator(`[data-branch="${branch}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: new RegExp(`^Merge ${branch.replaceAll('.', '\\.')} into main`) }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Merge', exact: true }).click()
    // Main had not moved, so the work is brought in as it is: one commit on top of the first.
    await waitFor(() => subjects(fixture, fixture.dir, 'main'), (log) => log === 'Add a greeting,First', 'the work to be merged')
    expect((await fixture.read('README.md')).includes('hello from the agent')).toBe(true)
    expect(await fixture.read('greeting.txt')).toBe('a new file from the agent\n')
    expect(fixture.git(['rev-list', '--count', 'main']).trim()).toBe('2')
  })
})

/**
 * A stand-in for Claude Code started by hand, with only the hooks of its own settings file, as an agent plugin
 * leaves them: each moment runs each hook's command in a shell, told on its input what the moment was. It waits
 * for the user's permission until told to go on, so that the wait can be seen.
 */
const GLOBAL_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json')
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
const base = { session_id: 'session-2', cwd: process.cwd(), transcript_path: '/Users/someone/.claude/projects/repo/session-2.jsonl', permission_mode: 'default' }
const tell = (event, fields) => {
  for (const entry of settings.hooks?.[event] ?? []) for (const hook of entry.hooks ?? []) {
    const told = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
    if (told.status !== 0 || told.stdout !== '') { console.error('the hook for ' + event + ' failed or answered'); process.exit(4) }
  }
}
tell('SessionStart', { source: 'startup' })
tell('UserPromptSubmit', { prompt: 'Tidy the readme' })
tell('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm notes.txt', description: 'Remove the notes' } })
while (!fs.existsSync('go-claude')) spawnSync('sleep', ['0.1'])
tell('Stop', { last_assistant_message: 'Tidied.' })
`

/**
 * A stand-in for Cursor's command line, as its hooks reference says it treats a user's hooks file: at each moment it
 * runs each hook's command, told on its input what the moment was, with the fields every note of Cursor's has. It
 * insists that a hook neither fails nor answers, and is on its task until told to go on.
 */
const CURSOR_AGENT = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const file = path.join(process.env.HOME, '.cursor', 'hooks.json')
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { hooks: {} }
const base = { conversation_id: 'c-1', generation_id: 'g-1', model: 'auto', cursor_version: '2026.10.22', workspace_roots: [process.cwd()], transcript_path: path.join(process.env.HOME, '.cursor', 'chats', 'c-1.jsonl') }
const tell = (event, fields) => {
  for (const hook of config.hooks?.[event] ?? []) {
    const told = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
    if (told.status !== 0 || told.stdout !== '') { console.error('the hook for ' + event + ' failed or answered'); process.exit(4) }
  }
}
tell('sessionStart', { session_id: 's-1', is_background_agent: false, composer_mode: 'agent' })
tell('beforeSubmitPrompt', { prompt: 'Tidy the readme', attachments: [] })
tell('postToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(process.cwd(), 'README.md') }, tool_output: '{}', cwd: process.cwd() })
while (!fs.existsSync('go-cursor')) spawnSync('sleep', ['0.1'])
tell('stop', { status: 'completed', loop_count: 0 })
`

/**
 * A stand-in for Antigravity CLI (`agy`), following its hooks reference: reads named hook groups from
 * `~/.gemini/config/hooks.json`, sends camelCase JSON on stdin, and requires every hook to exit 0 with valid JSON
 * on stdout (with `decision: "allow"` for `PreToolUse`).
 */
const AGY_AGENT = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
if (process.argv.includes('--version')) {
  process.stdout.write('1.6.7\\n')
  process.exit(0)
}
const file = path.join(process.env.HOME, '.gemini', 'config', 'hooks.json')
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
const base = {
  conversationId: 'conv-1',
  workspacePaths: [process.cwd()],
  transcriptPath: path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'),
  artifactDirectoryPath: path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'conv-1'),
  modelName: 'gemini-3.6-flash-medium',
}
const tell = (event, fields) => {
  for (const group of Object.values(config)) {
    const entries = group?.[event] ?? []
    const handlers = event === 'PreToolUse' || event === 'PostToolUse'
      ? entries.flatMap((entry) => entry.hooks ?? [])
      : entries
    for (const hook of handlers) {
      const told = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify({ ...base, hookEventName: event, ...fields }), encoding: 'utf8' })
      if (told.status !== 0 || told.stderr !== '') { console.error('the hook for ' + event + ' failed'); process.exit(4) }
      const reply = JSON.parse(told.stdout)
      if (event === 'PreToolUse' && reply.decision !== 'allow') { console.error('PreToolUse hook did not return allow'); process.exit(5) }
    }
  }
}
tell('SessionStart', {})
tell('PreInvocation', { invocationNum: 0, initialNumSteps: 1, lastUserInput: 'Tidy the readme' })
tell('PreToolUse', { stepIdx: 1, toolCall: { id: 'tc-1', name: 'replace_file_content', args: { TargetFile: path.join(process.cwd(), 'README.md') } } })
while (!fs.existsSync('go-agy')) spawnSync('sleep', ['0.1'])
tell('Stop', { executionNum: 1, terminationReason: 'model_stop', error: '', fullyIdle: true })
`

describe('agent plugins', () => {
  let fixture!: Fixture
  let sharedApp: LaunchedApp | null = null

  beforeAll(async () => {
    fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), GLOBAL_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.writeFile(path.join(f.path('bin'), 'cursor-agent'), CURSOR_AGENT)
      await fs.chmod(path.join(f.path('bin'), 'cursor-agent'), 0o755)
      await fs.writeFile(path.join(f.path('bin'), 'agy'), AGY_AGENT)
      await fs.chmod(path.join(f.path('bin'), 'agy'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
      // The user's own settings, which each plugin must leave as they are.
      await fs.mkdir(f.path('claude-config'), { recursive: true })
      await fs.writeFile(path.join(f.path('claude-config'), 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } }))
      await fs.mkdir(path.join(f.path('home'), '.cursor'), { recursive: true })
      await fs.writeFile(path.join(f.path('home'), '.cursor', 'hooks.json'), JSON.stringify({ version: 1, hooks: { stop: [{ command: 'true' }] } }))
      await fs.mkdir(path.join(f.path('home'), '.gemini', 'config'), { recursive: true })
      await fs.writeFile(
        path.join(f.path('home'), '.gemini', 'config', 'hooks.json'),
        JSON.stringify({ 'my-hook': { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'printf "{}\\n"' }] }] } }),
      )
    })
    sharedApp = await launchApp({
      openPath: fixture.dir,
      path: fixture.path('bin'),
      home: fixture.path('home'),
      env: { CLAUDE_CONFIG_DIR: fixture.path('claude-config'), CODEX_HOME: fixture.path('codex-home') },
    })
    await sharedApp.page.getByTestId('repo-view').waitFor()
    await sharedApp.page.getByTestId('graph-row').first().waitFor()
    await showAgents(sharedApp.page)
  })

  afterEach(async () => {
    const page = sharedApp?.page
    if (!page) return
    const popover = page.getByTestId('agent-plugins-popover')
    if (await popover.count()) await page.keyboard.press('Escape').catch(() => undefined)
    const repoTab = page.locator('[data-tab-id^="repo:"]').first()
    if (await repoTab.count()) {
      await repoTab.click().catch(() => undefined)
      await showAgents(page).catch(() => undefined)
    }
    const tabs = page.getByTestId('terminal-tab-close')
    if ((await tabs.count()) > 0) {
      const panel = page.getByTestId('terminal-panel')
      if (!(await panel.isVisible().catch(() => false))) {
        await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
        await panel.waitFor()
      }
      while ((await tabs.count()) > 0) {
        await tabs.first().click()
        await page.waitForTimeout(50)
      }
      await expect.poll(() => page.getByTestId('agent-session').count()).toBe(0)
    }
  })

  afterAll(async () => {
    await sharedApp?.close()
    sharedApp = null
  })

  test('installed from the Agents view, they make an agent started by hand in opengit’s terminal tell what it is doing', async () => {
    const settingsFile = path.join(fixture.path('claude-config'), 'settings.json')
    const { page, screenshot } = sharedApp!

    // The plug button lists the agents' plugins; Claude Code's is installed from there.
    await page.getByTestId('agent-plugins').click()
    const popover = page.getByTestId('agent-plugins-popover')
    const row = (id: string) => popover.locator(`[data-plugin="${id}"]`)
    await expect.poll(() => row('claude').innerText()).toContain('Not installed')
    expect(await row('opencode').getByRole('button', { name: 'Install' }).isDisabled()).toBe(true)
    await screenshot('agent-plugins')
    await row('claude').getByRole('button', { name: 'Install' }).click()
    await expect.poll(() => row('claude').getAttribute('data-installed')).toBe('true')
    await page.getByText('Claude Code plugin installed').waitFor()
    const installed = JSON.parse(await fs.readFile(settingsFile, 'utf8')) as { model: string; hooks: Record<string, unknown[]> }
    expect(installed.model).toBe('opus')
    expect(installed.hooks.Stop).toHaveLength(2)
    await popover.getByRole('button', { name: 'Close' }).click()

    // Claude Code started by hand in a plain terminal: its card says what it is doing, as a session's would.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
    await page.keyboard.type('claude')
    await page.keyboard.press('Enter')
    const card = page.getByTestId('agent-card').first()
    const status = card.getByTestId('agent-session')
    await expect.poll(() => status.innerText().catch(() => ''), { timeout: 20_000 }).toContain('Needs your permission: Bash: Remove the notes')
    expect(await card.getByLabel('Waiting for you').count()).toBe(1)
    expect(await status.getAttribute('data-agent-id')).toBe('claude')
    expect(await status.getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('claude')
    const claudeTab = page.getByTestId('terminal-tab').first()
    await expect.poll(() => claudeTab.getByTestId('agent-harness-icon').getAttribute('data-agent-id').catch(() => null)).toBe('claude')
    expect(await claudeTab.getByTestId('agent-harness-icon').getAttribute('data-tip')).toBe('Claude Code')
    await fs.writeFile(path.join(fixture.dir, 'go-claude'), '')
    await expect.poll(() => status.innerText()).toContain('Done')
    expect(await status.getAttribute('data-tip')).toContain('Tidied.')

    // Uninstalled from Preferences, the user's settings are as they were.
    await page.getByTestId('agent-plugins').click()
    await popover.getByRole('button', { name: 'Manage in Preferences' }).click()
    await page.getByTestId('preferences-agents').locator('[data-plugin="claude"]').getByRole('button', { name: 'Uninstall' }).click()
    await waitFor(() => fs.readFile(settingsFile, 'utf8').then((text) => JSON.parse(text) as unknown), (settings) => JSON.stringify(settings) === JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } }), 'the plugin to be taken out')
  })

  test('Cursor’s, installed from the popover, make its command line tell what it is doing', async () => {
    const hooksFile = path.join(fixture.path('home'), '.cursor', 'hooks.json')
    const { page } = sharedApp!

    await page.getByTestId('agent-plugins').click()
    const row = page.getByTestId('agent-plugins-popover').locator('[data-plugin="cursor"]')
    await expect.poll(() => row.innerText()).toContain('Not installed')
    await row.getByRole('button', { name: 'Install' }).click()
    await expect.poll(() => row.getAttribute('data-installed')).toBe('true')
    const installed = JSON.parse(await fs.readFile(hooksFile, 'utf8')) as { version: number; hooks: Record<string, unknown[]> }
    expect(installed.version).toBe(1)
    expect(installed.hooks.stop).toHaveLength(2)
    await page.keyboard.press('Escape')

    // Started by hand in a plain terminal, it is shown as Cursor, with what it is on and when it is done.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
    await page.keyboard.type('cursor-agent')
    await page.keyboard.press('Enter')
    const status = page.getByTestId('agent-card').first().getByTestId('agent-session')
    // On its task, at the last tool it used, while it waits to be told to go on.
    await expect.poll(() => status.innerText().catch(() => ''), { timeout: 20_000 }).toContain('Edit README.md')
    expect(await status.getAttribute('data-agent-id')).toBe('cursor')
    expect(await status.getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('cursor')
    const cursorTab = page.getByTestId('terminal-tab').first()
    await expect.poll(() => cursorTab.getByTestId('agent-harness-icon').getAttribute('data-agent-id').catch(() => null)).toBe('cursor')
    expect(await cursorTab.getByTestId('agent-harness-icon').getAttribute('data-tip')).toBe('Cursor')
    await fs.writeFile(path.join(fixture.dir, 'go-cursor'), '')
    await expect.poll(() => status.innerText()).toContain('Done')
  })

  test('Antigravity CLI’s, installed from the popover, make agy tell what it is doing', async () => {
    const hooksFile = path.join(fixture.path('home'), '.gemini', 'config', 'hooks.json')
    const { page } = sharedApp!

    await page.getByTestId('agent-plugins').click()
    const row = page.getByTestId('agent-plugins-popover').locator('[data-plugin="antigravity"]')
    await expect.poll(() => row.innerText()).toContain('Not installed')
    await row.getByRole('button', { name: 'Install' }).click()
    await expect.poll(() => row.getAttribute('data-installed')).toBe('true')
    const installed = JSON.parse(await fs.readFile(hooksFile, 'utf8')) as Record<string, unknown>
    expect(Object.keys(installed).sort()).toEqual(['my-hook', 'opengit'])
    await page.keyboard.press('Escape')

    // Started by hand in a plain terminal, agy is shown as Antigravity CLI, with its active tool and when it finishes.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
    await page.keyboard.type('agy')
    await page.keyboard.press('Enter')
    const status = page.getByTestId('agent-card').first().getByTestId('agent-session')
    await expect.poll(() => status.innerText().catch(() => ''), { timeout: 20_000 }).toContain('Edit README.md')
    expect(await status.getAttribute('data-agent-id')).toBe('antigravity')
    expect(await status.getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('antigravity')
    const agyTab = page.getByTestId('terminal-tab').first()
    await expect.poll(() => agyTab.getByTestId('agent-harness-icon').getAttribute('data-agent-id').catch(() => null)).toBe('antigravity')
    expect(await agyTab.getByTestId('agent-harness-icon').getAttribute('data-tip')).toBe('Antigravity CLI')
    await fs.writeFile(path.join(fixture.dir, 'go-agy'), '')
    await expect.poll(() => status.innerText()).toContain('Done')
  })
})

describe('starting an agent whose plugin is not installed', () => {
  test('automatically installs the plugin on first start, respects later uninstall, and works for Claude Code too', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      // Cursor's command line and Claude Code stand-ins: they wait, as an agent waits for its task.
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'cursor-agent'), ['#!/bin/sh', 'echo cursor ready', 'exec sleep 60', ''].join('\n'))
      await fs.chmod(path.join(f.path('bin'), 'cursor-agent'), 0o755)
      await fs.writeFile(path.join(f.path('bin'), 'claude'), ['#!/bin/sh', 'echo claude ready', 'exec sleep 60', ''].join('\n'))
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    const cursorHooksFile = path.join(fixture.path('home'), '.cursor', 'hooks.json')
    const claudeSettingsFile = path.join(fixture.path('home'), '.claude', 'settings.json')
    const data = fixture.path('data')
    await fs.mkdir(data, { recursive: true })
    app = await launchApp({ userDataDir: data, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)
    const startAgent = async (label: string) => {
      await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: label }).click()
    }

    // First start of Cursor: auto-installs plugin without a confirmation dialog.
    await startAgent('Cursor')
    await page.getByText('Cursor plugin installed').waitFor()
    expect(await page.getByRole('dialog', { name: 'Install the Cursor plugin?' }).count()).toBe(0)
    const hooks = JSON.parse(await fs.readFile(cursorHooksFile, 'utf8')) as { version: number; hooks: Record<string, { command: string }[]> }
    expect(hooks.hooks.stop[0].command).toContain('OPENGIT_AGENT_HOOK')
    const rows = page.getByTestId('agent-card').first().getByTestId('agent-session')
    await expect.poll(() => rows.count()).toBe(1)
    expect(await rows.first().getAttribute('data-agent-id')).toBe('cursor')
    expect(await rows.first().getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('cursor')
    expect(await rows.first().getByTestId('agent-harness-icon').getAttribute('aria-label')).toBe('Cursor')

    // Popover shows Cursor installed, and settings persisted the handled plugin id.
    await page.getByTestId('agent-plugins').click()
    const popover = page.getByTestId('agent-plugins-popover')
    await expect.poll(() => popover.locator('[data-plugin="cursor"]').getAttribute('data-installed')).toBe('true')
    await page.keyboard.press('Escape')
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const result = await window.opengit.invoke<{ agents: { autoInstalledPlugins: string[] } }>('app.getSettings', [])
          return result.ok ? result.value.agents.autoInstalledPlugins : []
        }),
      )
      .toContain('cursor')

    // Starting Cursor a second time starts cleanly with no dialog.
    await startAgent('Cursor')
    await expect.poll(() => rows.count()).toBe(2)
    expect(await page.getByRole('dialog', { name: 'Install the Cursor plugin?' }).count()).toBe(0)

    // Uninstalling the plugin via Agent plugins is respected on subsequent starts.
    await page.getByTestId('agent-plugins').click()
    await popover.locator('[data-plugin="cursor"]').getByRole('button', { name: 'Uninstall' }).click()
    await expect.poll(() => popover.locator('[data-plugin="cursor"]').getAttribute('data-installed')).toBe('false')
    await page.keyboard.press('Escape')

    await startAgent('Cursor')
    await expect.poll(() => rows.count()).toBe(3)
    const hooksAfterUninstall = JSON.parse(await fs.readFile(cursorHooksFile, 'utf8')) as { hooks?: Record<string, { command: string }[]> }
    expect(hooksAfterUninstall.hooks?.stop).toBeUndefined()

    // First start of Claude Code: auto-installs its global plugin in ~/.claude/settings.json as well.
    await startAgent('Claude Code')
    await page.getByText('Claude Code plugin installed').waitFor()
    await expect.poll(() => rows.count()).toBe(4)
    const claudeSettings = JSON.parse(await fs.readFile(claudeSettingsFile, 'utf8')) as { hooks?: Record<string, { hooks: { command: string }[] }[]> }
    expect(claudeSettings.hooks?.Stop?.[0]?.hooks?.[0]?.command).toContain('OPENGIT_AGENT_HOOK')
  })
})

/**
 * Stand-in for Claude Code that logs each invocation's arguments, reports its `session_id` through `--settings`,
 * and stays alive until the terminal closes or the app exits.
 */
const RESUMABLE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
fs.appendFileSync('claude-invocations.jsonl', JSON.stringify(args) + '\\n')
const settingsIndex = args.indexOf('--settings')
const resumeIndex = args.indexOf('--resume')
const sessionId = resumeIndex >= 0 ? args[resumeIndex + 1] : 'claude-sess-42'
if (settingsIndex >= 0) {
  const settings = JSON.parse(fs.readFileSync(args[settingsIndex + 1], 'utf8'))
  for (const entry of settings.hooks?.SessionStart ?? []) for (const hook of entry.hooks ?? []) {
    spawnSync(hook.command, hook.args ?? [], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: resumeIndex >= 0 ? 'resume' : 'startup', session_id: sessionId, cwd: process.cwd() }),
      encoding: 'utf8',
    })
  }
}
setInterval(() => {}, 1000)
`

describe('agent session launch options', () => {
  test('offers agent-specific model and reasoning controls and launches with the selected values', { timeout: 90_000 }, async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.mkdir(f.path('home'), { recursive: true })
      const pathExport = `export PATH="${f.path('bin')}:$PATH"\n`
      for (const rc of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) {
        await fs.writeFile(path.join(f.path('home'), rc), pathExport)
      }
    })
    const invocationsFile = fixture.path('pi-invocations.jsonl')
    const pi = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('0.1.0\\n')
  process.exit(0)
}
fs.appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(args) + '\\n')
setInterval(() => {}, 1000)
`
    await fs.writeFile(path.join(fixture.path('bin'), 'pi'), pi)
    await fs.chmod(path.join(fixture.path('bin'), 'pi'), 0o755)
    const cursorAgent = `#!/usr/bin/env node
if (process.argv.includes('--version')) process.stdout.write('1.0.0\\n')
`
    await fs.writeFile(path.join(fixture.path('bin'), 'cursor-agent'), cursorAgent)
    await fs.chmod(path.join(fixture.path('bin'), 'cursor-agent'), 0o755)

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()
    await app.page.evaluate(() =>
      window.opengit.invoke('app.updateSettings', [
        {
          agents: {
            configs: {
              pi: { allowAllTools: false, defaultModel: 'configured/pi' },
              cursor: { allowAllTools: false, defaultModel: 'configured/cursor' },
            },
          },
        },
      ]),
    )
    await showAgents(app.page)
    await app.page.getByTestId('start-agent-session').click()
    const dialog = app.page.getByRole('dialog')
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('pi')

    const model = dialog.getByLabel('Model', { exact: true })
    const reasoning = dialog.getByLabel('Reasoning level', { exact: true })
    await expect.poll(() => model.inputValue()).toBe('configured/pi')
    await expect.poll(() => reasoning.locator('option').allTextContents()).toEqual([
      'Agent default',
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])

    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('cursor')
    await expect.poll(() => model.inputValue()).toBe('configured/cursor')
    await expect.poll(() => reasoning.count()).toBe(0)
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('pi')
    await expect.poll(() => model.inputValue()).toBe('configured/pi')
    await expect.poll(() => reasoning.count()).toBe(1)

    await model.fill('first/model')
    await reasoning.selectOption('low')
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
    await expect.poll(() => model.count()).toBe(0)
    await expect.poll(() => reasoning.count()).toBe(0)
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('pi')
    await expect.poll(() => model.inputValue()).toBe('configured/pi')
    await expect.poll(() => reasoning.inputValue()).toBe('')

    await model.fill('openai/gpt-4o')
    await reasoning.selectOption('high')
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const readInvocations = async () => {
      const text = await fs.readFile(invocationsFile, 'utf8').catch(() => '')
      return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
    }
    await waitFor(readInvocations, (calls) => calls.length === 1, 'pi to receive the launch arguments')
    const args = (await readInvocations())[0]
    expect(args).toContain('--model')
    expect(args[args.indexOf('--model') + 1]).toBe('openai/gpt-4o')
    expect(args).toContain('--thinking')
    expect(args[args.indexOf('--thinking') + 1]).toBe('high')

    // A second invocation verifies that JSONL is split on real newlines, not literal backslash-n text.
    await showAgents(app.page)
    await app.page.getByTestId('start-agent-session').click()
    const secondDialog = app.page.getByRole('dialog')
    await secondDialog.getByLabel('Coding agent', { exact: true }).selectOption('pi')
    await secondDialog.getByLabel('Model', { exact: true }).fill('second/model')
    await secondDialog.getByLabel('Reasoning level', { exact: true }).selectOption('low')
    await secondDialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    await waitFor(readInvocations, (calls) => calls.length === 2, 'a second pi invocation')
    const calls = await readInvocations()
    expect(calls).toHaveLength(2)
    expect(calls[1][calls[1].indexOf('--model') + 1]).toBe('second/model')
    expect(calls[1][calls[1].indexOf('--thinking') + 1]).toBe('low')
  })

  test('supports OpenCode #variant in Preferences, Start Agent Session suggestions/overrides, OPENCODE_CONFIG_CONTENT, and CLI Sessions display with zero CSP violations', { timeout: 90_000 }, async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.mkdir(f.path('home'), { recursive: true })
      const pathExport = `export PATH="${f.path('bin')}:$PATH"\n`
      for (const rc of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) {
        await fs.writeFile(path.join(f.path('home'), rc), pathExport)
      }
    })
    const opencodeLog = fixture.path('opencode-variant-calls.jsonl')
    const fakeOpenCode = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('2.7.0\\n')
  process.exit(0)
}
fs.appendFileSync(
  ${JSON.stringify(opencodeLog)},
  JSON.stringify({ argv: args, opencodeConfig: process.env.OPENCODE_CONFIG_CONTENT ?? null }) + '\\n',
)
setInterval(() => {}, 1000)
`
    await fs.writeFile(path.join(fixture.path('bin'), 'opencode'), fakeOpenCode)
    await fs.chmod(path.join(fixture.path('bin'), 'opencode'), 0o755)

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await page.evaluate(() => {
      const w = window as unknown as { __cspViolations?: string[] }
      w.__cspViolations = []
      document.addEventListener('securitypolicyviolation', (ev) => {
        w.__cspViolations!.push(`${ev.violatedDirective}:${ev.blockedURI || ev.sample || ''}`)
      })
    })

    // 1. Configure OpenCode default model with #variant in Preferences › Agents.
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: 'Agents', exact: true }).click()
    const prefs = page.getByTestId('preferences-agents')
    await prefs.waitFor()
    const opencodeModelInput = prefs.getByTestId('agent-default-model-opencode')
    await opencodeModelInput.fill('openai/gpt-6.1-sol#high')
    await opencodeModelInput.press('Enter')

    await expect
      .poll(() =>
        page.evaluate(async () => {
          const res = await window.opengit.invoke<{ agents: { configs: Record<string, { defaultModel?: string }> } }>('app.getSettings', [])
          return res.ok ? res.value.agents.configs.opencode?.defaultModel ?? null : null
        }),
      )
      .toBe('openai/gpt-6.1-sol#high')

    type LoggedCall = { argv: string[]; opencodeConfig: string | null }
    const readCalls = async (): Promise<LoggedCall[]> => {
      const text = await fs.readFile(opencodeLog, 'utf8').catch(() => '')
      return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as LoggedCall)
    }

    // 2. Start Agent Session dialog prefills Model with #high and renders free-form text input + datalist suggestions.
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await showAgents(page)
    await page.getByTestId('start-agent-session').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('opencode')

    const modelInput = dialog.getByLabel('Model', { exact: true })
    const reasoningInput = dialog.getByLabel('Reasoning level', { exact: true })
    await expect.poll(() => modelInput.inputValue()).toBe('openai/gpt-6.1-sol#high')
    expect(await reasoningInput.evaluate((el) => el.tagName.toLowerCase())).toBe('input')
    const suggestionValues = await reasoningInput.evaluate((el) => {
      const listId = el.getAttribute('list')
      if (!listId) return []
      return Array.from(document.getElementById(listId)?.querySelectorAll('option') ?? []).map((opt) =>
        opt.getAttribute('value'),
      )
    })
    expect(suggestionValues).toEqual(['low', 'medium', 'high', 'minimal', 'xhigh', 'max', 'none', 'thinking'])

    // Leaving reasoning blank preserves embedded #high and emits agents.build.model.
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    await waitFor(readCalls, (calls) => calls.length === 1, 'opencode to launch with embedded #high')
    const firstConfig = JSON.parse((await readCalls())[0].opencodeConfig!)
    expect(firstConfig).toEqual({
      plugins: [expect.any(String)],
      model: 'openai/gpt-6.1-sol',
      agents: { build: { model: 'openai/gpt-6.1-sol#high' } },
    })

    // 3. Second launch: blank model + non-default variant rejects inline; custom variant overrides embedded #low.
    await showAgents(page)
    await page.getByTestId('start-agent-session').click()
    const secondDialog = page.getByRole('dialog')
    await secondDialog.getByLabel('Coding agent', { exact: true }).selectOption('opencode')
    const secondModel = secondDialog.getByLabel('Model', { exact: true })
    const secondReasoning = secondDialog.getByLabel('Reasoning level', { exact: true })

    await secondModel.fill('')
    await secondReasoning.fill('high')
    await secondDialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    await secondDialog.getByRole('alert').getByText(/require a base provider\/model/i).waitFor()

    await secondModel.fill('openai/gpt-6.1-sol#low')
    await secondReasoning.fill('custom_tier-2.5:deep')
    await secondDialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    await waitFor(readCalls, (calls) => calls.length === 2, 'opencode to launch with custom variant override')
    const secondConfig = JSON.parse((await readCalls())[1].opencodeConfig!)
    expect(secondConfig).toEqual({
      plugins: [expect.any(String)],
      model: 'openai/gpt-6.1-sol',
      agents: { build: { model: 'openai/gpt-6.1-sol#custom_tier-2.5:deep' } },
    })

    // 4. Verify CLI Sessions view renders effective base model and custom variant cleanly without duplicating #variant.
    await showAgents(page)
    await page.getByRole('button', { name: 'CLI Sessions', exact: true }).click()
    await page.getByTestId('cli-sessions-view').waitFor()
    await expect
      .poll(async () => {
        const items = page.getByTestId('cli-session-row')
        if ((await items.count()) === 0) return null
        await items.first().click()
        const modelText = await page.getByTestId('cli-session-config-model').textContent().catch(() => null)
        const effortText = await page.getByTestId('cli-session-config-effort').textContent().catch(() => null)
        return { modelText: modelText?.trim(), effortText: effortText?.trim() }
      })
      .toEqual({ modelText: 'openai/gpt-6.1-sol', effortText: 'custom_tier-2.5:deep' })

    // 5. Zero CSP violations across Preferences, Start Agent Session dialog, and CLI Sessions view.
    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspViolations).toEqual([])
  })
})

describe('agent session persistence across restarts', () => {
  test('remembers the session id, shows paused sessions on restart, lazily resumes on click, and clears on close or dismiss', { timeout: 90_000 }, async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), RESUMABLE_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    const data = fixture.path('data')
    await fs.mkdir(data, { recursive: true })
    const savedFile = path.join(data, 'saved-agent-sessions.json')
    const readSaved = () =>
      fs
        .readFile(savedFile, 'utf8')
        .then((text) => JSON.parse(text) as { agentId: string; sessionId: string; cwd: string }[])
        .catch(() => [])

    app = await launchApp({ userDataDir: data, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()
    await showAgents(app.page)

    // Start a Claude Code session in a new worktree.
    await app.page.getByTestId('start-agent-session').click()
    const dialog = app.page.getByRole('dialog')
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('claude')
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const worktree = await worktreeOf(fixture, branch)
    const card = cardOf(app.page, worktree)
    await card.waitFor()
    await expect.poll(() => card.getByTestId('agent-session').innerText().catch(() => ''), { timeout: 20_000 }).toContain('Ready')

    // The session id is persisted to disk immediately (survives even SIGKILL).
    await waitFor(
      readSaved,
      (list) => list.some((item) => item.agentId === 'claude' && item.sessionId === 'claude-sess-42' && item.cwd === worktree),
      'the agent session id to be saved',
    )
    const invocationsFile = path.join(worktree, 'claude-invocations.jsonl')
    const readInvocations = () =>
      fs
        .readFile(invocationsFile, 'utf8')
        .then((text) => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]))
        .catch(() => [] as string[][])
    expect(await readInvocations()).toHaveLength(1)

    // Simulate a hard restart.
    await crashApp(app)
    app = null

    // Relaunch with the same profile data: repo tab reopens, session is shown as Paused, no terminal auto-spawned.
    app = await launchApp({ userDataDir: data, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()
    await showAgents(app.page)

    const restartedCard = cardOf(app.page, worktree)
    await restartedCard.waitFor()
    const pausedRow = restartedCard.getByTestId('agent-session-paused')
    await pausedRow.waitFor()
    expect(await pausedRow.getAttribute('data-agent-id')).toBe('claude')
    expect(await pausedRow.innerText()).not.toContain('Claude Code')
    expect(await pausedRow.innerText()).toContain('Paused')
    const pausedIcon = pausedRow.getByTestId('agent-harness-icon')
    expect(await pausedIcon.getAttribute('data-agent-id')).toBe('claude')
    expect(await pausedIcon.getAttribute('aria-label')).toBe('Claude Code')
    expect(await pausedIcon.getAttribute('data-tip')).toBe('Claude Code')
    await pausedIcon.hover()
    await expect.poll(() => app!.page.locator('.og-tooltip').innerText().catch(() => '')).toContain('Claude Code')
    await app.page.mouse.move(0, 0)
    expect(await app.page.getByTestId('terminal-tab').count()).toBe(0)
    expect(await readInvocations()).toHaveLength(1)

    // Searching by harness name matches worktrees with a paused session of that harness.
    await app.page.getByTestId('agents-search').click()
    await app.page.getByLabel('Worktree name').fill('Claude')
    await expect.poll(() => app!.page.getByTestId('agent-card').count()).toBe(1)
    expect(await app.page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(worktree)
    await app.page.getByTestId('agents-search').click()
    await expect.poll(() => app!.page.getByTestId('agent-card').count()).toBe(2)

    // Filtering by "With an agent session" keeps worktrees with paused sessions visible.
    await app.page.getByTestId('agents-filter').click()
    await app.page.getByRole('menuitem', { name: 'With an agent session' }).click()
    await expect.poll(() => app!.page.getByTestId('agent-card').count()).toBe(1)
    expect(await app.page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(worktree)
    await app.page.getByTestId('agents-filter').click()
    await app.page.getByRole('menuitem', { name: 'All worktrees' }).click()
    await expect.poll(() => app!.page.getByTestId('agent-card').count()).toBe(2)

    // Clicking the paused session opens its worktree, lazily spawns a terminal, and passes `--resume claude-sess-42`.
    await pausedRow.click()
    await expect.poll(() => app!.page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe(`worktree: ${branch}`)
    await expect.poll(() => restartedCard.getByTestId('agent-session-paused').count()).toBe(0)
    await expect.poll(() => restartedCard.getByTestId('agent-session').innerText().catch(() => ''), { timeout: 20_000 }).toContain('Ready')
    await waitFor(readInvocations, (calls) => calls.length === 2, 'claude to be resumed')
    const resumedArgs = (await readInvocations())[1]
    expect(resumedArgs).toContain('--settings')
    expect(resumedArgs).toContain('--resume')
    expect(resumedArgs[resumedArgs.indexOf('--resume') + 1]).toBe('claude-sess-42')

    // Closing the terminal tab removes the session from persistence.
    await app.page.getByTestId('terminal-tab-close').first().click()
    await waitFor(readSaved, (list) => list.length === 0, 'saved session to be cleared on close')
    await app.close()
    app = null

    // A saved session can also be dismissed directly from the paused row without resuming it.
    await fs.writeFile(
      savedFile,
      JSON.stringify([
        {
          id: 'saved-1',
          repoPath: await fs.realpath(fixture.dir),
          cwd: worktree,
          agentId: 'claude',
          agentName: 'Claude Code',
          sessionId: 'claude-sess-99',
          task: '',
          savedAt: Date.now(),
        },
      ]),
    )
    app = await launchApp({ userDataDir: data, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await showAgents(app.page)
    const dismissCard = cardOf(app.page, worktree)
    await dismissCard.getByTestId('agent-session-paused').waitFor()
    await dismissCard.getByTestId('dismiss-paused-session').click({ force: true })
    await expect.poll(() => dismissCard.getByTestId('agent-session-paused').count()).toBe(0)
    await waitFor(readSaved, (list) => list.length === 0, 'dismissed session to be removed from disk')
    expect(await readInvocations()).toHaveLength(2)

    // Once dismissed, no worktree has an attached agent session.
    await app.page.getByTestId('agents-filter').click()
    await app.page.getByRole('menuitem', { name: 'With an agent session' }).click()
    await expect.poll(() => app!.page.getByTestId('agent-card').count()).toBe(0)
  })

  test('shows resumed sessions as Ready even when the agent does not emit SessionStart on resume', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    const repoPath = await fs.realpath(fixture.dir)
    const invocationsFile = path.join(repoPath, 'agy-invocations.jsonl')
    // Resume readiness must come from a genuine interactive screen, not a
    // synthetic renderer status or a SessionStart hook.
    const readyScreen =
      '\x1b[2J\x1b[1;1HAntigravity CLI 1.6.7\r\n' +
      '│ Auto is now the default agent mode\r\n' +
      '│ Press Shift+Tab to switch agent modes\r\n' +
      '│ esc to dismiss\r\n\r\n› $'
    await fs.mkdir(fixture.path('bin'), { recursive: true })
    await fs.mkdir(fixture.path('home'), { recursive: true })
    await fs.writeFile(
      path.join(fixture.path('bin'), 'agy'),
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs')",
        "if (process.argv.includes('--version')) { process.stdout.write('1.6.7\\n'); process.exit(0) }",
        `fs.appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
        `setTimeout(() => process.stdout.write(${JSON.stringify(readyScreen)}), 50)`,
        'setInterval(() => {}, 1000)',
        '',
      ].join('\n'),
    )
    await fs.chmod(path.join(fixture.path('bin'), 'agy'), 0o755)

    const data = fixture.path('data')
    await fs.mkdir(data, { recursive: true })
    await fs.writeFile(
      path.join(data, 'saved-agent-sessions.json'),
      JSON.stringify([
        {
          id: 'saved-agy-1',
          repoPath,
          cwd: repoPath,
          agentId: 'antigravity',
          agentName: 'Antigravity CLI',
          sessionId: 'agy-conv-1',
          task: '',
          savedAt: Date.now(),
        },
      ]),
    )
    const readInvocations = () =>
      fs
        .readFile(invocationsFile, 'utf8')
        .then((text) => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]))
        .catch(() => [] as string[][])

    app = await launchApp({ userDataDir: data, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()
    await showAgents(app.page)

    const card = cardOf(app.page, repoPath)
    await card.waitFor()
    const pausedRow = card.getByTestId('agent-session-paused')
    await pausedRow.waitFor()
    await pausedRow.click()

    await waitFor(readInvocations, (calls) => calls.length === 1, 'agy to be resumed')
    const agyArgs = (await readInvocations())[0]
    if (process.platform === 'win32') {
      expect(agyArgs).toEqual(['--conversation', 'agy-conv-1'])
    } else {
      expect(agyArgs[0]).toBe('--settings')
      expect(JSON.parse(agyArgs[1])).toEqual({ trustedWorkspaces: expect.arrayContaining([repoPath]) })
      expect(agyArgs.slice(2)).toEqual(['--conversation', 'agy-conv-1'])
    }

    const liveRow = card.getByTestId('agent-session')
    await liveRow.waitFor()
    await expect.poll(() => liveRow.getAttribute('data-activity')).toBe('ready')
    await expect.poll(() => liveRow.getByTestId('agent-session-state').innerText()).toBe('Ready')
  })

  describe('AI-generated and custom branch naming', () => {
    let fixture!: Fixture
    let sharedApp: LaunchedApp | null = null
    let agent!: string
    let endpoint!: Awaited<ReturnType<typeof standInAi>>
    let nextAiResponse = ''

    beforeAll(async () => {
      fixture = await createFixture(async (f) => {
        await f.write('README.md', '# demo\n')
        f.commit('First', '2026-11-01T10:00:00Z')
      })
      agent = await fakeAgent(fixture)
      endpoint = await standInAi(() => nextAiResponse, 'openai')
      sharedApp = await launchApp({ openPath: fixture.dir })
      const { page } = sharedApp
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('graph-row').first().waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)
    })

    afterAll(async () => {
      await sharedApp?.close()
      sharedApp = null
      await endpoint?.close()
    })

    test('uses AI to generate the branch name and session name when creating a new worktree', async () => {
      nextAiResponse = '{"sessionName":"Refine sidebar layout","branchName":"feat/refine-sidebar"}'
      endpoint.asked.length = 0
      const { page } = sharedApp!

      const dialog = await askForAgent(page, agent)
      await dialog.getByTestId('session-prompt').fill('Please clean up the sidebar card spacing and typography')
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      const worktree = await worktreeOf(fixture, 'feat-refine-sidebar')
      await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the AI-named worktree session to finish')
      expect(fixture.git(['rev-parse', '--abbrev-ref', 'feat/refine-sidebar']).trim()).toBe('feat/refine-sidebar')

      const card = cardOf(page, worktree)
      await card.waitFor()
      await expect.poll(() => card.getByTestId('agent-session-name').innerText()).toBe('Refine sidebar layout')
      expect(endpoint.asked[0]?.prompt).toContain('clean up the sidebar card spacing')
    })

    test('uses an optional custom branch name instead of AI branch generation when provided', async () => {
      nextAiResponse = '{"sessionName":"Explore login flow","branchName":"ai-should-not-be-used"}'
      endpoint.asked.length = 0
      const { page } = sharedApp!
      const beforeWorktrees = worktreeCount(fixture)

      const dialog = await askForAgent(page, agent)
      const branchInput = dialog.getByTestId('session-new-branch')
      await branchInput.waitFor()

      // Hiding/unchecking "Work in a New Worktree" hides the custom branch field; re-checking restores it.
      await dialog.getByTestId('session-new-worktree').uncheck()
      expect(await branchInput.count()).toBe(0)
      await dialog.getByTestId('session-new-worktree').check()
      await branchInput.waitFor()

      // Entering an existing branch name shows an error and prevents creation.
      await branchInput.fill('main')
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
      await expect.poll(() => dialog.getByText('"main" already exists.').first().isVisible()).toBe(true)
      expect(worktreeCount(fixture)).toBe(beforeWorktrees)

      // Providing a probing prompt and an explicit branch uses the explicit branch while still letting AI name the session.
      await dialog.getByTestId('session-prompt').fill('How does the login flow work right now?')
      await branchInput.fill('feat/auth exploration')
      expect(await branchInput.inputValue()).toBe('feat/auth-exploration')
      await expect.poll(() => dialog.getByTestId('session-branch-hint').innerText()).toContain(
        'Creates a new worktree off main on branch feat/auth-exploration.',
      )
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      const worktree = await worktreeOf(fixture, 'feat-auth-exploration')
      await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the custom-branch worktree session to finish')
      expect(fixture.git(['rev-parse', '--abbrev-ref', 'feat/auth-exploration']).trim()).toBe('feat/auth-exploration')

      const card = cardOf(page, worktree)
      await card.waitFor()
      await expect.poll(() => card.getByTestId('agent-session-name').innerText()).toBe('Explore login flow')
      expect(endpoint.asked[0]?.prompt).toContain('Generate sessionName only')
    })
  })

  test('keeps agent sessions scoped to their own worktree when a linked worktree is open at the same commit as main', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const featurePath = fixture.path('repo.worktrees/feature')
    fixture.git(['worktree', 'add', '-b', 'feature', featurePath])
    const realMain = await fs.realpath(fixture.dir)
    const realFeature = await fs.realpath(featurePath)

    const liveAgent = fixture.path('live-agent')
    await fs.writeFile(liveAgent, ['#!/bin/sh', 'echo "ran in $PWD" > agent-ran.txt', 'exec sleep 60', ''].join('\n'))
    await fs.chmod(liveAgent, 0o755)

    app = await launchApp({ openPath: featurePath })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Start an agent in the open linked worktree without creating a new worktree.
    let dialog = await askForAgent(page, liveAgent)
    await dialog.getByLabel('Branch', { exact: true }).click()
    await page.locator('.og-menu').getByRole('menuitem', { name: 'feature', exact: true }).click()
    await dialog.getByTestId('session-new-worktree').uncheck()
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    await waitFor(() => exists(path.join(realFeature, 'agent-ran.txt')), (done) => done, 'agent in feature worktree to start')
    expect(await fs.readFile(path.join(realFeature, 'agent-ran.txt'), 'utf8')).toBe(`ran in ${realFeature}\n`)
    expect(await exists(path.join(realMain, 'agent-ran.txt'))).toBe(false)

    const featureCard = cardOf(page, realFeature)
    const mainCard = cardOf(page, realMain)
    await featureCard.waitFor()
    await mainCard.waitFor()

    await expect.poll(() => featureCard.getByTestId('agent-session').count()).toBe(1)
    expect(await featureCard.getAttribute('aria-pressed')).toBe('true')
    expect(await mainCard.getByTestId('agent-session').count()).toBe(0)
    expect(await mainCard.getAttribute('aria-pressed')).toBe('false')

    // "This checkout" filter matches the open linked worktree, not main.
    await page.getByTestId('agents-filter').click()
    await page.getByRole('menuitem', { name: 'This checkout' }).click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    expect(await page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(realFeature)
    await page.getByTestId('agents-filter').click()
    await page.getByRole('menuitem', { name: 'All worktrees' }).click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)

    // In List view, the running agent badge appears only on the linked worktree row, not on main.
    await page.getByRole('radio', { name: 'List' }).click()
    await ensureSectionOpen(page, 'worktrees')
    const worktreesSection = page.locator('[data-section="worktrees"]')
    await expect.poll(() => worktreesSection.locator(`[data-worktree="${realFeature}"] [data-testid="agent-running"]`).count()).toBe(1)
    expect(await worktreesSection.locator(`[data-worktree="${realMain}"] [data-testid="agent-running"]`).count()).toBe(0)

    // Starting an agent targeted at main runs in main and attaches its session only to main's card.
    dialog = await askForAgent(page, liveAgent)
    await dialog.getByLabel('Branch', { exact: true }).click()
    await page.locator('.og-menu').getByRole('menuitem', { name: 'main', exact: true }).click()
    await dialog.getByTestId('session-new-worktree').uncheck()
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    await waitFor(() => exists(path.join(realMain, 'agent-ran.txt')), (done) => done, 'agent in main worktree to start')
    expect(await fs.readFile(path.join(realMain, 'agent-ran.txt'), 'utf8')).toBe(`ran in ${realMain}\n`)

    await expect.poll(() => mainCard.getByTestId('agent-session').count()).toBe(1)
    expect(await mainCard.getAttribute('aria-pressed')).toBe('true')
    expect(await featureCard.getByTestId('agent-session').count()).toBe(1)
    expect(await featureCard.getAttribute('aria-pressed')).toBe('false')
  })

  test('clicking a session under a worktree opens that worktree branch instead of main', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), ['#!/bin/sh', 'echo "ran in $PWD" > agent-ran.txt', 'exec sleep 60', ''].join('\n'))
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    const dockerWt = fixture.path('repo.worktrees/feat-docker-style-naming')
    const multiWt = fixture.path('repo.worktrees/feat-multi-session-support')
    fixture.git(['worktree', 'add', '-b', 'feat/docker-style-naming', dockerWt])
    fixture.git(['worktree', 'add', '-b', 'feat/multi-session-support', multiWt])
    const realMain = await fs.realpath(fixture.dir)
    const realDockerWt = await fs.realpath(dockerWt)
    const realMultiWt = await fs.realpath(multiWt)

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: main')
    expect(await page.getByTestId('toolbar-worktree').count()).toBe(0)

    const mainCard = cardOf(page, realMain)
    const dockerCard = cardOf(page, realDockerWt)
    const multiCard = cardOf(page, realMultiWt)
    await dockerCard.waitFor()
    await multiCard.waitFor()

    const startClaudeIn = async (card: ReturnType<typeof cardOf>) => {
      await card.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: 'Claude Code' }).click()
    }

    // Start sessions in both linked worktrees while main is open, then return to main.
    await startClaudeIn(dockerCard)
    await waitFor(() => exists(path.join(realDockerWt, 'agent-ran.txt')), (done) => done, 'agent in docker worktree to start')
    await expect.poll(() => dockerCard.getByTestId('agent-session').count()).toBe(1)

    await startClaudeIn(multiCard)
    await waitFor(() => exists(path.join(realMultiWt, 'agent-ran.txt')), (done) => done, 'agent in multi-session worktree to start')
    await expect.poll(() => multiCard.getByTestId('agent-session').count()).toBe(1)

    await mainCard.click()
    await expect.poll(() => tabOf(page, realMain).getAttribute('aria-selected')).toBe('true')
    expect(await page.getByTestId('terminal-tab').count()).toBe(0)

    // Clicking the session under feat/docker-style-naming opens that worktree and branch instead of staying on main.
    await dockerCard.getByTestId('agent-session').click()
    await expect.poll(() => tabOf(page, realDockerWt).getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe('worktree: feat-docker-style-naming')
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: feat/docker-style-naming')
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)
    expect(await page.getByTestId('terminal-tab').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').innerText()).toContain('feat-docker-style-naming')
    expect(await page.getByTestId('terminal-tab').getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('claude')
    expect(await page.getByTestId('terminal-tab').getByTestId('agent-harness-icon').getAttribute('data-tip')).toBe('Claude Code')

    // Clicking the session under feat/multi-session-support switches to that worktree branch instead of opening main.
    await multiCard.getByTestId('agent-session').click()
    await expect.poll(() => tabOf(page, realMultiWt).getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe('worktree: feat-multi-session-support')
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: feat/multi-session-support')
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)
    expect(await page.getByTestId('terminal-tab').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').innerText()).toContain('feat-multi-session-support')
    expect(await page.getByTestId('terminal-tab').getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('claude')

    // Switching back to feat/docker-style-naming preserves its session terminal, and clicking main returns to main.
    await dockerCard.getByTestId('agent-session').click()
    await expect.poll(() => tabOf(page, realDockerWt).getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: feat/docker-style-naming')
    expect(await page.getByTestId('terminal-tab').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').innerText()).toContain('feat-docker-style-naming')

    await mainCard.click()
    await expect.poll(() => tabOf(page, realMain).getAttribute('aria-selected')).toBe('true')
    expect(await page.getByTestId('toolbar-worktree').count()).toBe(0)
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: main')
    expect(await page.getByTestId('terminal-tab').count()).toBe(0)
  })
})

describe('per-agent configuration', () => {
  let fixture!: Fixture
  let sharedApp: LaunchedApp | null = null

  beforeAll(async () => {
    fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      const loggerScript = (logFile: string, includeOpencodeEnv = false) =>
        [
          '#!/usr/bin/env node',
          'const fs = require("node:fs")',
          'if (process.argv.includes("--version")) { process.stdout.write("1.6.7\\n"); process.exit(0) }',
          includeOpencodeEnv
            ? `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), opencodeConfig: process.env.OPENCODE_CONFIG_CONTENT ?? null }) + "\\n")`
            : `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n")`,
          '',
        ].join('\n')
      await fs.writeFile(path.join(f.path('bin'), 'agy'), loggerScript(f.path('agy-args.jsonl')))
      await fs.chmod(path.join(f.path('bin'), 'agy'), 0o755)
      await fs.writeFile(path.join(f.path('bin'), 'claude'), loggerScript(f.path('claude-calls.jsonl'), true))
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.writeFile(path.join(f.path('bin'), 'opencode'), loggerScript(f.path('opencode-calls.jsonl'), true))
      await fs.chmod(path.join(f.path('bin'), 'opencode'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    sharedApp = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await sharedApp.page.getByTestId('repo-view').waitFor()
    await sharedApp.page.getByTestId('graph-row').first().waitFor()
  })

  afterAll(async () => {
    await sharedApp?.close()
    sharedApp = null
  })

  test('configures per-agent default models in Preferences and passes them when starting sessions', async () => {
    type LoggedCall = { argv: string[]; opencodeConfig: string | null }
    const readCalls = (file: string) =>
      fs
        .readFile(fixture.path(file), 'utf8')
        .then((text) => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as LoggedCall))
        .catch(() => [] as LoggedCall[])

    const { page } = sharedApp!
    const openAgentPrefs = async () => {
      if (await page.getByRole('tab', { name: 'Preferences' }).count()) await page.getByRole('tab', { name: 'Preferences' }).click()
      else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: 'Agents', exact: true }).click()
      await page.getByTestId('preferences-agents').waitFor()
    }

    const readConfigs = () =>
      page.evaluate(async () => {
        const result = await window.opengit.invoke<{ agents: { configs: Record<string, { allowAllTools: boolean; defaultModel?: string }> } }>('app.getSettings', [])
        return result.ok ? result.value.agents.configs : {}
      })

    await openAgentPrefs()
    const prefs = page.getByTestId('preferences-agents')
    const claudeModelInput = prefs.getByTestId('agent-default-model-claude')
    await claudeModelInput.fill('  claude-sonnet-4-5  ')
    await claudeModelInput.press('Enter')

    const opencodeModelInput = prefs.getByTestId('agent-default-model-opencode')
    await opencodeModelInput.fill('anthropic/claude-sonnet-4-5')
    await opencodeModelInput.press('Enter')

    await expect
      .poll(readConfigs)
      .toEqual({
        claude: { allowAllTools: false, defaultModel: 'claude-sonnet-4-5' },
        opencode: { allowAllTools: false, defaultModel: 'anthropic/claude-sonnet-4-5' },
      })

    // Toggling allowAllTools preserves defaultModel.
    await prefs.getByTestId('agent-allow-all-claude').click()
    await expect
      .poll(readConfigs)
      .toEqual({
        claude: { allowAllTools: true, defaultModel: 'claude-sonnet-4-5' },
        opencode: { allowAllTools: false, defaultModel: 'anthropic/claude-sonnet-4-5' },
      })

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await showAgents(page)

    const startAgentFromCard = async (menuLabel: string) => {
      await expect
        .poll(async () => {
          await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
          const item = page.getByRole('menuitem', { name: 'Start Agent Session' })
          await item.waitFor()
          const enabled = await item.isEnabled()
          if (!enabled) await page.keyboard.press('Escape')
          return enabled
        })
        .toBe(true)
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: menuLabel }).click()
    }

    await startAgentFromCard('Claude Code')
    await waitFor(() => readCalls('claude-calls.jsonl'), (calls) => calls.length === 1, 'claude to start with default model')
    const claudeCall = (await readCalls('claude-calls.jsonl'))[0]
    expect(claudeCall.argv).toContain('--settings')
    expect(claudeCall.argv).toContain('--dangerously-skip-permissions')
    const modelIdx = claudeCall.argv.indexOf('--model')
    expect(modelIdx).toBeGreaterThan(-1)
    expect(claudeCall.argv[modelIdx + 1]).toBe('claude-sonnet-4-5')

    await startAgentFromCard('OpenCode')
    await waitFor(() => readCalls('opencode-calls.jsonl'), (calls) => calls.length === 1, 'opencode to start with default model')
    const opencodeCall = (await readCalls('opencode-calls.jsonl'))[0]
    expect(opencodeCall.argv.filter((arg) => arg === '--standalone')).toHaveLength(1)
    expect(opencodeCall.opencodeConfig).not.toBeNull()
    expect(JSON.parse(opencodeCall.opencodeConfig!)).toEqual({
      plugins: [expect.any(String)],
      model: 'anthropic/claude-sonnet-4-5',
    })

    // Clearing defaultModel preserves allowAllTools, and disabling allowAllTools removes the entry.
    await openAgentPrefs()
    await claudeModelInput.fill('')
    await claudeModelInput.press('Enter')
    await expect
      .poll(readConfigs)
      .toEqual({
        claude: { allowAllTools: true },
        opencode: { allowAllTools: false, defaultModel: 'anthropic/claude-sonnet-4-5' },
      })

    await prefs.getByTestId('agent-allow-all-claude').click()
    await expect
      .poll(readConfigs)
      .toEqual({
        opencode: { allowAllTools: false, defaultModel: 'anthropic/claude-sonnet-4-5' },
      })

    // Reset configs and claude call log cleanly before the next test.
    await opencodeModelInput.fill('')
    await opencodeModelInput.press('Enter')
    await expect.poll(readConfigs).toEqual({})
    await fs.rm(fixture.path('claude-calls.jsonl'), { force: true })
    await page.locator('[data-tab-id^="repo:"]').first().click()
  })

  test('toggles allow all tool calls per agent in Preferences and passes the flag only to configured agents', async () => {
    const readArgs = (file: string) =>
      fs
        .readFile(fixture.path(file), 'utf8')
        .then((text) => text.trim().split('\n').filter(Boolean).map((line) => (JSON.parse(line) as string[] | { argv: string[] })))
        .then((items) => items.map((item) => (Array.isArray(item) ? item : item.argv)))
        .catch(() => [] as string[][])

    const { page } = sharedApp!
    const openAgentPrefs = async () => {
      if (await page.getByRole('tab', { name: 'Preferences' }).count()) await page.getByRole('tab', { name: 'Preferences' }).click()
      else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
      await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: 'Agents', exact: true }).click()
      await page.getByTestId('preferences-agents').waitFor()
    }

    await openAgentPrefs()
    const prefs = page.getByTestId('preferences-agents')
    const agyRow = prefs.locator('[data-testid="agent-config"][data-agent="antigravity"]')
    await agyRow.waitFor()
    expect(await agyRow.innerText()).toContain('Turbo mode')
    expect(await agyRow.innerText()).toContain('--dangerously-skip-permissions')
    const piRow = prefs.locator('[data-testid="agent-config"][data-agent="pi"]')
    expect(await piRow.innerText()).toContain('Always allowed')

    await prefs.getByTestId('agent-allow-all-antigravity').click()
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const result = await window.opengit.invoke<{ agents: { configs: Record<string, { allowAllTools: boolean }> } }>('app.getSettings', [])
          return result.ok ? result.value.agents.configs : {}
        }),
      )
      .toEqual({ antigravity: { allowAllTools: true } })

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await showAgents(page)

    const startAgentFromCard = async (menuLabel: string) => {
      await expect
        .poll(async () => {
          await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
          const item = page.getByRole('menuitem', { name: 'Start Agent Session' })
          await item.waitFor()
          const enabled = await item.isEnabled()
          if (!enabled) await page.keyboard.press('Escape')
          return enabled
        })
        .toBe(true)
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: menuLabel }).click()
    }

    await startAgentFromCard('Antigravity CLI')
    await waitFor(() => readArgs('agy-args.jsonl'), (calls) => calls.length === 1, 'agy to start')
    const agyHooks = JSON.parse(await fs.readFile(path.join(fixture.path('home'), '.gemini', 'config', 'hooks.json'), 'utf8')) as Record<string, unknown>
    expect(agyHooks.opengit).toBeDefined()
    const canonicalDir = await fs.realpath(fixture.dir)
    const agyArgs = (await readArgs('agy-args.jsonl'))[0]
    expect(agyArgs[0]).toBe('--settings')
    const agySettingsParsed =
      process.platform === 'win32'
        ? JSON.parse(await fs.readFile(agyArgs[1], 'utf8'))
        : JSON.parse(agyArgs[1])
    expect(agySettingsParsed).toEqual({
      trustedWorkspaces: expect.arrayContaining([canonicalDir]),
      artifactReviewPolicy: 'always-proceed',
    })
    expect(agyArgs.slice(2)).toEqual(['--dangerously-skip-permissions'])
    // Global ~/.gemini/antigravity-cli/settings.json must never be given artifactReviewPolicy.
    const globalAgySettingsPath = path.join(fixture.path('home'), '.gemini', 'antigravity-cli', 'settings.json')
    if (existsSync(globalAgySettingsPath)) {
      const globalAgy = JSON.parse(await fs.readFile(globalAgySettingsPath, 'utf8')) as Record<string, unknown>
      expect(globalAgy.artifactReviewPolicy).toBeUndefined()
    }

    // Claude Code still has allow-all-tools disabled: started without --dangerously-skip-permissions.
    await startAgentFromCard('Claude Code')
    await waitFor(() => readArgs('claude-calls.jsonl'), (calls) => calls.length === 1, 'claude to start without skip-permissions')
    const firstClaude = (await readArgs('claude-calls.jsonl'))[0]
    expect(firstClaude).toContain('--settings')
    expect(firstClaude).not.toContain('--dangerously-skip-permissions')
    const claudeConfig = JSON.parse(await fs.readFile(path.join(fixture.path('home'), '.claude.json'), 'utf8')) as {
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>
    }
    expect(claudeConfig.projects?.[canonicalDir]?.hasTrustDialogAccepted).toBe(true)

    // Enable allow-all-tools for Claude Code and verify the next session receives --dangerously-skip-permissions.
    await openAgentPrefs()
    await prefs.getByTestId('agent-allow-all-claude').click()
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const result = await window.opengit.invoke<{ agents: { configs: Record<string, { allowAllTools: boolean }> } }>('app.getSettings', [])
          return result.ok ? result.value.agents.configs : {}
        }),
      )
      .toEqual({ antigravity: { allowAllTools: true }, claude: { allowAllTools: true } })

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await showAgents(page)
    await startAgentFromCard('Claude Code')
    await waitFor(() => readArgs('claude-calls.jsonl'), (calls) => calls.length === 2, 'claude to start with skip-permissions')
    const secondClaude = (await readArgs('claude-calls.jsonl'))[1]
    expect(secondClaude).toContain('--settings')
    expect(secondClaude).toContain('--dangerously-skip-permissions')
  })
})

describe('auto-naming and context-menu session rename', () => {
  test('auto-names an unnamed session on its first prompt via Cursor plugin and does not overwrite on subsequent prompts', async () => {
    const gatedCursor = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const file = path.join(process.env.HOME, '.cursor', 'hooks.json')
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { hooks: {} }
const base = { conversation_id: 'cursor-conv-1', generation_id: 'g-1', model: 'auto', cursor_version: '2026.10.22', workspace_roots: [process.cwd()], transcript_path: path.join(process.env.HOME, '.cursor', 'chats', 'cursor-conv-1.jsonl') }
const tell = (event, fields) => {
  for (const hook of config.hooks?.[event] ?? []) {
    const told = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
    if (told.status !== 0 || told.stdout !== '') { console.error('the hook for ' + event + ' failed'); process.exit(4) }
  }
}
tell('sessionStart', { session_id: 'cursor-s-1', is_background_agent: false, composer_mode: 'agent' })
while (!fs.existsSync('prompt1')) spawnSync('sleep', ['0.05'])
tell('beforeSubmitPrompt', { prompt: 'Investigate the agent portal backoffice timeout', attachments: [] })
while (!fs.existsSync('prompt2')) spawnSync('sleep', ['0.05'])
tell('beforeSubmitPrompt', { prompt: 'Follow-up prompt that should not rename', attachments: [] })
tell('stop', { status: 'completed', loop_count: 0 })
setInterval(() => {}, 1000)
`
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'cursor-agent'), gatedCursor)
      await fs.chmod(path.join(f.path('bin'), 'cursor-agent'), 0o755)
      await fs.mkdir(path.join(f.path('home'), '.cursor'), { recursive: true })
    })
    const endpoint = await standInAi(() => '{"sessionName":"Investigate portal timeout"}', 'openai')
    try {
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('graph-row').first().waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)
      await showAgents(page)

      // Pre-install Cursor plugin so no modal interrupts starting the session.
      await page.getByTestId('agent-plugins').click()
      const pluginRow = page.getByTestId('agent-plugins-popover').locator('[data-plugin="cursor"]')
      await pluginRow.getByRole('button', { name: 'Install' }).click()
      await expect.poll(() => pluginRow.getAttribute('data-installed')).toBe('true')
      await page.keyboard.press('Escape')

      // Start Cursor without an initial prompt from the worktree card menu.
      const card = page.getByTestId('agent-card').first()
      await card.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: 'Cursor' }).click()

      const row = card.getByTestId('agent-session')
      await expect.poll(() => row.getAttribute('data-activity'), { timeout: 20_000 }).toBe('ready')
      expect(await row.getByTestId('agent-session-name').count()).toBe(0)

      // First prompt triggers AI session naming and updates both the card and terminal tab.
      await fs.writeFile(path.join(fixture.dir, 'prompt1'), '')
      await expect.poll(() => row.getByTestId('agent-session-name').innerText(), { timeout: 15_000 }).toBe('Investigate portal timeout')
      await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('Investigate portal timeout')
      expect(await page.getByTestId('terminal-tab').first().innerText()).not.toContain('Cursor · ')
      expect(await page.getByTestId('terminal-tab').first().getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('cursor')
      expect(await page.getByTestId('terminal-tab').first().getByTestId('agent-harness-icon').getAttribute('data-tip')).toBe('Cursor')
      expect(endpoint.asked).toHaveLength(1)

      // Second prompt updates status/activity but keeps the first prompt's session name.
      await fs.writeFile(path.join(fixture.dir, 'prompt2'), '')
      await expect.poll(() => row.getByTestId('agent-session-state').innerText()).toBe('Done')
      expect(await row.getByTestId('agent-session-name').innerText()).toBe('Investigate portal timeout')
      expect(endpoint.asked).toHaveLength(1)
    } finally {
      await app?.close()
      app = null
      await endpoint.close()
    }
  })

  test('renames live and paused sessions via right-click context menu and persists across restarts', async () => {
    const promptGatedClaude = `#!/usr/bin/env node
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const settingsIndex = args.indexOf('--settings')
const resumeIndex = args.indexOf('--resume')
const sessionId = resumeIndex >= 0 ? args[resumeIndex + 1] : 'claude-rename-1'
const settings = settingsIndex >= 0 ? JSON.parse(fs.readFileSync(args[settingsIndex + 1], 'utf8')) : { hooks: {} }
const tell = (event, fields) => {
  for (const entry of settings.hooks?.[event] ?? []) for (const hook of entry.hooks ?? []) {
    spawnSync(hook.command, hook.args ?? [], {
      input: JSON.stringify({ hook_event_name: event, session_id: sessionId, cwd: process.cwd(), ...fields }),
      encoding: 'utf8',
    })
  }
}
tell('SessionStart', { source: resumeIndex >= 0 ? 'resume' : 'startup' })
if (resumeIndex < 0) {
  while (!fs.existsSync('send-prompt')) spawnSync('sleep', ['0.05'])
  tell('UserPromptSubmit', { prompt: 'Should not re-name cleared session' })
}
setInterval(() => {}, 1000)
`
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), promptGatedClaude)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    const data = fixture.path('data')
    await fs.mkdir(data, { recursive: true })
    const savedFile = path.join(data, 'saved-agent-sessions.json')
    const readSaved = () =>
      fs
        .readFile(savedFile, 'utf8')
        .then((text) => JSON.parse(text) as { agentId: string; sessionId: string; sessionName?: string }[])
        .catch(() => [])

    app = await launchApp({ userDataDir: data, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()
    await showAgents(app.page)

    // Start Claude without an initial prompt.
    const card = app.page.getByTestId('agent-card').first()
    await card.getByRole('button', { name: 'Worktree actions' }).click()
    await app.page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await app.page.getByRole('menuitem', { name: 'Claude Code' }).click()

    const row = card.getByTestId('agent-session')
    await expect.poll(() => row.innerText().catch(() => ''), { timeout: 20_000 }).toContain('Ready')
    await waitFor(readSaved, (list) => list.length === 1, 'session id to be persisted')

    // Right-click the live session row: shows session actions, not the parent worktree menu.
    await row.click({ button: 'right' })
    await app.page.getByRole('menuitem', { name: 'Rename session…' }).waitFor()
    expect(await app.page.getByRole('menuitem', { name: 'Start Agent Session' }).count()).toBe(0)
    await app.page.getByRole('menuitem', { name: 'Rename session…' }).click()

    const renameDialog = app.page.getByRole('dialog', { name: 'Rename session' })
    await renameDialog.getByLabel('Session name', { exact: true }).fill('Custom investigation')
    await renameDialog.getByRole('button', { name: 'Rename session' }).click()

    await expect.poll(() => row.getByTestId('agent-session-name').innerText()).toBe('Custom investigation')
    await expect.poll(() => app!.page.getByTestId('terminal-tab').first().innerText()).toContain('Custom investigation')
    expect(await app!.page.getByTestId('terminal-tab').first().innerText()).not.toContain('Claude Code · ')
    expect(await app!.page.getByTestId('terminal-tab').first().getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('claude')
    await waitFor(readSaved, (list) => list[0]?.sessionName === 'Custom investigation', 'renamed session to persist')

    // Clearing the name via context menu removes the display name and prevents subsequent auto-naming.
    await row.click({ button: 'right' })
    await app.page.getByRole('menuitem', { name: 'Rename session…' }).click()
    const clearDialog = app.page.getByRole('dialog', { name: 'Rename session' })
    await clearDialog.getByLabel('Session name', { exact: true }).fill('')
    await clearDialog.getByRole('button', { name: 'Rename session' }).click()
    await expect.poll(() => row.getByTestId('agent-session-name').count()).toBe(0)
    await waitFor(readSaved, (list) => list.length === 1 && list[0]?.sessionName === undefined, 'cleared sessionName to persist')

    await fs.writeFile(path.join(fixture.dir, 'send-prompt'), '')
    await expect.poll(() => row.getByTestId('agent-session-state').innerText()).toContain('On: Should not re-name cleared session')
    expect(await row.getByTestId('agent-session-name').count()).toBe(0)

    // Hard restart so the session becomes a paused saved session.
    await crashApp(app)
    app = null

    app = await launchApp({ userDataDir: data, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await showAgents(app.page)

    const pausedRow = app.page.getByTestId('agent-card').first().getByTestId('agent-session-paused')
    await pausedRow.waitFor()
    await pausedRow.click({ button: 'right' })
    await app.page.getByRole('menuitem', { name: 'Rename session…' }).click()
    const pausedDialog = app.page.getByRole('dialog', { name: 'Rename session' })
    await pausedDialog.getByLabel('Session name', { exact: true }).fill('Resumed audit')
    await pausedDialog.getByRole('button', { name: 'Rename session' }).click()

    await expect.poll(() => pausedRow.getByTestId('agent-session-name').innerText()).toBe('Resumed audit')
    await waitFor(readSaved, (list) => list[0]?.sessionName === 'Resumed audit', 'paused session rename to persist')

    // Resuming preserves the renamed session name on the live row and terminal tab.
    await pausedRow.click()
    const resumedRow = app.page.getByTestId('agent-card').first().getByTestId('agent-session')
    await expect.poll(() => resumedRow.getByTestId('agent-session-name').innerText(), { timeout: 20_000 }).toBe('Resumed audit')
    await expect.poll(() => app!.page.getByTestId('terminal-tab').first().innerText()).toContain('Resumed audit')
    expect(await app!.page.getByTestId('terminal-tab').first().innerText()).not.toContain('Claude Code · ')
    expect(await app!.page.getByTestId('terminal-tab').first().getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('claude')
  })

  test('preserves another worktree session when removing its host worktree, cancelling removal, or failing removal', async () => {
    const perWorktreeClaude = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const settingsIndex = args.indexOf('--settings')
const resumeIndex = args.indexOf('--resume')
const sessionId = resumeIndex >= 0 ? args[resumeIndex + 1] : 'claude-' + path.basename(process.cwd())
if (settingsIndex >= 0) {
  const settings = JSON.parse(fs.readFileSync(args[settingsIndex + 1], 'utf8'))
  for (const entry of settings.hooks?.SessionStart ?? []) for (const hook of entry.hooks ?? []) {
    spawnSync(hook.command, hook.args ?? [], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: resumeIndex >= 0 ? 'resume' : 'startup', session_id: sessionId, cwd: process.cwd() }),
      encoding: 'utf8',
    })
  }
}
setInterval(() => {}, 1000)
`
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), perWorktreeClaude)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })
    const data = fixture.path('data')
    await fs.mkdir(data, { recursive: true })
    const savedFile = path.join(data, 'saved-agent-sessions.json')
    const readSaved = () =>
      fs
        .readFile(savedFile, 'utf8')
        .then((text) => JSON.parse(text) as { agentId: string; sessionId: string; cwd: string }[])
        .catch(() => [])

    app = await launchApp({ userDataDir: data, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    const startClaudeInWorktree = async (branchName: string) => {
      await page.getByTestId('start-agent-session').click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('Coding agent', { exact: true }).selectOption('claude')
      await dialog.getByTestId('session-new-branch').fill(branchName)
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
    }

    // Create worktree A with a session (switches automatically to wt-a).
    await startClaudeInWorktree('wt-a')
    const wtA = await worktreeOf(fixture, 'wt-a')
    const cardA = cardOf(page, wtA)
    await cardA.waitFor()
    await expect.poll(() => tabOf(page, wtA).getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => cardA.getByTestId('agent-session').innerText().catch(() => ''), { timeout: 20_000 }).toContain('Ready')

    // Disable automatic worktree switching so wt-b is hosted in wt-a's store without switching away from wt-a.
    await page.evaluate(() => window.opengit.invoke('app.updateSettings', [{ agents: { switchWorktreeOnSessionStart: false } }]))

    // While worktree A is active, create worktree B with a session so its terminal is hosted in A's store.
    await startClaudeInWorktree('wt-b')
    const wtB = await worktreeOf(fixture, 'wt-b')
    const cardB = cardOf(page, wtB)
    await cardB.waitFor()
    await expect.poll(() => cardB.getByTestId('agent-session').innerText().catch(() => ''), { timeout: 20_000 }).toContain('Ready')
    expect(await page.getByTestId('terminal-tab').count()).toBe(1)
    expect(await page.getByTestId('terminal-tab').first().innerText()).toContain('wt-a')

    await waitFor(
      readSaved,
      (list) => list.some((s) => s.sessionId === 'claude-wt-a' && s.cwd === wtA) && list.some((s) => s.sessionId === 'claude-wt-b' && s.cwd === wtB),
      'both worktree sessions to be saved',
    )

    // Cancelling "Remove this worktree" on wt-b must leave wt-b's live session untouched.
    await cardB.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
    expect(await cardB.getByTestId('agent-session').getAttribute('data-running')).toBe('true')
    expect((await readSaved()).some((s) => s.sessionId === 'claude-wt-b' && s.cwd === wtB)).toBe(true)

    // Removing host worktree wt-a must re-home wt-b's live session instead of killing and losing it.
    await cardA.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Remove worktree' }).click()
    await waitFor(() => worktreeCount(fixture), (count) => count === 2, 'wt-a to be removed')
    await expect.poll(() => cardA.count()).toBe(0)
    // Main's terminal list must not display wt-b's re-homed background terminal.
    expect(await page.getByTestId('terminal-tab').count()).toBe(0)

    expect(await cardB.getByTestId('agent-session').getAttribute('data-running')).toBe('true')
    await waitFor(
      readSaved,
      (list) => !list.some((s) => s.cwd === wtA) && list.some((s) => s.sessionId === 'claude-wt-b' && s.cwd === wtB),
      'wt-b session to remain saved after removing wt-a',
    )

    // Clicking wt-b's session opens wt-b and adopts its surviving live terminal.
    await cardB.getByTestId('agent-session').click()
    await expect.poll(() => tabOf(page, wtB).getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('wt-b')
    expect(await page.getByTestId('terminal-tab').first().innerText()).not.toContain('Claude Code · ')
    expect(await page.getByTestId('terminal-tab').first().getByTestId('agent-harness-icon').getAttribute('data-agent-id')).toBe('claude')

    // Failing to remove wt-b (untracked file without force) must preserve its session as Paused.
    await fs.writeFile(path.join(wtB, 'pending.txt'), 'uncommitted change\n')
    await cardB.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Remove worktree' }).click()
    await page.getByRole('alert').filter({ hasText: 'Remove worktree failed' }).waitFor()

    await expect.poll(() => cardB.getByTestId('agent-session-paused').count()).toBe(1)
    await waitFor(
      readSaved,
      (list) => list.some((s) => s.sessionId === 'claude-wt-b' && s.cwd === wtB),
      'wt-b session to be preserved as paused after failed removal',
    )
  })
})

describe('pinning worktrees in the Agents view', () => {
  test('pins and unpins worktrees to the top, persists across worktree switches and restarts, and prunes removed worktrees', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const realRoot = await fs.realpath(fixture.root)
    const mainPath = await fs.realpath(fixture.dir)
    const wtA = path.join(realRoot, 'repo.worktrees', 'wt-a')
    const wtB = path.join(realRoot, 'repo.worktrees', 'wt-b')
    await fs.mkdir(path.dirname(wtA), { recursive: true })
    fixture.git(['worktree', 'add', '-b', 'wt-a', wtA])
    fixture.git(['worktree', 'add', '-b', 'wt-b', wtB])

    const userDataDir = fixture.path('profile')
    await fs.mkdir(userDataDir, { recursive: true })

    const cardPaths = async (page: Page): Promise<string[]> =>
      page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout') ?? ''))

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()
    await showAgents(app.page)

    await expect.poll(() => app!.page.getByTestId('agent-card').count()).toBe(3)
    expect(await cardPaths(app.page)).toEqual([mainPath, wtA, wtB])

    // Main is always pinned to the top and cannot be unpinned via card button or actions menu.
    expect(await cardOf(app.page, mainPath).getAttribute('data-pinned')).toBe('true')
    expect(await cardOf(app.page, mainPath).getByTestId('agent-card-pin-fixed').count()).toBe(1)
    expect(await cardOf(app.page, mainPath).getByTestId('agent-card-pin').count()).toBe(0)
    expect(await app.page.locator('[data-testid="agents-view"] [role="separator"]').count()).toBe(1)
    await cardOf(app.page, mainPath).getByRole('button', { name: 'Worktree actions' }).click()
    await app.page.getByRole('menuitem', { name: 'Add to chat' }).waitFor()
    expect(await app.page.getByRole('menuitem', { name: 'Pin to top' }).count()).toBe(0)
    expect(await app.page.getByRole('menuitem', { name: 'Unpin from top' }).count()).toBe(0)
    await app.page.keyboard.press('Escape')

    // Pin wt-b via its actions menu; main stays pinned first.
    await cardOf(app.page, wtB).getByRole('button', { name: 'Worktree actions' }).click()
    await app.page.getByRole('menuitem', { name: 'Pin to top' }).click()
    await expect.poll(() => cardPaths(app!.page)).toEqual([mainPath, wtB, wtA])
    expect(await cardOf(app.page, wtB).getAttribute('data-pinned')).toBe('true')
    expect(await app.page.locator('[data-testid="agents-view"] [role="separator"]').count()).toBe(1)

    // Pin wt-a via its card pin button; all cards are pinned so separator hides, and order [main, wt-b, wt-a] is preserved.
    await cardOf(app.page, wtA).hover()
    await cardOf(app.page, wtA).getByTestId('agent-card-pin').click()
    await expect.poll(() => cardPaths(app!.page)).toEqual([mainPath, wtB, wtA])
    expect(await cardOf(app.page, wtA).getAttribute('data-pinned')).toBe('true')
    expect(await app.page.locator('[data-testid="agents-view"] [role="separator"]').count()).toBe(0)

    // Switching the active checkout to wt-a preserves the pinned order across worktrees of the same repo.
    await openFromCard(app.page, wtA)
    await expect.poll(() => cardPaths(app!.page)).toEqual([mainPath, wtB, wtA])

    // Restarting with the same userDataDir restores the pinned worktrees.
    await app.close()
    app = null
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    await app.page.getByTestId('repo-view').waitFor()
    await showAgents(app.page)
    await expect.poll(() => cardPaths(app!.page)).toEqual([mainPath, wtB, wtA])

    // Unpin wt-b via its card pin button; main and wt-a remain pinned above wt-b.
    await cardOf(app.page, wtB).getByTestId('agent-card-pin').click()
    await expect.poll(() => cardPaths(app!.page)).toEqual([mainPath, wtA, wtB])
    expect(await cardOf(app.page, wtB).getAttribute('data-pinned')).toBeNull()
    expect(await app.page.locator('[data-testid="agents-view"] [role="separator"]').count()).toBe(1)

    // Removing pinned wt-a cleans up its pinned entry while keeping main pinned above wt-b.
    await cardOf(app.page, wtA).getByRole('button', { name: 'Worktree actions' }).click()
    await app.page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
    await app.page.getByRole('dialog').getByRole('button', { name: 'Remove worktree' }).click()
    await waitFor(() => worktreeCount(fixture), (count) => count === 2, 'wt-a to be removed')
    await expect.poll(() => cardPaths(app!.page)).toEqual([mainPath, wtB])
    expect(await app.page.locator('[data-testid="agents-view"] [role="separator"]').count()).toBe(1)
  })
})

describe('worktree filter persistence', () => {
  test('preserves the selected worktree filter when switching worktrees', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('main-dirty.txt', 'uncommitted\n')
    })
    const dirtyPath = fixture.path('repo.worktrees/wt-dirty')
    const cleanPath = fixture.path('repo.worktrees/wt-clean')
    fixture.git(['worktree', 'add', '-b', 'wt-dirty', dirtyPath])
    fixture.git(['worktree', 'add', '-b', 'wt-clean', cleanPath])
    await fs.writeFile(path.join(dirtyPath, 'dirty.txt'), 'uncommitted\n')

    const realMain = await fs.realpath(fixture.dir)
    const realDirty = await fs.realpath(dirtyPath)
    const realClean = await fs.realpath(cleanPath)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)

    const filterBtn = page.getByTestId('agents-filter')
    const filterTo = async (name: string) => {
      await filterBtn.click()
      await page.getByRole('menuitem', { name }).click()
    }

    await filterTo('With changes')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
    expect(await page.getByTestId('agent-card-count').innerText()).toBe('2/3')
    await cardOf(page, realMain).waitFor()
    await cardOf(page, realDirty).waitFor()
    expect(await cardOf(page, realClean).count()).toBe(0)
    expect(await filterBtn.getAttribute('data-tip')).toBe('With changes')
    expect(await filterBtn.getAttribute('class')).toContain('og-btn--on')

    // Switching worktrees preserves the "With changes" filter.
    await cardOf(page, realDirty).click()
    await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe('worktree: wt-dirty')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
    expect(await filterBtn.getAttribute('data-tip')).toBe('With changes')
    expect(await filterBtn.getAttribute('class')).toContain('og-btn--on')
    expect(await page.getByTestId('agent-card-count').innerText()).toBe('2/3')
    expect(await cardOf(page, realClean).count()).toBe(0)

    // Switching back to main preserves the "This checkout" filter and updates the visible checkout to main.
    await filterTo('This checkout')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    expect(await page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(realDirty)

    await page.getByTestId('toolbar-worktree-close').click()
    await expect.poll(() => page.getByTestId('toolbar-worktree').count()).toBe(0)
    await expect.poll(() => page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(realMain)
    expect(await page.getByTestId('agent-card').count()).toBe(1)
    expect(await filterBtn.getAttribute('data-tip')).toBe('This checkout')
    expect(await filterBtn.getAttribute('class')).toContain('og-btn--on')

    // Switching left panel to List and back to Agents also preserves the filter.
    await page.getByRole('radio', { name: 'List' }).click()
    await showAgents(page)
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    expect(await page.getByTestId('agent-card').getAttribute('data-checkout')).toBe(realMain)
    expect(await filterBtn.getAttribute('data-tip')).toBe('This checkout')
  })
})

describe('severity-aware badges and needs attention filter', () => {
  test('orders badges by severity, hides ignored artifacts unless toggled, configures patterns, and sorts/filters settled worktrees', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    const wtAllThree = fixture.path('repo.worktrees/wt-all-three')
    const wtIgnoredOnly = fixture.path('repo.worktrees/wt-ignored-only')
    const wtUnmerged = fixture.path('repo.worktrees/wt-unmerged')
    const wtSettled = fixture.path('repo.worktrees/wt-settled')

    fixture.git(['worktree', 'add', '-b', 'feat-all-three', wtAllThree])
    fixture.git(['worktree', 'add', '-b', 'feat-ignored-only', wtIgnoredOnly])
    fixture.git(['worktree', 'add', '-b', 'feat-unmerged', wtUnmerged])
    fixture.git(['worktree', 'add', '-b', 'feat-settled', wtSettled])

    // wt-all-three: 1 unpushed commit, 1 tracked change, 1 non-ignored untracked, and 1 ignored artifact
    await fs.writeFile(path.join(wtAllThree, 'committed.txt'), 'committed\n')
    fixture.gitIn(wtAllThree, ['add', 'committed.txt'])
    fixture.gitIn(wtAllThree, ['commit', '-m', 'Local commit'])
    await fs.writeFile(path.join(wtAllThree, 'README.md'), '# modified\n')
    await fs.writeFile(path.join(wtAllThree, 'notes.md'), 'note\n')
    await fs.mkdir(path.join(wtAllThree, '.venv', 'bin'), { recursive: true })
    await fs.writeFile(path.join(wtAllThree, '.venv', 'bin', 'python'), '#!/bin/sh\n')

    // wt-ignored-only: only node_modules/ untracked files -> settled (No changes) and no badge by default
    await fs.mkdir(path.join(wtIgnoredOnly, 'node_modules', 'pkg'), { recursive: true })
    await fs.writeFile(path.join(wtIgnoredOnly, 'node_modules', 'pkg', 'index.js'), 'export {}\n')

    // wt-settled: committed work genuinely merged into main before pushing main -> settled (Merged into main)
    await fs.writeFile(path.join(wtSettled, 'settled.txt'), 'settled work\n')
    fixture.gitIn(wtSettled, ['add', 'settled.txt'])
    fixture.gitIn(wtSettled, ['commit', '-m', 'Merged feature commit'])
    fixture.git(['merge', '--no-ff', 'feat-settled', '-m', 'Merge feat-settled'])

    // wt-unmerged: committed work pushed to a local bare remote so unpushed=0, clean tree, but unmerged into main
    const remoteDir = fixture.path('remote.git')
    await fs.mkdir(remoteDir, { recursive: true })
    fixture.gitIn(remoteDir, ['init', '--bare', '-b', 'main'])
    fixture.git(['remote', 'add', 'origin', remoteDir])
    fixture.git(['push', '-u', 'origin', 'main'])
    fixture.gitIn(remoteDir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    fixture.git(['fetch', 'origin'])
    fixture.git(['remote', 'set-head', 'origin', 'main'])

    await fs.writeFile(path.join(wtUnmerged, 'unmerged.txt'), 'branch work\n')
    fixture.gitIn(wtUnmerged, ['add', 'unmerged.txt'])
    fixture.gitIn(wtUnmerged, ['commit', '-m', 'Pushed branch commit'])
    fixture.gitIn(wtUnmerged, ['push', '-u', 'origin', 'feat-unmerged'])

    const realMain = await fs.realpath(fixture.dir)
    const realAllThree = await fs.realpath(wtAllThree)
    const realIgnoredOnly = await fs.realpath(wtIgnoredOnly)
    const realUnmerged = await fs.realpath(wtUnmerged)
    const realSettled = await fs.realpath(wtSettled)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(5)

    // 1. Severity badge ordering on wt-all-three: unpushed -> tracked -> untracked
    const allThreeCard = cardOf(page, realAllThree)
    await expect
      .poll(async () => allThreeCard.locator('[data-testid^="worktree-badge-"]').evaluateAll((els) => els.map((el) => el.textContent)))
      .toEqual(['↑1', '1 changed', '+1 untracked'])

    // 2. Ignored-only worktree shows NO pending-change badge by default, is settled, and shows explicit merged/clean indicators
    const ignoredCard = cardOf(page, realIgnoredOnly)
    const mainCard = cardOf(page, realMain)
    const settledCard = cardOf(page, realSettled)
    const unmergedCard = cardOf(page, realUnmerged)
    expect(await ignoredCard.getByTestId('agent-card-changes').count()).toBe(0)
    expect(await ignoredCard.getAttribute('data-settled')).toBe('true')
    expect(await mainCard.getAttribute('data-settled')).toBe('true')
    expect(await settledCard.getAttribute('data-settled')).toBe('true')
    expect(await allThreeCard.getAttribute('data-settled')).toBeNull()
    expect(await unmergedCard.getAttribute('data-settled')).toBeNull()

    expect(await settledCard.getByTestId('worktree-settled-merged').innerText()).toBe('Merged into main')
    expect(await ignoredCard.getByTestId('worktree-settled-unchanged').innerText()).toBe('No changes')
    expect(await ignoredCard.getByTestId('worktree-settled-merged').count()).toBe(0)
    expect(await mainCard.getByTestId('worktree-settled-clean').innerText()).toBe('Clean')
    expect(await allThreeCard.locator('[data-testid^="worktree-settled-"]').count()).toBe(0)
    expect(await unmergedCard.locator('[data-testid^="worktree-settled-"]').count()).toBe(0)

    // 3. Main stays pinned at the top; attention worktrees sort above settled worktrees with collapsible smart groups
    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
      .toEqual([realMain, realAllThree, realUnmerged, realIgnoredOnly, realSettled])
    expect(await page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (2)')
    expect(await page.getByTestId('agents-settled-group').innerText()).toBe('Settled (2)')

    // Collapsing the Settled group hides settled cards without hiding pinned main or attention cards,
    // and persists across List <-> Agents switches and across worktrees of the same repository.
    await page.getByTestId('agents-settled-group').click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)
    expect(await page.getByTestId('agents-settled-group').getAttribute('aria-expanded')).toBe('false')

    await page.getByRole('radio', { name: 'List' }).click()
    await page.locator('[data-section="local"]').waitFor()
    await showAgents(page)
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)
    expect(await page.getByTestId('agents-settled-group').getAttribute('aria-expanded')).toBe('false')

    await cardOf(page, realUnmerged).dblclick()
    await page.locator(`[data-tab-id="repo:${realUnmerged}"][aria-selected="true"]`).waitFor()
    await page.getByTestId('agents-settled-group').waitFor()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)
    expect(await page.getByTestId('agents-settled-group').getAttribute('aria-expanded')).toBe('false')

    await page.getByTestId('agents-settled-group').click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(5)

    // 4. "Needs attention (2)" filter pill filters to only worktrees needing attention
    const attentionChip = page.getByTestId('agents-attention-filter')
    expect(await attentionChip.innerText()).toBe('Needs attention (2)')
    await attentionChip.click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
    expect(await page.getByTestId('agent-card-count').innerText()).toBe('2/5')
    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
      .toEqual([realAllThree, realUnmerged])
    // Click again to clear filter
    await attentionChip.click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(5)

    // 5. "Show ignored artifacts" toggle reveals ignored files in untracked badges
    const showIgnoredBtn = page.getByTestId('agents-show-ignored')
    await showIgnoredBtn.click()
    await expect.poll(() => ignoredCard.getByTestId('worktree-badge-untracked').innerText()).toBe('+1 untracked')
    await expect.poll(() => allThreeCard.getByTestId('worktree-badge-untracked').innerText()).toBe('+2 untracked')
    await showIgnoredBtn.click()
    await expect.poll(() => ignoredCard.getByTestId('agent-card-changes').count()).toBe(0)
    await expect.poll(() => allThreeCard.getByTestId('worktree-badge-untracked').innerText()).toBe('+1 untracked')

    // 6. Configurable ignored patterns in Preferences
    await page.getByTestId('agents-filter').click()
    await page.getByRole('menuitem', { name: 'Configure ignored patterns…' }).click()
    const patternsInput = page.getByTestId('agent-ignored-artifacts')
    await patternsInput.waitFor()
    await patternsInput.fill('.venv/\n*.md')
    await page.getByRole('heading', { name: 'Agents' }).click()
    await page.getByTestId('agent-ignored-artifacts-reset').waitFor()

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await showAgents(page)
    // Now node_modules/ is no longer ignored (wt-ignored-only needs attention!), while notes.md in wt-all-three IS ignored
    await expect.poll(() => ignoredCard.getByTestId('worktree-badge-untracked').innerText(), { timeout: 15_000 }).toBe('+1 untracked')
    await expect.poll(() => ignoredCard.getByTestId('worktree-settled-unchanged').count()).toBe(0)
    await expect.poll(() => ignoredCard.getByTestId('worktree-settled-merged').count()).toBe(0)
    await expect.poll(() => allThreeCard.getByTestId('worktree-badge-untracked').count()).toBe(0)
    await expect.poll(() => attentionChip.innerText()).toBe('Needs attention (3)')
  })

  test('shows the Settled group even when all unpinned worktrees are settled and another checkout is pinned', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    const wtMergedOne = fixture.path('repo.worktrees/wt-merged-one')
    const wtMergedTwo = fixture.path('repo.worktrees/wt-merged-two')
    fixture.git(['worktree', 'add', '-b', 'feat-merged-one', wtMergedOne])
    fixture.git(['worktree', 'add', '-b', 'feat-merged-two', wtMergedTwo])

    await fs.writeFile(path.join(wtMergedOne, 'one.txt'), 'one\n')
    fixture.gitIn(wtMergedOne, ['add', 'one.txt'])
    fixture.gitIn(wtMergedOne, ['commit', '-m', 'Merged work one'])
    fixture.git(['merge', '--no-ff', 'feat-merged-one', '-m', 'Merge feat-merged-one'])

    await fs.writeFile(path.join(wtMergedTwo, 'two.txt'), 'two\n')
    fixture.gitIn(wtMergedTwo, ['add', 'two.txt'])
    fixture.gitIn(wtMergedTwo, ['commit', '-m', 'Merged work two'])
    fixture.git(['merge', '--no-ff', 'feat-merged-two', '-m', 'Merge feat-merged-two'])

    const realMain = await fs.realpath(fixture.dir)
    const realMergedOne = await fs.realpath(wtMergedOne)
    const realMergedTwo = await fs.realpath(wtMergedTwo)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)
    expect(await cardOf(page, realMain).getAttribute('data-pinned')).toBe('true')
    await expect.poll(() => page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (0)')
    await expect.poll(() => page.getByTestId('agents-settled-group').innerText()).toBe('Settled (2)')
    expect(await page.getByTestId('agents-attention-group').count()).toBe(0)
    expect(await page.getByTestId('agents-running-group').count()).toBe(0)
    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
      .toEqual([realMain, realMergedOne, realMergedTwo])

    // Collapsing Settled hides the two settled cards while keeping the pinned main card visible.
    await page.getByTestId('agents-settled-group').click()
    expect(await page.getByTestId('agents-settled-group').getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(1)
    expect(await cardOf(page, realMain).isVisible()).toBe(true)

    // Expanding Settled reveals all three cards again.
    await page.getByTestId('agents-settled-group').click()
    expect(await page.getByTestId('agents-settled-group').getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)
  })

  test('places a clean worktree with a running agent in a Running group rather than Settled or Needs attention', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const startedFile = fixture.path('agent-started')
    const stopFile = fixture.path('stop-agent')
    const agent = fixture.path('clean-running-agent')
    await fs.writeFile(
      agent,
      [
        '#!/bin/sh',
        `printf started > ${JSON.stringify(startedFile)}`,
        `while [ ! -f ${JSON.stringify(stopFile)} ]; do sleep 0.05; done`,
        '',
      ].join('\n'),
    )
    await fs.chmod(agent, 0o755)

    const wtOther = fixture.path('repo.worktrees/wt-other')
    fixture.git(['worktree', 'add', '-b', 'feat-other', wtOther])
    const realMain = await fs.realpath(fixture.dir)
    const realOther = await fs.realpath(wtOther)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Start the clean running agent in a new worktree (no files created inside the worktree).
    const dialog = await askForAgent(page, `${agent}; exit`)
    await dialog.getByTestId('session-new-branch').fill('wt-running')
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const wtRunning = await worktreeOf(fixture, 'wt-running')
    await waitFor(() => exists(startedFile), (ready) => ready, 'the clean running agent to start')

    const runningCard = cardOf(page, wtRunning)
    const mainCard = cardOf(page, realMain)
    const otherCard = cardOf(page, realOther)
    await runningCard.waitFor()

    // 1. Running with 0 changed files: neither settled nor needs attention.
    await expect.poll(() => page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')
    expect(await page.getByTestId('agents-settled-group').innerText()).toBe('Settled (1)')
    expect(await page.getByTestId('agents-attention-group').count()).toBe(0)
    expect(await runningCard.getAttribute('data-settled')).toBeNull()
    expect(await mainCard.getAttribute('data-settled')).toBe('true')
    expect(await otherCard.getAttribute('data-settled')).toBe('true')

    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
      .toEqual([realMain, wtRunning, realOther])

    const attentionChip = page.getByTestId('agents-attention-filter')
    expect(await attentionChip.innerText()).toBe('Needs attention (0)')
    await attentionChip.click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(0)
    await attentionChip.click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)

    // Collapsing Settled keeps pinned main and the running worktree visible.
    await page.getByTestId('agents-settled-group').click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
    expect(await runningCard.isVisible()).toBe(true)
    await page.getByTestId('agents-settled-group').click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)

    // Worktree removal warns that a running AI agent session will be closed.
    await runningCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
    const removeDialog = page.getByRole('dialog')
    await expect.poll(() => removeDialog.innerText()).toContain('An AI agent session is currently running in this worktree and will be closed.')
    await removeDialog.getByRole('button', { name: 'Cancel' }).click()

    // 2. Dirtying wt-other populates Needs attention -> Running (main remains pinned at top).
    await fs.writeFile(path.join(wtOther, 'wip.txt'), 'wip\n')
    await expect.poll(() => page.getByTestId('agents-attention-group').innerText(), { timeout: 15_000 }).toBe('Needs attention (1)')
    expect(await page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')
    expect(await page.getByTestId('agents-settled-group').count()).toBe(0)
    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
      .toEqual([realMain, realOther, wtRunning])

    await page.getByTestId('agents-running-group').click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(2)
    await page.getByTestId('agents-running-group').click()
    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(3)

    // 3. Once the agent exits with 0 changed files, the worktree settles into Settled.
    await fs.writeFile(stopFile, '')
    await expect.poll(() => page.getByTestId('agents-running-group').count(), { timeout: 15_000 }).toBe(0)
    await expect.poll(() => page.getByTestId('agents-settled-group').innerText()).toBe('Settled (1)')
    expect(await runningCard.getAttribute('data-settled')).toBe('true')
    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
      .toEqual([realMain, realOther, wtRunning])
  })

  describe('clean worktree Done/Settled smart grouping', () => {
    let fixture!: Fixture
    let sharedApp: LaunchedApp | null = null
    let realMain!: string
    let realUnchanged!: string
    let realAttention!: string
    let realDone!: string
    let wtUnchanged!: string

    beforeAll(async () => {
      fixture = await createFixture(async (f) => {
        await f.write('README.md', '# demo\n')
        f.commit('First', '2026-11-01T10:00:00Z')
        await fs.mkdir(f.path('home'), { recursive: true })
        await fs.mkdir(f.path('bin'), { recursive: true })
      })

      const triggerRoot = fixture.root
      const standInClaude = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const settingsIndex = args.indexOf('--settings')
const settings = settingsIndex >= 0 ? JSON.parse(fs.readFileSync(args[settingsIndex + 1], 'utf8')) : { hooks: {} }
const tag = path.basename(process.cwd())
const sessionId = 'claude-' + tag
const tell = (event, fields) => {
  for (const entry of settings.hooks?.[event] ?? []) for (const hook of entry.hooks ?? []) {
    spawnSync(hook.command, hook.args ?? [], {
      input: JSON.stringify({ hook_event_name: event, session_id: sessionId, cwd: process.cwd(), ...fields }),
      encoding: 'utf8',
    })
  }
}
tell('SessionStart', { source: 'startup' })
const workingFile = path.join(${JSON.stringify(triggerRoot)}, 'go-' + tag + '-working')
const doneFile = path.join(${JSON.stringify(triggerRoot)}, 'go-' + tag + '-done')
const workingAgainFile = path.join(${JSON.stringify(triggerRoot)}, 'go-' + tag + '-working-again')
const endFile = path.join(${JSON.stringify(triggerRoot)}, 'go-' + tag + '-end')
let step = 0
setInterval(() => {
  if (step === 0 && fs.existsSync(workingFile)) {
    step = 1
    tell('UserPromptSubmit', { prompt: tag === 'wt-unchanged' ? 'Investigate failed release action' : 'Check settled grouping' })
  } else if (step === 1 && fs.existsSync(doneFile)) {
    step = 2
    tell('Stop', { last_assistant_message: tag === 'wt-unchanged' ? 'Proposed a solution. Shall I apply it?' : 'All done.' })
  } else if (step === 2 && fs.existsSync(workingAgainFile)) {
    step = 3
    tell('UserPromptSubmit', { prompt: 'Follow-up task' })
  } else if (fs.existsSync(endFile)) {
    tell('SessionEnd', { reason: 'logout' })
    process.exit(0)
  }
}, 50)
`
      await fs.writeFile(path.join(fixture.path('bin'), 'claude'), standInClaude)
      await fs.chmod(path.join(fixture.path('bin'), 'claude'), 0o755)

      wtUnchanged = fixture.path('repo.worktrees/wt-unchanged')
      fixture.git(['worktree', 'add', '-b', 'feat-unchanged', wtUnchanged])

      realMain = await fs.realpath(fixture.dir)
      realUnchanged = await fs.realpath(wtUnchanged)

      sharedApp = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
      await sharedApp.page.getByTestId('repo-view').waitFor()
      await sharedApp.page.getByTestId('graph-row').first().waitFor()
      await showAgents(sharedApp.page)
    })

    afterAll(async () => {
      await sharedApp?.close()
      sharedApp = null
    })

    test('keeps an unchanged worktree with a Done agent session in Needs attention until closed, then labels it No changes', async () => {
      const { page } = sharedApp!
      const workingFile = fixture.path('go-wt-unchanged-working')
      const doneFile = fixture.path('go-wt-unchanged-done')
      const endFile = fixture.path('go-wt-unchanged-end')

      const unchangedCard = cardOf(page, realUnchanged)
      await unchangedCard.waitFor()
      await unchangedCard.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: 'Claude Code' }).click()

      const sessionRow = unchangedCard.getByTestId('agent-session')
      const activity = (): Promise<string | null> => sessionRow.getAttribute('data-activity')
      const sessionText = (): Promise<string> => sessionRow.getByTestId('agent-session-state').innerText()

      // 1. Freshly started (`ready`) stays in Needs attention until a prompt is submitted (`working`).
      await expect.poll(activity, { timeout: 20_000 }).toBe('ready')
      await expect.poll(() => page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (1)')
      await expect.poll(() => page.getByTestId('agents-running-group').count()).toBe(0)
      await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)

      await fs.writeFile(workingFile, '')
      await expect.poll(activity, { timeout: 15_000 }).toBe('working')
      await expect.poll(() => page.getByTestId('agents-attention-group').count()).toBe(0)
      await expect.poll(() => page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')
      await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)
      expect(await unchangedCard.getAttribute('data-settled')).toBeNull()

      // 2. Stopping as Done on an unchanged branch moves the card to Needs attention, NOT Settled or Merged into main.
      await fs.writeFile(doneFile, '')
      await expect.poll(sessionText, { timeout: 15_000 }).toBe('Done')
      expect(await activity()).toBe('done')
      await expect.poll(() => page.getByTestId('agents-running-group').count()).toBe(0)
      await expect.poll(() => page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (1)')
      await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)
      expect(await page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (1)')
      expect(await unchangedCard.getAttribute('data-settled')).toBeNull()
      expect(await unchangedCard.locator('[data-testid^="worktree-settled-"]').count()).toBe(0)
      await expect
        .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
        .toEqual([realMain, realUnchanged])

      // Removing a worktree with a Done session still does not warn that an agent is currently running.
      await unchangedCard.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
      const removeDialog = page.getByRole('dialog')
      await removeDialog.waitFor()
      expect(await removeDialog.innerText()).not.toContain('currently running')
      await removeDialog.getByRole('button', { name: 'Cancel' }).click()

      // 3. Once the session ends, the unchanged worktree settles with "No changes" instead of "Merged into main".
      await fs.writeFile(endFile, '')
      await expect.poll(() => page.getByTestId('agents-attention-group').count(), { timeout: 15_000 }).toBe(0)
      await expect.poll(() => page.getByTestId('agents-settled-group').innerText()).toBe('Settled (1)')
      expect(await page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (0)')
      await expect.poll(() => unchangedCard.getAttribute('data-settled')).toBe('true')
      expect(await unchangedCard.getByTestId('worktree-settled-unchanged').innerText()).toBe('No changes')
      expect(await unchangedCard.getByTestId('worktree-settled-merged').count()).toBe(0)

      // Clean up wt-unchanged and its terminal tab so the next test sees only its own worktrees.
      await unchangedCard.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Remove worktree and delete branch' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Remove and delete branch' }).click()
      await unchangedCard.waitFor({ state: 'detached' })
      await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(0)
    })

    test('moves a clean merged worktree from Running to Settled once its open agent session is Done', async () => {
      const { page } = sharedApp!
      const workingFile = fixture.path('go-wt-done-working')
      const doneFile = fixture.path('go-wt-done-done')
      const workingAgainFile = fixture.path('go-wt-done-working-again')
      const endFile = fixture.path('go-wt-done-end')

      const wtAttention = fixture.path('repo.worktrees/wt-attention')
      const wtDone = fixture.path('repo.worktrees/wt-done')
      fixture.git(['worktree', 'add', '-b', 'feat-attention', wtAttention])
      fixture.git(['worktree', 'add', '-b', 'feat-done', wtDone])
      await fs.writeFile(path.join(wtDone, 'done.txt'), 'done work\n')
      fixture.gitIn(wtDone, ['add', 'done.txt'])
      fixture.gitIn(wtDone, ['commit', '-m', 'Feature done work'])
      fixture.git(['merge', '--no-ff', 'feat-done', '-m', 'Merge feat-done'])
      await fs.writeFile(path.join(wtAttention, 'wip.txt'), 'wip\n')

      realAttention = await fs.realpath(wtAttention)
      realDone = await fs.realpath(wtDone)

      const doneCard = cardOf(page, realDone)
      await doneCard.waitFor()
      await doneCard.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
      await page.getByRole('menuitem', { name: 'Claude Code' }).click()

      const sessionRow = doneCard.getByTestId('agent-session')
      const activity = (): Promise<string | null> => sessionRow.getAttribute('data-activity')
      const sessionText = (): Promise<string> => sessionRow.getByTestId('agent-session-state').innerText()

      // 1. Freshly started (`ready`) needs user input to begin, so it stays in Needs attention.
      await expect.poll(activity, { timeout: 20_000 }).toBe('ready')
      await expect.poll(() => page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (2)')
      await expect.poll(() => page.getByTestId('agents-running-group').count()).toBe(0)
      await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)
      expect(await doneCard.getAttribute('data-settled')).toBeNull()
      expect(await doneCard.getByTestId('worktree-settled-merged').count()).toBe(0)

      // 2. Actively working moves it into Running.
      await fs.writeFile(workingFile, '')
      await expect.poll(activity, { timeout: 15_000 }).toBe('working')
      await expect.poll(() => page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (1)')
      await expect.poll(() => page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')
      await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)
      expect(await doneCard.getAttribute('data-settled')).toBeNull()

      // 3. Finishing its turn (`Done`) while keeping its shell open moves the clean merged worktree to Settled.
      await fs.writeFile(doneFile, '')
      await expect.poll(sessionText, { timeout: 15_000 }).toBe('Done')
      expect(await activity()).toBe('done')
      await expect.poll(() => page.getByTestId('agents-running-group').count()).toBe(0)
      await expect.poll(() => page.getByTestId('agents-settled-group').innerText()).toBe('Settled (1)')
      expect(await doneCard.getAttribute('data-settled')).toBe('true')
      expect(await doneCard.getByTestId('worktree-settled-merged').innerText()).toBe('Merged into main')
      await expect
        .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
        .toEqual([realMain, realAttention, realDone])

      // Removing a settled worktree with a Done session does not warn that an agent is currently running.
      await doneCard.getByRole('button', { name: 'Worktree actions' }).click()
      await page.getByRole('menuitem', { name: 'Remove this worktree' }).click()
      const removeDialog = page.getByRole('dialog')
      await removeDialog.waitFor()
      expect(await removeDialog.innerText()).not.toContain('currently running')
      await removeDialog.getByRole('button', { name: 'Cancel' }).click()

      // 4. Starting another prompt moves the worktree back to Running.
      await fs.writeFile(workingAgainFile, '')
      await expect.poll(activity, { timeout: 15_000 }).toBe('working')
      await expect.poll(() => page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')
      await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)
      expect(await doneCard.getAttribute('data-settled')).toBeNull()

      await fs.writeFile(endFile, '')
    })
  })

  test('moves a dirty worktree between Needs attention and Running as its agent transitions across ready, working, waiting, and done', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('home'), { recursive: true })
      await fs.mkdir(f.path('bin'), { recursive: true })
    })

    const workingFile = fixture.path('go-working')
    const waitingFile = fixture.path('go-waiting')
    const toolFile = fixture.path('go-tool')
    const doneFile = fixture.path('go-done')
    const endFile = fixture.path('go-end')
    const standInClaude = `#!/usr/bin/env node
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const settingsIndex = args.indexOf('--settings')
const settings = settingsIndex >= 0 ? JSON.parse(fs.readFileSync(args[settingsIndex + 1], 'utf8')) : { hooks: {} }
const tell = (event, fields) => {
  for (const entry of settings.hooks?.[event] ?? []) for (const hook of entry.hooks ?? []) {
    spawnSync(hook.command, hook.args ?? [], {
      input: JSON.stringify({ hook_event_name: event, session_id: 'claude-dirty-grouping-1', cwd: process.cwd(), ...fields }),
      encoding: 'utf8',
    })
  }
}
tell('SessionStart', { source: 'startup' })
let step = 0
setInterval(() => {
  if (step === 0 && fs.existsSync(${JSON.stringify(workingFile)})) {
    step = 1
    tell('UserPromptSubmit', { prompt: 'Edit README while running' })
  } else if (step === 1 && fs.existsSync(${JSON.stringify(waitingFile)})) {
    step = 2
    tell('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pnpm test' } })
  } else if (step === 2 && fs.existsSync(${JSON.stringify(toolFile)})) {
    step = 3
    tell('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'pnpm test' } })
  } else if (step === 3 && fs.existsSync(${JSON.stringify(doneFile)})) {
    step = 4
    tell('Stop', { last_assistant_message: 'Finished editing.' })
  } else if (fs.existsSync(${JSON.stringify(endFile)})) {
    process.exit(0)
  }
}, 50)
`
    await fs.writeFile(path.join(fixture.path('bin'), 'claude'), standInClaude)
    await fs.chmod(path.join(fixture.path('bin'), 'claude'), 0o755)

    const wtDirty = fixture.path('repo.worktrees/wt-dirty')
    fixture.git(['worktree', 'add', '-b', 'feat-dirty', wtDirty])
    await fs.writeFile(path.join(wtDirty, 'README.md'), '# dirty\n')

    const realMain = await fs.realpath(fixture.dir)
    const realDirty = await fs.realpath(wtDirty)

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    const dirtyCard = cardOf(page, realDirty)
    await dirtyCard.waitFor()
    await dirtyCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()

    const sessionRow = dirtyCard.getByTestId('agent-session')
    const activity = (): Promise<string | null> => sessionRow.getAttribute('data-activity')

    // 1. Freshly started (`ready`) on a dirty worktree stays in Needs attention.
    await expect.poll(activity, { timeout: 20_000 }).toBe('ready')
    await expect.poll(() => page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (1)')
    await expect.poll(() => page.getByTestId('agents-running-group').count()).toBe(0)
    await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)
    expect(await page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (1)')

    // 2. Actively working (`working`) moves the dirty worktree into Running (and out of Needs attention).
    await fs.writeFile(workingFile, '')
    await expect.poll(activity, { timeout: 15_000 }).toBe('working')
    await expect.poll(() => page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')
    await expect.poll(() => page.getByTestId('agents-attention-group').count()).toBe(0)
    await expect.poll(() => page.getByTestId('agents-settled-group').count()).toBe(0)
    expect(await page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (0)')
    await expect
      .poll(async () => page.getByTestId('agent-card').evaluateAll((els) => els.map((el) => el.getAttribute('data-checkout'))))
      .toEqual([realMain, realDirty])

    // 3. Waiting for user approval (`waiting`) moves the worktree to Needs attention.
    await fs.writeFile(waitingFile, '')
    await expect.poll(activity, { timeout: 15_000 }).toBe('waiting')
    await expect.poll(() => page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (1)')
    await expect.poll(() => page.getByTestId('agents-running-group').count()).toBe(0)
    expect(await page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (1)')

    // 4. Resuming tool execution (`working`) moves the worktree back to Running.
    await fs.writeFile(toolFile, '')
    await expect.poll(activity, { timeout: 15_000 }).toBe('working')
    await expect.poll(() => page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')
    await expect.poll(() => page.getByTestId('agents-attention-group').count()).toBe(0)
    expect(await page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (0)')

    // 5. Stopping (`done`) on a dirty worktree moves it back to Needs attention.
    await fs.writeFile(doneFile, '')
    await expect.poll(activity, { timeout: 15_000 }).toBe('done')
    await expect.poll(() => page.getByTestId('agents-attention-group').innerText()).toBe('Needs attention (1)')
    await expect.poll(() => page.getByTestId('agents-running-group').count()).toBe(0)
    expect(await page.getByTestId('agents-attention-filter').innerText()).toBe('Needs attention (1)')

    await fs.writeFile(endFile, '')
  })

  test('highlights opened settled workspaces with the accent border and autoscrolls to the opened card without fighting manual scroll', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })

    const wtAttention = fixture.path('wt-attention')
    fixture.git(['worktree', 'add', '-b', 'feat-attention', wtAttention])
    await fs.writeFile(path.join(wtAttention, 'dirty.txt'), 'needs attention\n')

    const settledPaths: string[] = []
    for (let i = 1; i <= 16; i++) {
      const name = `wt-settled-${String(i).padStart(2, '0')}`
      const wtPath = fixture.path(name)
      fixture.git(['worktree', 'add', '-b', `feat-settled-${i}`, wtPath])
      settledPaths.push(wtPath)
    }

    const realMain = await fs.realpath(fixture.dir)
    const realLastSettled = await fs.realpath(settledPaths[settledPaths.length - 1])

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await showAgents(page)

    await expect.poll(() => page.getByTestId('agent-card').count()).toBe(18)

    const accentColor = await page.evaluate(() => {
      const probe = document.createElement('div')
      probe.style.borderColor = 'var(--accent)'
      document.body.appendChild(probe)
      const resolved = getComputedStyle(probe).borderTopColor
      probe.remove()
      return resolved
    })

    // The initially opened main checkout is settled and must still show the accent border.
    const mainCard = cardOf(page, realMain)
    expect(await mainCard.getAttribute('data-settled')).toBe('true')
    expect(await mainCard.getAttribute('aria-pressed')).toBe('true')
    const mainBorder = await mainCard.evaluate((el) => getComputedStyle(el).borderTopColor)
    expect(mainBorder).toBe(accentColor)

    // Scroll to the bottom of the workspace list and open the last settled workspace.
    const cardsContainer = page.getByTestId('agents-cards')
    const canScroll = await cardsContainer.evaluate((el) => el.scrollHeight > el.clientHeight)
    expect(canScroll).toBe(true)

    await cardsContainer.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    const lastSettledCard = cardOf(page, realLastSettled)
    await lastSettledCard.click()

    await expect.poll(() => lastSettledCard.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true')
    expect(await lastSettledCard.getAttribute('data-settled')).toBe('true')

    const lastSettledBorder = await lastSettledCard.evaluate((el) => getComputedStyle(el).borderTopColor)
    expect(lastSettledBorder).toBe(accentColor)

    // After switching worktrees, the list must autoscroll so the opened workspace is visible (not stuck at scrollTop = 0).
    await expect
      .poll(async () => {
        return page.evaluate((checkout) => {
          const container = document.querySelector('[data-testid="agents-cards"]')
          const card = document.querySelector(`[data-testid="agent-card"][data-checkout="${CSS.escape(checkout)}"]`)
          if (!container || !card) return { scrollTop: 0, visible: false }
          const containerRect = container.getBoundingClientRect()
          const cardRect = card.getBoundingClientRect()
          return {
            scrollTop: container.scrollTop,
            visible: cardRect.top >= containerRect.top - 1 && cardRect.bottom <= containerRect.bottom + 1,
          }
        }, realLastSettled)
      })
      .toEqual({ scrollTop: expect.any(Number), visible: true })

    const scrolledTop = await cardsContainer.evaluate((el) => el.scrollTop)
    expect(scrolledTop).toBeGreaterThan(0)

    // Scrolling manually back to the top must stay there even after a background checkout refresh.
    await cardsContainer.evaluate((el) => {
      el.scrollTop = 0
    })
    await page.waitForTimeout(2500)
    const manualScrollTop = await cardsContainer.evaluate((el) => el.scrollTop)
    expect(manualScrollTop).toBe(0)
  })

  test('scopes terminal list to the current worktree and supports switching preference in Preferences', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const bgAgent = fixture.path('bg-agent')
    await fs.writeFile(
      bgAgent,
      ['#!/bin/sh', 'echo "sentinel-bg-output in $PWD"', 'exec sleep 60', ''].join('\n'),
    )
    await fs.chmod(bgAgent, 0o755)
    const realMain = await fs.realpath(fixture.dir)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Open a plain terminal on main.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)

    // With default switchWorktreeOnSessionStart=true, starting a session in wt-switch switches there and only shows wt-switch's terminal.
    const switchDialog = await askForAgent(page, bgAgent)
    await switchDialog.getByTestId('session-new-branch').fill('wt-switch')
    await switchDialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const wtSwitch = await worktreeOf(fixture, 'wt-switch')
    await expect.poll(() => tabOf(page, wtSwitch).getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('wt-switch')

    // Returning to main shows only main's plain terminal.
    await cardOf(page, realMain).click()
    await expect.poll(() => tabOf(page, realMain).getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)
    expect(await page.getByTestId('terminal-tab').first().innerText()).not.toContain('wt-switch')

    // Disable "Switch to worktree when starting an agent session" in Preferences -> Agents.
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: 'Agents', exact: true }).click()
    await page.getByTestId('preferences-agents').waitFor()
    const switchToggle = page.getByRole('switch', { name: 'Switch to worktree when starting an agent session' })
    await switchToggle.waitFor()
    expect(await switchToggle.getAttribute('aria-checked')).toBe('true')
    await switchToggle.click()
    await expect.poll(() => switchToggle.getAttribute('aria-checked')).toBe('false')
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await expect.poll(() => tabOf(page, realMain).getAttribute('aria-selected')).toBe('true')

    // Starting a session in wt-bg stays on main, keeps main's terminal list at 1, and runs wt-bg in the background.
    const bgDialog = await askForAgent(page, bgAgent)
    await bgDialog.getByTestId('session-new-branch').fill('wt-bg')
    await bgDialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const wtBg = await worktreeOf(fixture, 'wt-bg')
    const bgCard = cardOf(page, wtBg)
    await bgCard.waitFor()
    await expect.poll(() => bgCard.getByTestId('agent-session').count()).toBe(1)
    expect(await tabOf(page, realMain).getAttribute('aria-selected')).toBe('true')
    expect(await page.getByTestId('terminal-tab').count()).toBe(1)
    expect(await page.getByTestId('terminal-tab').first().innerText()).not.toContain('wt-bg')

    // Clicking wt-bg's session switches to wt-bg, shows only wt-bg's terminal, and retains pre-mount output.
    await bgCard.getByTestId('agent-session').click()
    await expect.poll(() => tabOf(page, wtBg).getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('wt-bg')
    await expect.poll(
      () => page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off) .xterm-rows').innerText(),
      { timeout: 20_000 },
    ).toContain('sentinel-bg-output')
  })

  test('starts an agent CLI session directly from the top-right toolbar button', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const agent = await fakeAgent(fixture)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const rightToolbar = page.locator('.og-toolbar__end')
    const agentButton = rightToolbar.getByTestId('toolbar-agent')
    await agentButton.waitFor()
    expect(await agentButton.isVisible()).toBe(true)
    expect(await agentButton.isEnabled()).toBe(true)
    expect(await agentButton.getAttribute('aria-label')).toBe('Agent')
    expect(await agentButton.getAttribute('data-tip')).toBe('Start an agent session')

    const toolLabels = await rightToolbar.locator('button.og-tool__main').evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute('aria-label')),
    )
    expect(toolLabels).toEqual(['Files', 'Chat', 'Bots', 'Agent', 'Actions', 'Search'])

    await agentButton.hover()
    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('Start an agent session')

    await agentButton.click()
    const dialog = page.getByRole('dialog', { name: 'Start an Agent Session' })
    await dialog.waitFor()
    await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
    await dialog.getByLabel('Command', { exact: true }).fill(agent)
    const branch = await previewedBranch(dialog)
    await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

    const worktree = await worktreeOf(fixture, branch)
    await waitFor(() => exists(path.join(worktree, 'agent-done.txt')), (done) => done, 'the agent to finish')
    await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain(branch)
  })

  test('names a CLI agent session at creation, validates invalid names and cancel, preserves manual name over AI metadata, and reflects it across terminal, Agents, and CLI Sessions', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      const fakeClaude = [
        '#!/bin/sh',
        'printf "%s\\n" "$@" > received-args.txt',
        'echo done > agent-done.txt',
        '',
      ].join('\n')
      await fs.writeFile(path.join(f.path('bin'), 'claude'), fakeClaude, { mode: 0o755 })
    })

    const endpoint = await standInAi(
      () => JSON.stringify({ sessionName: 'AI Generated Title', branchName: 'feat/ai-picked-branch' }),
      'openai',
    )
    try {
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('graph-row').first().waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      // 1. Open dialog, verify Session name field exists, test over-length validation & cancel.
      await showAgents(page)
      await page.getByTestId('start-agent-session').click()
      let dialog = page.getByRole('dialog', { name: 'Start an Agent Session' })
      await dialog.waitFor()
      const nameInput = dialog.getByTestId('session-name')
      await nameInput.waitFor()
      expect(await nameInput.inputValue()).toBe('')

      const beforeWorktrees = worktreeCount(fixture)
      await nameInput.fill('x'.repeat(101))
      await expect.poll(() => dialog.getByText('Session name must be 100 characters or fewer.').first().isVisible()).toBe(true)
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()
      // Still open and no worktree created.
      expect(await dialog.isVisible()).toBe(true)
      expect(worktreeCount(fixture)).toBe(beforeWorktrees)

      // Cancel closes dialog without creating a session or worktree.
      await nameInput.fill('Will Cancel')
      await dialog.getByRole('button', { name: 'Cancel' }).click()
      await expect.poll(() => dialog.count()).toBe(0)
      expect(worktreeCount(fixture)).toBe(beforeWorktrees)
      expect(await page.getByTestId('terminal-tab').count()).toBe(0)

      // 2. Manual session name with prompt + AI configured: manual name wins over AI metadata,
      // AI generates branch name only, --name flag is passed to claude, and name appears everywhere.
      await page.getByTestId('start-agent-session').click()
      dialog = page.getByRole('dialog', { name: 'Start an Agent Session' })
      await dialog.waitFor()
      await dialog.getByLabel('Coding agent', { exact: true }).selectOption('claude')
      await dialog.getByTestId('session-prompt').fill('Refactor auth token validation')
      await dialog.getByTestId('session-name').fill('  Auth\tAudit  ')
      await expect.poll(() => dialog.getByTestId('session-name-hint').innerText()).toContain('10/100')
      await expect.poll(() => dialog.getByTestId('session-branch-hint').innerText()).toContain(
        'Creates a new worktree off main with an AI-generated branch name.',
      )
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      const namedWorktree = await worktreeOf(fixture, 'feat-ai-picked-branch')
      await waitFor(() => exists(path.join(namedWorktree, 'agent-done.txt')), (done) => done, 'named claude session to finish')
      const claudeArgs = await fs.readFile(path.join(namedWorktree, 'received-args.txt'), 'utf8')
      expect(claudeArgs).toContain('--name\nAuth Audit\n')
      expect(endpoint.asked[0]?.prompt).toContain('Generate branchName only (omit sessionName).')

      // Reflected in Agents panel card and terminal tab.
      const namedCard = cardOf(page, namedWorktree)
      await namedCard.waitFor()
      await expect.poll(() => namedCard.getByTestId('agent-session-name').innerText()).toBe('Auth Audit')
      await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('Auth Audit')

      // Reflected in CLI Sessions view (row title, frozen launch config session name & redacted command).
      await app.electron.evaluate(({ BrowserWindow, Menu }) => {
        const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
        const item = viewMenu.submenu!.items.find((entry) => entry.label === 'CLI Sessions')!
        const win = BrowserWindow.getAllWindows()[0]
        item.click(undefined as never, win, win.webContents)
      })
      await page.getByTestId('cli-sessions-view').waitFor()
      await expect.poll(() => page.getByTestId('cli-session-row-title').first().innerText()).toBe('Auth Audit')
      await page.getByTestId('cli-session-row').first().click()
      await page.getByTestId('cli-session-header').waitFor()
      expect(await page.getByTestId('cli-session-config-session-name').innerText()).toBe('Auth Audit')
      expect(await page.getByTestId('cli-session-launch-command').innerText()).toContain("--name 'Auth Audit'")

      // Return to repo tab and verify blank Session name preserves AI auto-generation as before.
      await page.locator('[data-tab-id^="repo:"]').first().click()
      await showAgents(page)
      await page.getByTestId('start-agent-session').click()
      dialog = page.getByRole('dialog', { name: 'Start an Agent Session' })
      await dialog.waitFor()
      await dialog.getByLabel('Coding agent', { exact: true }).selectOption('claude')
      await dialog.getByTestId('session-prompt').fill('Fix navbar spacing')
      await dialog.getByTestId('session-new-branch').fill('feat/navbar-spacing')
      expect(await dialog.getByTestId('session-name').inputValue()).toBe('')
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      const autoWorktree = await worktreeOf(fixture, 'feat-navbar-spacing')
      await waitFor(() => exists(path.join(autoWorktree, 'agent-done.txt')), (done) => done, 'auto-named claude session to finish')
      const autoCard = cardOf(page, autoWorktree)
      await autoCard.waitFor()
      await expect.poll(() => autoCard.getByTestId('agent-session-name').innerText()).toBe('AI Generated Title')
      await expect.poll(() => page.getByTestId('terminal-tab').first().innerText()).toContain('AI Generated Title')
    } finally {
      await endpoint.close()
    }
  })

  test('isolates nested cross-harness hooks from contaminating a managed Pi session across hook, main, and renderer layers', { timeout: 90_000 }, async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.mkdir(f.path('home'), { recursive: true })
      const pathExport = `export PATH="${f.path('bin')}:$PATH"\n`
      for (const rc of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) {
        await fs.writeFile(path.join(f.path('home'), rc), pathExport)
      }
      const agyTranscript = f.path('stray-agy-transcript.jsonl')
      await fs.writeFile(
        agyTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nStray nested agy prompt\n</USER_REQUEST>' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Stray nested agy response' }),
        ].join('\n') + '\n',
      )

      const fakePi = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('0.1.0\\n')
  process.exit(0)
}

const notePath = process.env.OPENGIT_AGENT_NOTE
const spoolPath = process.env.OPENGIT_AGENT_SPOOL
const hookScript = process.env.OPENGIT_AGENT_HOOK
const harnessEnv = process.env.OPENGIT_AGENT_HARNESS || ''

function writePiNote(obj) {
  const payload = JSON.stringify({
    ...obj,
    session_id: '01a2ceb9-ca5d-7c55-908f-ea01ae53cf18',
    opengit_agent: 'pi',
  })
  if (spoolPath) fs.appendFileSync(spoolPath, payload + '\\n')
  if (notePath) {
    const tmp = notePath + '.' + process.pid
    fs.writeFileSync(tmp, payload)
    fs.renameSync(tmp, notePath)
  }
}

writePiNote({ hook_event_name: 'SessionStart', source: 'startup' })
writePiNote({ hook_event_name: 'UserPromptSubmit', prompt: 'Verify QA build' })
spawnSync('sleep', ['0.4'])

// 1. Run newly installed Antigravity global hooks inside Pi's inherited env: must skip writing spool while preserving JSON replies.
const agyHooksPath = path.join(process.env.HOME, '.gemini', 'config', 'hooks.json')
const agyHooks = JSON.parse(fs.readFileSync(agyHooksPath, 'utf8')).opengit
const preCmd = agyHooks.PreToolUse[0].hooks[0].command
const stopCmd = agyHooks.Stop[0].command
const spoolBefore = spoolPath && fs.existsSync(spoolPath) ? fs.readFileSync(spoolPath, 'utf8') : ''
const prePayload = JSON.stringify({
  hookEventName: 'PreToolUse',
  conversationId: '8110a361-31ca-49ee-8581-12022b99dae5',
  transcriptPath: ${JSON.stringify(agyTranscript)},
  toolCall: { name: 'run_command', args: { CommandLine: 'echo nested' } },
})
const stopPayload = JSON.stringify({
  hookEventName: 'Stop',
  conversationId: '8110a361-31ca-49ee-8581-12022b99dae5',
  transcriptPath: ${JSON.stringify(agyTranscript)},
  terminationReason: 'model_stop',
  fullyIdle: true,
})
const preRes = spawnSync('/bin/sh', ['-c', preCmd], { input: prePayload, env: process.env, encoding: 'utf8' })
const stopRes = spawnSync('/bin/sh', ['-c', stopCmd], { input: stopPayload, env: process.env, encoding: 'utf8' })
const spoolAfter = spoolPath && fs.existsSync(spoolPath) ? fs.readFileSync(spoolPath, 'utf8') : ''

// 2. Simulate a legacy pre-installed unguarded Antigravity global hook writing directly into Pi's note/spool.
if (hookScript && notePath) {
  spawnSync(hookScript, [notePath], { input: prePayload, env: process.env, encoding: 'utf8' })
  spawnSync(hookScript, [notePath], { input: stopPayload, env: process.env, encoding: 'utf8' })
}
spawnSync('sleep', ['0.4'])

fs.writeFileSync(
  ${JSON.stringify(f.path('cross-harness-verified.json'))},
  JSON.stringify({
    harnessEnv,
    preStatus: preRes.status,
    preStdout: preRes.stdout.trim(),
    preStderr: preRes.stderr,
    stopStatus: stopRes.status,
    stopStdout: stopRes.stdout.trim(),
    stopStderr: stopRes.stderr,
    newHookSkippedSpool: spoolBefore === spoolAfter,
  }),
)

while (!fs.existsSync(${JSON.stringify(f.path('finish-pi'))})) {
  spawnSync('sleep', ['0.1'])
}
writePiNote({ hook_event_name: 'Stop', last_assistant_message: 'Pi QA done' })
spawnSync('sleep', ['0.3'])
`
      await fs.writeFile(path.join(f.path('bin'), 'pi'), fakePi, { mode: 0o755 })
      await fs.chmod(path.join(f.path('bin'), 'pi'), 0o755)
    })

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    const cspViolations: string[] = []
    page.on('console', (msg) => {
      if (/Content Security Policy|Refused to/i.test(msg.text())) cspViolations.push(msg.text())
    })
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Install Antigravity global hooks in the isolated test HOME.
    const installRes = await page.evaluate(() => window.opengit.invoke('app.installAgentPlugin', ['antigravity']))
    expect(installRes.ok).toBe(true)

    // Start a managed Pi session directly on the existing checkout.
    await showAgents(page)
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'pi', exact: true }).click()

    const verificationFile = fixture.path('cross-harness-verified.json')
    await waitFor(() => exists(verificationFile), (ready) => ready, 'nested cross-harness verification to complete', 20_000)
    const verified = JSON.parse(await fs.readFile(verificationFile, 'utf8')) as {
      harnessEnv: string
      preStatus: number
      preStdout: string
      preStderr: string
      stopStatus: number
      stopStdout: string
      stopStderr: string
      newHookSkippedSpool: boolean
    }
    expect(verified).toEqual({
      harnessEnv: 'pi',
      preStatus: 0,
      preStdout: '{"decision":"allow"}',
      preStderr: '',
      stopStatus: 0,
      stopStdout: '{}',
      stopStderr: '',
      newHookSkippedSpool: true,
    })

    // Confirm main-process record, messages, and saved sessions remained uncontaminated even after legacy hook payload writes.
    const inspectState = () =>
      page.evaluate(async () => {
        const list = await window.opengit.invoke<Array<{ id: string; harnessId: string; harnessSessionId: string | null; status: string }>>(
          'cliAgents.list',
          [{ includeEnded: true }],
        )
        const saved = await window.opengit.invoke<Array<{ agentId: string; sessionId: string }>>('app.getSavedAgentSessions', [])
        const pi = list.ok ? list.value.find((entry) => entry.harnessId === 'pi') : null
        const msgs = pi
          ? await window.opengit.invoke<{ messages: Array<{ text: string }> }>('cliAgents.messages', [pi.id, { limit: 50 }])
          : null
        return {
          agents: list.ok ? list.value : [],
          pi,
          saved: saved.ok ? saved.value : [],
          messages: msgs && msgs.ok ? msgs.value.messages : [],
        }
      })

    await expect
      .poll(async () => (await inspectState()).pi?.harnessSessionId)
      .toBe('01a2ceb9-ca5d-7c55-908f-ea01ae53cf18')

    const stateWhileRunning = await inspectState()
    expect(stateWhileRunning.agents.every((a) => a.harnessSessionId !== '8110a361-31ca-49ee-8581-12022b99dae5')).toBe(true)
    expect(stateWhileRunning.saved.some((s) => s.sessionId === '8110a361-31ca-49ee-8581-12022b99dae5')).toBe(false)
    expect(stateWhileRunning.messages.some((m) => m.text.includes('Stray nested agy'))).toBe(false)

    // Allow Pi to emit its own Stop hook and exit cleanly; verify Pi session identity remains intact.
    await fs.writeFile(fixture.path('finish-pi'), 'ok\n')
    await expect.poll(async () => (await inspectState()).pi?.status).toBe('idle')
    const stateAfterStop = await inspectState()
    expect(stateAfterStop.pi?.harnessId).toBe('pi')
    expect(stateAfterStop.pi?.harnessSessionId).toBe('01a2ceb9-ca5d-7c55-908f-ea01ae53cf18')
    expect(stateAfterStop.saved.some((s) => s.sessionId === '8110a361-31ca-49ee-8581-12022b99dae5')).toBe(false)
    expect(stateAfterStop.messages.some((m) => m.text.includes('Stray nested agy'))).toBe(false)
    expect(cspViolations).toEqual([])
  })
})
