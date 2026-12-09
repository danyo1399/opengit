import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, openChanges, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

/** A control in the toolbar above the panels. */
const toolbar = (page: LaunchedApp['page']) => page.getByRole('toolbar', { name: 'Repository actions' })

/** What the shell on show has printed, as text. */
const output = (page: LaunchedApp['page']) => page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off) .xterm-rows').innerText()

/** Type a line for the shell on show and wait until its output shows `text`. */
async function shell(page: LaunchedApp['page'], command: string, text: string): Promise<void> {
  await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
  await expect.poll(() => output(page), { timeout: 20_000 }).toContain(text)
}

describe('the terminal panel', () => {
  test('runs the shell in the repository and shows what it prints', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()
    // The shell starts in the repository, and what it prints arrives.
    await shell(page, 'echo "opengit-$((40 + 2)) in $(basename "$PWD")"', 'opengit-42 in repo')
    expect(await output(page)).toContain(fixture.dir)
    await screenshot('terminal')

    // Git works there, as in any terminal.
    await shell(page, 'git status -sb', 'main')
    // Without a pager, which would wait for a key as it would in any terminal.
    await shell(page, 'git --no-pager log --oneline', 'First')

    // Changes made in the shell show up in the interface, as changes on disk do.
    await shell(page, 'echo two >> a.txt && echo appended', 'appended')
    // They are listed on the right panel, which opens from the graph's WIP row once git reports them.
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').waitFor()

    // Hiding the panel leaves the shell running; showing it again brings back the same one.
    await page.getByTestId('terminal-hide').click()
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(false)
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()
    // What this shell printed before is still there, and it is still this shell.
    expect(await output(page)).toContain('appended')
    await shell(page, 'echo the-same-shell', 'the-same-shell')

    // Keys belong to the shell while it has them: Escape does not close the commit view above it.
    await page.locator('[data-testid="graph-row"]').first().click()
    await page.getByTestId('commit-title').waitFor()
    await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    await expect.poll(() => page.getByTestId('commit-title').isVisible()).toBe(true)

    // The View menu's Terminal item shows and hides the panel, as its shortcut does.
    const menuItem = () =>
      app!.electron.evaluate(({ Menu }) => {
        Menu.getApplicationMenu()!.getMenuItemById('view')!.submenu!.items.find((item) => item.label === 'Terminal')!.click(undefined as never)
      })
    await menuItem()
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(false)
    await menuItem()
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)

    // A shell that ends cleanly takes its tab with it.
    // (A new shell: what Escape left the first one doing is up to the shell.)
    await page.getByTestId('terminal-new').click()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(2)
    await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
    await page.keyboard.type('exit')
    await page.keyboard.press('Enter')
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)

    // One that fails stays, marked as exited, until it is closed.
    await page.getByTestId('terminal-new').click()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(2)
    await shell(page, 'exit 3', '[Process exited with code 3]')
    await expect.poll(() => page.getByTestId('terminal-tab').last().innerText()).toContain('exited')
    await page.getByTestId('terminal-tab-close').last().click()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)
    await page.getByTestId('terminal-tab-close').first().click()
    await expect.poll(() => page.getByTestId('terminal-panel').count()).toBe(0)
  })

  test('shows and hides from the keyboard, there where the shell has every other key', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    const panel = page.getByTestId('terminal-panel')
    await panel.waitFor()
    // The shell has the keys.
    await page.getByTestId('terminal-view').click()
    // Control on every platform.
    const toggle = 'Control+`'

    await page.keyboard.press(toggle)
    await expect.poll(() => panel.isVisible()).toBe(false)
    await page.keyboard.press(toggle)
    await expect.poll(() => panel.isVisible()).toBe(true)

    // The shell was not handed the key itself: a backquote would have opened a quotation there
    // and swallowed the next command.
    await shell(page, 'echo after-the-shortcut', 'after-the-shortcut')
  })

  test('keeps several shells, one per tab', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()

    await shell(page, 'echo first-shell', 'first-shell')
    await page.getByTestId('terminal-new').click()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(2)
    await shell(page, 'echo second-shell', 'second-shell')
    expect(await output(page)).not.toContain('first-shell')

    // Each tab keeps its own output while the other is on show.
    await page.getByTestId('terminal-tab').first().locator('.og-terminal__select').click()
    await expect.poll(() => output(page)).toContain('first-shell')
    expect(await output(page)).not.toContain('second-shell')

    await page.getByTestId('terminal-tab-close').nth(1).click()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)
    await expect.poll(() => output(page)).toContain('first-shell')
  })

  test('shows the same screen on coming back from another app tab, with what was printed meanwhile', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()

    // A program drawing a screen of its own, as an agent does, and then waiting: it draws nothing more unless told to.
    await shell(page, "printf '\\033[?1049h'; echo on-its-own-screen; sleep 2; echo printed-while-away; read x", 'on-its-own-screen')

    // Away to another app tab, which takes the repository's view down, and back once the program has printed again.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await expect.poll(() => page.getByTestId('repo-view').count()).toBe(0)
    await page.waitForTimeout(3000)
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('tab', { name: 'repo Close repo' }).click()
    await page.getByTestId('terminal-panel').waitFor()

    // The screen is as it was, without a key pressed, and has what came while it was away.
    await expect.poll(() => output(page)).toContain('on-its-own-screen')
    await expect.poll(() => output(page), { timeout: 5000 }).toContain('printed-while-away')
    // Still the same shell, taking keys.
    await page.keyboard.press('Enter')
    await shell(page, 'echo the-same-shell', 'the-same-shell')
  })

  test('pastes a copied file or image as its path, as a terminal window does', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page, electron } = app
    await page.getByTestId('repo-view').waitFor()
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()

    // The test stands in for the clipboard, so as not to touch the real one.
    const holding = (formats: Record<string, string>) =>
      electron.evaluate(({ clipboard, ClipboardItem }, formats) => {
        clipboard.read = async () => [new ClipboardItem(formats)]
      }, formats)
    // For a copied file or image the page is told of a file and no text, which xterm alone pastes as nothing.
    const paste = () =>
      page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off) textarea').evaluate((textarea) => {
        const data = new DataTransfer()
        data.items.add(new File([new Uint8Array([1])], 'image.png', { type: 'image/png' }))
        textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      })
    // What the shell reads from a paste, unescaped as it unescapes a path.
    const read = async (label: string): Promise<string> => {
      await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
      await page.keyboard.type(`read x; echo "${label}=[$x]"`)
      await page.keyboard.press('Enter')
      await page.waitForTimeout(300)
      await paste()
      await page.keyboard.press('Enter')
      const line = new RegExp(`^${label}=\\[(.*)\\]$`, 'm')
      await expect.poll(() => output(page), { timeout: 20_000 }).toMatch(line)
      return line.exec(await output(page))![1]!.trim()
    }

    // A file copied in the file manager pastes as its path.
    await holding({ 'text/uri-list': 'file:///tmp/My%20Shot%20(1).png' })
    expect(await read('copied')).toBe('/tmp/My Shot (1).png')

    // An image alone, a screenshot say, is saved to a temporary file, whose path is pasted.
    await holding({ 'image/png': 'not-really-a-png' })
    const saved = await read('image')
    expect(saved).toMatch(/opengit-clipboard-[\w-]+\.png$/)
    expect(await readFile(saved, 'utf8')).toBe('not-really-a-png')
  })

  test('provides a context menu for clipboard, line/screen clearing, maximize/minimize, kill, and hide', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page, electron } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    const panel = page.getByTestId('terminal-panel')
    await panel.waitFor()

    const view = page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)')
    const menuItem = (label: string) => page.locator('.og-menu__items [role="menuitem"]', { hasText: label })
    const openTerminalMenu = async () => {
      await view.click({ button: 'right' })
      await page.locator('.og-menu').waitFor()
    }

    await shell(page, 'echo context-menu-sentinel', 'context-menu-sentinel')

    // With no selection, Copy is disabled, Add to chat is hidden, and all expected items appear.
    await openTerminalMenu()
    for (const label of ['Copy', 'Paste', 'Select All', 'Delete Line', 'Clear', 'Maximize Terminal', 'Kill Terminal', 'Hide Terminal']) {
      expect(await menuItem(label).isVisible()).toBe(true)
    }
    expect(await menuItem('Copy').getAttribute('aria-disabled')).toBe('true')
    expect(await menuItem('Add to chat').count()).toBe(0)

    // Select All enables Copy, reveals Add to chat, and copies the terminal output.
    await menuItem('Select All').click()
    await openTerminalMenu()
    expect(await menuItem('Copy').getAttribute('aria-disabled')).toBeNull()
    expect(await menuItem('Add to chat').isVisible()).toBe(true)
    await menuItem('Copy').click()
    await expect.poll(() => electron.evaluate(({ clipboard }) => clipboard.readText())).toContain('context-menu-sentinel')

    // Add to chat attaches the selected terminal output to Agent chat.
    await openTerminalMenu()
    await menuItem('Select All').click()
    await openTerminalMenu()
    await menuItem('Add to chat').click()
    await page.getByTestId('chat-panel').waitFor()
    const terminalChip = page.locator('[data-testid="chat-context"] [data-testid="chat-context-chip"][data-context-kind="terminal"]')
    await terminalChip.waitFor()
    expect(await terminalChip.getAttribute('title')).toContain('context-menu-sentinel')

    // Paste writes clipboard text into the shell.
    await electron.evaluate(({ clipboard }) => clipboard.writeText('echo pasted-from-menu'))
    await openTerminalMenu()
    await menuItem('Paste').click()
    await expect.poll(async () => (await output(page)).replace(/\n/g, ''), { timeout: 20_000 }).toContain('echo pasted-from-menu')
    await page.keyboard.press('Enter')
    await expect.poll(() => output(page), { timeout: 20_000 }).toContain('pasted-from-menu')

    // Delete Line clears the current unsubmitted input line (^U).
    await view.click()
    await page.keyboard.type('echo should-be-deleted')
    await expect.poll(async () => (await output(page)).replace(/\n/g, ''), { timeout: 20_000 }).toContain('should-be-deleted')
    await openTerminalMenu()
    await menuItem('Delete Line').click()
    await page.keyboard.type('echo after-delete-line')
    await page.keyboard.press('Enter')
    await expect.poll(() => output(page), { timeout: 20_000 }).toContain('after-delete-line')
    expect(await output(page)).not.toContain('should-be-deleted')

    // Clear wipes previous terminal output above the current prompt.
    await openTerminalMenu()
    await menuItem('Clear').click()
    await expect.poll(() => output(page)).not.toContain('after-delete-line')

    // Maximize Terminal expands to fill the centre pane; Minimize Terminal restores the previous height.
    const initialHeight = (await panel.boundingBox())!.height
    const centerHeight = (await page.locator('.og-repo__center').boundingBox())!.height
    await openTerminalMenu()
    await menuItem('Maximize Terminal').click()
    await expect.poll(async () => (await panel.boundingBox())!.height).toBeGreaterThan(centerHeight - 10)
    await expect.poll(() => page.getByTestId('graph-row').first().isVisible()).toBe(false)

    await openTerminalMenu()
    expect(await menuItem('Minimize Terminal').isVisible()).toBe(true)
    await menuItem('Minimize Terminal').click()
    await expect.poll(async () => (await panel.boundingBox())!.height).toBeLessThan(initialHeight + 20)
    await expect.poll(() => page.getByTestId('graph-row').first().isVisible()).toBe(true)

    // Header maximize/minimize button toggles the same state.
    await page.getByTestId('terminal-maximize').click()
    await expect.poll(async () => (await panel.boundingBox())!.height).toBeGreaterThan(centerHeight - 10)
    await page.getByTestId('terminal-maximize').click()
    await expect.poll(async () => (await panel.boundingBox())!.height).toBeLessThan(initialHeight + 20)

    // Hide Terminal hides the panel while keeping the shell alive.
    await openTerminalMenu()
    await menuItem('Hide Terminal').click()
    await expect.poll(() => panel.isVisible()).toBe(false)
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await panel.waitFor()

    // Kill Terminal closes the shell and removes the panel when it was the last tab.
    await openTerminalMenu()
    await menuItem('Kill Terminal').click()
    await expect.poll(() => panel.count()).toBe(0)
  })

  test('opens OSC 8 and plain-text terminal links externally without a browser confirm dialog', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app

    let confirmDialogs = 0
    page.on('dialog', async (dialog) => {
      confirmDialogs++
      await dialog.dismiss()
    })

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()

    const oscUrl = 'https://github.com/google-antigravity/antigravity-cli/issues/new'
    const plainUrl = 'https://example.com/terminal-plain-link'
    await shell(
      page,
      `printf '\\033]8;;${oscUrl}\\033\\\\Open issue\\033]8;;\\033\\\\\\n' && echo 'Visit ${plainUrl}.' && echo "links-$((1 + 1))"`,
      'links-2',
    )

    const pointForText = async (needle: string): Promise<{ x: number; y: number }> => {
      const point = await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off) .xterm-rows').evaluate((rows, target) => {
        const walker = document.createTreeWalker(rows, NodeFilter.SHOW_TEXT)
        let lastMatch: { x: number; y: number } | null = null
        let node: Node | null
        while ((node = walker.nextNode()) !== null) {
          const text = (node.textContent ?? '').replace(/\u00a0/g, ' ')
          const index = text.indexOf(target)
          if (index === -1) continue
          const range = document.createRange()
          const offset = Math.min(index + 1, Math.max(0, text.length - 1))
          range.setStart(node, offset)
          range.setEnd(node, Math.min(offset + 1, text.length))
          const rect = range.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) {
            lastMatch = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
          }
        }
        return lastMatch
      }, needle)
      if (!point) throw new Error(`Could not locate terminal text "${needle}"`)
      return point
    }

    const openedLinksPath = path.join(app.userDataDir, 'opened-links.txt')
    const readOpenedLinks = () => readFile(openedLinksPath, 'utf8').catch(() => '')

    // Hovering an OSC 8 link shows the custom tooltip; right-clicking opens the context menu without navigating.
    const oscPoint = await pointForText('Open issue')
    await page.mouse.move(oscPoint.x, oscPoint.y)
    await expect.poll(async () => (await page.locator('.og-tooltip').allTextContents()).join('')).toContain(oscUrl)

    await page.mouse.click(oscPoint.x, oscPoint.y, { button: 'right' })
    await page.locator('.og-menu').waitFor()
    expect(await readOpenedLinks()).toBe('')
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('.og-menu').count()).toBe(0)

    // Primary-clicking the OSC 8 link opens the URL externally with no native confirm dialog.
    await page.mouse.move(oscPoint.x + 200, oscPoint.y)
    await page.mouse.move(oscPoint.x, oscPoint.y)
    await expect.poll(async () => (await page.locator('.og-tooltip').allTextContents()).join('')).toContain(oscUrl)
    await page.mouse.click(oscPoint.x, oscPoint.y)
    await expect.poll(readOpenedLinks).toBe(`${oscUrl}\n`)

    // Hovering and primary-clicking a plain-text URL opens it without trailing sentence punctuation.
    const plainPoint = await pointForText('terminal-plain-link')
    await page.mouse.move(plainPoint.x, plainPoint.y)
    await expect.poll(async () => (await page.locator('.og-tooltip').allTextContents()).join('')).toContain(plainUrl)
    await page.mouse.click(plainPoint.x, plainPoint.y)
    await expect.poll(readOpenedLinks).toBe(`${oscUrl}\n${plainUrl}\n`)
    expect(confirmDialogs).toBe(0)
  })
})
