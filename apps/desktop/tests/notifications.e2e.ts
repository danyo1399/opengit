import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { configureAi, launchApp, standInAgentModel, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

interface LoggedNotification {
  id: string
  title: string
  body: string
}

async function enableSystemNotifications(page: LaunchedApp['page']): Promise<void> {
  await page.getByTestId('notification-bell').click()
  const popover = page.getByTestId('notification-popover')
  await popover.waitFor()
  const toggle = popover.getByTestId('notifications-system-toggle')
  if ((await toggle.getAttribute('aria-checked')) !== 'true') {
    await toggle.click()
    await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('true')
  }
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'detached' })
}

async function readOsNotifications(userDataDir: string): Promise<LoggedNotification[]> {
  const text = await fs.readFile(path.join(userDataDir, 'notifications.jsonl'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedNotification)
}

const STAND_IN_CLAUDE_NOTIFY = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const at = args.indexOf('--settings')
if (at < 0) process.exit(2)
const settings = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))
const base = { session_id: 'session-notify-1', cwd: process.cwd(), transcript_path: '/nowhere.jsonl', permission_mode: 'default' }
const tell = (event, fields) => {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  if (!hook) return
  spawnSync(hook.command, hook.args ?? [], { input: JSON.stringify({ ...base, hook_event_name: event, ...fields }), encoding: 'utf8' })
}
tell('SessionStart', { source: 'startup' })
spawnSync('sleep', ['0.2'])
tell('UserPromptSubmit', { prompt: 'Implement notifications' })
while (!fs.existsSync(path.join(process.cwd(), 'finish-agent'))) {
  spawnSync('sleep', ['0.05'])
}
tell('Stop', { last_assistant_message: 'Notification bell implemented.' })
spawnSync('sleep', ['0.1'])
tell('SessionEnd', { reason: 'other' })
`

describe('notification bell and OS notifications', () => {
  test('notifies on AI agent completion, navigates to source without auto-marking read, and supports mark as read + show all', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), STAND_IN_CLAUDE_NOTIFY)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page, userDataDir, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Enable OS notifications and confirm empty initial state.
    await enableSystemNotifications(page)
    await page.clock.install()
    expect(await page.getByTestId('notification-badge').count()).toBe(0)
    await page.getByTestId('notification-bell').click()
    await page.getByTestId('notification-popover').waitFor()
    await page.getByText('No notifications yet').waitFor()
    await page.keyboard.press('Escape')
    await page.getByTestId('notification-popover').waitFor({ state: 'detached' })

    // Start Claude Code in the checkout.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()

    // Wait until the agent is actively working, then hide the terminal, switch left panel to List, and switch to Launchpad.
    await expect.poll(() => page.getByTestId('agent-session').getAttribute('data-activity'), { timeout: 20_000 }).toBe('working')
    await page.getByTestId('terminal-hide').click()
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(false)
    await page.getByRole('radio', { name: 'List' }).click()
    await page.getByTestId('agents-view').waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('repo-view').waitFor({ state: 'detached' })
    await page.clock.fastForward(61_000)

    // Signal the agent to finish after the quiet window lapses while the user is away on Launchpad.
    await fs.writeFile(path.join(fixture.dir, 'finish-agent'), '')

    // Unread badge appears and OS notification was sent.
    await expect.poll(() => page.getByTestId('notification-badge').innerText(), { timeout: 15_000 }).toBe('1')
    const osNotifs = await waitFor(() => readOsNotifications(userDataDir), (list) => list.length === 1, 'OS notification for agent completion')
    expect(osNotifs[0].title).toBe('Claude Code completed')
    expect(osNotifs[0].body).toContain('Notification bell implemented.')

    // Open the popover and click the notification: navigates back to the repo, opens its terminal,
    // and switches the left panel to the Agents list without marking read.
    await page.getByTestId('notification-bell').click()
    const popover = page.getByTestId('notification-popover')
    await popover.waitFor()
    const item = popover.getByTestId('notification-item')
    expect(await item.count()).toBe(1)
    expect(await item.getAttribute('data-read')).toBe('false')
    expect(await item.innerText()).toContain('Claude Code completed')
    await screenshot('notification-popover-unread')

    await item.getByTestId('notification-open').click()
    await popover.waitFor({ state: 'detached' })
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('agents-view').waitFor()
    expect(await page.getByRole('radio', { name: 'Agents' }).getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)

    // Still unread after clicking to navigate.
    expect(await page.getByTestId('notification-badge').innerText()).toBe('1')

    // Clicking the notification also expands a manually collapsed left panel and switches it back to Agents.
    await page.getByRole('radio', { name: 'List' }).click()
    await page.getByTestId('agents-view').waitFor({ state: 'detached' })
    await page.getByTestId('collapse-left').click()
    await page.getByTestId('left-rail').waitFor()
    await page.getByTestId('terminal-hide').click()
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(false)

    await page.getByTestId('notification-bell').click()
    await popover.waitFor()
    await popover.getByTestId('notification-open').click()
    await popover.waitFor({ state: 'detached' })
    await page.getByTestId('left-rail').waitFor({ state: 'detached' })
    await page.getByTestId('agents-view').waitFor()
    expect(await page.getByRole('radio', { name: 'Agents' }).getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)

    // Clicking the notification from Launchpad while the repo tab has a diff view open expands
    // the auto-collapsed left panel into Agents, without disabling auto-collapse on subsequent diffs.
    await page.getByRole('radio', { name: 'List' }).click()
    await page.getByTestId('agents-view').waitFor({ state: 'detached' })
    await page.getByTestId('terminal-hide').click()
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(false)
    await page.getByTestId('graph-wip').click()
    await page.locator('[data-testid="unstaged-files"] [data-file="finish-agent"]').click()
    await page.getByTestId('diff-view').waitFor()
    await page.getByTestId('left-rail').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('repo-view').waitFor({ state: 'detached' })

    await page.getByTestId('notification-bell').click()
    await popover.waitFor()
    await popover.getByTestId('notification-open').click()
    await popover.waitFor({ state: 'detached' })
    await page.getByTestId('repo-view').waitFor()
    expect(await page.getByTestId('left-rail').count()).toBe(0)
    await page.getByTestId('agents-view').waitFor()
    expect(await page.getByRole('radio', { name: 'Agents' }).getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => page.getByTestId('terminal-panel').isVisible()).toBe(true)

    await page.getByTestId('diff-view').click({ position: { x: 20, y: 20 } })
    await page.keyboard.press('Escape')
    await page.getByTestId('diff-view').waitFor({ state: 'detached' })
    await page.locator('[data-testid="unstaged-files"] [data-file="finish-agent"]').click()
    await page.getByTestId('diff-view').waitFor()
    await page.getByTestId('left-rail').waitFor()
    await page.keyboard.press('Escape')
    await page.getByTestId('diff-view').waitFor({ state: 'detached' })

    // Explicitly mark as read: badge clears and read notification is hidden by default.
    await page.getByTestId('notification-bell').click()
    await popover.waitFor()
    await popover.getByTestId('notification-mark-read').click()
    await expect.poll(() => page.getByTestId('notification-badge').count()).toBe(0)
    await expect.poll(() => popover.getByTestId('notification-item').count()).toBe(0)
    await popover.getByText('No unread notifications').waitFor()

    // Turning on Show all reveals the read notification.
    await popover.getByTestId('notifications-show-all').click()
    await expect.poll(() => popover.getByTestId('notification-item').count()).toBe(1)
    expect(await popover.getByTestId('notification-item').getAttribute('data-read')).toBe('true')
    expect(await popover.getByTestId('notification-mark-read').count()).toBe(0)
  })

  test('notifies on AI chat completion, navigates to chat panel, and respects OS notification toggle', async () => {
    let releaseReply!: () => void
    const replyHold = new Promise<void>((resolve) => {
      releaseReply = resolve
    })
    const model = await standInAgentModel({ replyHold })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, userDataDir } = app
    await page.getByTestId('repo-view').waitFor()
    await enableSystemNotifications(page)
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.clock.install()

    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // Enable Full access so the tool call completes without approval, then send a prompt.
    await page.getByRole('radio', { name: 'Full access' }).click()
    await page.getByTestId('chat-input').fill('What does echo print?')
    await page.getByTestId('chat-input').press('Enter')

    // Wait for the tool call to run, then close chat and switch to Launchpad before the model answers.
    await waitFor(() => model.requests.length, (count) => count >= 2, 'second model request')
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('repo-view').waitFor({ state: 'detached' })
    await page.clock.fastForward(61_000)

    // Allow the chat response to finish.
    releaseReply()

    // Notification badge updates to 1 and OS notification was logged.
    await expect.poll(() => page.getByTestId('notification-badge').innerText(), { timeout: 15_000 }).toBe('1')
    const firstOs = await waitFor(() => readOsNotifications(userDataDir), (list) => list.length === 1, 'OS notification for chat completion')
    expect(firstOs[0].title).toBe('Agent chat completed')
    expect(firstOs[0].body).toContain('The command printed')

    // Clicking the notification returns to the repo and opens the chat panel, keeping it unread
    // and leaving the left panel on the List tab.
    await page.getByTestId('notification-bell').click()
    const popover = page.getByTestId('notification-popover')
    await popover.waitFor()
    await popover.getByTestId('notification-open').click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('chat-panel').waitFor()
    expect(await page.getByRole('radio', { name: 'List' }).getAttribute('aria-checked')).toBe('true')
    expect(await page.getByTestId('agents-view').count()).toBe(0)
    expect(await page.getByTestId('notification-badge').innerText()).toBe('1')

    // Turn off OS notifications in the popover and run a second prompt.
    await page.getByTestId('notification-bell').click()
    await popover.waitFor()
    await popover.getByTestId('notifications-system-toggle').click()
    await expect.poll(async () => popover.getByTestId('notifications-system-toggle').getAttribute('aria-checked')).toBe('false')
    await page.keyboard.press('Escape')

    await page.getByTestId('chat-input').fill('Run again please')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => page.getByTestId('notification-badge').innerText(), { timeout: 15_000 }).toBe('2')

    // OS notification log still has only the first notification because OS notifications were turned off.
    expect(await readOsNotifications(userDataDir)).toHaveLength(1)

    // Mark all read clears the badge and hides both until Show all is enabled.
    await page.getByTestId('notification-bell').click()
    await popover.waitFor()
    await popover.getByTestId('notifications-mark-all-read').click()
    await expect.poll(() => page.getByTestId('notification-badge').count()).toBe(0)
    await expect.poll(() => popover.getByTestId('notification-item').count()).toBe(0)

    await popover.getByTestId('notifications-show-all').click()
    await expect.poll(() => popover.getByTestId('notification-item').count()).toBe(2)
  })

  test('suppresses OS notifications during an engaged chat exchange and emits once the quiet window lapses', async () => {
    let releaseTurn2!: () => void
    const turn2Hold = new Promise<void>((resolve) => {
      releaseTurn2 = resolve
    })
    let releaseTurn3!: () => void
    const turn3Hold = new Promise<void>((resolve) => {
      releaseTurn3 = resolve
    })

    const model = await standInAgentModel({
      streamText: async (emit, { index }) => {
        if (index === 0) {
          emit('First engaged reply.')
          return
        }
        if (index === 1) {
          await turn2Hold
          emit('Second quiet-window reply.')
          return
        }
        await turn3Hold
        emit('Third lapsed reply.')
      },
    })
    cleanups.push(model.close)

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, userDataDir } = app
    await page.getByTestId('repo-view').waitFor()
    await enableSystemNotifications(page)
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.clock.install()

    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    // Turn 1: settles while the chat panel is open and focused -> in-app recorded, OS skipped.
    await page.getByTestId('chat-input').fill('First turn')
    await page.getByTestId('chat-input').press('Enter')
    await expect.poll(() => page.getByTestId('notification-badge').innerText(), { timeout: 15_000 }).toBe('1')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await readOsNotifications(userDataDir)).toHaveLength(0)

    // Turn 2: user leaves the chat, settles within 60s -> in-app recorded, OS still skipped.
    await page.getByTestId('chat-input').fill('Second turn')
    await page.getByTestId('chat-input').press('Enter')
    await waitFor(() => model.requests.length, (count) => count >= 2, 'second chat request')
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('repo-view').waitFor({ state: 'detached' })
    await page.clock.fastForward(15_000)
    releaseTurn2()
    await expect.poll(() => page.getByTestId('notification-badge').innerText(), { timeout: 15_000 }).toBe('2')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await readOsNotifications(userDataDir)).toHaveLength(0)

    // Turn 3: user sends another message, leaves, and the 60s quiet window lapses -> OS emitted.
    await page.locator('[data-tab-id^="repo:"]').click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await page.getByTestId('chat-input').fill('Third turn')
    await page.getByTestId('chat-input').press('Enter')
    await waitFor(() => model.requests.length, (count) => count >= 3, 'third chat request')
    await page.getByTestId('chat-close').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByTestId('repo-view').waitFor({ state: 'detached' })
    await page.clock.fastForward(61_000)
    releaseTurn3()
    await expect.poll(() => page.getByTestId('notification-badge').innerText(), { timeout: 15_000 }).toBe('3')
    const osNotifs = await waitFor(() => readOsNotifications(userDataDir), (list) => list.length === 1, 'OS notification after quiet window lapse')
    expect(osNotifs[0].title).toBe('Agent chat completed')
    expect(osNotifs[0].body).toContain('Third lapsed reply.')
  })

  test('manages System notifications in Preferences › Notifications (not General), syncs with the bell popover, and persists across restart', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-notif-pref-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    // Default-off in Notification Bell popover.
    await page.getByTestId('notification-bell').click()
    const popover = page.getByTestId('notification-popover')
    await popover.waitFor()
    expect(await popover.getByTestId('notifications-system-toggle').getAttribute('aria-checked')).toBe('false')
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'detached' })

    // Open Preferences › General: System notifications is no longer duplicated there.
    await page.getByRole('button', { name: 'Preferences' }).click()
    await page.getByTestId('preferences-general').waitFor()
    expect(await page.getByTestId('preferences-general').getByRole('switch', { name: 'System notifications' }).count()).toBe(0)
    expect(await page.getByTestId('preferences-general').getByRole('heading', { name: 'Notifications' }).count()).toBe(0)

    // Open Preferences › Notifications: toggle defaults off, enabling it syncs the bell popover and persists.
    await page.getByTestId('preferences').getByRole('button', { name: 'Notifications', exact: true }).click()
    await page.getByTestId('preferences-notifications').waitFor()
    const prefToggle = page.getByTestId('preferences-system-notifications')
    expect(await prefToggle.getAttribute('aria-checked')).toBe('false')

    await prefToggle.click()
    await expect.poll(() => prefToggle.getAttribute('aria-checked')).toBe('true')

    await page.getByTestId('notification-bell').click()
    await popover.waitFor()
    expect(await popover.getByTestId('notifications-system-toggle').getAttribute('aria-checked')).toBe('true')
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'detached' })

    // Persist check across restart.
    await app.close()
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const restartedPage = app.page
    await restartedPage.getByTestId('repo-view').waitFor()
    await restartedPage.getByRole('button', { name: 'Preferences' }).click()
    await restartedPage.getByTestId('preferences').getByRole('button', { name: 'Notifications', exact: true }).click()
    await restartedPage.getByTestId('preferences-notifications').waitFor()
    expect(await restartedPage.getByTestId('preferences-system-notifications').getAttribute('aria-checked')).toBe('true')

    // Turning off in the Notification Bell popover immediately syncs Preferences › Notifications.
    await restartedPage.getByTestId('notification-bell').click()
    const restartedPopover = restartedPage.getByTestId('notification-popover')
    await restartedPopover.waitFor()
    await restartedPopover.getByTestId('notifications-system-toggle').click()
    await expect.poll(() => restartedPopover.getByTestId('notifications-system-toggle').getAttribute('aria-checked')).toBe('false')
    await restartedPage.keyboard.press('Escape')
    await restartedPopover.waitFor({ state: 'detached' })

    await expect.poll(() => restartedPage.getByTestId('preferences-system-notifications').getAttribute('aria-checked')).toBe('false')
  })
})
