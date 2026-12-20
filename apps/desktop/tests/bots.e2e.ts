import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { parseBotAgentsMd } from '../src/shared/bots'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, releaseDataFolder, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string }>
  lastUser: string
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  return ''
}

/** Multi-turn OpenAI-compatible SSE stand-in endpoint recording full conversation history per request. */
async function startMultiTurnAi(reply: (req: RecordedChatRequest) => string) {
  const requests: RecordedChatRequest[] = []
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
      const parsed = JSON.parse(raw) as { messages?: Array<{ role?: string; content?: unknown }>; stream?: boolean }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
      }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
      }
      requests.push(record)
      const answer = reply(record)
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'stand-in', choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] }))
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

describe('Bots: persistent profile-scoped AI assistants', () => {
  test('is reachable from WelcomeView with no repository open and persists a created bot', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-welcome-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()

    // Create a bot directly from the Welcome screen without any repository open.
    await page.getByTestId('bots-new').click()
    const dialog = page.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('Welcome Bot')
    await dialog.getByLabel('Instructions').fill('Assist across all projects.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()

    await page.getByTestId('bot-chat-title').getByText('Welcome Bot').waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const botFolders = await fs.readdir(botsDir)
    expect(botFolders).toHaveLength(1)
    expect(botFolders[0]).toMatch(/^welcome-bot-[0-9a-f]{6}$/)
    expect(existsSync(path.join(userDataDir, 'bots.sqlite'))).toBe(true)

    const agentsMd = await fs.readFile(path.join(botsDir, botFolders[0], 'agents.md'), 'utf8')
    expect(parseBotAgentsMd(agentsMd)).toMatchObject({
      id: botFolders[0],
      name: 'Welcome Bot',
      instructions: 'Assist across all projects.',
      model: null,
    })
  })

  test('creates a bot, writes agents.md, creates a lazy pi session on first message, round-trips quote-reply, survives restart and missing pi file, and deletes cleanly', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const endpoint = await startMultiTurnAi((req) => {
      if (req.lastUser.includes('After missing pi file')) return 'Recovered cleanly into a fresh session.'
      if (req.lastUser.includes('After restart')) return 'Continuing right where we left off!'
      if (req.lastUser.includes('Explain WAL')) return 'WAL keeps readers and writers smooth.'
      if (req.lastUser.includes('First hello')) return 'Here is a **markdown** tip: use `WAL` mode.'
      return 'Fallback bot reply.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Open Bots pane from top-right toolbar button (distinct from Agent).
    const botsBtn = page.getByTestId('toolbar-bots')
    expect(await botsBtn.getAttribute('aria-pressed')).toBe('false')
    await botsBtn.click()
    await page.getByTestId('bots-panel').waitFor()
    expect(await botsBtn.getAttribute('aria-pressed')).toBe('true')

    // Drag the resizer to verify the right-side Bots pane is resizable.
    const initialBox = await page.getByTestId('bots-panel').boundingBox()
    const handle = await page.getByTestId('bots-resizer').boundingBox()
    expect(initialBox).not.toBeNull()
    expect(handle).not.toBeNull()
    await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2)
    await page.mouse.down()
    await page.mouse.move(handle!.x - 80, handle!.y + handle!.height / 2, { steps: 5 })
    await page.mouse.up()
    const resizedBox = await page.getByTestId('bots-panel').boundingBox()
    expect(resizedBox!.width).toBeGreaterThan(initialBox!.width + 40)

    // 1. Create bot -> writes home folder + agents.md, with no session .jsonl yet.
    await page.getByTestId('bots-new').click()
    const createDialog = page.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('SQLite Expert')
    await createDialog.getByLabel('Instructions').fill('Be concise and focus on SQLite internals.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()

    await page.getByTestId('bot-chat-title').getByText('SQLite Expert').waitFor()
    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    expect(botId).toMatch(/^sqlite-expert-[0-9a-f]{6}$/)
    const agentsMdPath = path.join(botsDir, botId, 'agents.md')
    expect(parseBotAgentsMd(await fs.readFile(agentsMdPath, 'utf8'))).toMatchObject({
      id: botId,
      name: 'SQLite Expert',
      instructions: 'Be concise and focus on SQLite internals.',
    })
    const piDir = path.join(botsDir, botId, 'pi')
    expect((await fs.readdir(piDir)).filter((name) => name.endsWith('.jsonl'))).toEqual([])

    // 2. Send first message -> session .jsonl created lazily under pi/ and Markdown rendered.
    await page.getByTestId('bot-input').fill('First hello')
    await page.getByTestId('bot-input').press('Enter')
    const firstReply = page.getByTestId('bot-message-assistant').first()
    await firstReply.getByText(/use WAL mode\./).waitFor()
    expect(await firstReply.locator('strong').textContent()).toBe('markdown')
    expect(await firstReply.locator('code').textContent()).toBe('WAL')
    expect(endpoint.requests[0].system).toContain('Be concise and focus on SQLite internals.')

    const piFilesBeforeRestart = (await fs.readdir(piDir)).filter((name) => name.endsWith('.jsonl'))
    expect(piFilesBeforeRestart).toHaveLength(1)
    expect(piFilesBeforeRestart[0]).toContain(botId)
    const sizeAfterFirstTurn = (await fs.stat(path.join(piDir, piFilesBeforeRestart[0]))).size

    // 3. Quote-reply flow: quote the bot's reply -> composer shows quote block -> send -> bubble shows quote & model receives quoted context.
    await firstReply.hover()
    await firstReply.getByTestId('bot-quote-btn').click()
    const composerQuote = page.getByTestId('bot-composer-quote')
    await composerQuote.waitFor()
    expect(await composerQuote.textContent()).toContain('SQLite Expert')
    expect(await composerQuote.textContent()).toContain('WAL')

    await page.getByTestId('bot-input').fill('Explain WAL')
    await page.getByTestId('bot-input').press('Enter')
    await composerQuote.waitFor({ state: 'detached' })

    const quotedUserBubble = page.getByTestId('bot-message-user').nth(1)
    await quotedUserBubble.getByTestId('bot-message-quote').waitFor()
    expect(await quotedUserBubble.getByTestId('bot-message-quote').textContent()).toContain('WAL')
    await page.getByTestId('bot-message-assistant').nth(1).getByText('WAL keeps readers and writers smooth.').waitFor()
    expect(endpoint.requests[1].lastUser).toContain('> Here is a **markdown** tip')
    expect(endpoint.requests[1].lastUser).toContain('Explain WAL')

    // 4. Update bot -> rewrites agents.md and updates UI title.
    await page.getByTestId('bot-edit').click()
    const editDialog = page.getByRole('dialog', { name: 'Edit bot' })
    await editDialog.waitFor()
    await editDialog.getByLabel('Name').fill('DB Guide')
    await editDialog.getByLabel('Instructions').fill('Updated SQLite instructions.')
    await editDialog.getByRole('button', { name: 'Save changes' }).click()
    await page.getByTestId('bot-chat-title').getByText('DB Guide').waitFor()
    expect(parseBotAgentsMd(await fs.readFile(agentsMdPath, 'utf8'))).toMatchObject({
      id: botId,
      name: 'DB Guide',
      instructions: 'Updated SQLite instructions.',
    })

    // Return to list view and verify avatar initials, name, and last-message preview.
    await page.getByTestId('bot-back').click()
    const row = page.getByTestId('bot-row').first()
    await row.waitFor()
    expect(await row.textContent()).toContain('DG')
    expect(await row.textContent()).toContain('DB Guide')
    expect(await row.textContent()).toContain('WAL keeps readers and writers smooth.')

    // 5. Restart the app -> transcript + quote survive, and sending a message continues the same .jsonl session.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bot-row').filter({ hasText: 'DB Guide' }).click()

    await page.getByTestId('bot-message-user').nth(1).getByTestId('bot-message-quote').waitFor()
    expect(await page.getByTestId('bot-message-assistant').nth(1).textContent()).toContain('WAL keeps readers and writers smooth.')

    await page.getByTestId('bot-input').fill('After restart')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').nth(2).getByText('Continuing right where we left off!').waitFor()

    // Same .jsonl file resumed and prior conversation replayed to the model!
    const piFilesAfterRestart = (await fs.readdir(piDir)).filter((name) => name.endsWith('.jsonl'))
    expect(piFilesAfterRestart).toEqual(piFilesBeforeRestart)
    const sizeAfterRestart = (await fs.stat(path.join(piDir, piFilesAfterRestart[0]))).size
    expect(sizeAfterRestart).toBeGreaterThan(sizeAfterFirstTurn)
    const restartReq = endpoint.requests.at(-1)!
    expect(restartReq.messages.some((m) => m.text.includes('First hello'))).toBe(true)
    expect(restartReq.system).toContain('Updated SQLite instructions.')

    // 6. Remove pi session file and restart -> DB transcript survives, next prompt creates fresh session under same bot ID.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)
    await fs.rm(path.join(piDir, piFilesBeforeRestart[0]), { force: true })

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bot-row').filter({ hasText: 'DB Guide' }).click()

    await page.getByTestId('bot-message-assistant').nth(2).getByText('Continuing right where we left off!').waitFor()
    await page.getByTestId('bot-input').fill('After missing pi file')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').nth(3).getByText('Recovered cleanly into a fresh session.').waitFor()

    const recoveredPiFiles = (await fs.readdir(piDir)).filter((name) => name.endsWith('.jsonl'))
    expect(recoveredPiFiles).toHaveLength(1)
    expect(recoveredPiFiles[0]).toContain(botId)

    // 7. Delete bot -> confirm dialog -> removes folder and row.
    await page.getByTestId('bot-delete').click()
    const confirmDialog = page.getByRole('dialog', { name: 'Delete "DB Guide"?' })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Delete bot' }).click()
    await page.getByTestId('bots-empty-new').waitFor()
    expect(existsSync(path.join(botsDir, botId))).toBe(false)
  })
})
