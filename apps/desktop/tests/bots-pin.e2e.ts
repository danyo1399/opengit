import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { defaultBotSettings } from '../src/shared/bots'
import { openBotsDb } from '../src/main/botsDb'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

async function rowIds(page: LaunchedApp['page']): Promise<string[]> {
  return page.getByTestId('bot-row').evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-id') ?? ''))
}

async function rowPinnedStates(page: LaunchedApp['page']): Promise<Record<string, string | null>> {
  return page.getByTestId('bot-row').evaluateAll((els) => {
    const map: Record<string, string | null> = {}
    for (const el of els) {
      map[el.getAttribute('data-bot-id') ?? ''] = el.getAttribute('data-pinned')
    }
    return map
  })
}

describe('Bots pin and unpin E2E', () => {
  test('pins and unpins top-level bots via context menu and hover button, persists across restart, and excludes sub-bots', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-pin-e2e-'))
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
        profile: 'Oldest top-level bot.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Alpha preview',
        lastMessageAt: 1_700_000_001_000,
        unread: 0,
      })
      seed.insertBot({
        id: 'bot-beta',
        name: 'Beta Bot',
        parentBotId: null,
        createdAt: 1_700_000_002_000,
        updatedAt: 1_700_000_002_000,
        profile: 'Middle top-level bot.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Beta preview',
        lastMessageAt: 1_700_000_002_000,
        unread: 0,
      })
      seed.insertBot({
        id: 'bot-gamma',
        name: 'Gamma Bot',
        parentBotId: null,
        createdAt: 1_700_000_003_000,
        updatedAt: 1_700_000_003_000,
        profile: 'Newest top-level bot.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Gamma preview',
        lastMessageAt: 1_700_000_003_000,
        unread: 0,
      })
      seed.insertBot({
        id: 'bot-child',
        name: 'Child Sub-bot',
        parentBotId: 'bot-alpha',
        createdAt: 1_700_000_004_000,
        updatedAt: 1_700_000_004_000,
        profile: 'Sub-bot of Alpha.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: 'Child preview',
        lastMessageAt: 1_700_000_004_000,
        unread: 0,
      })
    } finally {
      seed.close()
    }

    app = await launchApp({ userDataDir })
    let { page } = app

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-list').waitFor()

    // Initial order is strictly recency DESC; nothing pinned yet.
    expect(await rowIds(page)).toEqual(['bot-child', 'bot-gamma', 'bot-beta', 'bot-alpha'])
    expect(await rowPinnedStates(page)).toEqual({
      'bot-child': 'false',
      'bot-gamma': 'false',
      'bot-beta': 'false',
      'bot-alpha': 'false',
    })
    expect(await page.getByTestId('bot-pin-indicator').count()).toBe(0)

    // Sub-bot row has no hover pin button and no context-menu pin item.
    const childRow = page.locator('[data-testid="bot-row"][data-bot-id="bot-child"]')
    expect(await childRow.getByTestId('bot-row-pin-btn').count()).toBe(0)
    await childRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open chat' }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Pin to top' }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Unpin from top' }).count()).toBe(0)
    await page.keyboard.press('Escape')

    // Server-side IPC rejects pinning a sub-bot.
    const subBotPinResult = await page.evaluate(async () => {
      return window.opengit.invoke('bots.setPinned', ['bot-child', true])
    })
    expect(subBotPinResult.ok).toBe(false)
    if (!subBotPinResult.ok) {
      expect(subBotPinResult.error.message).toBe('Sub-bots cannot be pinned.')
    }

    // Pin Alpha via context menu -> moves to top with data-pinned="true" and pin indicator.
    const alphaRow = page.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]')
    await alphaRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Pin to top' }).click()
    await expect.poll(() => rowIds(page)).toEqual(['bot-alpha', 'bot-child', 'bot-gamma', 'bot-beta'])
    expect(await alphaRow.getAttribute('data-pinned')).toBe('true')
    expect(await alphaRow.getByTestId('bot-pin-indicator').count()).toBe(1)

    // Pin Gamma via hover pin button -> must not open Gamma chat, and Gamma sorts ahead of Alpha (newer recency).
    const gammaRow = page.locator('[data-testid="bot-row"][data-bot-id="bot-gamma"]')
    await gammaRow.hover()
    await gammaRow.getByTestId('bot-row-pin-btn').click()
    await expect.poll(() => rowIds(page)).toEqual(['bot-gamma', 'bot-alpha', 'bot-child', 'bot-beta'])
    expect(await page.getByTestId('bots-list').isVisible()).toBe(true)
    expect(await rowPinnedStates(page)).toEqual({
      'bot-gamma': 'true',
      'bot-alpha': 'true',
      'bot-child': 'false',
      'bot-beta': 'false',
    })
    expect(await page.getByTestId('bot-pin-indicator').count()).toBe(2)

    // Restart app and confirm pinned state and order persist across hydrate.
    await app.close()
    app = null

    const verifyDb = openBotsDb(dbPath)
    try {
      expect(verifyDb.getBot('bot-alpha')?.pinned).toBe(true)
      expect(verifyDb.getBot('bot-alpha')?.updatedAt).toBe(1_700_000_001_000)
      expect(verifyDb.getBot('bot-gamma')?.pinned).toBe(true)
      expect(verifyDb.getBot('bot-gamma')?.updatedAt).toBe(1_700_000_003_000)
    } finally {
      verifyDb.close()
    }

    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-list').waitFor()

    expect(await rowIds(page)).toEqual(['bot-gamma', 'bot-alpha', 'bot-child', 'bot-beta'])
    expect(await rowPinnedStates(page)).toEqual({
      'bot-gamma': 'true',
      'bot-alpha': 'true',
      'bot-child': 'false',
      'bot-beta': 'false',
    })
    expect(await page.getByTestId('bot-pin-indicator').count()).toBe(2)

    // Unpin Gamma via context menu.
    await page.locator('[data-testid="bot-row"][data-bot-id="bot-gamma"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Unpin from top' }).click()
    await expect.poll(() => rowIds(page)).toEqual(['bot-alpha', 'bot-child', 'bot-gamma', 'bot-beta'])

    // Unpin Alpha via hover action button.
    const alphaAfterRestart = page.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]')
    await alphaAfterRestart.hover()
    await alphaAfterRestart.getByTestId('bot-row-pin-btn').click()
    await expect.poll(() => rowIds(page)).toEqual(['bot-child', 'bot-gamma', 'bot-beta', 'bot-alpha'])
    expect(await rowPinnedStates(page)).toEqual({
      'bot-child': 'false',
      'bot-gamma': 'false',
      'bot-beta': 'false',
      'bot-alpha': 'false',
    })
    expect(await page.getByTestId('bot-pin-indicator').count()).toBe(0)

    // Verify activity log recorded User: Unpin bot under bot scope.
    const alphaActivity = await page.evaluate(async () => {
      return window.opengit.invoke<Array<{ label: string; ok: boolean }>>('app.activityLog', ['bot', 'bot-alpha'])
    })
    expect(alphaActivity.ok).toBe(true)
    if (alphaActivity.ok) {
      expect(alphaActivity.value.some((e) => e.label === 'User: Unpin bot' && e.ok)).toBe(true)
    }
  })
})
