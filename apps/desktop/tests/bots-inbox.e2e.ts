import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  type BotInboxItem,
} from '../src/shared/botInbox'
import { generateUuidV7 } from '../src/shared/uuid'
import { openBotsDb } from '../src/main/botsDb'
import { openSqliteConnection } from '../src/main/db/sqlite'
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

async function startControllableAiServer(options: {
  onRequest?: (lastUser: string) => Promise<string> | string
} = {}) {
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

      void Promise.resolve(options.onRequest ? options.onRequest(lastUser) : `Ack: ${lastUser}`)
        .then((replyText) => {
          if (res.writableEnded || res.destroyed) return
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
        .catch(() => {
          if (!res.writableEnded) {
            res.writeHead(500)
            res.end()
          }
        })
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

function seedInboxItem(dbPath: string, item: BotInboxItem, createdAt: number): string {
  const id = generateUuidV7(createdAt)
  const db = openSqliteConnection(dbPath)
  try {
    db.prepare(`
      INSERT INTO queue_messages (
        id, queue, partition_key, payload, dedupe_key, mutex_key,
        priority, available_at, state, attempts, max_attempts,
        lease_until, claimed_by, last_error, created_at, updated_at, acked_at
      ) VALUES (?, ?, ?, ?, NULL, NULL, 0, ?, 'queued', 0, 5, NULL, NULL, NULL, ?, ?, NULL)
    `).run(id, BOT_INBOX_QUEUE_NAME, botInboxPartitionKey(item.botId), JSON.stringify(item), createdAt, createdAt, createdAt)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
  } finally {
    db.close()
  }
  return id
}

describe('durable per-bot inbox queue Electron E2E (issue #143)', () => {
  test('auto-drains survived durable queue across restart, hydrates non-live blocked bot dock with origin/age/remove, and shows Bots list queued badges', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-inbox-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let releaseSlowTurn: () => void = () => undefined
    const slowTurnGate = new Promise<void>((resolve) => {
      releaseSlowTurn = resolve
    })

    const ai1 = await startControllableAiServer({
      onRequest: async (lastUser) => {
        if (lastUser.includes('Hold turn 1')) {
          await slowTurnGate
          return 'Slow turn finished'
        }
        return `Answered: ${lastUser}`
      },
    })
    cleanups.push(() => ai1.close())

    // Launch 1: create AutoDrain bot, start a busy turn, queue 2 prompts, verify badge + dock + Steer + Remove.
    app = await launchApp({ userDataDir })
    const page1 = app.page
    await page1.getByTestId('welcome-view').waitFor()
    await configureAi(page1, ai1.url, 'stand-in', 'openai', AI_KEY)

    const botsPage1 = await openBotsWindow(app)
    await botsPage1.getByTestId('bots-new').click()
    const dialog = botsPage1.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('AutoDrain Bot')
    await dialog.getByLabel('About').fill('Tests durable inbox survival across restart')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage1.getByTestId('bot-input').waitFor()

    // Send first slow turn.
    await botsPage1.getByTestId('bot-input').fill('Hold turn 1')
    await botsPage1.getByTestId('bot-send').click()
    await waitFor(() => ai1.seenPrompts.length, (n) => n >= 1, 'slow turn 1 to reach AI endpoint')

    // Queue three items while busy: one to remove live, two to survive restart.
    await botsPage1.getByTestId('bot-input').fill('Drop me before restart')
    await botsPage1.getByTestId('bot-send').click()
    await botsPage1.getByTestId('bot-input').fill('Survive restart first')
    await botsPage1.getByTestId('bot-send').click()
    await botsPage1.getByTestId('bot-input').fill('Survive restart second')
    await botsPage1.getByTestId('bot-send').click()

    await waitFor(
      () => botsPage1.getByTestId('bot-queued-item').count(),
      (count) => count === 3,
      'three queued items in dock',
    )

    // Origin label, age, and Steer button are rendered while streaming.
    const firstQueued = botsPage1.getByTestId('bot-queued-item').first()
    expect(await firstQueued.getByTestId('bot-queued-origin').textContent()).toBe('You')
    expect((await firstQueued.getByTestId('bot-queued-age').textContent())?.trim()).toBeTruthy()
    expect(await firstQueued.getByTestId('bot-queued-steer').isVisible()).toBe(true)

    // Remove the first queued item live.
    await firstQueued.getByTestId('bot-queued-remove').click()
    await waitFor(
      () => botsPage1.getByTestId('bot-queued-item').count(),
      (count) => count === 2,
      'queued dock to show 2 remaining items',
    )

    // Verify Desktop Bots list row in sidebar shows queued-count badge = 2!
    const autoRow = botsPage1.locator('[data-testid="bot-row"]', { hasText: 'AutoDrain Bot' })
    await autoRow.waitFor()
    await waitFor(
      () => autoRow.getByTestId('bot-queued-badge').textContent(),
      (txt) => txt?.trim() === '2',
      'Bots list queued badge to show 2',
    )

    // Close Launch 1 gracefully while slow turn is still running (durable items must survive!).
    await app.close()
    app = null
    releaseSlowTurn()

    // Launch 2: restart against the SAME userDataDir -> AutoDrain Bot drains its 2 survived items in FIFO order!
    const ai2 = await startControllableAiServer({
      onRequest: (lastUser) =>
        `Launch2 reply: ${lastUser.replace(/^\[Message from (?:the user|user "[^"\]]+"):\]\n\n/, '')}`,
    })
    cleanups.push(() => ai2.close())

    // Update settings.json endpoint URL to ai2's port so Launch 2 talks to ai2.
    const settingsPath = path.join(userDataDir, 'settings.json')
    const rawSettings = await fs.readFile(settingsPath, 'utf8')
    await fs.writeFile(settingsPath, rawSettings.replaceAll(ai1.url, ai2.url), 'utf8')

    app = await launchApp({ userDataDir })
    const page2 = app.page
    await page2.getByTestId('welcome-view').waitFor()

    // Wait for headless startup auto-drain of both survived items (without opening the Bots pane!).
    await waitFor(
      () => ai2.seenPrompts.length,
      (n) => n === 2,
      'two durable inbox items to auto-drain on Launch 2',
      15_000,
    )
    expect(ai2.seenPrompts).toEqual([
      '[Message from the user:]\n\nSurvive restart first',
      '[Message from the user:]\n\nSurvive restart second',
    ])

    const botsPage2 = await openBotsWindow(app)
    const autoRow2 = botsPage2.locator('[data-testid="bot-row"]', { hasText: 'AutoDrain Bot' })
    await autoRow2.waitFor()
    expect(await autoRow2.getByTestId('bot-queued-badge').count()).toBe(0)
    await autoRow2.locator('.og-bots__row-btn').click()
    await botsPage2.getByTestId('bot-transcript').waitFor()
    await waitFor(
      () => botsPage2.getByTestId('bot-transcript').textContent(),
      (txt) => Boolean(txt?.includes('Launch2 reply: Survive restart second')),
      'auto-drained replies to appear in transcript',
    )
    const transcript2Text = (await botsPage2.getByTestId('bot-transcript').textContent()) ?? ''
    expect(transcript2Text).not.toContain('[Message from ')

    // Close Launch 2, remove all AI providers so NO model is configured, and seed 2 durable inbox items
    // (one user, one routine) into opengit.sqlite for Launch 3 to verify non-live blocked-state visibility!
    await app.close()
    app = null

    const botsDb = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
    const autoBotRecord = botsDb.listBots().find((b) => b.name === 'AutoDrain Bot')!
    botsDb.close()
    expect(autoBotRecord).toBeTruthy()

    const parsedSettings = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as { ai: Record<string, unknown> }
    parsedSettings.ai = { ...parsedSettings.ai, providers: [], defaultModel: null }
    await fs.writeFile(settingsPath, JSON.stringify(parsedSettings, null, 2), 'utf8')

    const opengitDbPath = path.join(userDataDir, 'opengit.sqlite')
    const now = Date.now()
    seedInboxItem(
      opengitDbPath,
      {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: autoBotRecord.id,
        kind: 'user',
        text: 'Blocked user prompt',
        origin: { kind: 'user' },
        createdAt: now - 120_000,
      },
      now - 120_000,
    )
    seedInboxItem(
      opengitDbPath,
      {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: autoBotRecord.id,
        kind: 'routine',
        text: 'Routine: Daily Check',
        origin: {
          kind: 'system',
          source: 'routine',
          label: 'Routine: Daily Check',
          routineId: 'rtn-e2e',
          routineName: 'Daily Check',
        },
        createdAt: now - 60_000,
      },
      now - 60_000,
    )

    // Launch 3 (no model configured): bot is non-live, items stay queued with visible blocked reason!
    app = await launchApp({ userDataDir })
    const page3 = app.page
    await page3.getByTestId('welcome-view').waitFor()
    const botsPage3 = await openBotsWindow(app)

    const blockedRow = botsPage3.locator('[data-testid="bot-row"]', { hasText: 'AutoDrain Bot' })
    await blockedRow.waitFor()
    await waitFor(
      () => blockedRow.getByTestId('bot-queued-badge').textContent(),
      (txt) => txt?.trim() === '2',
      'non-live blocked bot badge to show 2',
    )
    expect(await blockedRow.getByTestId('bot-queued-badge').getAttribute('data-blocked')).toBe('true')

    // Open the non-live bot -> Queued dock hydrates both items with origins, ages, blocked explanation, NO Steer button!
    await blockedRow.locator('.og-bots__row-btn').click()
    await botsPage3.getByTestId('bot-queued').waitFor()
    const items = botsPage3.getByTestId('bot-queued-item')
    expect(await items.count()).toBe(2)
    expect(await items.nth(0).getByTestId('bot-queued-origin').textContent()).toBe('You')
    expect(await items.nth(1).getByTestId('bot-queued-origin').textContent()).toBe('Routine · Daily Check')
    expect(await items.nth(0).getByTestId('bot-queued-blocked').textContent()).toMatch(/no ai model/i)
    expect(await items.nth(0).getByTestId('bot-queued-steer').count()).toBe(0)

    // Remove the first blocked item -> dock & list badge update live to 1!
    await items.nth(0).getByTestId('bot-queued-remove').click()
    await waitFor(() => items.count(), (c) => c === 1, 'blocked queued item to be removed')

    await waitFor(
      () => blockedRow.getByTestId('bot-queued-badge').textContent(),
      (txt) => txt?.trim() === '1',
      'Bots list queued badge to decrement to 1',
    )
  })
})
