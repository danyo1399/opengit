import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []
const prevExtractorEnv = process.env.OPENGIT_EXTRACT_BIN

afterEach(async () => {
  await app?.close()
  app = null
  if (prevExtractorEnv === undefined) delete process.env.OPENGIT_EXTRACT_BIN
  else process.env.OPENGIT_EXTRACT_BIN = prevExtractorEnv
  for (const fn of cleanups.splice(0)) await fn()
})

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part as { text?: string })?.text ?? ''))
      .join('')
  }
  return ''
}

function makeLongReply(label: string): string {
  return Array.from(
    { length: 4 },
    (_, i) =>
      `${label} paragraph ${i + 1}: This is a multi-line response block used to create a tall scrollable bot transcript for scroll-position verification.`,
  ).join('\n\n')
}

async function startScrollAiServer(onRequest: (lastUser: string) => string | Promise<string>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'scroll-standin' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown }>
        }
        const lastUser =
          (parsed.messages ?? [])
            .filter((m) => m.role === 'user')
            .map((m) => extractText(m.content))
            .at(-1) ?? ''
        const text = await onRequest(lastUser)
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-scroll',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          }),
        )
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Bots chat scroll preservation across sub-views E2E', () => {
  test('preserves scrolled-up position from Rules, keeps pinned bottom with arrivals from Attachments, and lets jump-to-message take precedence', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-scroll-e2e-'))
    const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-scroll-files-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(sampleDir, { recursive: true, force: true }))

    process.env.OPENGIT_EXTRACT_BIN = ''
    const noteFile = path.join(sampleDir, 'origin-note.txt')
    await fs.writeFile(noteFile, 'Origin attachment content for jump test', 'utf8')

    let releaseAwayReply!: () => void
    const awayReplyHeld = new Promise<void>((resolve) => {
      releaseAwayReply = resolve
    })
    let awayTurnStarted!: () => void
    const awayTurnReady = new Promise<void>((resolve) => {
      awayTurnStarted = resolve
    })

    const ai = await startScrollAiServer(async (lastUser) => {
      if (lastUser.includes('Away turn prompt')) {
        awayTurnStarted()
        await awayReplyHeld
        return makeLongReply('AwayReplyMarker')
      }
      const match = /Turn (\d+)/.exec(lastUser)
      return makeLongReply(`Reply-${match?.[1] ?? '0'}`)
    })
    cleanups.push(() => ai.close())

    await fs.writeFile(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        ai: {
          providers: [
            {
              id: 'custom-standin',
              kind: 'custom',
              name: 'Stand-in',
              api: 'openai-completions',
              baseUrl: ai.url,
              apiKey: AI_KEY,
              enabled: true,
              models: [{ id: 'scroll-standin', name: 'Scroll Stand-in', images: false, reasoning: false }],
            },
          ],
          defaultModel: { provider: 'custom-standin', id: 'scroll-standin' },
          chatModel: { provider: 'custom-standin', id: 'scroll-standin' },
          chatDisabledModels: [],
        },
      }),
      'utf8',
    )

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app)

    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Scroll Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Scroll Bot' }).waitFor()

    // Turn 1 includes a text attachment so we can later test Attachments -> jump to origin message.
    await botsPage.getByTestId('bot-file-input').setInputFiles([noteFile])
    await botsPage.getByTestId('bot-attachments').waitFor()
    await botsPage.getByTestId('bot-input').fill('Turn 1 origin message')
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Reply-1 paragraph 4' }).waitFor()

    // Send additional turns so the transcript overflows well past the viewport height.
    for (const turn of [2, 3, 4, 5, 6]) {
      await botsPage.getByTestId('bot-input').fill(`Turn ${turn} prompt`)
      await botsPage.getByTestId('bot-send').click()
      await botsPage.getByTestId('bot-message-assistant').filter({ hasText: `Reply-${turn} paragraph 4` }).waitFor()
    }

    const readScrollMetrics = () =>
      botsPage.getByTestId('bot-transcript').evaluate((el) => ({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
      }))

    // Confirm transcript is scrollable and pinned at the bottom.
    await expect.poll(async () => (await readScrollMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
    const initialMetrics = await readScrollMetrics()
    const maxScroll = initialMetrics.scrollHeight - initialMetrics.clientHeight
    expect(maxScroll).toBeGreaterThan(400)

    // 1. Scroll up into the middle of the transcript (not top, not bottom) -> Rules -> back.
    const savedTarget = Math.round(maxScroll * 0.4)
    expect(savedTarget).toBeGreaterThan(100)
    await botsPage.getByTestId('bot-transcript').evaluate((el, y) => {
      el.scrollTop = y
    }, savedTarget)
    await botsPage.getByTestId('bot-scroll-bottom').waitFor()
    const beforeRules = await readScrollMetrics()
    expect(Math.abs(beforeRules.scrollTop - savedTarget)).toBeLessThanOrEqual(4)

    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await botsPage.getByTestId('bot-knowledge-back').click()
    await botsPage.getByTestId('bot-transcript').waitFor()

    const afterRules = await readScrollMetrics()
    expect(Math.abs(afterRules.scrollTop - beforeRules.scrollTop)).toBeLessThanOrEqual(4)
    expect(afterRules.scrollTop).toBeGreaterThan(50)
    expect(await botsPage.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

    // Also preserve the saved position when hopping Knowledge -> Attachments -> Chat.
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    await botsPage.getByTestId('bot-attachments-back').click()
    await botsPage.getByTestId('bot-transcript').waitFor()

    const afterSubViewHop = await readScrollMetrics()
    expect(Math.abs(afterSubViewHop.scrollTop - beforeRules.scrollTop)).toBeLessThanOrEqual(4)
    expect(await botsPage.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

    // 2. Pin to bottom -> send message whose reply arrives while in Attachments -> return at bottom.
    await botsPage.getByTestId('bot-scroll-bottom').click()
    await botsPage.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
    await expect.poll(async () => (await readScrollMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)

    await botsPage.getByTestId('bot-input').fill('Away turn prompt')
    await botsPage.getByTestId('bot-send').click()
    await awayTurnReady

    // Switch to Attachments while the bot reply is still in-flight.
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()

    // Release the reply and wait until the bot finishes while we stay in Attachments.
    releaseAwayReply()
    await expect
      .poll(async () => {
        const res = await page.evaluate(async () =>
          window.opengit.invoke<{ bots: Array<{ name: string; busy: boolean; lastMessage: string | null }> }>(
            'bots.list',
            [],
          ),
        )
        if (!res.ok) return false
        const bot = res.value.bots.find((b) => b.name === 'Scroll Bot')
        return Boolean(bot && !bot.busy && bot.lastMessage?.includes('AwayReplyMarker'))
      })
      .toBe(true)

    // Return to Chat: new reply must be visible and scroller must be pinned at the bottom.
    await botsPage.getByTestId('bot-attachments-back').click()
    await botsPage.getByTestId('bot-transcript').waitFor()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'AwayReplyMarker paragraph 4' }).waitFor()
    await expect.poll(async () => (await readScrollMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
    expect(await botsPage.getByTestId('bot-scroll-bottom').count()).toBe(0)

    // 3. Attachments "jump to message" takes precedence over saved scroll position and highlights target.
    const bottomBeforeJump = await readScrollMetrics()
    expect(bottomBeforeJump.scrollTop).toBeGreaterThan(300)

    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    const noteRow = botsPage.getByTestId('bot-attachment-item').filter({ hasText: 'origin-note.txt' })
    await noteRow.getByTestId('bot-attachment-jump').click()

    await botsPage.getByTestId('bot-transcript').waitFor()
    const originMessage = botsPage.getByTestId('bot-message-user').filter({ hasText: 'Turn 1 origin message' })
    await expect.poll(async () => originMessage.evaluate((el) => el.classList.contains('og-bots__row--highlight'))).toBe(true)

    // Origin message at the top of the transcript must be scrolled into view (well above the old bottom position).
    await expect
      .poll(async () => {
        const metrics = await readScrollMetrics()
        return metrics.scrollTop < bottomBeforeJump.scrollTop - 200
      })
      .toBe(true)
  })
})
