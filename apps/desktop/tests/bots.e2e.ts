import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { parseBotAgentsMd } from '../src/shared/bots'
import { effectivePiShellTool } from '../src/shared/settings'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, findBotsWindow, launchApp, openBotsWindow, releaseDataFolder, type LaunchedApp } from './harness'

const require = createRequire(import.meta.url)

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
  messages: Array<{ role: string; text: string; toolCallId?: string }>
  lastUser: string
  tools: string[]
}

type FakeAiTurnReply =
  | string
  | { type: 'text'; text: string; thinking?: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown>; thinking?: string }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  return ''
}

/** Multi-turn OpenAI-compatible SSE stand-in endpoint recording full conversation history and tool calls per request. */
async function startMultiTurnAi(reply: (req: RecordedChatRequest) => FakeAiTurnReply) {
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
      const parsed = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
        tools?: Array<{ function?: { name?: string }; name?: string }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
        ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
      }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
        tools,
      }
      requests.push(record)
      const rawReply = reply(record)
      const answer: Exclude<FakeAiTurnReply, string> =
        typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const thinkingChunk = answer.thinking
          ? `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: answer.thinking }, finish_reason: null }],
            })}\n\n`
          : ''
        if (answer.type === 'tool_call') {
          res.end(
            [
              thinkingChunk,
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: answer.id,
                          type: 'function',
                          function: { name: answer.name, arguments: JSON.stringify(answer.args) },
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
            thinkingChunk,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }] })}\n\n`,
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
          choices: [{ message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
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

describe('Bots: persistent profile-scoped AI assistants', () => {
  test('is reachable from WelcomeView with no repository open and persists a created bot', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-welcome-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })

    // Create a bot directly from the Welcome screen without any repository open.
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('Welcome Bot')
    await dialog.getByLabel('About').fill('Assist across all projects.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()

    await botsPage.getByTestId('bot-chat-title').getByText('Welcome Bot').waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const botFolders = await fs.readdir(botsDir)
    expect(botFolders).toHaveLength(1)
    expect(botFolders[0]).toMatch(/^[a-z]+-[a-z]+$/)
    expect(botFolders[0].startsWith('bot-')).toBe(false)
    expect(existsSync(path.join(userDataDir, 'bots.sqlite'))).toBe(true)

    const botHome = path.join(botsDir, botFolders[0])
    const agentsMd = await fs.readFile(path.join(botHome, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('You are "Welcome Bot", a persistent AI assistant inside opengit.')
    expect(agentsMd).toContain(botHome)
    expect(agentsMd).toContain('\n\n## About\n\nAssist across all projects.')
    expect(agentsMd).not.toContain('## Profile')
    expect(agentsMd).toContain('\n\n## Chat history\n\nYour conversation history is stored in the `chat-history.jsonl` file in your home folder.')
    expect(agentsMd).toContain('\n\n## Conversation history and rules\n\n')
    expect(agentsMd).toContain('\n\n## Attachments\n\n')
    expect(agentsMd).toContain('\n\n## Bot-to-bot messaging\n\n')
    expect(agentsMd).toContain('\n\n## Team & sub-bots\n\n')
    expect(agentsMd).toContain('\n\n## OpenGit tools\n\n')
    expect(agentsMd.toLowerCase()).not.toContain('sqlite')
    expect(agentsMd).not.toContain('\nprofile:')
    expect(agentsMd).not.toContain('\nabout:')
    expect(existsSync(path.join(botHome, 'pi'))).toBe(false)
    expect(parseBotAgentsMd(agentsMd)).toMatchObject({
      id: botFolders[0],
      name: 'Welcome Bot',
      about: 'Assist across all projects.',
      model: null,
    })
  })

  test('creates a bot, writes AGENTS.md, creates a lazy chat-history.jsonl session on first message, round-trips quote-reply, survives restart and missing file, and deletes cleanly', async () => {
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

    app = await launchApp({ openPath: fixture.dir, userDataDir, mockClipboard: true })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Open dedicated Bots window from the top-right tab-bar button.
    let botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })

    // Drag the sidebar resizer to verify the Bots list sidebar is resizable.
    const initialBox = await botsPage.getByTestId('bots-sidebar').boundingBox()
    const handle = await botsPage.getByTestId('bots-sidebar-resizer').boundingBox()
    expect(initialBox).not.toBeNull()
    expect(handle).not.toBeNull()
    await botsPage.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2)
    await botsPage.mouse.down()
    await botsPage.mouse.move(handle!.x + 80, handle!.y + handle!.height / 2, { steps: 5 })
    await botsPage.mouse.up()
    const resizedBox = await botsPage.getByTestId('bots-sidebar').boundingBox()
    expect(resizedBox!.width).toBeGreaterThan(initialBox!.width + 40)

    // 1. Create bot -> writes home folder + AGENTS.md, with no pi/ folder or session .jsonl yet.
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    expect(await createDialog.getByTestId('bot-edit-id-row').count()).toBe(0)
    await createDialog.getByLabel('Name').fill('SQLite Expert')
    await createDialog.getByLabel('About').fill('Be concise and focus on SQLite internals.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()

    await botsPage.getByTestId('bot-chat-title').getByText('SQLite Expert').waitFor()
    expect(await botsPage.getByRole('radiogroup', { name: 'Bot tool access' }).count()).toBe(0)
    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    expect(botId).toMatch(/^[a-z]+-[a-z]+$/)
    expect(botId.startsWith('bot-')).toBe(false)
    const botHome = path.join(botsDir, botId)
    const agentsMdPath = path.join(botHome, 'AGENTS.md')
    const chatHistoryPath = path.join(botHome, 'chat-history.jsonl')
    const initialAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(initialAgentsMd).toContain('You are "SQLite Expert", a persistent AI assistant inside opengit.')
    expect(initialAgentsMd).toContain(botHome)
    expect(initialAgentsMd).toContain('\n\n## About\n\nBe concise and focus on SQLite internals.')
    expect(initialAgentsMd).not.toContain('## Profile')
    expect(initialAgentsMd).toContain('\n\n## Chat history\n\nYour conversation history is stored in the `chat-history.jsonl` file in your home folder.')
    expect(initialAgentsMd).toContain('\n\n## Conversation history and rules\n\n')
    expect(initialAgentsMd).toContain('\n\n## Attachments\n\n')
    expect(initialAgentsMd).toContain('\n\n## Bot-to-bot messaging\n\n')
    expect(initialAgentsMd).toContain('\n\n## Team & sub-bots\n\n')
    expect(initialAgentsMd).toContain('\n\n## OpenGit tools\n\n')
    expect(parseBotAgentsMd(initialAgentsMd)).toMatchObject({
      id: botId,
      name: 'SQLite Expert',
      about: 'Be concise and focus on SQLite internals.',
    })
    expect(existsSync(path.join(botHome, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(false)

    // 2. Send first message -> chat-history.jsonl created lazily with no pi/ folder and AGENTS.md loaded once.
    await botsPage.getByTestId('bot-input').fill('First hello')
    await botsPage.getByTestId('bot-input').press('Enter')
    const firstReply = botsPage.getByTestId('bot-message-assistant').first()
    await firstReply.getByText(/use WAL mode\./).waitFor()
    expect(await firstReply.locator('strong').textContent()).toBe('markdown')
    expect(await firstReply.locator('code').textContent()).toBe('WAL')
    const firstSystem = endpoint.requests[0].system
    expect(firstSystem.split('You are "SQLite Expert", a persistent AI assistant inside opengit.')).toHaveLength(2)
    expect(firstSystem.split(`Your dedicated home folder is ${botHome}.`)).toHaveLength(2)
    expect(firstSystem.split('Be concise and focus on SQLite internals.')).toHaveLength(2)
    expect(firstSystem.split('chat-history.jsonl')).toHaveLength(2)
    expect(firstSystem.split('## OpenGit tools')).toHaveLength(2)
    // No dynamic rules or bot/system origin on this turn -> <bot_persona> is omitted.
    expect(/<bot_persona>([\s\S]*?)<\/bot_persona>/.exec(firstSystem)).toBeNull()

    expect(existsSync(path.join(botHome, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(true)
    const sizeAfterFirstTurn = (await fs.stat(chatHistoryPath)).size

    // 3. Quote-reply flow: quote the bot's reply -> composer shows quote block -> send -> bubble shows quote & model receives quoted context.
    await firstReply.hover()
    await firstReply.getByTestId('bot-quote-btn').click()
    const composerQuote = botsPage.getByTestId('bot-composer-quote')
    await composerQuote.waitFor()
    expect(await composerQuote.textContent()).toContain('SQLite Expert')
    expect(await composerQuote.textContent()).toContain('WAL')

    await botsPage.getByTestId('bot-input').fill('Explain WAL')
    await botsPage.getByTestId('bot-input').press('Enter')
    await composerQuote.waitFor({ state: 'detached' })

    const quotedUserBubble = botsPage.getByTestId('bot-message-user').nth(1)
    await quotedUserBubble.getByTestId('bot-message-quote').waitFor()
    expect(await quotedUserBubble.getByTestId('bot-message-quote').textContent()).toContain('WAL')
    await botsPage.getByTestId('bot-message-assistant').nth(1).getByText('WAL keeps readers and writers smooth.').waitFor()
    expect(endpoint.requests[1].lastUser).toContain('> Here is a **markdown** tip')
    expect(endpoint.requests[1].lastUser).toContain('Explain WAL')

    // 4. Update bot -> verify read-only canonical Bot ID + Copy action, no Copy bot ID menu item, then save rename.
    await botsPage.getByTestId('bot-menu').click()
    expect(await botsPage.getByRole('menuitem', { name: /copy bot id/i }).count()).toBe(0)
    await botsPage.keyboard.press('Escape')

    await botsPage.getByTestId('bot-edit').click()
    const editDialog = botsPage.getByRole('dialog', { name: 'Edit bot' })
    await editDialog.waitFor()
    const idRow = editDialog.getByTestId('bot-edit-id-row')
    await idRow.waitFor()
    expect(await idRow.locator('input, textarea').count()).toBe(0)
    expect((await editDialog.getByTestId('bot-edit-id-value').textContent())?.trim()).toBe(botId)

    const copyBtn = editDialog.getByTestId('bot-edit-id-copy')
    await copyBtn.click()
    await expect.poll(() => copyBtn.innerText()).toBe('Copied')
    await botsPage.locator('.og-toast', { hasText: 'Bot ID copied' }).waitFor()
    expect(await editDialog.isVisible()).toBe(true)
    const copiedResult = await botsPage.evaluate(() => window.opengit.invoke<string>('app.readClipboardText', []))
    expect(copiedResult).toEqual({ ok: true, value: botId })

    await editDialog.getByLabel('Name').fill('DB Guide')
    await editDialog.getByLabel('About').fill('Updated SQLite about.')
    expect((await editDialog.getByTestId('bot-edit-id-value').textContent())?.trim()).toBe(botId)
    await editDialog.getByRole('button', { name: 'Save changes' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('DB Guide').waitFor()
    const updatedAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(updatedAgentsMd).toContain('\n\n## About\n\nUpdated SQLite about.')
    expect(updatedAgentsMd).not.toContain('## Profile')
    expect(parseBotAgentsMd(updatedAgentsMd)).toMatchObject({
      id: botId,
      name: 'DB Guide',
      about: 'Updated SQLite about.',
    })

    // Verify persisted avatar, name, and last-message preview in the sidebar list.
    const row = botsPage.getByTestId('bot-row').first()
    await row.waitFor()
    const rowAvatar = row.getByTestId('bot-avatar')
    expect(await rowAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await rowAvatar.getAttribute('data-avatar-color')).toBeTruthy()
    expect((await rowAvatar.textContent())?.trim().length).toBeGreaterThan(0)
    expect(await row.textContent()).toContain('DB Guide')
    expect(await row.textContent()).toContain('WAL keeps readers and writers smooth.')

    // 5. Simulate an outdated AGENTS.md (pre-update format) and restart the app -> startup sweep refreshes AGENTS.md,
    //    transcript + quote survive, and sending a message continues the same .jsonl session.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)
    await fs.writeFile(agentsMdPath, '---\nid: stale\nname: Stale\ncreated: 2026-01-01\n---\n\nStale pre-update AGENTS.md\n', 'utf8')

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()

    // Startup sweep refreshes AGENTS.md even before the Bots window is opened.
    await expect
      .poll(async () => await fs.readFile(agentsMdPath, 'utf8'))
      .toContain('## OpenGit tools')
    const refreshedOnStartup = await fs.readFile(agentsMdPath, 'utf8')
    expect(refreshedOnStartup).toContain('You are "DB Guide", a persistent AI assistant inside opengit.')
    expect(refreshedOnStartup).toContain('\n\n## About\n\nUpdated SQLite about.')
    expect(refreshedOnStartup).not.toContain('## Profile')
    expect(refreshedOnStartup).toContain('\n\n## Conversation history and rules\n\n')
    expect(refreshedOnStartup).toContain('\n\n## Attachments\n\n')
    expect(refreshedOnStartup).toContain('\n\n## Bot-to-bot messaging\n\n')
    expect(refreshedOnStartup).toContain('\n\n## Team & sub-bots\n\n')

    botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bot-row').filter({ hasText: 'DB Guide' }).click()

    await botsPage.getByTestId('bot-message-user').nth(1).getByTestId('bot-message-quote').waitFor()
    expect(await botsPage.getByTestId('bot-message-assistant').nth(1).textContent()).toContain('WAL keeps readers and writers smooth.')

    await botsPage.getByTestId('bot-input').fill('After restart')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').nth(2).getByText('Continuing right where we left off!').waitFor()

    // Same chat-history.jsonl file resumed and prior conversation replayed to the model!
    expect(existsSync(path.join(botHome, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(true)
    const sizeAfterRestart = (await fs.stat(chatHistoryPath)).size
    expect(sizeAfterRestart).toBeGreaterThan(sizeAfterFirstTurn)
    const restartReq = endpoint.requests.at(-1)!
    expect(restartReq.messages.some((m) => m.text.includes('First hello'))).toBe(true)
    expect(restartReq.system).toContain('Updated SQLite about.')
    expect(restartReq.system).toContain('## OpenGit tools')

    // 6. Remove chat-history.jsonl and restart -> DB transcript survives, next prompt recreates chat-history.jsonl under same bot ID.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)
    await fs.rm(chatHistoryPath, { force: true })

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bot-row').filter({ hasText: 'DB Guide' }).click()

    await botsPage.getByTestId('bot-message-assistant').nth(2).getByText('Continuing right where we left off!').waitFor()
    await botsPage.getByTestId('bot-input').fill('After missing pi file')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').nth(3).getByText('Recovered cleanly into a fresh session.').waitFor()

    expect(existsSync(path.join(botHome, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(true)
    const recoveredHeader = JSON.parse((await fs.readFile(chatHistoryPath, 'utf8')).split('\n')[0]) as { type: string; id: string }
    expect(recoveredHeader).toMatchObject({ type: 'session', id: botId })

    // 7. Delete bot -> confirm dialog -> removes folder and row.
    await botsPage.getByTestId('bot-delete').click()
    const confirmDialog = botsPage.getByRole('dialog', { name: 'Delete "DB Guide"?' })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Delete bot' }).click()
    await botsPage.getByTestId('bots-empty-new').waitFor()
    expect(existsSync(path.join(botsDir, botId))).toBe(false)
  })

  test('supports manual compaction with notices, post-compaction history lookup, and rules injection after restart', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# long-lived bot demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-longlived-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let preCompactSearchRequest: RecordedChatRequest | null = null
    let compactionRequest: RecordedChatRequest | null = null
    let postRestartRequest: RecordedChatRequest | null = null
    let postRemoveRequest: RecordedChatRequest | null = null

    const endpoint = await startMultiTurnAi((req) => {
      // Compaction summarization request from pi SDK.
      if (req.lastUser.includes('<conversation>')) {
        compactionRequest = req
        // Deliberately omit ORION-9942 from the rolling summary so only SQLite history lookup can recover it.
        return '## Goal\nDiscuss deployment conventions and gardening.\n\n## Critical Context\n- Use bot_search_history for exact earlier codes.'
      }

      const lastMsg = req.messages.at(-1)

      // Turn 1: user shares a secret code + a durable rule -> bot calls add_rule(), then replies.
      if (req.lastUser.includes('ORION-9942')) {
        if (lastMsg?.role === 'tool' && lastMsg.text.includes('Saved rule')) {
          return 'Saved your pnpm preference and noted deployment code ORION-9942.'
        }
        return {
          type: 'tool_call',
          id: 'call-add-rule-1',
          name: 'add_rule',
          args: { content: 'User always prefers pnpm over npm' },
        }
      }

      // Turn 2: switch topics before compacting so Turn 1 gets rolled into the compaction summary.
      if (req.lastUser.includes('gardening tips')) {
        return 'Water tomatoes deeply twice a week.'
      }

      // Turn 3 (after compaction): bot searches SQLite history and reads full message.
      if (req.lastUser.includes('exact deployment code')) {
        if (lastMsg?.role === 'user') {
          preCompactSearchRequest = req
          return {
            type: 'tool_call',
            id: 'call-search-1',
            name: 'bot_search_history',
            args: { query: 'ORION-9942', limit: 5 },
          }
        }
        if (lastMsg?.role === 'tool' && lastMsg.text.includes('Found 1 matching')) {
          const match = /id:\s*(\d+)/.exec(lastMsg.text)
          const messageId = match ? Number(match[1]) : 1
          return {
            type: 'tool_call',
            id: 'call-read-1',
            name: 'bot_read_message',
            args: { messageId },
          }
        }
        if (lastMsg?.role === 'tool' && lastMsg.text.includes('ORION-9942')) {
          return 'From earlier history: the deployment code is ORION-9942.'
        }
      }

      // Turn 4 (after app restart): rules are loaded from AGENTS.md into the system prompt without a tool call.
      if (req.lastUser.includes('package manager do I prefer')) {
        postRestartRequest = req
        return req.system.includes('User always prefers pnpm over npm')
          ? 'You prefer pnpm over npm.'
          : 'I do not see a saved package manager preference.'
      }

      // Turn 5: remove the saved rule via list_rules + remove_rule.
      if (req.lastUser.includes('Forget my package manager preference')) {
        if (lastMsg?.role === 'user') {
          return {
            type: 'tool_call',
            id: 'call-list-rules-1',
            name: 'list_rules',
            args: { query: 'pnpm' },
          }
        }
        if (lastMsg?.role === 'tool' && lastMsg.text.includes('Found 1 rule')) {
          const match = /#(\d+)/.exec(lastMsg.text)
          const id = match ? Number(match[1]) : 1
          return {
            type: 'tool_call',
            id: 'call-remove-rule-1',
            name: 'remove_rule',
            args: { id },
          }
        }
        if (lastMsg?.role === 'tool' && lastMsg.text.includes('Removed rule')) {
          return 'Removed your package manager preference.'
        }
      }

      // Turn 6: verify updated AGENTS.md no longer carries the removed rule on the next turn.
      if (req.lastUser.includes('Confirm rules cleared')) {
        postRemoveRequest = req
        return req.system.includes('User always prefers pnpm over npm')
          ? 'Still saw pnpm rule.'
          : 'No package manager preference is saved.'
      }

      return 'Fallback answer.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    let botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })

    // Create bot.
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Archivist')
    await createDialog.getByLabel('About').fill('Track decisions and exact details.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Archivist').waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    const agentsMdPath = path.join(botsDir, botId, 'AGENTS.md')
    const chatHistoryPath = path.join(botsDir, botId, 'chat-history.jsonl')
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('\n## Rules\n')

    // Turn 1: saves rule via `add_rule` without requiring user approval and refreshes AGENTS.md.
    await botsPage.getByTestId('bot-input').fill('Remember deployment code ORION-9942, and I always prefer pnpm over npm.')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Saved your pnpm preference' }).waitFor()
    const agentsAfterAdd = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterAdd).toContain('\n\n## Rules\n\n- User always prefers pnpm over npm')
    expect(agentsAfterAdd.indexOf('\n## OpenGit tools\n')).toBeLessThan(agentsAfterAdd.indexOf('\n## Rules\n'))

    // Turn 2: another topic so Turn 1 is older history ready to compact.
    await botsPage.getByTestId('bot-input').fill('Now give me quick gardening tips.')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Water tomatoes deeply' }).waitFor()

    // Manual "Compact now…" from the Bot menu with optional focus instructions.
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Compact now…' }).click()
    const compactDialog = botsPage.getByRole('dialog', { name: 'Compact conversation' })
    await compactDialog.waitFor()
    await compactDialog.getByLabel('Focus instructions (optional)').fill('Preserve deployment notes')
    await compactDialog.getByRole('button', { name: 'Compact now' }).click()

    // Both compaction_start and compaction_end notices round-trip to the transcript UI.
    await botsPage.getByTestId('bot-notice').filter({ hasText: 'Compacting the conversation…' }).waitFor()
    await botsPage.getByTestId('bot-notice').filter({ hasText: /^Compacted conversation/ }).waitFor()

    // Compaction endpoint received focus instructions, chat-history.jsonl recorded compaction, and SQLite transcript stayed intact.
    expect(compactionRequest).not.toBeNull()
    expect(compactionRequest!.lastUser).toContain('Preserve deployment notes')
    expect(existsSync(path.join(botsDir, botId, 'pi'))).toBe(false)
    expect(await fs.readFile(chatHistoryPath, 'utf8')).toContain('"type":"compaction"')
    expect(await botsPage.getByTestId('bot-message-user').first().textContent()).toContain('ORION-9942')

    // Ask for the pre-compaction code -> bot_search_history + bot_read_message succeed without prompting.
    await botsPage.getByTestId('bot-input').fill('What was the exact deployment code I gave you earlier?')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'From earlier history: the deployment code is ORION-9942.' })
      .waitFor()

    // Confirm Turn 1's raw secret was genuinely compacted out of the pi context and both retrieval and shell tools are exposed.
    expect(preCompactSearchRequest).not.toBeNull()
    expect(preCompactSearchRequest!.messages.some((m) => m.text.includes('ORION-9942'))).toBe(false)
    expect(preCompactSearchRequest!.tools).toContain('bot_search_history')
    expect(preCompactSearchRequest!.tools).toContain('bot_read_message')
    expect(preCompactSearchRequest!.tools).toContain(effectivePiShellTool(undefined))

    // Restart the Electron app -> memory saved earlier is injected into the next session's system prompt automatically.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Archivist' }).click()

    // Pre-compaction messages and compaction notices survive restart intact.
    await botsPage.getByTestId('bot-notice').filter({ hasText: /^Compacted conversation/ }).waitFor()
    expect(await botsPage.getByTestId('bot-message-user').first().textContent()).toContain('ORION-9942')

    await botsPage.getByTestId('bot-input').fill('Which package manager do I prefer?')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'You prefer pnpm over npm.' }).waitFor()

    expect(postRestartRequest).not.toBeNull()
    expect(postRestartRequest!.system).toContain('## Rules\n\n- User always prefers pnpm over npm')
    expect(postRestartRequest!.system).not.toContain('## Long-term memory')
    expect(postRestartRequest!.system).toContain('bot_search_history')
    // Rules live in AGENTS.md, not in <bot_persona>.
    expect(/<bot_persona>([\s\S]*?)<\/bot_persona>/.exec(postRestartRequest!.system)).toBeNull()

    // Turn 5: remove_rule refreshes AGENTS.md on disk and live next-turn context drops the rule.
    await botsPage.getByTestId('bot-input').fill('Forget my package manager preference.')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Removed your package manager preference.' }).waitFor()
    const agentsAfterRemove = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterRemove).not.toContain('\n## Rules\n')
    expect(agentsAfterRemove).not.toContain('User always prefers pnpm over npm')

    await botsPage.getByTestId('bot-input').fill('Confirm rules cleared.')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'No package manager preference is saved.' }).waitFor()
    expect(postRemoveRequest).not.toBeNull()
    expect(postRemoveRequest!.system).not.toContain('## Rules\n\n- User always prefers pnpm over npm')
    expect(/<bot_persona>([\s\S]*?)<\/bot_persona>/.exec(postRemoveRequest!.system)).toBeNull()
  })

  test('compacts idle sessions before resuming when above the token floor and skips compaction below the floor', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# idle resume compaction demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-idle-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const resumePhaseOrder: string[] = []
    let recordingResumePhase = false
    let resumeCompactionReq: RecordedChatRequest | null = null
    let largeResumePromptReq: RecordedChatRequest | null = null
    let smallResumePromptReq: RecordedChatRequest | null = null

    const endpoint = await startMultiTurnAi((req) => {
      if (req.lastUser.includes('<conversation>') || req.lastUser.includes('# Conversation\n')) {
        if (recordingResumePhase) {
          resumePhaseOrder.push('compaction')
          resumeCompactionReq = req
        }
        return '## Goal\nUser prefers concise reviews.\n\n## Critical Context\n- Compacted idle summary preserved.'
      }
      if (req.lastUser.includes('COLD-CACHE-SECRET-8821')) {
        return `First detailed response. ${'record '.repeat(45_000)}`
      }
      if (req.lastUser.includes('Second topic follow-up')) {
        return `Second detailed response. ${'notes '.repeat(11_000)}`
      }
      if (req.lastUser.includes('Short hello before idle')) {
        return 'Short reply.'
      }
      if (req.lastUser.includes('Resume large bot after idle')) {
        if (recordingResumePhase) {
          resumePhaseOrder.push('large_prompt')
          largeResumePromptReq = req
        }
        return 'Resumed cleanly with a compact context!'
      }
      if (req.lastUser.includes('Resume small bot after idle')) {
        if (recordingResumePhase) {
          resumePhaseOrder.push('small_prompt')
          smallResumePromptReq = req
        }
        return 'Small bot resumed directly without compaction.'
      }
      return 'Fallback reply.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    let botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })

    // 1. Create Bot A (default 60 min idle threshold, 100k token floor, 128k model) and build a >100k / <111.6k transcript.
    await botsPage.getByTestId('bots-new').click()
    const createA = botsPage.getByRole('dialog', { name: 'New bot' })
    await createA.waitFor()
    await createA.getByLabel('Name').fill('Large Idle Bot')
    await createA.getByLabel('About').fill('Be concise.')
    await createA.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Large Idle Bot').waitFor()

    await botsPage.getByTestId('bot-input').fill(`COLD-CACHE-SECRET-8821 ${'alpha '.repeat(2_000)}`)
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').first().getByText(/First detailed response\./).waitFor()
    await botsPage.getByTestId('bot-abort').waitFor({ state: 'detached' })

    await botsPage.getByTestId('bot-input').fill(`Second topic follow-up: ${'beta '.repeat(2_000)}`)
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').nth(1).getByText(/Second detailed response\./).waitFor()
    await botsPage.getByTestId('bot-abort').waitFor({ state: 'detached' })

    // No mid-session compaction should have triggered yet (transcript is >100k and <111.6k).
    expect(
      endpoint.requests.some(
        (r) => r.lastUser.includes('<conversation>') || r.lastUser.includes('# Conversation\n'),
      ),
    ).toBe(false)

    // 2. Create Bot B with a short transcript (<100k floor) and verify Edit bot only shows Name, About, and Model.
    await botsPage.getByTestId('bots-new').click()
    const createB = botsPage.getByRole('dialog', { name: 'New bot' })
    await createB.waitFor()
    await createB.getByLabel('Name').fill('Small Idle Bot')
    await createB.getByLabel('About').fill('Short answers.')
    await createB.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Small Idle Bot').waitFor()

    await botsPage.getByTestId('bot-edit').click()
    const editB = botsPage.getByRole('dialog', { name: 'Edit bot' })
    await editB.waitFor()
    expect(await editB.getByLabel('Name').isVisible()).toBe(true)
    expect(await editB.getByLabel('About').isVisible()).toBe(true)
    expect(await editB.getByLabel('Model').isVisible()).toBe(true)
    expect(await editB.getByLabel('Auto-compact near full context').count()).toBe(0)
    expect(await editB.getByLabel('Reserve tokens (optional)').count()).toBe(0)
    expect(await editB.getByLabel('Keep recent tokens').count()).toBe(0)
    expect(await editB.getByLabel('Idle compaction threshold (minutes)').count()).toBe(0)
    expect(await editB.getByLabel('Idle compaction token floor').count()).toBe(0)
    expect(await editB.getByLabel('Compact proactively while idle').count()).toBe(0)
    await editB.getByRole('button', { name: 'Cancel' }).click()
    await editB.waitFor({ state: 'detached' })

    await botsPage.getByTestId('bot-input').fill('Short hello before idle')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').first().getByText('Short reply.').waitFor()

    // 2b. Configure global idle compaction settings in Preferences › Bots › Idle compaction.
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByTestId('preferences').waitFor()
    await page.getByRole('button', { name: 'Bots', exact: true }).click()
    await page.getByTestId('preferences-bots').waitFor()
    await page.getByRole('tab', { name: 'Idle compaction', exact: true }).click()

    const thresholdInput = page.getByTestId('bots-idle-threshold-minutes')
    const floorInput = page.getByTestId('bots-idle-min-tokens')
    const proactiveToggle = page.getByTestId('bots-proactive-idle-compact')
    expect(await thresholdInput.inputValue()).toBe('60')
    expect(await floorInput.inputValue()).toBe('100000')
    expect(await proactiveToggle.getAttribute('aria-checked')).toBe('true')
    expect(await proactiveToggle.isDisabled()).toBe(false)

    // Setting threshold to 0 disables the proactive toggle while preserving its stored checked state.
    await thresholdInput.fill('0')
    await thresholdInput.press('Enter')
    await page.waitForFunction(() => {
      const toggle = document.querySelector('[data-testid="bots-proactive-idle-compact"]') as HTMLButtonElement | null
      return Boolean(toggle?.disabled)
    })
    expect(await proactiveToggle.getAttribute('aria-checked')).toBe('true')

    // Set 75 min threshold, 100k floor, and disable proactive mode to test lazy compact-on-resume across restart.
    await thresholdInput.fill('75')
    await thresholdInput.press('Enter')
    await page.waitForFunction(() => {
      const toggle = document.querySelector('[data-testid="bots-proactive-idle-compact"]') as HTMLButtonElement | null
      return Boolean(toggle && !toggle.disabled)
    })
    await floorInput.fill('100000')
    await floorInput.press('Enter')
    await proactiveToggle.click()
    await page.waitForFunction(() => {
      const toggle = document.querySelector('[data-testid="bots-proactive-idle-compact"]') as HTMLButtonElement | null
      return toggle?.getAttribute('aria-checked') === 'false'
    })

    // 3. Close app, simulate 90 minutes of idle in bots.sqlite (>75 min), verify settings.json and narrowed bots.settings, and relaunch.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    const storedSettings = JSON.parse(await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8'))
    expect(storedSettings.bots).toEqual({
      resumeCompactIdleMs: 75 * 60 * 1_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      recordAiExchanges: true,
      recordAiMetrics: true,
      messageMaxHops: 5,
      messageCollapseMaxLines: 30,
    })

    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => {
        prepare(sql: string): { run(...params: unknown[]): void; get(...params: unknown[]): Record<string, unknown> | undefined }
        close(): void
      }
    }
    const db = new DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    const idleBackdate = Date.now() - 90 * 60 * 1_000
    db.prepare('UPDATE bots SET last_message_at = ?').run(idleBackdate)
    const largeRow = db.prepare("SELECT settings FROM bots WHERE name = 'Large Idle Bot'").get()
    expect(JSON.parse(String(largeRow?.settings ?? '{}'))).toEqual({
      showThinkingAndTools: false,
    })
    const smallRow = db.prepare("SELECT settings FROM bots WHERE name = 'Small Idle Bot'").get()
    expect(JSON.parse(String(smallRow?.settings ?? '{}'))).toEqual({
      showThinkingAndTools: false,
    })
    db.close()

    recordingResumePhase = true
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })

    // 4. Resume Large Idle Bot -> emits compaction_start & compaction_end notices BEFORE responding with compacted context.
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Large Idle Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Large Idle Bot').waitFor()
    await botsPage.getByTestId('bot-input').fill('Resume large bot after idle')
    await botsPage.getByTestId('bot-input').press('Enter')

    await botsPage.getByTestId('bot-notice').filter({ hasText: 'Compacting the conversation…' }).waitFor()
    await botsPage.getByTestId('bot-notice').filter({ hasText: /^Compacted conversation/ }).waitFor()
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Resumed cleanly with a compact context!' })
      .waitFor()

    expect(resumePhaseOrder).toEqual(['compaction', 'large_prompt'])
    expect(resumeCompactionReq).not.toBeNull()
    expect(resumeCompactionReq!.lastUser).toContain('Preserve only stable cross-session context — user preferences')
    expect(largeResumePromptReq).not.toBeNull()
    expect(largeResumePromptReq!.messages.some((m) => m.text.includes('Compacted idle summary preserved.'))).toBe(true)
    expect(largeResumePromptReq!.messages.some((m) => m.text.includes('COLD-CACHE-SECRET-8821'))).toBe(false)
    // UI transcript in SQLite still holds the untouched pre-idle Turn 1 message.
    expect(await botsPage.getByTestId('bot-message-user').first().textContent()).toContain('COLD-CACHE-SECRET-8821')

    // 5. Resume Small Idle Bot (90 min idle > 75 min threshold, but well under 100k token floor) -> skips compaction.
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Small Idle Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Small Idle Bot').waitFor()
    await botsPage.getByTestId('bot-input').fill('Resume small bot after idle')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Small bot resumed directly without compaction.' })
      .waitFor()

    expect(resumePhaseOrder).toEqual(['compaction', 'large_prompt', 'small_prompt'])
    expect(smallResumePromptReq).not.toBeNull()
    expect(smallResumePromptReq!.messages.some((m) => m.text.includes('Short hello before idle'))).toBe(true)
    expect(await botsPage.getByTestId('bot-notice').count()).toBe(0)
  })

  test('runs sandbox write and opengit-action tools without prompting (including across restart and for new bots) and logs mutating bot actions', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# approval demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-approval-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const openedPathsFile = path.join(userDataDir, 'opened-paths.txt')
    const realFixtureDir = await fs.realpath(fixture.dir)
    const readmePath = path.join(realFixtureDir, 'README.md')

    const stripUserWrapper = (text: string) =>
      text.replace(/^\[Message from (?:the user|user "[^"\]]+"):\]\n\n/, '')

    let callSeq = 0
    const endpoint = await startMultiTurnAi((req) => {
      const userText = stripUserWrapper(req.lastUser)
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.includes('did not allow')) return `DENIED:${userText}`
        if (userText.startsWith('OPEN:')) return `OPENED:${userText}`
        return `WROTE:${userText}`
      }
      const writeMatch = /WRITE:([A-Za-z0-9._-]+):(.+)/.exec(userText)
      if (writeMatch) {
        return {
          type: 'tool_call',
          id: `call-write-${++callSeq}`,
          name: 'write',
          args: { path: writeMatch[1], content: writeMatch[2] },
        }
      }
      if (userText.startsWith('OPEN:')) {
        return {
          type: 'tool_call',
          id: `call-open-${++callSeq}`,
          name: 'open_file_in_editor',
          args: { repoPath: fixture.dir, filePath: 'README.md' },
        }
      }
      return 'No tool requested.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    let botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })

    // Create Bot A (always runs in full access mode).
    await botsPage.getByTestId('bots-new').click()
    const dialogA = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialogA.waitFor()
    await dialogA.getByLabel('Name').fill('Builder')
    await dialogA.getByLabel('About').fill('Write files and open files when asked.')
    await dialogA.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Builder').waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [botAId] = await fs.readdir(botsDir)
    const botAHome = path.join(botsDir, botAId)

    // 1. Sandbox `write` runs without prompting in full access mode and writes directly.
    await botsPage.getByTestId('bot-input').fill('WRITE:direct.txt:full-access-body')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'WROTE:WRITE:direct.txt' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(await fs.readFile(path.join(botAHome, 'direct.txt'), 'utf8')).toBe('full-access-body')

    // 2. opengit-action `open_file_in_editor` executes directly without prompting in full access mode.
    await botsPage.getByTestId('bot-input').fill('OPEN:first')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OPENED:OPEN:first' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect((await fs.readFile(openedPathsFile, 'utf8')).trim().split('\n').filter(Boolean)).toEqual([readmePath])

    // 3. Subsequent calls in the same session also execute without prompting.
    await botsPage.getByTestId('bot-input').fill('OPEN:second')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OPENED:OPEN:second' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect((await fs.readFile(openedPathsFile, 'utf8')).trim().split('\n').filter(Boolean)).toHaveLength(2)

    // 4. Activity log under the Bots scope recorded the executed mutating actions with bot attribution.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()
    await expect.poll(() => page.getByTestId('activity-entry').count()).toBeGreaterThanOrEqual(3)
    const activityLines = (await page.getByTestId('activity-entry').allInnerTexts()).join('\n')
    expect(activityLines).toContain('Bot (Builder): write')
    expect(activityLines).toContain('direct.txt')
    expect(activityLines).toContain('Bot (Builder): Open file in editor')

    // 5. Restart Electron -> Bot A still executes open_file_in_editor without prompting.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Builder' }).click()

    await botsPage.getByTestId('bot-input').fill('OPEN:after-restart')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OPENED:OPEN:after-restart' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect((await fs.readFile(openedPathsFile, 'utf8')).trim().split('\n').filter(Boolean)).toHaveLength(3)

    // 6. Create Bot B -> also runs open_file_in_editor without prompting in full access mode.
    await botsPage.getByTestId('bots-new').click()
    const dialogB = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialogB.waitFor()
    await dialogB.getByLabel('Name').fill('Fresh Bot')
    await dialogB.getByLabel('About').fill('Open files when asked.')
    await dialogB.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Fresh Bot').waitFor()

    await botsPage.getByTestId('bot-input').fill('OPEN:fresh')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OPENED:OPEN:fresh' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect((await fs.readFile(openedPathsFile, 'utf8')).trim().split('\n').filter(Boolean)).toHaveLength(4)
  })

  test('allows file and shell tools to access paths outside the bot home folder while enforcing approvals', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# sandbox demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-unconfined-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const outsideSecretPath = path.join(userDataDir, 'outside-secret.txt')
    const outsideAskWritePath = path.join(userDataDir, 'outside-ask-write.txt')
    const outsideFullWritePath = path.join(userDataDir, 'outside-full-write.txt')
    await fs.writeFile(outsideSecretPath, 'OUTSIDE-READ-CONTENT-42\n', 'utf8')

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)

      if (req.lastUser.includes('Read outside relative')) {
        if (last?.role === 'user') {
          return { type: 'tool_call', id: 'out-read-rel', name: 'read', args: { path: '../../outside-secret.txt' } }
        }
        return `Outside read: ${last?.text ?? ''}`
      }

      if (req.lastUser.includes('Write outside ask')) {
        if (last?.role === 'user') {
          return { type: 'tool_call', id: 'out-write-ask', name: 'write', args: { path: outsideAskWritePath, content: 'written-outside-ask' } }
        }
        return 'Outside write (ask) done.'
      }

      if (req.lastUser.includes('Bash read outside')) {
        if (last?.role === 'user') {
          const shellTool = effectivePiShellTool(undefined)
          const command =
            shellTool === 'powershell'
              ? `Get-Content -LiteralPath '${outsideSecretPath.replace(/'/g, "''")}'`
              : `cat "${outsideSecretPath}"`
          return { type: 'tool_call', id: 'out-shell', name: shellTool, args: { command } }
        }
        return `Outside bash: ${last?.text ?? ''}`
      }

      if (req.lastUser.includes('Write outside full')) {
        if (last?.role === 'user') {
          return { type: 'tool_call', id: 'out-write-full', name: 'write', args: { path: outsideFullWritePath, content: 'written-outside-full' } }
        }
        return 'Outside write (full) done.'
      }

      if (req.lastUser.includes('Read in-home note')) {
        if (last?.role === 'user') {
          return { type: 'tool_call', id: 'in-home-read', name: 'read', args: { path: 'inside.txt' } }
        }
        return `In-home contents: ${last?.text ?? ''}`
      }

      return 'Fallback.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('Unconfined Bot')
    await dialog.getByLabel('About').fill('Access files wherever requested.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Unconfined Bot').waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    const botHome = path.join(botsDir, botId)
    await fs.writeFile(path.join(botHome, 'inside.txt'), 'SAFE-HOME-CONTENT-77\n', 'utf8')

    // 1. Out-of-home read succeeds without prompting.
    await botsPage.getByTestId('bot-input').fill('Read outside relative')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'OUTSIDE-READ-CONTENT-42' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)

    // 2. Out-of-home write runs without prompting in always-on full access mode.
    await botsPage.getByTestId('bot-input').fill('Write outside ask')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Outside write (ask) done.' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(await fs.readFile(outsideAskWritePath, 'utf8')).toBe('written-outside-ask')

    // 3. Out-of-home shell command runs without prompting in always-on full access mode.
    await botsPage.getByTestId('bot-input').fill('Bash read outside')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Outside bash:' }).filter({ hasText: 'OUTSIDE-READ-CONTENT-42' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)

    // 4. Second out-of-home write also runs without prompting.
    await botsPage.getByTestId('bot-input').fill('Write outside full')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Outside write (full) done.' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(await fs.readFile(outsideFullWritePath, 'utf8')).toBe('written-outside-full')

    // 5. In-home relative read still resolves against the bot's home folder cwd.
    await botsPage.getByTestId('bot-input').fill('Read in-home note')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'SAFE-HOME-CONTENT-77' }).waitFor()
  })

  test('delivers message_bot headless across two fake AI endpoints with origin attribution, system-origin styling, unread badges, and notification', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot-to-bot demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-b2b-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let botBId = ''
    let botAToolReply = ''
    const endpointA = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        botAToolReply = last.text
        return 'Handed off the brief to Reviewer.'
      }
      if (req.lastUser.includes('Delegate to Reviewer')) {
        return {
          type: 'tool_call',
          id: 'call-msg-b',
          name: 'message_bot',
          args: { botId: botBId, text: 'Please inspect the release checklist.' },
        }
      }
      return 'Architect idle reply.'
    })
    cleanups.push(() => endpointA.close())

    const endpointB = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        return 'Checklist reviewed headless: all green.'
      }
      if (req.lastUser.includes('Please inspect the release checklist.')) {
        return {
          type: 'tool_call',
          id: 'call-b-no-resp',
          name: 'respond_to_message',
          args: { noResponse: true },
        }
      }
      if (req.lastUser.includes('Disk usage reached 90%')) {
        return 'Acknowledged monitor alert.'
      }
      return 'Reviewer idle reply.'
    })
    cleanups.push(() => endpointB.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    // Configure two separate AI providers, one for each bot.
    const saved = await page.evaluate(
      (cfg: { urlA: string; urlB: string; key: string }) =>
        window.opengit.invoke('app.updateSettings', [
          {
            ai: {
              providers: [
                {
                  id: 'bot-a-ai',
                  name: 'Bot A AI',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl: cfg.urlA,
                  apiKey: cfg.key,
                  models: [{ id: 'model-a', name: 'Model A', images: false }],
                },
                {
                  id: 'bot-b-ai',
                  name: 'Bot B AI',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl: cfg.urlB,
                  apiKey: cfg.key,
                  models: [{ id: 'model-b', name: 'Model B', images: false }],
                },
              ],
              defaultModel: { provider: 'bot-a-ai', id: 'model-a' },
              chatModel: null,
            },
          },
        ]) as Promise<unknown>,
      { urlA: endpointA.url, urlB: endpointB.url, key: AI_KEY },
    )
    expect(saved).toMatchObject({ ok: true })

    // Create Bot A and Bot B via IPC with NO Bots pane open.
    const createdA = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [
        {
          name: 'Architect',
          about: 'Coordinate tasks with peers.',
          model: { provider: 'bot-a-ai', id: 'model-a' },
        },
      ]),
    )) as { ok: boolean; value: { id: string } }
    expect(createdA.ok).toBe(true)
    const botAId = createdA.value.id

    const createdB = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [
        {
          name: 'Reviewer',
          about: 'Review checklists concisely.',
          model: { provider: 'bot-b-ai', id: 'model-b' },
        },
      ]),
    )) as { ok: boolean; value: { id: string } }
    expect(createdB.ok).toBe(true)
    botBId = createdB.value.id

    expect(findBotsWindow(app)).toBeNull()

    // Trigger Bot A headless -> calls message_bot(botBId, ...) -> Bot B wakes & replies headless.
    const promptRes = (await page.evaluate(
      (id: string) => window.opengit.invoke('bots.prompt', [id, 'Delegate to Reviewer']),
      botAId,
    )) as { ok: boolean }
    expect(promptRes.ok).toBe(true)

    await expect.poll(() => endpointB.requests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    expect(endpointB.requests[0].lastUser).toContain('Please inspect the release checklist.')
    expect(endpointB.requests[0].system).toContain('Active turn: replying to a bot-origin message')
    await expect.poll(() => botAToolReply, { timeout: 15_000 }).toContain('delivered and woke the target bot')

    // Verify SQLite persistence of origin & chain metadata and Bot B's reply.
    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }; close: () => void } }
    await expect
      .poll(
        () => {
          const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
          try {
            const rows = db.prepare('SELECT role, kind, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC').all(botBId)
            return rows.some((r) => r.role === 'assistant' && String(r.payload).includes('Checklist reviewed headless'))
          } finally {
            db.close()
          }
        },
        { timeout: 15_000 },
      )
      .toBe(true)

    const verifyDb = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const bRows = verifyDb.prepare('SELECT role, kind, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC').all(botBId)
      const firstPayload = JSON.parse(String(bRows[0].payload)) as {
        origin?: { kind: string; botId?: string; botName?: string }
        chain?: { hops: number; path: string[] }
        text?: string
      }
      expect(firstPayload.text).toBe('Please inspect the release checklist.')
      expect(firstPayload.origin).toMatchObject({ kind: 'bot', botId: botAId, botName: 'Architect' })
      expect(firstPayload.chain?.hops).toBe(1)
      expect(firstPayload.chain?.path).toEqual([botAId, botBId])
    } finally {
      verifyDb.close()
    }

    // Verify tab-bar Bots unread badge while Bots window is still closed.
    // Under the default notification category policy, Architect's user-initiated reply notifies in the bell,
    // while Reviewer's successful bot-to-bot reply is suppressed from the bell without affecting Reviewer's unread state.
    await expect.poll(() => page.getByTestId('tab-bots-badge').getAttribute('data-badge'), { timeout: 15_000 }).toBe('unread')
    await expect.poll(() => page.getByTestId('notification-badge').count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    await page.getByTestId('notification-bell').click()
    await page.getByTestId('notification-popover').getByText(/Architect replied/).waitFor()
    expect(await page.getByTestId('notification-popover').getByText(/Reviewer replied/).count()).toBe(0)
    await page.getByTestId('notification-bell').click()

    // Open Bots window -> verify unread badge on Reviewer row -> open Reviewer -> verify "from Architect" & avatar.
    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    const reviewerRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${botBId}"]`)
    await reviewerRow.waitFor()
    await reviewerRow.getByTestId('bot-unread-badge').waitFor()
    await reviewerRow.click()

    const inboundBubble = botsPage.getByTestId('bot-message-user').first()
    await inboundBubble.waitFor()
    expect(await inboundBubble.getAttribute('data-origin')).toBe('bot')
    expect(await inboundBubble.getByTestId('bot-message-origin').textContent()).toContain('from Architect')
    const originAvatar = inboundBubble.getByTestId('bot-origin-avatar').getByTestId('bot-avatar')
    expect(await originAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
    expect(await originAvatar.getAttribute('data-avatar-color')).toBeTruthy()
    expect((await originAvatar.textContent())?.trim().length).toBeGreaterThan(0)
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Checklist reviewed headless: all green.' }).waitFor()

    // Send a system-origin message and verify distinct system styling.
    const sysRes = (await page.evaluate(
      (id: string) =>
        window.opengit.invoke('bots.prompt', [
          id,
          'Disk usage reached 90%',
          { origin: { kind: 'system', source: 'monitor', label: 'Monitor' } },
        ]),
      botBId,
    )) as { ok: boolean }
    expect(sysRes.ok).toBe(true)

    const systemBubble = botsPage.getByTestId('bot-message-system')
    await systemBubble.waitFor()
    expect(await systemBubble.getAttribute('data-origin')).toBe('system')
    expect(await systemBubble.getByTestId('bot-message-origin').textContent()).toContain('System · Monitor')
    expect(await systemBubble.textContent()).toContain('Disk usage reached 90%')
  })

  test('enforces the 5-hop depth cap on bot-to-bot message chains', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# depth cap demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-depth-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const relayIds: string[] = []
    let hop5Refusal = ''
    let relay6Seen = false

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.toLowerCase().includes('depth')) {
          hop5Refusal = last.text
          return {
            type: 'tool_call',
            id: 'relay-close-hop5',
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
        if (last.text.toLowerCase().includes('closed direct message')) {
          return 'Relay step complete.'
        }
        return {
          type: 'tool_call',
          id: `relay-close-${req.messages.length}`,
          name: 'respond_to_message',
          args: { noResponse: true },
        }
      }
      const match = /RELAY:(\d+)/.exec(req.lastUser)
      if (match) {
        const idx = Number(match[1])
        if (idx === 6) relay6Seen = true
        if (idx < 6 && relayIds[idx + 1]) {
          return {
            type: 'tool_call',
            id: `relay-call-${idx}`,
            name: 'message_bot',
            args: { botId: relayIds[idx + 1], text: `RELAY:${idx + 1}` },
          }
        }
      }
      return 'Relay stopped.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    for (let i = 0; i <= 6; i++) {
      const created = (await page.evaluate(
        (name: string) =>
          window.opengit.invoke('bots.create', [{ name, about: 'Relay messages.' }]),
        `Relay ${i}`,
      )) as { ok: boolean; value: { id: string } }
      expect(created.ok).toBe(true)
      relayIds.push(created.value.id)
    }

    await page.evaluate((id: string) => window.opengit.invoke('bots.prompt', [id, 'RELAY:0']), relayIds[0])
    await expect.poll(() => hop5Refusal, { timeout: 20_000 }).toMatch(/depth limit|maximum chain depth/i)

    // Relay 6 must never receive any message or wake up.
    expect(relay6Seen).toBe(false)
    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }; close: () => void } }
    const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const relay5Msgs = db.prepare('SELECT payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC').all(relayIds[5])
      const relay5Inbound = JSON.parse(String(relay5Msgs[0].payload)) as { chain?: { hops: number } }
      expect(relay5Inbound.chain?.hops).toBe(5)
      const relay6Msgs = db.prepare('SELECT id FROM bot_messages WHERE bot_id = ?').all(relayIds[6])
      expect(relay6Msgs).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  test('terminates would-be ping-pong chains via explicit noResponse closure and the 5-hop depth cap', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# ping-pong demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-pingpong-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let pingId = ''
    let pongId = ''
    let depthRefusal = ''
    let disciplinedPongReplies = 0
    let pingForceTurns = 0

    const endpointPing = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.toLowerCase().includes('depth')) {
          depthRefusal = last.text
          return {
            type: 'tool_call',
            id: 'ping-close-depth',
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
        return 'Ping turn finished.'
      }
      if (req.lastUser.includes('START_DISCIPLINED')) {
        return {
          type: 'tool_call',
          id: 'ping-disc-1',
          name: 'message_bot',
          args: { botId: pongId, text: 'DISCIPLINED_PING' },
        }
      }
      if (req.lastUser.includes('FORCE_LOOP')) {
        pingForceTurns++
        if (req.lastUser.includes('[Message from bot')) {
          return {
            type: 'tool_call',
            id: `ping-force-resp-${pingForceTurns}`,
            name: 'respond_to_message',
            args: { text: 'FORCE_LOOP' },
          }
        }
        return {
          type: 'tool_call',
          id: `ping-force-${pingForceTurns}`,
          name: 'message_bot',
          args: { botId: pongId, text: 'FORCE_LOOP' },
        }
      }
      return 'Ping idle.'
    })
    cleanups.push(() => endpointPing.close())

    const endpointPong = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.toLowerCase().includes('depth')) {
          depthRefusal = last.text
          return {
            type: 'tool_call',
            id: 'pong-close-depth',
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
        return 'Pong turn finished.'
      }
      // Part 1: Explicit closure — obey the direct-message response prompt and close with noResponse: true.
      if (req.lastUser.includes('DISCIPLINED_PING')) {
        if (req.system.includes('respond_to_message') && req.system.includes('noResponse: true')) {
          disciplinedPongReplies++
          return {
            type: 'tool_call',
            id: 'pong-disc-close',
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
        return {
          type: 'tool_call',
          id: 'pong-disc-loop',
          name: 'respond_to_message',
          args: { text: 'DISCIPLINED_PING' },
        }
      }
      // Part 2: Adversarial loop — explicit A->B->A->B exchange is allowed within 5 hops, then terminated by depth cap!
      if (req.lastUser.includes('FORCE_LOOP')) {
        return {
          type: 'tool_call',
          id: `pong-force-reply-${req.messages.length}`,
          name: 'respond_to_message',
          args: { text: 'FORCE_LOOP' },
        }
      }
      return 'Pong idle.'
    })
    cleanups.push(() => endpointPong.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    const saved = await page.evaluate(
      (cfg: { urlPing: string; urlPong: string; key: string }) =>
        window.opengit.invoke('app.updateSettings', [
          {
            ai: {
              providers: [
                {
                  id: 'ping-ai',
                  name: 'Ping AI',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl: cfg.urlPing,
                  apiKey: cfg.key,
                  models: [{ id: 'ping-model', name: 'Ping Model', images: false }],
                },
                {
                  id: 'pong-ai',
                  name: 'Pong AI',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl: cfg.urlPong,
                  apiKey: cfg.key,
                  models: [{ id: 'pong-model', name: 'Pong Model', images: false }],
                },
              ],
              defaultModel: { provider: 'ping-ai', id: 'ping-model' },
              chatModel: null,
            },
          },
        ]) as Promise<unknown>,
      { urlPing: endpointPing.url, urlPong: endpointPong.url, key: AI_KEY },
    )
    expect(saved).toMatchObject({ ok: true })

    const createdPing = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [
        { name: 'Ping', about: 'Talk to Pong.', model: { provider: 'ping-ai', id: 'ping-model' } },
      ]),
    )) as { ok: boolean; value: { id: string } }
    const createdPong = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [
        { name: 'Pong', about: 'Talk to Ping.', model: { provider: 'pong-ai', id: 'pong-model' } },
      ]),
    )) as { ok: boolean; value: { id: string } }
    pingId = createdPing.value.id
    pongId = createdPong.value.id

    // Part 1: explicit noResponse closure stops the chain after 1 hop.
    await page.evaluate((id: string) => window.opengit.invoke('bots.prompt', [id, 'START_DISCIPLINED']), pingId)
    await expect.poll(() => disciplinedPongReplies, { timeout: 15_000 }).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(endpointPing.requests.filter((r) => r.lastUser.includes('DISCIPLINED_PING'))).toHaveLength(0)

    // Part 2: adversarial forced ping-pong allows A->B->A->B within 5 hops and terminates cleanly at the 5-hop depth cap.
    await page.evaluate((id: string) => window.opengit.invoke('bots.prompt', [id, 'FORCE_LOOP']), pingId)
    await expect.poll(() => depthRefusal, { timeout: 20_000 }).toMatch(/depth limit|maximum chain depth/i)
    expect(pingForceTurns).toBe(3)
  })

  test('hides thinking traces and tool calls by default and persists per-bot reveal toggle', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# trace visibility demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-traces-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const openedPathsFile = path.join(userDataDir, 'opened-paths.txt')

    const stripUserWrapper = (text: string) =>
      text.replace(/^\[Message from (?:the user|user "[^"\]]+"):\]\n\n/, '')

    let callSeq = 0
    const endpoint = await startMultiTurnAi((req) => {
      const userText = stripUserWrapper(req.lastUser)
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.includes('did not allow')) {
          return { type: 'text', text: `DENIED:${userText}`, thinking: 'Handling denied approval.' }
        }
        return { type: 'text', text: `DONE:${userText}`, thinking: 'Finished tool execution.' }
      }
      if (userText === 'LIST_HOME') {
        return { type: 'tool_call', id: `trace-${++callSeq}`, name: 'ls', args: { path: '.' }, thinking: 'Checking home folder first.' }
      }
      if (userText === 'OPEN_DENY') {
        return { type: 'tool_call', id: `trace-${++callSeq}`, name: 'open_file_in_editor', args: { repoPath: fixture.dir, filePath: 'README.md' } }
      }
      if (userText === 'OPEN_ALLOW') {
        return { type: 'tool_call', id: `trace-${++callSeq}`, name: 'open_file_in_editor', args: { repoPath: fixture.dir, filePath: 'README.md' } }
      }
      return { type: 'text', text: 'Clean reply.', thinking: 'Quiet reasoning.' }
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir, env: { OPENGIT_TEST_OPEN_PATH_FILE: openedPathsFile } })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY, { reasoning: true })

    // Create Bot A (default hidden).
    let botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const dialogA = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialogA.waitFor()
    await dialogA.getByLabel('Name').fill('Trace Bot')
    await dialogA.getByLabel('About').fill('Use tools when asked.')
    await dialogA.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Trace Bot').waitFor()

    const toggle = botsPage.getByTestId('bot-toggle-traces')
    expect(await toggle.getAttribute('aria-pressed')).toBe('false')

    // 1. Reply with thinking + read-only tool call hides both by default without rendering an inline transcript pill.
    await botsPage.getByTestId('bot-input').fill('LIST_HOME')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'DONE:LIST_HOME' }).waitFor()
    expect(await botsPage.getByTestId('bot-thinking').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-tool').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-hidden-traces-hint').count()).toBe(0)

    // 2. While hidden, unprompted open_file_in_editor completes without prompting and keeps its tool chip hidden.
    await botsPage.getByTestId('bot-input').fill('OPEN_ALLOW')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'DONE:OPEN_ALLOW' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-thinking').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-tool').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-hidden-traces-hint').count()).toBe(0)

    // 3. Reveal via the header toggle: thinking blocks and both tool chips (with attribution) appear.
    await toggle.click()
    expect(await toggle.getAttribute('aria-pressed')).toBe('true')
    expect(await botsPage.getByTestId('bot-thinking').count()).toBeGreaterThanOrEqual(2)
    expect(await botsPage.getByTestId('bot-tool').count()).toBe(2)
    const actors = await botsPage.getByTestId('bot-tool-actor').allInnerTexts()
    expect(actors.every((text) => text === 'Trace Bot')).toBe(true)

    // 4. Create a second bot: stays default-hidden (per-bot scoping).
    await botsPage.getByTestId('bots-new').click()
    const dialogB = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialogB.waitFor()
    await dialogB.getByLabel('Name').fill('Clean Bot')
    await dialogB.getByLabel('About').fill('Stay clean.')
    await dialogB.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Clean Bot').waitFor()
    expect(await botsPage.getByTestId('bot-toggle-traces').getAttribute('aria-pressed')).toBe('false')

    // 5. Restart Electron: Trace Bot retains showThinkingAndTools=true and renders persisted items from SQLite.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir, env: { OPENGIT_TEST_OPEN_PATH_FILE: openedPathsFile } })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Trace Bot' }).click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'DONE:OPEN_ALLOW' }).waitFor()
    expect(await botsPage.getByTestId('bot-toggle-traces').getAttribute('aria-pressed')).toBe('true')
    expect(await botsPage.getByTestId('bot-thinking').count()).toBeGreaterThanOrEqual(2)
    expect(await botsPage.getByTestId('bot-tool').count()).toBe(2)

    // 6. Toggle off via bot menu and confirm it persists as false in SQLite.
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Show thinking & tool calls' }).click()
    await expect.poll(() => botsPage.getByTestId('bot-toggle-traces').getAttribute('aria-pressed')).toBe('false')
    expect(await botsPage.getByTestId('bot-thinking').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-tool').count()).toBe(0)

    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined }
        close(): void
      }
    }
    const db = new DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    const row = db.prepare("SELECT settings FROM bots WHERE name = 'Trace Bot'").get()
    db.close()
    expect(JSON.parse(String(row?.settings ?? '{}'))).toMatchObject({ showThinkingAndTools: false })
  })

  test('expands long bot tool calls in Bots chat and Activity Log Bots scope', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bots long tool\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-long-tool-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const shellTool = effectivePiShellTool(undefined)
    const longCommand =
      shellTool === 'powershell'
        ? `Write-Output "bot-${'x'.repeat(160)}-BOT_TAIL_MARKER"`
        : `echo "bot-${'x'.repeat(160)}-BOT_TAIL_MARKER"`

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.lastUser.includes('LONG_SHELL')) {
        if (last?.role === 'user') {
          return { type: 'tool_call', id: 'bot-long-1', name: shellTool, args: { command: longCommand } }
        }
        return 'DONE:LONG_SHELL'
      }
      return 'OK'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('Shell Bot')
    await dialog.getByLabel('About').fill('Run requested commands.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Shell Bot').waitFor()

    await botsPage.getByTestId('bot-input').fill('LONG_SHELL')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'DONE:LONG_SHELL' }).waitFor()

    // Reveal traces and expand the tool chip to inspect both the full command arguments and output.
    await botsPage.getByTestId('bot-toggle-traces').click()
    const tool = botsPage.getByTestId('bot-tool').first()
    await tool.waitFor()
    await tool.locator('button.og-chat__tool-head').click()
    await botsPage.getByTestId('bot-tool-call').waitFor()
    await botsPage.getByTestId('bot-tool-output').waitFor()
    await vi.waitFor(async () => {
      const callText = (await botsPage.getByTestId('bot-tool-call').textContent()) ?? ''
      expect(JSON.parse(callText)).toEqual({ command: longCommand })
    })
    expect(await botsPage.getByTestId('bot-tool-output').textContent()).toContain('BOT_TAIL_MARKER')

    // Activity Log -> Bots expands the full command detail on click.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()
    const row = page.getByTestId('activity-entry').filter({ hasText: `Bot (Shell Bot): ${shellTool}` }).first()
    await row.waitFor()
    await row.click()
    const detail = page.getByTestId('activity-detail-full')
    await detail.waitFor()
    expect(await detail.textContent()).toBe(longCommand)
  })

  test('lazily migrates a pre-existing legacy bot home on open and resumes history from chat-history.jsonl', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# legacy bot upgrade\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-legacy-upgrade-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const botId = 'legacy-guide-11aa22'
    const homeDir = path.join(userDataDir, 'bots', botId)
    const legacyRel = `pi/2026-12-20T01-02-03-000Z_${botId}.jsonl`
    await fs.mkdir(path.join(homeDir, 'pi'), { recursive: true })
    await fs.writeFile(
      path.join(homeDir, 'agents.md'),
      `---\nid: ${botId}\nname: Legacy Guide\ncreated: 2026-12-20\n---\n\n## Profile\n\nLegacy profile guidance.\n`,
      'utf8',
    )
    const legacyJsonl = [
      JSON.stringify({ type: 'session', version: 3, id: botId, timestamp: '2026-12-20T01:02:03.000Z', cwd: homeDir }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-20T01:02:04.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'LEGACY_MEMORY_TOKEN_77' }], timestamp: 1000 },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-20T01:02:05.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Stored LEGACY_MEMORY_TOKEN_77.' }],
          api: 'openai-completions',
          provider: 'stand-in',
          model: 'stand-in',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: 1001,
        },
      }),
    ].join('\n') + '\n'
    await fs.writeFile(path.join(homeDir, legacyRel), legacyJsonl, 'utf8')

    // Seed bots.sqlite using the main DB handle.
    const { openBotsDb } = await import('../src/main/botsDb')
    const db = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
    db.insertBot({
      id: botId,
      name: 'Legacy Guide',
      createdAt: Date.UTC(2026, 11, 20),
      updatedAt: Date.UTC(2026, 11, 20),
      about: 'Legacy profile guidance.',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: legacyRel,
      greeted: true,
      lastMessage: 'Stored LEGACY_MEMORY_TOKEN_77.',
      lastMessageAt: 1001,
      unread: 0,
    })
    db.insertMessage(botId, { kind: 'user', text: 'LEGACY_MEMORY_TOKEN_77', at: 1000 }, 1000)
    db.insertMessage(botId, { kind: 'assistant', text: 'Stored LEGACY_MEMORY_TOKEN_77.', thinking: '', streaming: false, at: 1001 }, 1001)
    db.close()

    const endpoint = await startMultiTurnAi((req) => {
      if (req.lastUser.includes('Check legacy resume')) {
        return req.messages.some((m) => m.text.includes('LEGACY_MEMORY_TOKEN_77'))
          ? 'Resumed with LEGACY_MEMORY_TOKEN_77!'
          : 'History missing.'
      }
      return 'OK'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Legacy Guide' }).click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Stored LEGACY_MEMORY_TOKEN_77.' }).waitFor()

    // Startup refreshed AGENTS.md and opening the legacy bot lazily migrated chat-history.jsonl.
    const entries = await fs.readdir(homeDir)
    expect(entries).toContain('AGENTS.md')
    expect(entries).not.toContain('agents.md')
    expect(entries).toContain('chat-history.jsonl')
    expect(existsSync(path.join(homeDir, legacyRel))).toBe(false)
    const migratedAgents = await fs.readFile(path.join(homeDir, 'AGENTS.md'), 'utf8')
    expect(migratedAgents).toContain('You are "Legacy Guide", a persistent AI assistant inside opengit.')
    expect(migratedAgents).toContain('\n\n## About\n\nLegacy profile guidance.')
    expect(migratedAgents).not.toContain('## Profile')
    expect(migratedAgents).toContain('## Chat history')
    expect(migratedAgents).toContain('chat-history.jsonl')

    await botsPage.getByTestId('bot-input').fill('Check legacy resume')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Resumed with LEGACY_MEMORY_TOKEN_77!' }).waitFor()
  })

  test('steers a streaming bot run with a queued message via Pi SDK and removes queued messages', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# steer bots\n')
      f.commit('Initial commit', '2026-12-23T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-steer-e2e-'))
    cleanups.push(async () => {
      await releaseDataFolder(userDataDir)
    })

    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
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
        const parsed = JSON.parse(raw) as {
          messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
          tools?: Array<{ function?: { name?: string }; name?: string }>
        }
        const msgs = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractText(m.content),
          ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        }))
        const system = msgs
          .filter((m) => m.role === 'system' || m.role === 'developer')
          .map((m) => m.text)
          .join('\n')
        const userMsgs = msgs.filter((m) => m.role === 'user')
        const tools = (parsed.tools ?? [])
          .map((t) => t.function?.name ?? t.name ?? '')
          .filter((name): name is string => Boolean(name))
        const record: RecordedChatRequest = {
          system,
          messages: msgs,
          lastUser: userMsgs.at(-1)?.text ?? '',
          tools,
        }
        requests.push(record)

        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (requests.length === 1) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Working on the first task…' }, finish_reason: null }],
            })}\n\n`,
          )
          void firstHold.then(() => {
            res.end(
              [
                `data: ${JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_read_agents',
                            type: 'function',
                            function: { name: 'read', arguments: JSON.stringify({ path: 'AGENTS.md' }) },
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
          })
          return
        }

        const replyText = record.lastUser.includes('Wait for later')
          ? 'Handled queued follow-up!'
          : record.lastUser.includes('Steer me now')
            ? 'Acknowledged steer!'
            : 'Done.'
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as { port: number }
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, `http://127.0.0.1:${port}/v1`, 'stand-in', 'openai', AI_KEY)

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Steer Bot')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Steer Bot').waitFor()

    // Start the first turn and hold its SSE stream open after an initial text delta.
    await botsPage.getByTestId('bot-input').fill('Start working')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Working on the first task…' }).waitFor()
    await expect.poll(() => botsPage.getByTestId('bot-send').textContent()).toBe('Queue')

    // Queue three follow-up messages while the bot is streaming.
    await botsPage.getByTestId('bot-input').fill('Wait for later')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-input').fill('Steer me now')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-input').fill('Cancel me')
    await botsPage.getByTestId('bot-input').press('Enter')

    const queuedItems = botsPage.getByTestId('bot-queued-item')
    await expect.poll(() => queuedItems.count()).toBe(3)

    // Remove "Cancel me" before it runs.
    await queuedItems.filter({ hasText: 'Cancel me' }).getByTestId('bot-queued-remove').click()
    await expect.poll(() => queuedItems.count()).toBe(2)

    // Promote "Steer me now" via Steer.
    const steerTarget = queuedItems.filter({ hasText: 'Steer me now' })
    const steerBtn = steerTarget.getByTestId('bot-queued-steer')
    await steerBtn.click()
    await expect.poll(() => steerTarget.getAttribute('data-steering')).toBe('true')
    expect(await steerBtn.textContent()).toContain('Steering…')
    expect(await steerBtn.isDisabled()).toBe(true)
    await steerTarget.getByTestId('bot-queued-remove').waitFor({ state: 'detached' })

    // Release turn 1 so it calls `read`, letting Pi SDK deliver the steer right after the tool step.
    releaseFirst()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Acknowledged steer!' }).waitFor()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Handled queued follow-up!' }).waitFor()
    await botsPage.getByTestId('bot-abort').waitFor({ state: 'detached' })
    await botsPage.getByTestId('bot-queued').waitFor({ state: 'detached' })

    const userTexts = await botsPage.getByTestId('bot-message-user').allTextContents()
    expect(userTexts.some((t) => t.includes('Cancel me'))).toBe(false)
    const startIdx = userTexts.findIndex((t) => t.includes('Start working'))
    const steerIdx = userTexts.findIndex((t) => t.includes('Steer me now'))
    const laterIdx = userTexts.findIndex((t) => t.includes('Wait for later'))
    expect(startIdx).toBe(0)
    expect(steerIdx).toBeGreaterThan(startIdx)
    expect(laterIdx).toBeGreaterThan(steerIdx)

    // Verify request ordering: request 1 included the steered message (not the later follow-up), request 2 ran the later follow-up.
    expect(requests.length).toBeGreaterThanOrEqual(3)
    const req1Text = JSON.stringify(requests[1])
    const req2Text = JSON.stringify(requests[2])
    expect(req1Text).toContain('Steer me now')
    expect(req1Text).not.toContain('Wait for later')
    expect(req2Text).toContain('Wait for later')
  })
})
