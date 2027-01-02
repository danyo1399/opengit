import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, configureAi, launchApp, openBotsWindow, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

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

async function startStandInAiServer() {
  const seenPrompts: string[] = []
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
        stream?: boolean
      }
      const userMsgs = (parsed.messages ?? []).filter((m) => m.role === 'user')
      const lastUser = extractText(userMsgs.at(-1)?.content)
      seenPrompts.push(lastUser)
      const replyText = `Echo: ${lastUser}`
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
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
          choices: [{ message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    seenPrompts,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('Bot enabled/disabled state Electron E2E (issue #249)', () => {
  test(
    'disables bot via menu, queues prompts durably across restart with paused indicator, gates routines UI, and drains FIFO on enable',
    { timeout: 120_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-disabled-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const ai = await startStandInAiServer()
      cleanups.push(() => ai.close())

      // Launch 1: create bot, disable via menu, queue 2 prompts, verify badges & paused dock.
      app = await launchApp({ userDataDir })
      await app.page.getByTestId('welcome-view').waitFor()
      await configureAi(app.page, ai.url, 'stand-in', 'openai', AI_KEY)

      const botsPage = await openBotsWindow(app)
      await botsPage.getByTestId('bots-new').click()
      const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
      await dialog.waitFor()
      await dialog.getByLabel('Name').fill('Pauseable Bot')
      await dialog.getByLabel('About').fill('Tests owner disable and enable flow')
      await dialog.getByRole('button', { name: 'Create bot' }).click()
      await dialog.waitFor({ state: 'detached' })

      const row = botsPage.locator('[data-testid="bot-row"]').filter({ hasText: 'Pauseable Bot' })
      await row.waitFor()
      const botId = await row.getAttribute('data-bot-id')
      expect(botId).toBeTruthy()
      await row.locator('.og-bots__row-btn').click()
      await botsPage.getByTestId('bot-chat-title').waitFor()

      // Seed a recurring routine via IPC so we can verify Routines paused state too.
      await botsPage.evaluate(async (id) => {
        const w = window as unknown as {
          opengit: { invoke: (m: string, args: unknown[]) => Promise<{ ok: boolean }> }
        }
        await w.opengit.invoke('bots.createRoutine', [
          id,
          { name: 'Morning Brief', instructions: 'Summarize updates', schedule: { kind: 'cron', expression: '0 9 * * *' } },
        ])
      }, botId!)

      // Disable via header menu.
      await botsPage.getByTestId('bot-menu').click()
      await botsPage.getByRole('menuitem', { name: 'Disable bot' }).click()

      // Disabled badge renders in list row and chat header, plus disabled banner.
      await waitFor(
        () => row.getAttribute('data-disabled'),
        (v) => v === 'true',
        'bot row data-disabled to become true',
      )
      expect(await row.getByTestId('bot-disabled-badge').count()).toBe(1)
      await botsPage.getByTestId('bot-disabled-banner').waitFor()

      // Routines view shows disabled banner, disables Run now, and preserves per-routine toggle ON.
      await botsPage.getByTestId('bot-routines-toggle').click()
      await botsPage.getByTestId('bot-routines-view').waitFor()
      await botsPage.getByTestId('bot-routines-disabled-banner').waitFor()
      await botsPage.getByTestId('bot-routine-bot-disabled-badge').waitFor()
      expect(await botsPage.getByTestId('bot-routine-run-now').isDisabled()).toBe(true)
      expect(await botsPage.getByTestId('bot-routine-toggle').getAttribute('aria-checked')).toBe('true')
      await botsPage.getByTestId('bot-routines-back').click()

      // Send 2 prompts while disabled -> zero AI requests, durably queued with paused indicator (not blocked!).
      const composer = botsPage.getByTestId('bot-input')
      await composer.fill('Queued message one')
      await botsPage.getByTestId('bot-send').click()
      await composer.fill('Queued message two')
      await botsPage.getByTestId('bot-send').click()

      await botsPage.getByTestId('bot-queued').waitFor()
      await waitFor(
        () => botsPage.getByTestId('bot-queued-item').count(),
        (n) => n === 2,
        '2 queued items to appear',
      )
      expect(await botsPage.getByTestId('bot-queued').getAttribute('data-paused')).toBe('true')
      await botsPage.getByTestId('bot-queued-paused-indicator').waitFor()
      expect(await botsPage.getByTestId('bot-queued-blocked').count()).toBe(0)
      expect(await row.getByTestId('bot-queued-badge').getAttribute('data-paused')).toBe('true')
      expect(await row.getByTestId('bot-queued-badge').getAttribute('data-blocked')).toBe('false')
      expect(ai.seenPrompts).toHaveLength(0)

      // Restart Electron app -> bot remains disabled, 2 queued messages survive, still zero AI requests!
      await app.close()
      app = null

      app = await launchApp({ userDataDir })
      await app.page.getByTestId('welcome-view').waitFor()
      const botsPage2 = await openBotsWindow(app)
      const row2 = botsPage2.locator(`[data-testid="bot-row"][data-bot-id="${botId}"]`)
      await row2.waitFor()
      expect(await row2.getAttribute('data-disabled')).toBe('true')
      await row2.locator('.og-bots__row-btn').click()
      await botsPage2.getByTestId('bot-disabled-banner').waitFor()
      await waitFor(
        () => botsPage2.getByTestId('bot-queued-item').count(),
        (n) => n === 2,
        '2 queued items to survive restart',
      )
      expect(ai.seenPrompts).toHaveLength(0)

      // Enable via the disabled banner Enable button -> drains both queued prompts FIFO!
      await botsPage2.getByTestId('bot-disabled-enable-btn').click()
      await waitFor(
        () => row2.getAttribute('data-disabled'),
        (v) => v === 'false',
        'bot row data-disabled to become false',
      )
      await waitFor(
        () => ai.seenPrompts.length,
        (n) => n >= 2,
        '2 queued prompts to drain FIFO',
        15_000,
      )

      expect(ai.seenPrompts[0]).toContain('Queued message one')
      expect(ai.seenPrompts[1]).toContain('Queued message two')
      await waitFor(
        () => botsPage2.getByTestId('bot-queued').count(),
        (n) => n === 0,
        'queued dock to empty',
      )
    },
  )
})
