import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { defaultBotSettings, parseBotAgentsMd } from '../src/shared/bots'
import { openBotsDb } from '../src/main/botsDb'
import { launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

async function sectionNames(page: LaunchedApp['page']): Promise<string[]> {
  return page.getByTestId('bot-group-name').evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ''))
}

async function botIdsInSection(page: LaunchedApp['page'], selector: string): Promise<string[]> {
  return page
    .locator(selector)
    .getByTestId('bot-row')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-id') ?? ''))
}

describe('Bots collapsible, reorderable sections E2E', () => {
  test('supports creating, renaming, reordering, collapsing, assigning bots, Pinned/Ungrouped rules, sub-bot parenting, delete confirmation, and restart persistence', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-sections-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    try {
      seed.insertBot({
        id: 'bot-alpha',
        name: 'Alpha Bot',
        parentBotId: null,
        createdAt: 1_700_000_001_000,
        updatedAt: 1_700_000_001_000,
        about: 'Alpha top-level bot.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Alpha latest',
        lastMessageAt: 1_700_000_001_000,
        unread: 2,
      })
      seed.insertBot({
        id: 'bot-beta',
        name: 'Beta Bot',
        parentBotId: null,
        createdAt: 1_700_000_002_000,
        updatedAt: 1_700_000_002_000,
        about: 'Beta top-level bot.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Beta latest',
        lastMessageAt: 1_700_000_002_000,
        unread: 0,
      })
      seed.insertBot({
        id: 'bot-child',
        name: 'Alpha Child',
        parentBotId: 'bot-alpha',
        createdAt: 1_700_000_003_000,
        updatedAt: 1_700_000_003_000,
        about: 'Sub-bot of Alpha.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Child latest',
        lastMessageAt: 1_700_000_003_000,
        unread: 1,
      })
    } finally {
      seed.close()
    }

    app = await launchApp({ userDataDir })
    let { page } = app

    await page.getByTestId('welcome-view').waitFor()
    let botsPage = await openBotsWindow(app)
    await botsPage.getByTestId('bots-list').waitFor()

    const agentsMdPath = (botId: string) => path.join(userDataDir, 'bots', botId, 'AGENTS.md')
    const readAgentsMd = (botId: string) => fs.readFile(agentsMdPath(botId), 'utf8')

    // 1. Flat headerless list when no custom sections and no pinned bots exist; sub-bots are hidden
    expect(await botsPage.getByTestId('bot-group').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-row').count()).toBe(2)
    expect(await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-child"]').count()).toBe(0)
    for (const botId of ['bot-alpha', 'bot-beta', 'bot-child']) {
      const md = await readAgentsMd(botId)
      expect(parseBotAgentsMd(md).section).toBeUndefined()
      expect(md).not.toContain('You belong to the')
    }

    // 2. Create first section via New section button and inline rename with Enter
    await botsPage.getByTestId('bot-new-section').click()
    const renameInput = botsPage.getByTestId('bot-group-rename-input')
    await renameInput.waitFor()
    await renameInput.fill('Work')
    await renameInput.press('Enter')
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Work', 'Ungrouped'])

    // Empty custom section shows empty/drop placeholder
    const workSection = botsPage.locator('[data-testid="bot-group"]').filter({ hasText: 'Work' })
    expect(await workSection.getByTestId('bot-group-empty').isVisible()).toBe(true)

    // 3. Create second section, cancel rename with Escape -> keeps generated default name, then rename via header context menu
    await botsPage.getByTestId('bot-new-section').click()
    await botsPage.getByTestId('bot-group-rename-input').waitFor()
    await botsPage.getByTestId('bot-group-rename-input').press('Escape')
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Work', 'New section', 'Ungrouped'])

    // Duplicate rename is rejected with error toast and restores previous name
    const newSecHeader = botsPage
      .locator('[data-testid="bot-group"]')
      .filter({ hasText: 'New section' })
      .getByTestId('bot-group-header')
    await newSecHeader.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Rename' }).click()
    await botsPage.getByTestId('bot-group-rename-input').fill('work')
    await botsPage.getByTestId('bot-group-rename-input').press('Enter')
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Work', 'New section', 'Ungrouped'])

    // Valid rename to Ops
    await newSecHeader.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Rename' }).click()
    await botsPage.getByTestId('bot-group-rename-input').fill('Ops')
    await botsPage.getByTestId('bot-group-rename-input').press('Enter')
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Work', 'Ops', 'Ungrouped'])

    // 4. Reorder Ops above Work via Move up control on custom header
    const opsGroup = botsPage.locator('[data-testid="bot-group"]').filter({ hasText: 'Ops' })
    await opsGroup.getByTestId('bot-group-header').hover()
    await opsGroup.getByTestId('bot-group-move-up').click()
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Ops', 'Work', 'Ungrouped'])

    // Reorder back via keyboard ArrowDown on the drag handle
    const opsHandle = opsGroup.getByTestId('bot-group-drag-handle')
    await opsHandle.focus()
    await botsPage.keyboard.press('ArrowDown')
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Work', 'Ops', 'Ungrouped'])

    // Built-in Ungrouped has no menu or drag handle
    const ungroupedSection = botsPage.locator('[data-testid="bot-group"][data-builtin-group="ungrouped"]')
    expect(await ungroupedSection.getByTestId('bot-group-menu').count()).toBe(0)
    expect(await ungroupedSection.getByTestId('bot-group-drag-handle').count()).toBe(0)

    // 5. Move Alpha Bot to Work via context menu "Move to section" submenu -> sub-bot follows Alpha into Work
    const alphaRow = botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]')
    await alphaRow.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Move to section' }).hover()
    await botsPage.getByRole('menuitem', { name: 'Work' }).click()

    const workGroupId = await workSection.getAttribute('data-group-id')
    expect(workGroupId).toBeTruthy()
    const workSel = `[data-testid="bot-group"][data-group-id="${workGroupId}"]`
    // Sub-bot is collapsed under Alpha by default; Work header shows top-level count=1 and aggregates Alpha (2) + Child (1) = 3 unread.
    await expect.poll(() => botIdsInSection(botsPage, workSel)).toEqual(['bot-alpha'])
    expect(await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-child"]').count()).toBe(0)
    expect(await botsPage.locator(workSel).getAttribute('data-bot-count')).toBe('1')
    expect(await botsPage.locator(workSel).getByTestId('bot-group-count').textContent()).toBe('1')
    expect(await botsPage.locator(workSel).getByTestId('bot-group-unread').textContent()).toBe('3')
    // Expanding Alpha inside Work reveals bot-child flush inside Work with plain expanded group styling and parent-aligned avatar while keeping section top-level count=1
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]').getByTestId('bot-row-expand-toggle').click()
    await expect.poll(() => botIdsInSection(botsPage, workSel)).toEqual(['bot-alpha', 'bot-child'])
    expect(await botsPage.locator(workSel).getByTestId('bot-group-count').textContent()).toBe('1')
    const sectionSubGroupGeom = await botsPage.evaluate(() => {
      const group = document.querySelector('[data-testid="bot-parent-group"][data-parent-bot-id="bot-alpha"]') as HTMLElement
      const parentAvatar = document
        .querySelector('[data-testid="bot-row"][data-bot-id="bot-alpha"] .og-bot-avatar')!
        .getBoundingClientRect()
      const childRow = document.querySelector('[data-testid="bot-row"][data-bot-id="bot-child"]') as HTMLElement
      const childAvatar = childRow.querySelector('.og-bot-avatar')!.getBoundingClientRect()
      return {
        groupBg: getComputedStyle(group).backgroundColor,
        groupBoxShadow: getComputedStyle(group).boxShadow,
        childPaddingLeft: parseFloat(getComputedStyle(childRow).paddingLeft),
        avatarDeltaX: Math.abs(childAvatar.x - parentAvatar.x),
      }
    })
    expect(sectionSubGroupGeom.groupBg).toBe('rgba(0, 0, 0, 0)')
    expect(sectionSubGroupGeom.groupBoxShadow).toBe('none')
    expect(sectionSubGroupGeom.childPaddingLeft).toBe(0)
    expect(sectionSubGroupGeom.avatarDeltaX).toBeLessThanOrEqual(0.5)
    // Collapse Alpha back before continuing drag/pin assertions
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]').getByTestId('bot-row-expand-toggle').click()
    await expect.poll(() => botIdsInSection(botsPage, workSel)).toEqual(['bot-alpha'])

    // Moving Alpha to Work still updates both Alpha's and its hidden sub-bot's AGENTS.md on disk; ungrouped Beta omits section
    for (const botId of ['bot-alpha', 'bot-child']) {
      await expect.poll(async () => parseBotAgentsMd(await readAgentsMd(botId)).section).toBe('Work')
      const md = await readAgentsMd(botId)
      expect(md).toContain('You belong to the "Work" section.')
    }
    expect(parseBotAgentsMd(await readAgentsMd('bot-child')).parentBotId).toBe('bot-alpha')
    expect(parseBotAgentsMd(await readAgentsMd('bot-beta')).section).toBeUndefined()

    // 6. Pin Alpha -> appears in built-in Pinned at top, keeps groupId=Work; context menu Move to Ops keeps it in Pinned; unpin returns it to Ops!
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]').click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Pin to top' }).click()
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Pinned', 'Work', 'Ops', 'Ungrouped'])
    const pinnedSel = '[data-testid="bot-group"][data-builtin-group="pinned"]'
    await expect.poll(() => botIdsInSection(botsPage, pinnedSel)).toEqual(['bot-alpha'])
    expect(await botsPage.locator(workSel).getByTestId('bot-row').count()).toBe(0)
    // Pinned bot retains its custom section in AGENTS.md and never renders "Pinned"
    for (const botId of ['bot-alpha', 'bot-child']) {
      const md = await readAgentsMd(botId)
      expect(parseBotAgentsMd(md).section).toBe('Work')
      expect(md).not.toContain('section: Pinned')
      expect(md).not.toContain('You belong to the "Pinned" section.')
    }

    // Context menu move of pinned bot updates stored groupId to Ops while staying in Pinned
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]').click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Move to section' }).hover()
    await botsPage.getByRole('menuitem', { name: 'Ops' }).click()
    const opsGroupId = await opsGroup.getAttribute('data-group-id')
    const opsSel = `[data-testid="bot-group"][data-group-id="${opsGroupId}"]`
    await expect
      .poll(() => botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]').getAttribute('data-group-id'))
      .toBe(opsGroupId)
    expect(await botIdsInSection(botsPage, pinnedSel)).toEqual(['bot-alpha'])
    for (const botId of ['bot-alpha', 'bot-child']) {
      await expect.poll(async () => parseBotAgentsMd(await readAgentsMd(botId)).section).toBe('Ops')
      expect(await readAgentsMd(botId)).toContain('You belong to the "Ops" section.')
    }

    // Drag pinned Alpha onto Work section -> moves to Work AND unpins atomically!
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]').dragTo(botsPage.locator(workSel))
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Work', 'Ops', 'Ungrouped'])
    await expect.poll(() => botIdsInSection(botsPage, workSel)).toEqual(['bot-alpha'])
    for (const botId of ['bot-alpha', 'bot-child']) {
      await expect.poll(async () => parseBotAgentsMd(await readAgentsMd(botId)).section).toBe('Work')
    }

    // Rename populated Work section -> Engineering updates both Alpha's and sub-bot's AGENTS.md on disk
    await botsPage.locator(workSel).getByTestId('bot-group-header').click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Rename' }).click()
    await botsPage.getByTestId('bot-group-rename-input').fill('Engineering')
    await botsPage.getByTestId('bot-group-rename-input').press('Enter')
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Engineering', 'Ops', 'Ungrouped'])
    for (const botId of ['bot-alpha', 'bot-child']) {
      await expect.poll(async () => parseBotAgentsMd(await readAgentsMd(botId)).section).toBe('Engineering')
      expect(await readAgentsMd(botId)).toContain('You belong to the "Engineering" section.')
    }
    expect(parseBotAgentsMd(await readAgentsMd('bot-beta')).section).toBeUndefined()

    // 7. Collapse Work and Ungrouped -> hides rows while preserving Work's aggregated unread badge (Alpha 2 + Child 1 = 3)
    await botsPage.locator(workSel).getByTestId('bot-group-collapse').click()
    await expect.poll(() => botsPage.locator(workSel).getAttribute('data-collapsed')).toBe('true')
    expect(await botsPage.locator(workSel).getByTestId('bot-row').count()).toBe(0)
    expect(await botsPage.locator(workSel).getByTestId('bot-group-unread').textContent()).toBe('3')

    await ungroupedSection.getByTestId('bot-group-collapse').click()
    await expect.poll(() => ungroupedSection.getAttribute('data-collapsed')).toBe('true')

    // 8. Restart Electron app -> sections, order, membership, and collapsed states persist
    await app.close()
    app = null

    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    botsPage = await openBotsWindow(app)
    await botsPage.getByTestId('bots-list').waitFor()

    await expect.poll(() => sectionNames(botsPage)).toEqual(['Engineering', 'Ops', 'Ungrouped'])
    expect(await botsPage.locator(workSel).getAttribute('data-collapsed')).toBe('true')
    expect(await botsPage.locator('[data-testid="bot-group"][data-builtin-group="ungrouped"]').getAttribute('data-collapsed')).toBe('true')

    // After restart, AGENTS.md on disk still reflects Engineering for Alpha and its sub-bot, and Ungrouped for Beta
    for (const botId of ['bot-alpha', 'bot-child']) {
      const md = await readAgentsMd(botId)
      expect(parseBotAgentsMd(md).section).toBe('Engineering')
      expect(md).toContain('You belong to the "Engineering" section.')
    }
    expect(parseBotAgentsMd(await readAgentsMd('bot-beta')).section).toBeUndefined()

    // 9. Delete empty Ops section (no confirmation dialog)
    await botsPage.locator(opsSel).getByTestId('bot-group-header').click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Delete section…' }).click()
    await expect.poll(() => sectionNames(botsPage)).toEqual(['Engineering', 'Ungrouped'])

    // 10. Delete non-empty Engineering section -> confirmation dialog explains bots move to Ungrouped -> returns to flat list!
    await botsPage.locator(workSel).getByTestId('bot-group-header').click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Delete section…' }).click()
    const confirmDialog = botsPage.getByRole('dialog')
    await confirmDialog.waitFor()
    expect(await confirmDialog.textContent()).toContain('Ungrouped')
    await confirmDialog.getByRole('button', { name: 'Delete section' }).click()

    // No custom sections and no pinned bots -> back to flat headerless list with both top-level bots preserved (sub-bot remains hidden)!
    await expect.poll(() => botsPage.getByTestId('bot-group').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-row').count()).toBe(2)

    // Deleting the section removes section frontmatter and intro sentence from Alpha and its sub-bot
    for (const botId of ['bot-alpha', 'bot-beta', 'bot-child']) {
      await expect.poll(async () => parseBotAgentsMd(await readAgentsMd(botId)).section).toBeUndefined()
      const md = await readAgentsMd(botId)
      expect(md).not.toContain('\nsection:')
      expect(md).not.toContain('You belong to the')
    }
  })
})
