import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { defaultBotSettings } from '../src/shared/bots'
import { openBotsDb } from '../src/main/botsDb'
import { launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

describe('Bots message pinning and in-chat search E2E', () => {
  test('supports pinning with attribution, pinned bar/popover, header menu, in-chat search with keyboard navigation, and preserves quote jump', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-msg-pins-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let m1 = 0
    let m2 = 0
    let m3 = 0
    let mSystem = 0
    let mQuote = 0
    try {
      seed.insertBot({
        id: 'bot-helper',
        name: 'Helper Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Helpful assistant.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Latest reply',
        lastMessageAt: 1_700_000_060_000,
        unread: 0,
      })

      m1 = seed.insertMessage(
        'bot-helper',
        { kind: 'user', text: 'First ALPHA_NEEDLE question about migrations' },
        1_700_000_010_000,
      )
      m2 = seed.insertMessage(
        'bot-helper',
        { kind: 'assistant', text: 'Bot pinned ALPHA_NEEDLE guidance on WAL mode', thinking: 'HIDDEN_THINKING_WORD', streaming: false },
        1_700_000_020_000,
      )
      mSystem = seed.insertMessage(
        'bot-helper',
        {
          kind: 'user',
          text: 'SYSTEM_ONLY_TOKEN sub-bot finished',
          origin: { kind: 'system', source: 'sub-bot-settle', label: 'Worker' },
        },
        1_700_000_030_000,
      )
      seed.insertMessage(
        'bot-helper',
        { kind: 'tool', id: 'tool-1', name: 'bash', summary: 'TOOL_ONLY_TOKEN check', status: 'done', output: 'ok' },
        1_700_000_035_000,
      )
      seed.insertMessage(
        'bot-helper',
        { kind: 'notice', text: 'NOTICE_ONLY_TOKEN compacted', tone: 'info' },
        1_700_000_040_000,
      )
      m3 = seed.insertMessage(
        'bot-helper',
        { kind: 'user', text: 'Second message about BETA_CHECKLIST deployment' },
        1_700_000_050_000,
      )
      mQuote = seed.insertMessage(
        'bot-helper',
        {
          kind: 'user',
          text: 'Following up on earlier question',
          quote: { messageId: String(m1), author: 'user', excerpt: 'First ALPHA_NEEDLE question about migrations' },
        },
        1_700_000_060_000,
      )

      // Seed one bot-created pin on m2 so attribution ("Pinned by Helper Bot") is exercised immediately.
      seed.pinMessage('bot-helper', m2, { kind: 'bot', botId: 'bot-helper', name: 'Helper Bot' }, 1_700_000_025_000)
    } finally {
      seed.close()
    }

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app)
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-helper"]').click()
    await botsPage.getByTestId('bot-transcript').waitFor()

    // Seeded bot pin shows pinned bar with count 1 and bubble indicator with "Pinned by Helper Bot".
    await botsPage.getByTestId('bot-pinned-bar').waitFor()
    expect(await botsPage.getByTestId('bot-pinned-count').textContent()).toBe('1')
    expect(await botsPage.getByTestId('bot-pinned-bar-excerpt').textContent()).toContain('ALPHA_NEEDLE')

    const m2Row = botsPage.locator(`[data-testid="bot-message-assistant"][data-message-id="${m2}"]`)
    const m2Indicator = m2Row.getByTestId('bot-message-pinned-indicator')
    expect(await m2Indicator.getAttribute('aria-label')).toBe('Pinned by Helper Bot')

    // System message has no pin action button and no pin context-menu item.
    const sysRow = botsPage.locator(`[data-testid="bot-message-system"][data-message-id="${mSystem}"]`)
    expect(await sysRow.getByTestId('bot-pin-btn').count()).toBe(0)
    await sysRow.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Copy message' }).waitFor()
    expect(await botsPage.getByRole('menuitem', { name: 'Pin message' }).count()).toBe(0)
    await botsPage.keyboard.press('Escape')

    // Pin m1 via bubble hover pin button -> count becomes 2 and indicator says "Pinned by You".
    const m1Row = botsPage.locator(`[data-testid="bot-message-user"][data-message-id="${m1}"]`)
    await m1Row.hover()
    await m1Row.getByTestId('bot-pin-btn').click()
    await expect.poll(() => botsPage.getByTestId('bot-pinned-count').textContent()).toBe('2')
    expect(await m1Row.getByTestId('bot-message-pinned-indicator').getAttribute('aria-label')).toBe('Pinned by You')

    // Pin m3 via transcript context menu.
    const m3Row = botsPage.locator(`[data-testid="bot-message-user"][data-message-id="${m3}"]`)
    await m3Row.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Pin message' }).click()
    await expect.poll(() => botsPage.getByTestId('bot-pinned-count').textContent()).toBe('3')

    // Open pinned popover from pinned bar, check items and attribution, click jump -> closes popover & highlights target.
    await botsPage.getByTestId('bot-pinned-bar').click()
    await botsPage.getByTestId('bot-pinned-popover').waitFor()
    expect(await botsPage.getByTestId('bot-pinned-item').count()).toBe(3)

    const m2PinItem = botsPage.locator(`[data-testid="bot-pinned-item"][data-message-id="${m2}"]`)
    expect(await m2PinItem.getByTestId('bot-pinned-item-attribution').textContent()).toBe('Pinned by Helper Bot')
    await m2PinItem.getByTestId('bot-pinned-item-jump').click()
    await expect.poll(() => botsPage.getByTestId('bot-pinned-popover').count()).toBe(0)
    expect(await m2Row.evaluate((el) => el.classList.contains('og-bots__row--highlight'))).toBe(true)

    // Open pinned popover via header menu "Pinned messages (3)", unpin m3 from popover, then close with Esc.
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Pinned messages (3)' }).click()
    await botsPage.getByTestId('bot-pinned-popover').waitFor()
    await botsPage
      .locator(`[data-testid="bot-pinned-item"][data-message-id="${m3}"]`)
      .getByTestId('bot-pinned-item-unpin')
      .click()
    await expect.poll(() => botsPage.getByTestId('bot-pinned-count').textContent()).toBe('2')
    await botsPage.keyboard.press('Escape')
    await expect.poll(() => botsPage.getByTestId('bot-pinned-popover').count()).toBe(0)

    // Open search via Cmd/Ctrl+F inside bot pane.
    await botsPage.getByTestId('bot-transcript').click()
    await botsPage.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')
    await botsPage.getByTestId('bot-search-panel').waitFor()
    const searchInput = botsPage.getByTestId('bot-search-input')

    // Type query -> debounced FTS5 results appear with highlighted excerpt and pin indicator.
    await searchInput.fill('ALPHA_NEEDLE')
    await expect.poll(() => botsPage.getByTestId('bot-search-result').count()).toBe(2)
    expect(await botsPage.locator('[data-testid="bot-search-result"] mark.og-bots__search-mark').count()).toBeGreaterThan(0)
    expect(await botsPage.getByTestId('bot-search-result-pin').count()).toBe(2)

    // ArrowDown + Enter selects second result, closes search, and highlights target message.
    await searchInput.press('ArrowDown')
    const activeMessageId = await botsPage
      .locator('[data-testid="bot-search-result"][data-active="true"]')
      .getAttribute('data-message-id')
    expect(activeMessageId).toBeTruthy()
    await searchInput.press('Enter')
    await expect.poll(() => botsPage.getByTestId('bot-search-panel').count()).toBe(0)
    const jumpedRow = botsPage.locator(`[data-message-id="${activeMessageId}"]`)
    expect(await jumpedRow.evaluate((el) => el.classList.contains('og-bots__row--highlight'))).toBe(true)

    // Open search via header toggle, verify no-results state for non-matching or non-visible items, clear -> idle, Esc -> closes.
    await botsPage.getByTestId('bot-search-toggle').click()
    await botsPage.getByTestId('bot-search-panel').waitFor()
    await searchInput.fill('SYSTEM_ONLY_TOKEN')
    await botsPage.getByTestId('bot-search-empty').waitFor()
    expect(await botsPage.getByTestId('bot-search-empty').textContent()).toContain('No messages match')
    expect(await botsPage.getByTestId('bot-search-empty').textContent()).toContain('SYSTEM_ONLY_TOKEN')

    await botsPage.getByTestId('bot-search-clear').click()
    await botsPage.getByTestId('bot-search-idle').waitFor()
    await searchInput.press('Escape')
    await expect.poll(() => botsPage.getByTestId('bot-search-panel').count()).toBe(0)

    // Existing quote-reply jump remains unaffected.
    const quoteRow = botsPage.locator(`[data-testid="bot-message-user"][data-message-id="${mQuote}"]`)
    await quoteRow.getByTestId('bot-message-quote').click()
    expect(await m1Row.evaluate((el) => el.classList.contains('og-bots__row--highlight'))).toBe(true)
  })
})
