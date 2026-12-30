import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, openBotsWindow, releaseDataFolder, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

/** Minimal OpenAI-compatible SSE stand-in that replies deterministically and immediately. */
async function startEchoAi(replyPrefix = 'Reply') {
  const receivedUserMessages: string[] = []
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
      const parsed = JSON.parse(raw || '{}') as {
        messages?: Array<{ role?: string; content?: unknown }>
        stream?: boolean
      }
      const lastUser = [...(parsed.messages ?? [])]
        .reverse()
        .find((m) => m.role === 'user')
      const userText =
        typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content
                .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
                .join('')
            : ''
      receivedUserMessages.push(userText)
      const answer = `${replyPrefix}: ${userText}`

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
      res.end(
        JSON.stringify({
          id: 'stand-in',
          choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    receivedUserMessages,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('chat composer sent-message recall via ghost-text preview', () => {
  test('recalls, cycles, truncates, accepts, dismisses, scopes, and persists in Agent Chat composer', async () => {
    const model = await startEchoAi('AgentAck')
    cleanups.push(model.close)
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-recall-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# recall demo\n')
      f.commit('Initial commit', '2026-12-20T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await expect.poll(() => page.getByTestId('chat-model').inputValue()).toBe('standin/stand-in')

    const input = page.getByTestId('chat-input')
    const ghost = page.getByTestId('chat-input-ghost')
    const ghostText = page.locator('[data-testid="chat-input-ghost"] .og-chat__ghost-text')
    const badge = page.getByTestId('chat-input-ghost-badge')
    const sendBtn = page.getByTestId('chat-send')

    // No history: ArrowUp is a no-op and badge never renders.
    await input.focus()
    await input.press('ArrowUp')
    expect(await ghost.count()).toBe(0)
    expect(await badge.count()).toBe(0)

    const defaultPlaceholder = await input.getAttribute('placeholder')
    expect(defaultPlaceholder).toBeTruthy()

    // Send 3 unique messages (plus one consecutive duplicate to verify dedup).
    const firstMsg = 'First recall message'
    const multiLineMsg = 'Line one of multi-line prompt\nLine two of multi-line prompt\nLine three of multi-line prompt\nLine four of multi-line prompt'
    const latestMsg = 'Latest recall message'

    await input.fill(firstMsg)
    await input.press('Enter')
    await page.getByText(`AgentAck: ${firstMsg}`).waitFor()

    await input.fill(multiLineMsg)
    await input.press('Enter')
    await page.getByText('AgentAck: Line one of multi-line prompt').waitFor()

    await input.fill(latestMsg)
    await input.press('Enter')
    await page.getByText(`AgentAck: ${latestMsg}`).waitFor()

    await input.fill(`  ${latestMsg}  `)
    await input.press('Enter')
    await expect.poll(() => page.getByTestId('chat-user').count()).toBe(4)
    await expect.poll(() => page.getByTestId('chat-stop').count()).toBe(0)

    const sentCountBeforeRecall = model.receivedUserMessages.length

    // First ArrowUp previews most recent message as dimmed ghost text with tab badge.
    await input.focus()
    await input.press('ArrowUp')
    await ghost.waitFor()
    expect(await ghostText.textContent()).toBe(latestMsg)
    expect(await badge.textContent()).toBe('tab')
    expect(await input.getAttribute('placeholder')).toBe('')
    expect(await input.inputValue()).toBe('')
    expect(await sendBtn.isDisabled()).toBe(true)

    // Enter must never send a ghost preview.
    await input.press('Enter')
    await expect.poll(() => page.getByTestId('chat-user').count()).toBe(4)
    expect(model.receivedUserMessages.length).toBe(sentCountBeforeRecall)
    expect(await ghost.isVisible()).toBe(true)

    // Cycle older through deduped history (latest -> multiLine -> first -> wrap to latest).
    await input.press('ArrowUp')
    expect(await ghostText.textContent()).toBe(multiLineMsg)

    // Multi-line ghost is visually clamped (~2 lines) while keeping full text available.
    const clamped = await ghostText.evaluate((el) => el.scrollHeight > el.clientHeight)
    expect(clamped).toBe(true)

    await input.press('ArrowUp')
    expect(await ghostText.textContent()).toBe(firstMsg)

    await input.press('ArrowUp')
    expect(await ghostText.textContent()).toBe(latestMsg)

    // ArrowDown past newest returns to empty draft and restores normal placeholder.
    await input.press('ArrowDown')
    expect(await ghost.count()).toBe(0)
    expect(await input.getAttribute('placeholder')).toBe(defaultPlaceholder)

    // ArrowDown from idle wraps to oldest message.
    await input.press('ArrowDown')
    expect(await ghostText.textContent()).toBe(firstMsg)

    // ArrowUp moves older (wraps from oldest back to newest: latest -> multiLine -> first).
    await input.press('ArrowUp')
    expect(await ghostText.textContent()).toBe(latestMsg)

    // ArrowDown steps newer through the list (latest -> idle), and ArrowDown again wraps to oldest.
    await input.press('ArrowUp')
    expect(await ghostText.textContent()).toBe(multiLineMsg)
    await input.press('ArrowDown')
    expect(await ghostText.textContent()).toBe(latestMsg)

    // Test Escape dismissal.
    await input.press('Escape')
    expect(await ghost.count()).toBe(0)

    // Test typing dismissal.
    await input.press('ArrowUp')
    await ghost.waitFor()
    await input.pressSequentially('x')
    expect(await ghost.count()).toBe(0)
    expect(await input.inputValue()).toBe('x')

    // Test whitespace-only draft triggers recall and ArrowDown returns to the exact whitespace draft.
    await input.fill('   ')
    await input.press('ArrowUp')
    await ghost.waitFor()
    expect(await ghostText.textContent()).toBe(latestMsg)
    expect(await input.inputValue()).toBe('   ')
    await input.press('ArrowDown')
    expect(await ghost.count()).toBe(0)
    expect(await input.inputValue()).toBe('   ')

    // Test blur dismissal.
    await input.fill('')
    await input.press('ArrowUp')
    await ghost.waitFor()
    await input.blur()
    await expect.poll(() => ghost.count()).toBe(0)

    // Test Tab accepts full untruncated multi-line message with caret at end.
    await input.focus()
    await input.press('ArrowUp')
    expect(await ghostText.textContent()).toBe(latestMsg)
    await input.press('ArrowUp')
    expect(await ghostText.textContent()).toBe(multiLineMsg)
    await input.press('Tab')
    expect(await ghost.count()).toBe(0)
    expect(await badge.count()).toBe(0)
    expect(await input.inputValue()).toBe(multiLineMsg)
    expect(await sendBtn.isDisabled()).toBe(false)
    const caret = await input.evaluate((el) => {
      const ta = el as HTMLTextAreaElement
      return { start: ta.selectionStart, end: ta.selectionEnd, len: ta.value.length }
    })
    expect(caret).toEqual({ start: multiLineMsg.length, end: multiLineMsg.length, len: multiLineMsg.length })

    // Sending clears draft and history updates with new message.
    await input.press('Enter')
    await expect.poll(() => page.getByTestId('chat-user').count()).toBe(5)
    await expect.poll(() => page.getByTestId('chat-stop').count()).toBe(0)

    // Switching to a new session clears recall scope (new session has no history).
    await page.getByTestId('chat-new').click()
    await expect.poll(() => page.getByTestId('chat-user').count()).toBe(0)
    await input.focus()
    await input.press('ArrowUp')
    expect(await ghost.count()).toBe(0)

    // Restart app and confirm history persisted via existing per-session transcript storage.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()
    await page.getByTestId('chat-session-item').first().click()
    await page.getByText(`AgentAck: ${latestMsg}`).first().waitFor()

    const restartedInput = page.getByTestId('chat-input')
    const restartedGhostText = page.locator('[data-testid="chat-input-ghost"] .og-chat__ghost-text')
    await restartedInput.focus()
    await restartedInput.press('ArrowUp')
    await restartedGhostText.waitFor()
    expect(await restartedGhostText.textContent()).toBe(multiLineMsg)
  })

  test('recalls, preserves Escape precedence over quotes, isolates per bot, and persists in Bot Chat composer', async () => {
    const model = await startEchoAi('BotAck')
    cleanups.push(model.close)
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-recall-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot recall demo\n')
      f.commit('Initial commit', '2026-12-20T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')

    // Create Bot A and Bot B in the dedicated Bots window.
    let botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })

    await botsPage.getByTestId('bots-new').click()
    let dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name', { exact: true }).fill('Bot A')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot A' }).waitFor()

    const botInput = botsPage.getByTestId('bot-input')
    const botGhost = botsPage.getByTestId('bot-input-ghost')
    const botGhostText = botsPage.locator('[data-testid="bot-input-ghost"] .og-chat__ghost-text')
    const botBadge = botsPage.getByTestId('bot-input-ghost-badge')
    const botSend = botsPage.getByTestId('bot-send')

    // No history on Bot A: ArrowUp is a no-op and badge never renders.
    await botInput.focus()
    await botInput.press('ArrowUp')
    expect(await botGhost.count()).toBe(0)
    expect(await botBadge.count()).toBe(0)

    // Send two messages to Bot A.
    await botInput.fill('Alpha bot question')
    await botInput.press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'BotAck: Alpha bot question' }).waitFor()

    await botInput.fill('Beta bot question')
    await botInput.press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'BotAck: Beta bot question' }).waitFor()
    await expect.poll(() => botsPage.getByTestId('bot-abort').count()).toBe(0)

    const sentBeforeRecall = model.receivedUserMessages.length

    // ArrowUp shows most recent user message (never bot reply) as ghost with badge; value empty; send disabled.
    await botInput.focus()
    await botInput.press('ArrowUp')
    await botGhost.waitFor()
    expect(await botGhostText.textContent()).toBe('Beta bot question')
    expect(await botBadge.textContent()).toBe('tab')
    expect(await botInput.inputValue()).toBe('')
    expect(await botSend.isDisabled()).toBe(true)

    // Enter must never send ghost text.
    await botInput.press('Enter')
    expect(model.receivedUserMessages.length).toBe(sentBeforeRecall)
    expect(await botGhost.isVisible()).toBe(true)

    // Cycle older & wrap back.
    await botInput.press('ArrowUp')
    expect(await botGhostText.textContent()).toBe('Alpha bot question')
    await botInput.press('ArrowUp')
    expect(await botGhostText.textContent()).toBe('Beta bot question')

    // Escape dismisses ghost FIRST without clearing an attached pending quote.
    const assistantBubble = botsPage.getByTestId('bot-message-assistant').last()
    await assistantBubble.hover()
    await assistantBubble.getByTestId('bot-quote-btn').click()
    await botsPage.getByTestId('bot-composer-quote').waitFor()

    await botInput.focus()
    await botInput.press('ArrowUp')
    await botGhost.waitFor()
    await botInput.press('Escape')
    expect(await botGhost.count()).toBe(0)
    expect(await botsPage.getByTestId('bot-composer-quote').isVisible()).toBe(true)

    // Second Escape clears the pending quote.
    await botInput.press('Escape')
    expect(await botsPage.getByTestId('bot-composer-quote').count()).toBe(0)

    // Tab accepts ghost text with caret at end.
    await botInput.press('ArrowUp')
    expect(await botGhostText.textContent()).toBe('Beta bot question')
    await botInput.press('Tab')
    expect(await botGhost.count()).toBe(0)
    expect(await botInput.inputValue()).toBe('Beta bot question')
    expect(await botSend.isDisabled()).toBe(false)
    const caret = await botInput.evaluate((el) => {
      const ta = el as HTMLTextAreaElement
      return { start: ta.selectionStart, end: ta.selectionEnd, len: ta.value.length }
    })
    expect(caret).toEqual({
      start: 'Beta bot question'.length,
      end: 'Beta bot question'.length,
      len: 'Beta bot question'.length,
    })

    // Switch to Bot B: ghost dismissed and Bot A's history is not shared with Bot B.
    await botsPage.getByTestId('bots-new').click()
    dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name', { exact: true }).fill('Bot B')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot B' }).waitFor()

    await botInput.focus()
    await botInput.press('ArrowUp')
    expect(await botGhost.count()).toBe(0)
    expect(await botBadge.count()).toBe(0)

    // Restart app and reopen Bot A: history survives from persisted SQLite storage.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Bot A' }).click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'BotAck: Beta bot question' }).waitFor()

    const restartedBotInput = botsPage.getByTestId('bot-input')
    const restartedBotGhostText = botsPage.locator('[data-testid="bot-input-ghost"] .og-chat__ghost-text')
    await restartedBotInput.focus()
    await restartedBotInput.press('ArrowUp')
    await restartedBotGhostText.waitFor()
    expect(await restartedBotGhostText.textContent()).toBe('Beta bot question')
    await restartedBotInput.press('ArrowUp')
    expect(await restartedBotGhostText.textContent()).toBe('Alpha bot question')
  })
})
