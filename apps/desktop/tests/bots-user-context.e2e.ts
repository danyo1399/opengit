import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { defaultBotSettings } from '../src/shared/bots'
import { resolveSystemTimezone } from '../src/shared/settings'
import { openBotsDb } from '../src/main/botsDb'
import { launchApp, releaseDataFolder, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

describe('Bots profile user context (About me) & Preferences › Bots tabs E2E', () => {
  test('shows accessible Bots preference tabs, validates and persists About me across restart, rewrites AGENTS.md, and does not rewrite AGENTS.md on idle-compaction changes', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-user-context-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    // Seed a top-level bot and a sub-bot so startup + live userContext refreshes cover both.
    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    try {
      seed.insertBot({
        id: 'bot-parent01',
        name: 'Lead Bot',
        parentBotId: null,
        createdAt: 1_700_000_001_000,
        updatedAt: 1_700_000_001_000,
        about: 'Coordinate engineering work.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        unread: 0,
      })
      seed.insertBot({
        id: 'bot-child001',
        name: 'Worker Sub-bot',
        parentBotId: 'bot-parent01',
        createdAt: 1_700_000_002_000,
        updatedAt: 1_700_000_002_000,
        about: 'Handle delegated tasks.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        unread: 0,
      })
    } finally {
      seed.close()
    }

    const expectedDefaultTimezone = resolveSystemTimezone()
    const parentAgentsPath = path.join(userDataDir, 'bots', 'bot-parent01', 'AGENTS.md')
    const childAgentsPath = path.join(userDataDir, 'bots', 'bot-child001', 'AGENTS.md')

    app = await launchApp({ userDataDir })
    let { page } = app

    // Startup refresh writes AGENTS.md for both bots with default system timezone (or UTC) and no Name bullet.
    await expect
      .poll(async () => fs.readFile(parentAgentsPath, 'utf8').catch(() => ''))
      .toContain(`## About the user\n\n- Timezone: ${expectedDefaultTimezone}\n- Interpret dates and times in this timezone unless the user specifies another.`)
    const initialParentAgents = await fs.readFile(parentAgentsPath, 'utf8')
    const initialChildAgents = await fs.readFile(childAgentsPath, 'utf8')
    expect(initialParentAgents).toContain('## About\n\nCoordinate engineering work.\n\n## About the user\n')
    expect(initialParentAgents).not.toContain('- Name:')
    expect(initialChildAgents).toContain(`## About the user\n\n- Timezone: ${expectedDefaultTimezone}\n`)
    expect(initialChildAgents).not.toContain('- Name:')

    // Open Preferences › Bots and verify accessible tabs + keyboard navigation.
    await page.getByTestId('welcome-view').waitFor()
    await page.getByRole('button', { name: 'Preferences' }).first().click()
    await page.getByTestId('preferences').waitFor()
    await page.getByRole('button', { name: 'Bots', exact: true }).click()
    await page.getByTestId('preferences-bots').waitFor()

    const tablist = page.getByRole('tablist', { name: 'Bots preferences' })
    await tablist.waitFor()
    const aboutMeTab = page.getByRole('tab', { name: 'About me', exact: true })
    const idleTab = page.getByRole('tab', { name: 'Idle compaction', exact: true })
    const diagnosticsTab = page.getByRole('tab', { name: 'Diagnostics', exact: true })

    expect(await aboutMeTab.getAttribute('aria-selected')).toBe('true')
    expect(await idleTab.getAttribute('aria-selected')).toBe('false')
    expect(await diagnosticsTab.getAttribute('aria-selected')).toBe('false')
    await page.getByRole('tabpanel', { name: 'About me' }).waitFor({ state: 'visible' })

    // Keyboard tab navigation: ArrowRight -> Idle compaction -> ArrowRight -> Diagnostics -> Home -> About me -> End -> Diagnostics -> ArrowLeft -> Idle compaction -> ArrowLeft -> About me.
    await aboutMeTab.focus()
    await page.keyboard.press('ArrowRight')
    expect(await idleTab.getAttribute('aria-selected')).toBe('true')
    await page.getByTestId('bots-idle-threshold-minutes').waitFor({ state: 'visible' })

    await page.keyboard.press('ArrowRight')
    expect(await diagnosticsTab.getAttribute('aria-selected')).toBe('true')
    await page.getByTestId('bots-record-ai-exchanges').waitFor({ state: 'visible' })

    await page.keyboard.press('Home')
    expect(await aboutMeTab.getAttribute('aria-selected')).toBe('true')
    await page.getByTestId('bots-user-name').waitFor({ state: 'visible' })

    await page.keyboard.press('End')
    expect(await diagnosticsTab.getAttribute('aria-selected')).toBe('true')

    await page.keyboard.press('ArrowLeft')
    expect(await idleTab.getAttribute('aria-selected')).toBe('true')

    await page.keyboard.press('ArrowLeft')
    expect(await aboutMeTab.getAttribute('aria-selected')).toBe('true')

    // Defaults: blank name and detected system timezone (or UTC).
    const nameInput = page.getByTestId('bots-user-name')
    const tzInput = page.getByTestId('bots-user-timezone')
    expect(await nameInput.inputValue()).toBe('')
    expect(await tzInput.inputValue()).toBe(expectedDefaultTimezone)

    // Invalid timezone cannot be saved and shows inline validation error while preserving stored timezone.
    await tzInput.fill('Mars/Olympus')
    await tzInput.press('Enter')
    await page.getByTestId('bots-user-timezone-error').waitFor()
    expect(await fs.readFile(parentAgentsPath, 'utf8')).toContain(`- Timezone: ${expectedDefaultTimezone}\n`)

    // Raw UTC offset is also rejected as invalid.
    await tzInput.fill('+05:00')
    await tzInput.press('Enter')
    await page.getByTestId('bots-user-timezone-error').waitFor()
    expect(await fs.readFile(parentAgentsPath, 'utf8')).toContain(`- Timezone: ${expectedDefaultTimezone}\n`)

    // Escape reverts the invalid draft back to the saved timezone and clears error.
    await tzInput.press('Escape')
    expect(await tzInput.inputValue()).toBe(expectedDefaultTimezone)
    expect(await page.getByTestId('bots-user-timezone-error').count()).toBe(0)

    // Save trimmed display name and pick a valid IANA timezone from the searchable dropdown.
    await nameInput.fill('  Ada Lovelace  ')
    await nameInput.press('Enter')
    await expect.poll(() => nameInput.inputValue()).toBe('Ada Lovelace')

    await tzInput.click()
    await tzInput.fill('new york')
    const listbox = page.getByTestId('bots-user-timezone-listbox')
    await listbox.waitFor()
    await listbox.getByRole('option', { name: 'America/New_York', exact: true }).click()
    expect(await tzInput.inputValue()).toBe('America/New_York')

    // Both parent and sub-bot AGENTS.md files are refreshed with Name and Timezone (no UTC offset).
    await expect
      .poll(async () => fs.readFile(parentAgentsPath, 'utf8'))
      .toContain('## About\n\nCoordinate engineering work.\n\n## About the user\n\n- Name: Ada Lovelace\n- Timezone: America/New_York\n- Interpret dates and times in this timezone unless the user specifies another.\n\n## Chat history\n')
    await expect
      .poll(async () => fs.readFile(childAgentsPath, 'utf8'))
      .toContain('## About\n\nHandle delegated tasks.\n\n## About the user\n\n- Name: Ada Lovelace\n- Timezone: America/New_York\n- Interpret dates and times in this timezone unless the user specifies another.\n\n## Chat history\n')

    // Editing Idle compaction from its tab saves settings without rewriting AGENTS.md.
    const parentStatBeforeIdle = await fs.stat(parentAgentsPath)
    const childStatBeforeIdle = await fs.stat(childAgentsPath)
    await idleTab.click()
    const thresholdInput = page.getByTestId('bots-idle-threshold-minutes')
    const floorInput = page.getByTestId('bots-idle-min-tokens')
    const proactiveToggle = page.getByTestId('bots-proactive-idle-compact')
    await thresholdInput.waitFor()
    expect(await thresholdInput.inputValue()).toBe('60')
    expect(await floorInput.inputValue()).toBe('100000')
    expect(await proactiveToggle.getAttribute('aria-checked')).toBe('true')
    await thresholdInput.fill('45')
    await thresholdInput.press('Enter')
    await expect
      .poll(async () => {
        const raw = await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8').catch(() => '{}')
        const parsed = JSON.parse(raw) as { bots?: { resumeCompactIdleMs?: number } }
        return parsed.bots?.resumeCompactIdleMs
      })
      .toBe(45 * 60_000)

    // Toggling Diagnostics from its tab also saves settings without rewriting AGENTS.md.
    await diagnosticsTab.click()
    const recordToggle = page.getByTestId('bots-record-ai-exchanges')
    await recordToggle.waitFor()
    expect(await recordToggle.getAttribute('aria-checked')).toBe('true')
    await recordToggle.click()
    await expect
      .poll(async () => {
        const raw = await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8').catch(() => '{}')
        const parsed = JSON.parse(raw) as { bots?: { recordAiExchanges?: boolean } }
        return parsed.bots?.recordAiExchanges
      })
      .toBe(false)

    expect((await fs.stat(parentAgentsPath)).mtimeMs).toBe(parentStatBeforeIdle.mtimeMs)
    expect((await fs.stat(childAgentsPath)).mtimeMs).toBe(childStatBeforeIdle.mtimeMs)

    // Verify settings.json persisted userContext alongside bots settings.
    const stored = JSON.parse(await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8')) as {
      userContext?: { name: string; timezone: string }
    }
    expect(stored.userContext).toEqual({
      name: 'Ada Lovelace',
      timezone: 'America/New_York',
    })

    // Restart the Electron app and confirm About me fields persist across restart.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    await page.getByRole('button', { name: 'Preferences' }).first().click()
    await page.getByTestId('preferences').waitFor()
    await page.getByRole('button', { name: 'Bots', exact: true }).click()
    await page.getByTestId('preferences-bots').waitFor()

    expect(await page.getByTestId('bots-user-name').inputValue()).toBe('Ada Lovelace')
    expect(await page.getByTestId('bots-user-timezone').inputValue()).toBe('America/New_York')
  })
})
