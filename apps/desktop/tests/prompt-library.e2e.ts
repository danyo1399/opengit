import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Locator, Page } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, standInAgentModel, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []
const extraDirs: string[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
  for (const dir of extraDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Repository actions' })
const terminalOutput = (page: Page) =>
  page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off) .xterm-rows').innerText()

async function setupFixture() {
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# alpha\n')
    f.commit('Initial commit', '2026-12-01T09:00:00Z')
  })
  const alphaDir = fixture.path('alpha')
  await fs.rename(fixture.dir, alphaDir)

  const wtDir = fixture.path('feat-wt')
  fixture.gitIn(alphaDir, ['worktree', 'add', '-q', '-b', 'feat-wt', wtDir])

  const betaDir = fixture.path('beta')
  await fs.mkdir(betaDir, { recursive: true })
  fixture.gitIn(betaDir, ['init', '-q', '-b', 'main'])
  await fs.writeFile(path.join(betaDir, 'README.md'), '# beta\n')
  fixture.gitIn(betaDir, ['add', '.'])
  fixture.gitIn(betaDir, ['commit', '-q', '-m', 'Initial beta'])

  const [alphaReal, wtReal, betaReal] = await Promise.all([
    fs.realpath(alphaDir),
    fs.realpath(wtDir),
    fs.realpath(betaDir),
  ])

  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-prompts-e2e-'))
  extraDirs.push(userDataDir)

  await fs.writeFile(
    path.join(userDataDir, 'profiles.json'),
    JSON.stringify([
      { id: 'default', name: 'Default', authorName: '', email: '', syncGitconfig: false },
      { id: 'work', name: 'Work', authorName: '', email: '', syncGitconfig: false },
    ]),
  )
  await fs.mkdir(path.join(userDataDir, 'profiles', 'work'), { recursive: true })

  return { fixture, userDataDir, alphaReal, wtReal, betaReal }
}

async function openPreferencesPrompts(page: Page): Promise<void> {
  await page.keyboard.press(`${mod}+,`)
  await page.getByTestId('preferences').waitFor()
  await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: 'Prompts' }).click()
  await page.getByTestId('preferences-prompts').waitFor()
}

async function rightClickSlice(page: Page, field: Locator, before: string, mid: string): Promise<void> {
  const coords = await field.evaluate(
    (el, { prefix, slice }) => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')!
      ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
      const paddingLeft = parseFloat(style.paddingLeft) || 0
      const paddingTop = parseFloat(style.paddingTop) || 0
      const borderLeft = parseFloat(style.borderLeftWidth) || 0
      const borderTop = parseFloat(style.borderTopWidth) || 0
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4
      const textX = ctx.measureText(prefix).width + ctx.measureText(slice).width / 2
      return {
        x: rect.left + borderLeft + paddingLeft + textX - el.scrollLeft,
        y: rect.top + borderTop + paddingTop + lineHeight / 2 - el.scrollTop,
      }
    },
    { prefix: before, slice: mid },
  )
  await page.mouse.click(coords.x, coords.y, { button: 'right' })
}

async function openPromptsSubmenu(page: Page, target: Locator, openMenu?: () => Promise<void>): Promise<Locator> {
  if (openMenu) await openMenu()
  else await target.click({ button: 'right' })
  const rootMenu = page.getByRole('menu').first()
  await rootMenu.waitFor()
  const promptsItem = rootMenu.getByRole('menuitem', { name: 'Prompts', exact: true })
  expect(await promptsItem.getAttribute('aria-haspopup')).toBe('true')
  const indicator = await promptsItem.evaluate((el) => {
    const label = el.querySelector('.og-menu__item-label')
    const svg = el.querySelector('.og-menu__arrow svg')
    if (!label || !svg) return null
    const labelRect = label.getBoundingClientRect()
    const rect = svg.getBoundingClientRect()
    const style = getComputedStyle(svg)
    const contentWidth = rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const contentHeight = rect.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    return {
      visible: style.display !== 'none' && style.visibility !== 'hidden',
      contentWidth,
      contentHeight,
      isRightOfLabel: rect.left >= labelRect.right,
    }
  })
  expect(indicator).not.toBeNull()
  expect(indicator!.visible).toBe(true)
  expect(indicator!.contentWidth).toBeGreaterThanOrEqual(10)
  expect(indicator!.contentHeight).toBeGreaterThanOrEqual(10)
  expect(indicator!.isRightOfLabel).toBe(true)
  await promptsItem.click()
  const menus = page.getByRole('menu')
  await expect.poll(() => menus.count()).toBe(2)
  return menus.nth(1)
}

async function submenuEntries(submenu: Locator): Promise<string[]> {
  return submenu.locator('.og-menu__items > *').evaluateAll((nodes) =>
    nodes.map((node) => (node.getAttribute('role') === 'separator' ? '---' : (node.textContent ?? '').trim())),
  )
}

describe('prompt library', () => {
  test('manages profile and repository prompts, filters and inserts without auto-submit, quick-captures selections, and shares across worktrees per profile', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const { fixture, userDataDir, alphaReal, wtReal, betaReal } = await setupFixture()

    app = await launchApp({ openPath: alphaReal, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // 1. CRUD in Preferences › Prompts
    await openPreferencesPrompts(page)

    // Create repository prompt with blank label (defaults to first non-empty line).
    await page.getByTestId('prompts-add-repo').click()
    let dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Prompt').fill('\nRepo review checklist\nCheck tests and edge cases.')
    await dialog.getByRole('button', { name: 'Save prompt', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    // Create a second repo prompt for terminal paste-without-submit test.
    await page.getByTestId('prompts-add-repo').click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Label').fill('Echo test')
    await dialog.getByLabel('Prompt').fill('echo "PROMPT_$((20+22))"\n')
    await dialog.getByRole('button', { name: 'Save prompt', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    // Create a profile prompt, then edit it.
    await page.getByTestId('prompts-add-profile').click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Label').fill('Explain diff')
    await dialog.getByLabel('Prompt').fill('Explain the diff briefly.')
    await dialog.getByRole('button', { name: 'Save prompt', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    const profileSection = page.getByTestId('prompts-profile-section')
    const explainRow = profileSection.getByTestId('prompt-row').filter({ hasText: 'Explain diff' })
    await explainRow.getByRole('button', { name: 'Edit…' }).click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Label').fill('Summarize diff')
    await dialog.getByLabel('Prompt').fill('Summarize the diff clearly.')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await profileSection.getByText('Summarize diff').waitFor()

    // Create and delete a temporary profile prompt.
    await page.getByTestId('prompts-add-profile').click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Label').fill('Temp prompt')
    await dialog.getByLabel('Prompt').fill('Temporary text')
    await dialog.getByRole('button', { name: 'Save prompt', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    const tempRow = profileSection.getByTestId('prompt-row').filter({ hasText: 'Temp prompt' })
    await tempRow.getByRole('button', { name: 'Delete' }).click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    expect(await profileSection.getByText('Temp prompt').count()).toBe(0)

    // 2. Agent Chat composer: ordering, type-to-filter with highlight, insert without auto-submit.
    await page.locator(`[data-tab-id="repo:${alphaReal}"]`).click()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    const chatInput = page.getByTestId('chat-input')
    await expect.poll(() => chatInput.isDisabled()).toBe(false)

    let submenu = await openPromptsSubmenu(page, chatInput)
    expect(await submenuEntries(submenu)).toEqual([
      'Repo review checklist',
      'Echo test',
      '---',
      'Summarize diff',
      '---',
      'Manage prompts…',
    ])

    // Filter inside submenu with match highlighting and confirm via Enter (must NOT submit chat).
    await page.keyboard.type('summ')
    expect(await submenu.getByTestId('menu-filter').locator('.og-menu__filter-query').textContent()).toBe('summ')
    const activeItem = submenu.locator('.og-menu__item--active')
    await activeItem.waitFor()
    expect(await activeItem.locator('mark.og-menu__match').allTextContents()).toEqual(['Summ'])
    await page.keyboard.press('Enter')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
    await expect.poll(() => chatInput.inputValue()).toBe('Summarize the diff clearly.')
    expect(model.requests.length).toBe(0)

    // 3. Replace current selection in composer without auto-submit.
    await chatInput.fill('before OLD after')
    await chatInput.evaluate((el: HTMLTextAreaElement) => {
      el.focus()
      el.setSelectionRange(7, 10)
    })
    submenu = await openPromptsSubmenu(page, chatInput, () => rightClickSlice(page, chatInput, 'before ', 'OLD'))
    await submenu.getByRole('menuitem', { name: 'Repo review checklist', exact: true }).click()
    await expect.poll(() => chatInput.inputValue()).toBe('before \nRepo review checklist\nCheck tests and edge cases. after')
    expect(model.requests.length).toBe(0)

    // 4. Quick capture via "Save selection as prompt…" with repository scope.
    await chatInput.fill('prefix Captured snippet suffix')
    await chatInput.evaluate((el: HTMLTextAreaElement) => {
      el.focus()
      el.setSelectionRange(7, 23)
    })
    await rightClickSlice(page, chatInput, 'prefix ', 'Captured snippet')
    await page.getByRole('menu').waitFor()
    await page.getByRole('menuitem', { name: 'Save selection as prompt…', exact: true }).click()
    dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Label').fill('Captured repo prompt')
    await dialog.getByRole('radio', { name: /Current repository/ }).click()
    expect(await dialog.getByLabel('Prompt').inputValue()).toBe('Captured snippet')
    await dialog.getByRole('button', { name: 'Save prompt', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    submenu = await openPromptsSubmenu(page, chatInput)
    expect(await submenuEntries(submenu)).toEqual([
      'Repo review checklist',
      'Echo test',
      'Captured repo prompt',
      '---',
      'Summarize diff',
      '---',
      'Manage prompts…',
    ])

    // 5. "Manage prompts…" opens Preferences › Prompts directly.
    await submenu.getByRole('menuitem', { name: 'Manage prompts…', exact: true }).click()
    await page.getByTestId('preferences-prompts').waitFor()

    // 6. Terminal context menu: same ordering, paste into PTY without auto-submit.
    await page.locator(`[data-tab-id="repo:${alphaReal}"]`).click()
    await toolbar(page).getByRole('button', { name: 'Terminal', exact: true }).click()
    await page.getByTestId('terminal-panel').waitFor()
    const termView = page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)')
    await termView.click()
    await page.keyboard.type('echo READY_CHECK')
    await page.keyboard.press('Enter')
    await expect.poll(() => terminalOutput(page), { timeout: 20_000 }).toContain('READY_CHECK')

    submenu = await openPromptsSubmenu(page, termView)
    expect(await submenuEntries(submenu)).toEqual([
      'Repo review checklist',
      'Echo test',
      'Captured repo prompt',
      '---',
      'Summarize diff',
      '---',
      'Manage prompts…',
    ])
    await submenu.getByRole('menuitem', { name: 'Echo test', exact: true }).click()
    await expect.poll(() => terminalOutput(page)).toContain('echo "PROMPT_$((20+22))"')
    await page.waitForTimeout(300)
    expect(await terminalOutput(page)).not.toContain('PROMPT_42')
    await page.keyboard.press('Enter')
    await expect.poll(() => terminalOutput(page), { timeout: 20_000 }).toContain('PROMPT_42')

    // Stored in profile data dir, never in repo working tree.
    const promptsPath = path.join(userDataDir, 'prompts.json')
    const rawDoc = await fs.readFile(promptsPath, 'utf8')
    expect(rawDoc).toContain('Captured repo prompt')
    expect(fixture.gitIn(alphaReal, ['status', '--porcelain']).trim()).toBe('')
    expect(fixture.gitIn(wtReal, ['status', '--porcelain']).trim()).toBe('')

    // 7. Linked worktree sees alpha's repository prompts and profile prompts.
    await app.close()
    app = await launchApp({ openPath: wtReal, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-input').isDisabled()).toBe(false)
    submenu = await openPromptsSubmenu(page, page.getByTestId('chat-input'))
    expect(await submenuEntries(submenu)).toEqual([
      'Repo review checklist',
      'Echo test',
      'Captured repo prompt',
      '---',
      'Summarize diff',
      '---',
      'Manage prompts…',
    ])
    await page.keyboard.press('Escape')

    // 8. Different repository sees profile prompts only, not alpha's repo prompts.
    await app.close()
    app = await launchApp({ openPath: betaReal, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-input').isDisabled()).toBe(false)
    submenu = await openPromptsSubmenu(page, page.getByTestId('chat-input'))
    expect(await submenuEntries(submenu)).toEqual([
      'Summarize diff',
      '---',
      'Manage prompts…',
    ])
    await page.keyboard.press('Escape')

    // 9. Different profile does not see default profile's prompts.
    await app.close()
    app = await launchApp({ openPath: alphaReal, userDataDir, profile: 'work' })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await openPreferencesPrompts(page)
    expect(await page.getByTestId('prompt-row').count()).toBe(0)
  })
})
