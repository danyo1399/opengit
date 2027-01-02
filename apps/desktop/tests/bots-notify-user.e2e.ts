import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, configureAi, launchApp, openBotsWindow, releaseDataFolder, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await browser?.close().catch(() => undefined)
  browser = null
  await app?.close().catch(() => undefined)
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
})

async function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo
      srv.close((err) => (err ? reject(err) : resolve(addr.port)))
    })
    srv.on('error', reject)
  })
}

interface LoggedNotification {
  id: string
  title: string
  body: string
}

async function readOsNotifications(userDataDir: string): Promise<LoggedNotification[]> {
  const text = await fs.readFile(path.join(userDataDir, 'notifications.jsonl'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedNotification)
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

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

interface RecordedReq {
  messages: Array<{ role: string; text: string }>
  lastUser: string
  toolResultCount: number
  tools: string[]
}

type FakeTurn =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

async function startStandInAi(reply: (req: RecordedReq) => FakeTurn) {
  const requests: RecordedReq[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
        return
      }
      const parsed = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown }>
        tools?: Array<{ function?: { name?: string }; name?: string }>
        stream?: boolean
      }
      const messages = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
      }))
      const userMsgs = messages.filter((m) => m.role === 'user')
      const lastUser = userMsgs.at(-1)?.text ?? ''
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
      const afterLastUser = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages
      const toolResultCount = afterLastUser.filter((m) => m.role === 'tool').length
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))

      const recorded: RecordedReq = { messages, lastUser, toolResultCount, tools }
      requests.push(recorded)
      const turn = reply(recorded)

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (turn.type === 'tool_call') {
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: turn.id,
                          type: 'function',
                          function: { name: turn.name, arguments: JSON.stringify(turn.args) },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.end(
          [
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: turn.text }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'stand-in',
          choices: [{ message: { role: 'assistant', content: turn.type === 'text' ? turn.text : '' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Bots notify_user tool: durable chat cards, desktop bell/OS suppression, and Remote Web E2E', () => {
  test(
    'delivers durable notification cards in Desktop and Remote Web, suppresses OS alerts when visible, alerts when hidden, updates unread/preview, supports search, survives restart, and keeps strict CSP',
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-notify-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      let targetBgBotId = ''
      const ai = await startStandInAi((req) => {
        if (req.lastUser.includes('RUN_NOTIFY_DEPLOY')) {
          if (req.toolResultCount === 0) {
            return {
              type: 'tool_call',
              id: 'call_notify_1',
              name: 'notify_user',
              args: {
                title: 'Deploy v4.2 ready',
                message: 'All **42 checks** passed on `main`.',
              },
            }
          }
          return { type: 'text', text: 'Deployment summary posted.' }
        }

        if (req.lastUser.includes('WAKE_BG_BOT')) {
          if (req.toolResultCount === 0) {
            return {
              type: 'tool_call',
              id: 'call_msg_bg',
              name: 'message_bot',
              args: {
                botId: targetBgBotId,
                text: 'BG_NOTIFY_NOW',
              },
            }
          }
          return { type: 'text', text: 'Dispatched check to Nightly Monitor.' }
        }

        if (req.lastUser.includes('BG_NOTIFY_NOW')) {
          if (req.toolResultCount === 0) {
            return {
              type: 'tool_call',
              id: 'call_bg_notify',
              name: 'notify_user',
              args: {
                title: 'Nightly audit alert',
                message: 'Found 2 stale branches needing review.',
              },
            }
          }
          if (req.toolResultCount === 1) {
            return {
              type: 'tool_call',
              id: 'call_bg_close_resp',
              name: 'respond_to_message',
              args: { noResponse: true },
            }
          }
          // Empty final text to verify notification-only turn does not emit a duplicate "Response ready" alert.
          return { type: 'text', text: '' }
        }

        return { type: 'text', text: 'Acknowledged.' }
      })
      cleanups.push(() => ai.close())

      const remotePort = await findFreeLoopbackPort()
      app = await launchApp({ userDataDir })
      let { page } = app
      await page.getByTestId('welcome-view').waitFor()
      await configureAi(page, ai.url, 'stand-in', 'openai', AI_KEY)

      // Enable OS notifications in the Notification Bell popover.
      await enableSystemNotifications(page)

      // Enable Remote Access server in Preferences and grab the one-time API key.
      await page.getByRole('button', { name: 'Preferences' }).click()
      await page.getByRole('button', { name: 'Remote Access', exact: true }).click()
      await page.getByTestId('remote-web-port').fill(String(remotePort))
      await page.getByTestId('remote-web-port-apply').click()
      await page.getByTestId('remote-web-enabled').click()
      await expect.poll(() => page.getByTestId('remote-web-status').getAttribute('data-status')).toBe('running')
      await page.getByTestId('remote-web-generate-key').click()
      await expect.poll(() => page.getByTestId('remote-web-key-reveal').isVisible()).toBe(true)
      const apiKey = (await page.getByTestId('remote-web-key-value').textContent())?.trim() ?? ''
      expect(apiKey.startsWith('ogk_')).toBe(true)
      await page.getByTestId('remote-web-key-dismiss').click()
      await page.getByRole('button', { name: 'Close Preferences' }).click()
      await page.getByTestId('welcome-view').waitFor()

      // Open Bots window and create two bots: Release Watcher and Nightly Monitor.
      let botsPage = await openBotsWindow(app)

      await botsPage.getByTestId('bots-new').click()
      let dialog = botsPage.getByRole('dialog', { name: 'New bot' })
      await dialog.waitFor()
      await dialog.getByLabel('Name').fill('Nightly Monitor')
      await dialog.getByLabel('About').fill('Monitors nightly health checks.')
      await dialog.getByRole('button', { name: 'Create bot' }).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Nightly Monitor').waitFor()

      // Create Release Watcher from the visible sidebar.
      await botsPage.getByTestId('bots-new').click()
      dialog = botsPage.getByRole('dialog', { name: 'New bot' })
      await dialog.waitFor()
      await dialog.getByLabel('Name').fill('Release Watcher')
      await dialog.getByLabel('About').fill('Tracks deployment status.')
      await dialog.getByRole('button', { name: 'Create bot' }).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Release Watcher').waitFor()

      // Discover bot IDs from `<userDataDir>/bots/` so Bot A can wake Bot B headless.
      const botsDir = path.join(userDataDir, 'bots')
      const botIds = await fs.readdir(botsDir)
      let releaseBotId = ''
      for (const id of botIds) {
        const md = await fs.readFile(path.join(botsDir, id, 'AGENTS.md'), 'utf8')
        if (md.includes('name: Nightly Monitor')) targetBgBotId = id
        if (md.includes('name: Release Watcher')) releaseBotId = id
      }
      expect(targetBgBotId).toMatch(/^[a-z]+-[a-z]+$/)
      expect(releaseBotId).toMatch(/^[a-z]+-[a-z]+$/)
      expect(targetBgBotId.startsWith('bot-')).toBe(false)
      expect(releaseBotId.startsWith('bot-')).toBe(false)

      // Launch Playwright Chromium (desktop viewport) for Remote Web and log in.
      const remoteUrl = `http://127.0.0.1:${remotePort}`
      browser = await chromium.launch({ headless: true })
      const webContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const webPage = await webContext.newPage()
      const cspViolations: string[] = []
      const pageErrors: string[] = []
      await webPage.addInitScript(() => {
        ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
            `${event.violatedDirective}: ${event.blockedURI || event.effectiveDirective}`,
          )
        })
      })
      webPage.on('console', (msg) => {
        if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })
      webPage.on('pageerror', (err) => pageErrors.push(err.message))

      await webPage.goto(remoteUrl)
      await webPage.getByTestId('remote-login-key').fill(apiKey)
      await webPage.getByTestId('remote-login-submit').click()
      await webPage.locator(`[data-testid="bot-row"][data-bot-id="${releaseBotId}"]`).waitFor()
      await webPage.locator(`[data-testid="bot-row"][data-bot-id="${releaseBotId}"] .rw-bot-row__btn`).click()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').innerText()).toBe('Release Watcher')

      // 1. Trigger `notify_user` while Release Watcher chat is visibly open (simplified view default).
      await botsPage.getByTestId('bot-composer').locator('textarea').fill('RUN_NOTIFY_DEPLOY')
      await botsPage.getByTestId('bot-send').click()

      // Card appears in Desktop simplified view (`showThinkingAndTools === false`) while tool chips remain hidden.
      const desktopCard = botsPage.getByTestId('bot-message-notification').first()
      await desktopCard.waitFor({ timeout: 20_000 })
      expect(await desktopCard.getByTestId('bot-notification-sender').innerText()).toBe('Release Watcher')
      expect(await desktopCard.getByTestId('bot-notification-title').innerText()).toBe('Deploy v4.2 ready')
      expect(await desktopCard.getByTestId('bot-notification-body').innerText()).toContain('42 checks')
      expect(await desktopCard.locator('strong', { hasText: '42 checks' }).count()).toBe(1)
      await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Deployment summary posted.' }).waitFor()
      expect(await botsPage.getByTestId('bot-tool').count()).toBe(0)

      // Toggling thinking & tools reveals the notify_user tool chip; hiding again keeps the notification card visible.
      await botsPage.getByTestId('bot-toggle-traces').click()
      await expect.poll(() => botsPage.getByTestId('bot-tool').count()).toBeGreaterThanOrEqual(1)
      await botsPage.getByTestId('bot-toggle-traces').click()
      await expect.poll(() => botsPage.getByTestId('bot-tool').count()).toBe(0)
      expect(await botsPage.getByTestId('bot-message-notification').count()).toBe(1)

      // Verify Pi session JSONL has NO synthetic assistant duplicate of the notification body.
      const piHistoryPath = path.join(botsDir, releaseBotId, 'chat-history.jsonl')
      expect(existsSync(piHistoryPath)).toBe(true)
      const piLines = (await fs.readFile(piHistoryPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } })
      const assistantTextMessages = piLines
        .filter((entry) => entry.type === 'message' && entry.message?.role === 'assistant')
        .map((entry) => extractText(entry.message?.content))
        .filter(Boolean)
      expect(assistantTextMessages.some((t) => t.includes('Deployment summary posted.'))).toBe(true)
      expect(assistantTextMessages.some((t) => t.includes('Deploy v4.2 ready'))).toBe(false)

      // Desktop Notification Bell recorded the entry, while OS notification was SUPPRESSED because chat is visible.
      await expect.poll(() => page.getByTestId('notification-badge').innerText()).toBe('1')
      expect(await readOsNotifications(userDataDir)).toHaveLength(0)

      await page.getByTestId('notification-bell').click()
      const popover = page.getByTestId('notification-popover')
      await popover.waitFor()
      const bellItem = popover.locator('[data-testid="notification-item"][data-kind="bot-notification"]').first()
      await bellItem.waitFor()
      expect(await bellItem.innerText()).toContain('Deploy v4.2 ready')
      expect(await bellItem.innerText()).toContain('Release Watcher')
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'detached' })

      // In-chat search finds the notification card and jumps cleanly without errors.
      await botsPage.getByTestId('bot-search-toggle').click()
      await botsPage.getByTestId('bot-search-input').fill('42 checks')
      await expect.poll(() => botsPage.getByTestId('bot-search-result').count()).toBeGreaterThanOrEqual(1)
      await botsPage.getByTestId('bot-search-result').first().click()
      await expect.poll(() => botsPage.getByTestId('bot-search-panel').count()).toBe(0)

      // Remote Web received the notification card live over SSE in simplified view.
      const remoteCard = webPage.getByTestId('bot-message-notification').first()
      await remoteCard.waitFor({ timeout: 15_000 })
      expect(await remoteCard.getByTestId('bot-notification-title').innerText()).toBe('Deploy v4.2 ready')
      expect(await remoteCard.getByTestId('bot-notification-body').innerText()).toContain('42 checks')
      expect(await webPage.getByTestId('bot-tool').count()).toBe(0)

      // Remote Web in-chat search finds the notification card and jumps cleanly.
      await webPage.getByTestId('bot-search-toggle').click()
      await webPage.getByTestId('bot-search-input').fill('42 checks')
      await expect.poll(() => webPage.getByTestId('bot-search-result').count()).toBeGreaterThanOrEqual(1)
      await webPage.getByTestId('bot-search-result').first().click()
      await expect.poll(() => webPage.getByTestId('bot-search-panel').count()).toBe(0)

      // 2. Wake Nightly Monitor headless while its chat is NOT open: verify unread, preview, bell + OS notification, and click navigation.
      await botsPage.getByTestId('bot-composer').locator('textarea').fill('WAKE_BG_BOT')
      await botsPage.getByTestId('bot-send').click()
      await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Dispatched check to Nightly Monitor.' }).waitFor({ timeout: 20_000 })

      // OS notification IS emitted for Nightly Monitor because it is hidden and outside any quiet window.
      const osAlerts = await waitFor(
        () => readOsNotifications(userDataDir),
        (list) => list.some((n) => n.title === 'Nightly audit alert'),
        'OS notification for hidden Nightly Monitor notify_user',
      )
      expect(osAlerts).toHaveLength(1)
      expect(osAlerts[0].body).toContain('Nightly Monitor')
      expect(osAlerts[0].body).toContain('Found 2 stale branches needing review.')

      // Verify unread badge and list preview updated in Desktop Bots sidebar.
      const bgRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${targetBgBotId}"]`)
      await bgRow.waitFor()
      await expect.poll(() => bgRow.getAttribute('data-unread')).not.toBe('0')
      expect(await bgRow.innerText()).toContain('Nightly audit alert')

      // Verify unread badge and list preview updated live in Remote Web sidebar.
      const rwBgRow = webPage.locator(`[data-testid="bot-row"][data-bot-id="${targetBgBotId}"]`)
      await expect.poll(() => rwBgRow.innerText(), { timeout: 10_000 }).toContain('Nightly audit alert')
      await expect.poll(() => rwBgRow.getByTestId('bot-unread-badge').count()).toBe(1)

      // Clicking the Notification Bell entry opens the Notifications screen on that notification
      // (marking it read); clicking Open source opens Nightly Monitor chat directly and clears unread.
      await page.getByTestId('notification-bell').click()
      await popover.waitFor()
      const bgBellItem = popover
        .locator('[data-testid="notification-item"][data-kind="bot-notification"]', { hasText: 'Nightly audit alert' })
        .first()
      await bgBellItem.waitFor()
      await bgBellItem.getByTestId('notification-open').click()
      await popover.waitFor({ state: 'detached' })
      await page.getByTestId('notifications-screen').waitFor()
      expect(await page.getByTestId('notification-detail-title').innerText()).toBe('Nightly audit alert')
      await page.getByTestId('notification-open-source').click()
      await botsPage.getByTestId('bot-chat-title').getByText('Nightly Monitor').waitFor()
      const bgDesktopCard = botsPage.getByTestId('bot-message-notification').first()
      await bgDesktopCard.waitFor()
      expect(await bgDesktopCard.getByTestId('bot-notification-title').innerText()).toBe('Nightly audit alert')
      expect(await bgDesktopCard.getByTestId('bot-notification-body').innerText()).toContain('Found 2 stale branches needing review.')

      // Notification Bell mark-read and Show all filter handle bot-notification entries cleanly.
      await page.getByTestId('notification-bell').click()
      await popover.waitFor()
      await popover.getByTestId('notifications-mark-all-read').click()
      await expect.poll(() => page.getByTestId('notification-badge').count()).toBe(0)
      await popover.getByTestId('notifications-show-all').click()
      await expect
        .poll(() => popover.locator('[data-testid="notification-item"][data-kind="bot-notification"]').count())
        .toBeGreaterThanOrEqual(2)
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'detached' })

      // Remote Web mobile viewport (390x844) renders persisted card on reload with zero horizontal overflow & zero CSP violations.
      await webPage.setViewportSize({ width: 390, height: 844 })
      await webPage.goto(`${remoteUrl}/b/${encodeURIComponent(targetBgBotId)}`)
      await webPage.getByTestId('bot-message-notification').first().waitFor({ timeout: 10_000 })
      expect(await webPage.getByTestId('bot-message-notification').first().getByTestId('bot-notification-title').innerText()).toBe(
        'Nightly audit alert',
      )
      const overflowPx = await webPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(overflowPx).toBeLessThanOrEqual(1)
      const domCspViolations = await webPage.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      )
      expect(domCspViolations).toEqual([])
      expect(cspViolations).toEqual([])
      expect(pageErrors).toEqual([])

      // 3. Restart Electron app and verify both bots' notification cards survive restart intact in simplified view.
      await browser.close()
      browser = null
      await app.close()
      app = null
      await releaseDataFolder(userDataDir)

      app = await launchApp({ userDataDir })
      page = app.page
      await page.getByTestId('welcome-view').waitFor()
      botsPage = await openBotsWindow(app)

      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${releaseBotId}"]`).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Release Watcher').waitFor()
      const persistedCard = botsPage.getByTestId('bot-message-notification').first()
      await persistedCard.waitFor()
      expect(await persistedCard.getByTestId('bot-notification-title').innerText()).toBe('Deploy v4.2 ready')
      expect(await persistedCard.getByTestId('bot-notification-body').innerText()).toContain('42 checks')

      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${targetBgBotId}"]`).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Nightly Monitor').waitFor()
      const persistedBgCard = botsPage.getByTestId('bot-message-notification').first()
      await persistedBgCard.waitFor()
      expect(await persistedBgCard.getByTestId('bot-notification-title').innerText()).toBe('Nightly audit alert')
    },
    120_000,
  )
})
