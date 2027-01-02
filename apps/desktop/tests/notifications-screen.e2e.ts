import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, configureAi, launchApp, openBotsWindow, releaseDataFolder, type LaunchedApp } from './harness'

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

async function clickSystemNotification(
  launched: LaunchedApp,
  id: string,
  source?: Record<string, unknown>,
): Promise<void> {
  await launched.electron.evaluate(
    async (_electron, args) => {
      const fn = (globalThis as Record<string, unknown>).__opengitClickNotification as
        | ((id: string, source?: unknown) => Promise<void>)
        | undefined
      if (!fn) throw new Error('__opengitClickNotification helper is not registered')
      await fn(args.id, args.source)
    },
    { id, source },
  )
}

interface RecordedReq {
  lastUser: string
  toolResultCount: number
}

type FakeTurn =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

async function startStandInAi(reply: (req: RecordedReq) => FakeTurn) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as {
        messages?: Array<{ role?: string; content?: unknown }>
      }
      const msgs = body.messages ?? []
      let lastUser = ''
      let toolResultCount = 0
      for (const m of msgs) {
        if (m.role === 'tool') toolResultCount++
        if (m.role === 'user') {
          lastUser = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
        }
      }
      const turn = reply({ lastUser, toolResultCount })
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      const send = (chunk: Record<string, unknown>) => {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      }
      if (turn.type === 'tool_call') {
        send({
          id: 'chatcmpl-tool',
          object: 'chat.completion.chunk',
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
        })
        send({
          id: 'chatcmpl-tool',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        })
      } else {
        send({
          id: 'chatcmpl-text',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: turn.text }, finish_reason: null }],
        })
        send({
          id: 'chatcmpl-text',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as net.AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function createBotViaUi(botsPage: LaunchedApp['page'], name: string): Promise<string> {
  await botsPage.getByTestId('bots-new').click()
  const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
  await dialog.waitFor()
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByRole('button', { name: 'Create bot' }).click()
  await dialog.waitFor({ state: 'detached' })
  const row = botsPage.locator('[data-testid="bot-row"]', { hasText: name }).first()
  await row.waitFor()
  const botId = await row.getAttribute('data-bot-id')
  expect(botId).toBeTruthy()
  return botId!
}

describe('durable Notifications screen & deep links across Desktop and Remote Web (#250)', () => {
  test(
    'persists across restart, syncs read/remove live between Desktop and Remote Web, routes OS/Bell/deep-link clicks, handles missing IDs, opens disabled/deleted bots & team card boards, and enforces strict CSP',
    async () => {
      const longLines = Array.from({ length: 42 }, (_, idx) => `Line ${idx + 1}: durable detail payload`).join('\n')
      const ai = await startStandInAi(({ lastUser, toolResultCount }) => {
        if (lastUser.includes('SEND_LONG_ALERT') && toolResultCount === 0) {
          return {
            type: 'tool_call',
            id: 'call_notify_long',
            name: 'notify_user',
            args: {
              title: 'Release audit ready',
              message: longLines,
              push: false,
            },
          }
        }
        return { type: 'text', text: 'Done.' }
      })
      cleanups.push(ai.close)

      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-notifs-screen-e2e-'))
      cleanups.push(() => releaseDataFolder(userDataDir))

      const remotePort = await findFreeLoopbackPort()
      app = await launchApp({ userDataDir })
      const { page } = app
      await configureAi(page, ai.url, 'stand-in', 'openai', AI_KEY)

      // Enable Remote Web & generate API key via Preferences › Remote Access.
      await page.evaluate(async (port) => {
        const api = (window as unknown as { opengit: { invoke: (m: string, a: unknown[]) => Promise<{ ok: boolean; value?: unknown }> } }).opengit
        await api.invoke('remoteWeb.generateApiKey', [])
        await api.invoke('app.updateSettings', [{ remoteWeb: { enabled: true, port } }])
      }, remotePort)

      const apiKeyRes = await page.evaluate(async () => {
        const api = (window as unknown as { opengit: { invoke: (m: string, a: unknown[]) => Promise<{ ok: boolean; value?: { apiKey: string } }> } }).opengit
        return api.invoke('remoteWeb.generateApiKey', [])
      })
      const apiKey = apiKeyRes.value!.apiKey
      const remoteUrl = `http://127.0.0.1:${remotePort}`

      // Create two bots in Bots window: "Release Bot" (will notify_user) and "Paused Bot" (will be disabled) + "Temp Bot" (will be deleted).
      const botsPage = await openBotsWindow(app)
      const releaseBotId = await createBotViaUi(botsPage, 'Release Bot')
      const pausedBotId = await createBotViaUi(botsPage, 'Paused Bot')
      const tempBotId = await createBotViaUi(botsPage, 'Temp Bot')

      // Trigger notify_user on Release Bot to create a durable bot-notification with messageId + notificationId.
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${releaseBotId}"]`).click()
      await botsPage.getByTestId('bot-input').fill('SEND_LONG_ALERT')
      await botsPage.getByTestId('bot-send').click()
      await botsPage.getByTestId('bot-message-notification').first().waitFor({ timeout: 20_000 })
      const canonicalNotifId = await botsPage
        .getByTestId('bot-message-notification')
        .first()
        .getAttribute('data-notification-id')
      expect(canonicalNotifId).toMatch(/^notif_/)

      // Create a Team Board & Card on Release Bot, then record durable notifications for:
      // 1) colon-safe team-card-reminder (`card-rem:...`), 2) disabled bot, 3) deleted bot, 4) desktop-only agent-terminal with local paths.
      const boardAndCard = await page.evaluate(async (teamId) => {
        const invoke = (m: string, a: unknown[]) =>
          (window as unknown as { opengit: { invoke: (m: string, a: unknown[]) => Promise<{ ok: boolean; value: any }> } }).opengit.invoke(m, a)
        const boardDetail = (await invoke('bots.createTeamBoard', [teamId, { name: 'Sprint Board' }])).value
        const boardId = boardDetail.board.id as string
        const col = (await invoke('bots.createTeamColumn', [teamId, boardId, { name: 'Todo' }])).value
        const card = (await invoke('bots.createTeamCard', [teamId, { boardId, columnId: col.id, title: 'Verify deep link' }])).value
        return { boardId, cardId: card.id as string }
      }, releaseBotId)

      const cardRemId = `card-rem:${boardAndCard.cardId}:1799000000000:15`
      await page.evaluate(
        async ({ pausedBotId: pId, tempBotId: tId, releaseBotId: rId, boardId, cardId, cardRemId: remId }) => {
          const invoke = (m: string, a: unknown[]) =>
            (window as unknown as { opengit: { invoke: (m: string, a: unknown[]) => Promise<{ ok: boolean; value: any }> } }).opengit.invoke(m, a)
          await invoke('notifications.record', [
            {
              id: remId,
              kind: 'team-card-reminder',
              category: 'team-card-reminder',
              title: 'Verify deep link',
              body: 'Reminder (15 min before) — due tomorrow',
              context: 'Release Bot · Sprint Board › Todo',
              source: { kind: 'team-card', teamId: rId, boardId, cardId },
              createdAt: Date.now() + 10,
            },
          ])
          await invoke('notifications.record', [
            {
              id: 'notif_disabled_bot_1',
              kind: 'bot-message',
              category: 'user-initiated',
              title: 'Paused Bot replied',
              body: 'Final reply before disable',
              context: 'Bot',
              source: { kind: 'bot', botId: pId },
              createdAt: Date.now() + 20,
            },
          ])
          await invoke('notifications.record', [
            {
              id: 'notif_deleted_bot_1',
              kind: 'bot-message',
              category: 'user-initiated',
              title: 'Temp Bot replied',
              body: 'Will be deleted soon',
              context: 'Bot',
              source: { kind: 'bot', botId: tId },
              createdAt: Date.now() + 30,
            },
          ])
          await invoke('notifications.record', [
            {
              id: 'notif_desktop_term_1',
              kind: 'agent-complete',
              category: 'user-initiated',
              title: 'Agent finished in /Users/tester/private/repo',
              body: 'Inspect /Users/tester/private/repo/build.log',
              context: 'private-repo',
              source: {
                kind: 'agent-terminal',
                repoPath: '/Users/tester/private/repo',
                terminalId: 'term-gone-1',
                cwd: '/Users/tester/private/repo',
                agentName: 'Claude Code',
              },
              createdAt: Date.now() + 40,
            },
          ])
          // Disable Paused Bot (#249) and delete Temp Bot.
          await invoke('bots.setDisabled', [pId, true])
          await invoke('bots.delete', [tId])
        },
        { pausedBotId, tempBotId, releaseBotId, boardId: boardAndCard.boardId, cardId: boardAndCard.cardId, cardRemId },
      )

      // 1. Desktop Bell "View all" opens the Notifications screen and shows all notifications with zero inline styles.
      await page.getByTestId('notification-bell').click()
      const popover = page.getByTestId('notification-popover')
      await popover.waitFor()
      await popover.getByTestId('notifications-view-all').click()
      await popover.waitFor({ state: 'detached' })
      await page.getByTestId('notifications-screen').waitFor()
      await expect.poll(() => page.getByTestId('notifications-list-item').count()).toBeGreaterThanOrEqual(5)

      const desktopInlineStyles = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="notifications-screen"]')
        return root ? root.querySelectorAll('[style]').length : -1
      })
      expect(desktopInlineStyles).toBe(0)

      // 2. Open source for deleted bot shows explicit unavailable message.
      await page.locator('[data-testid="notifications-list-item"][data-notification-id="notif_deleted_bot_1"]').getByTestId('notifications-list-item-open').click()
      await page.getByTestId('notification-open-source').click()
      await page.getByTestId('notification-source-unavailable').waitFor()
      expect(await page.getByTestId('notification-source-unavailable').innerText()).toContain('no longer available')

      // 3. Open source for disabled bot opens it cleanly in disabled read-only state without enabling it.
      await page.locator('[data-testid="notifications-list-item"][data-notification-id="notif_disabled_bot_1"]').getByTestId('notifications-list-item-open').click()
      await page.getByTestId('notification-open-source').click()
      await botsPage.getByTestId('bot-chat-title').getByText('Paused Bot').waitFor()
      await botsPage.getByTestId('bot-disabled-banner').waitFor()

      // 4. Open source for bot-notification jumps to, highlights, and auto-expands the notification card!
      await page
        .locator(`[data-testid="notifications-list-item"][data-notification-id="${canonicalNotifId}"]`)
        .getByTestId('notifications-list-item-open')
        .click()
      await page.getByTestId('notification-open-source').click()
      await botsPage.getByTestId('bot-chat-title').getByText('Release Bot').waitFor()
      const targetCard = botsPage.locator(`[data-testid="bot-message-notification"][data-notification-id="${canonicalNotifId}"]`)
      await targetCard.waitFor()
      expect(await targetCard.innerText()).toContain('Line 42: durable detail payload')

      // 5. Open source for team-card-reminder routes to Boards sub-view and opens target card detail
      // (verifying both initial mount and reactive pendingBoardTarget while BotBoardsView is already mounted).
      await page
        .locator(`[data-testid="notifications-list-item"][data-notification-id="${cardRemId}"]`)
        .getByTestId('notifications-list-item-open')
        .click()
      await page.getByTestId('notification-open-source').click()
      await botsPage.getByTestId('card-detail-dialog').waitFor({ timeout: 15_000 })
      await expect
        .poll(() => botsPage.getByTestId('card-detail-dialog').innerText(), { timeout: 10_000 })
        .toContain('Verify deep link')
      expect(await botsPage.getByTestId('card-detail-dialog').innerText()).not.toContain('Loading card')
      await botsPage.getByTestId('card-detail-close-btn').click()
      // Reactive pendingBoardTarget deep link while BotBoardsView is already mounted
      await page.getByTestId('notification-open-source').click()
      await botsPage.getByTestId('card-detail-dialog').waitFor({ timeout: 15_000 })
      await expect
        .poll(() => botsPage.getByTestId('card-detail-dialog').innerText(), { timeout: 10_000 })
        .toContain('Verify deep link')
      expect(await botsPage.getByTestId('card-detail-dialog').innerText()).not.toContain('Loading card')

      // 6. Missing notification deep link shows explicit "This notification is no longer available" notice alongside list.
      await clickSystemNotification(app, 'notif_missing_999999')
      await page.getByTestId('notification-unavailable-notice').waitFor()
      expect(await page.getByTestId('notification-unavailable-notice').innerText()).toContain(
        'This notification is no longer available',
      )
      expect(await page.getByTestId('notifications-list-item').count()).toBeGreaterThanOrEqual(5)

      // 7. Remote Web Playwright checks: login, colon-safe `/notifications/card-rem:...` deep link, local-path stripping,
      // Desktop-only label, cross-client live sync, missing ID notice, and strict zero-CSP-violation / zero-inline-styles.
      browser = await chromium.launch()
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const webPage = await context.newPage()
      const cspViolations: string[] = []
      const pageErrors: string[] = []
      webPage.on('pageerror', (err) => pageErrors.push(String(err)))
      webPage.on('console', (msg) => {
        if (msg.type() === 'error' && msg.text().toLowerCase().includes('content security policy')) {
          cspViolations.push(msg.text())
        }
      })
      await webPage.addInitScript(() => {
        ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = []
        document.addEventListener('securitypolicyviolation', (ev) => {
          ;(window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
            `${ev.violatedDirective}:${ev.blockedURI}`,
          )
        })
      })

      await webPage.goto(`${remoteUrl}/notifications/${encodeURIComponent(cardRemId)}`)
      await webPage.getByTestId('remote-login-key').waitFor({ timeout: 15_000 })
      await webPage.getByTestId('remote-login-key').fill(apiKey)
      await webPage.getByTestId('remote-login-submit').click()

      // Cold deep-link to colon-safe card-rem:... notification opens Notifications screen with target selected!
      await webPage.getByTestId('notifications-screen').waitFor({ timeout: 15_000 })
      await expect
        .poll(() => webPage.getByTestId('notification-detail-title').innerText(), { timeout: 10_000 })
        .toBe('Verify deep link')

      // Zero inline styles on Remote Web Notifications screen
      const rwInlineStyles = await webPage.evaluate(() => {
        const root = document.querySelector('[data-testid="notifications-screen"]')
        return root ? root.querySelectorAll('[style]').length : -1
      })
      expect(rwInlineStyles).toBe(0)

      // Desktop-only source strips local paths (/Users/tester/...) and renders Desktop-only label without Open source button.
      await webPage
        .locator('[data-testid="notifications-list-item"][data-notification-id="notif_desktop_term_1"]')
        .getByTestId('notifications-list-item-open')
        .click()
      await webPage.getByTestId('notification-desktop-only-label').waitFor()
      const rwDetailText = await webPage.getByTestId('notification-detail').innerText()
      expect(rwDetailText).not.toContain('/Users/tester')

      // Cross-client live sync: mark-read on Remote Web updates Desktop unread state live!
      await expect
        .poll(() =>
          page
            .locator('[data-testid="notifications-list-item"][data-notification-id="notif_desktop_term_1"]')
            .getAttribute('data-read'),
          { timeout: 10_000 },
        )
        .toBe('true')

      // Remote Web missing notification ID route shows explicit unavailable notice.
      await webPage.goto(`${remoteUrl}/notifications/notif_does_not_exist`)
      await webPage.getByTestId('notification-unavailable-notice').waitFor({ timeout: 15_000 })
      expect(await webPage.getByTestId('notification-unavailable-notice').innerText()).toContain(
        'This notification is no longer available',
      )

      // Remote Web Open source on team-card-reminder navigates to team Boards and opens card detail
      // (also verify fast-resolving card detail fetch populates card-detail-dialog rather than being dropped by openCardIdRef).
      await webPage
        .locator(`[data-testid="notifications-list-item"][data-notification-id="${cardRemId}"]`)
        .getByTestId('notifications-list-item-open')
        .click()
      await webPage.getByTestId('notification-open-source').click()
      await webPage.getByTestId('card-detail-dialog').waitFor({ timeout: 15_000 })
      await expect
        .poll(() => webPage.getByTestId('card-detail-dialog').innerText(), { timeout: 10_000 })
        .toContain('Verify deep link')
      expect(await webPage.getByTestId('card-detail-dialog').innerText()).not.toContain('Loading card')
      await webPage.getByTestId('card-detail-close-btn').click()

      // Trigger reactive pendingBoardTarget deep link while BoardsSubView is already mounted
      await webPage.goto(`${remoteUrl}/notifications/${encodeURIComponent(cardRemId)}`)
      await webPage.getByTestId('notification-open-source').waitFor({ timeout: 15_000 })
      await webPage.getByTestId('notification-open-source').click()
      await webPage.getByTestId('card-detail-dialog').waitFor({ timeout: 15_000 })
      await expect
        .poll(() => webPage.getByTestId('card-detail-dialog').innerText(), { timeout: 10_000 })
        .toContain('Verify deep link')
      expect(await webPage.getByTestId('card-detail-dialog').innerText()).not.toContain('Loading card')

      // Zero CSP violations or page errors throughout Remote Web session.
      const domCsp = await webPage.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      )
      expect(domCsp).toEqual([])
      expect(cspViolations).toEqual([])
      expect(pageErrors).toEqual([])

      // 8. Restart Electron app and verify notifications + read state survive restart and cold OS click works!
      await browser.close()
      browser = null
      await app.close()
      app = null

      app = await launchApp({ userDataDir })
      const restartedPage = app.page
      await clickSystemNotification(app, canonicalNotifId!)
      await restartedPage.getByTestId('notifications-screen').waitFor({ timeout: 15_000 })
      await expect
        .poll(() => restartedPage.getByTestId('notification-detail-title').innerText(), { timeout: 15_000 })
        .toBe('Release audit ready')
      expect(await restartedPage.getByTestId('notification-detail-body').innerText()).toContain(
        'Line 42: durable detail payload',
      )
    },
    120_000,
  )
})
