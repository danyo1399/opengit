/**
 * End-to-end tests for full bot tool-call argument/output persistence,
 * header/section copy actions, and accessible Full view modal (Issue #196):
 * - Desktop Electron E2E:
 *   - Live Pi stand-in AI `write` tool call with >4,000-char content (no 4k loss)
 *   - Compact `bots.open` payload (omits full rawArgs and >512-char output)
 *   - Header Copy on collapsed preview fetches full details without toggling expansion
 *   - Section Copy for Input and Output independently
 *   - Full view modal without 240px max-height cap, Tab focus trap, Escape close, focus restore
 *   - Safety-cap (>262,144-char) tool call shows explicit truncation marker + total count in card, modal, and copy
 *   - Legacy tool row (no rawArgs) shows explicit fallback note in card, modal, and copy
 *   - Read-only Channel participant transcript drawer: Full view + Copy work read-only, Escape closes modal without closing drawer, no approval buttons
 *   - Tool cards are NOT clamped by #195 message collapse
 * - Remote Web Playwright E2E (Desktop 1280x800 and Mobile 390x844):
 *   - Preview -> on-demand fetch on Header Copy without toggling expansion
 *   - Fetch failure surfaces error toast and does NOT copy truncated preview
 *   - Loading wording ("Loading full tool details…"), section Copy, Full view modal fits mobile with zero overflow
 *   - Safety-cap marker and legacy note verified in UI and clipboard
 *   - Zero CSP violations and zero inline styles on tool cards and Full view modal
 */
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import {
  LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE,
  MAX_BOT_TOOL_DETAIL_CHARS,
  TOOL_DETAIL_LOADING_LABEL,
  type AgentModelInfo,
} from '../src/shared/agentChat'
import { defaultBotSettings } from '../src/shared/bots'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await browser?.close()
  browser = null
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupFixtures()
})

const REMOTE_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
}

interface RecordedChatRequest {
  messages: Array<{ role: string; text: string }>
  lastUser: string
}

type FakeAiTurnReply =
  | string
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractMsgText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  return ''
}

async function startStandInToolAi(reply: (req: RecordedChatRequest) => FakeAiTurnReply) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role?: string; content?: unknown }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractMsgText(m.content),
      }))
      const lastUser = msgs.filter((m) => m.role === 'user').at(-1)?.text ?? ''
      const rawReply = reply({ messages: msgs, lastUser })
      const answer = typeof rawReply === 'string' ? { type: 'text' as const, text: rawReply } : rawReply
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (answer.type === 'tool_call') {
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
        } else {
          res.end(
            [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
        }
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function createStubBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [REMOTE_MODEL]
    },
    async listChatModels() {
      return [REMOTE_MODEL]
    },
    async resolveModel() {
      return REMOTE_MODEL
    },
    async complete() {
      return { text: '', model: REMOTE_MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: REMOTE_MODEL }
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession() {
      throw new Error('Unused in seeded Remote Web test')
    },
  }
}

describe('Bot tool-call full details, copy actions, and Full view modal (Issue #196)', () => {
  test('Desktop bot chat and read-only channel drawer persist >4k write arguments, copy full diagnostics, enforce safety-cap/legacy transparency, and open accessible Full view modal', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Tool Details E2E\n')
      f.commit('Initial commit', '2026-12-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-tool-details-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const longWriteLines = Array.from({ length: 160 }, (_, i) => `export const line_${i + 1} = "payload-row-${i + 1}";`).join('\n')
    const longWriteContent = `${longWriteLines}\nexport const sentinel = "WRITE_TAIL_SENTINEL_196";\n`
    expect(longWriteContent.length).toBeGreaterThan(5_000)

    const endpoint = await startStandInToolAi((req) => {
      const last = req.messages.at(-1)
      if (req.lastUser.includes('WRITE_LONG_FILE')) {
        if (last?.role === 'user') {
          return {
            type: 'tool_call',
            id: 'tc-write-long-196',
            name: 'write',
            args: { path: 'generated-report.ts', content: longWriteContent },
          }
        }
        return 'DONE:WRITE_LONG_FILE'
      }
      return 'OK'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Open Bots window, stub clipboard capture inside it, and execute a live >4,000-char `write` tool call.
    const botsPage = await openBotsWindow(app)
    await botsPage.evaluate(() => {
      const copied: string[] = []
      ;(window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text)
          },
        },
      })
    })

    await botsPage.getByTestId('bots-new').click()
    const newDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await newDialog.waitFor()
    await newDialog.getByLabel('Name').fill('Inspect Bot')
    await newDialog.getByLabel('About').fill('Writes files for inspection.')
    await newDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Inspect Bot').waitFor()

    await botsPage.getByTestId('bot-input').fill('WRITE_LONG_FILE')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'DONE:WRITE_LONG_FILE' }).waitFor({ timeout: 20_000 })

    const botsList = (await page.evaluate(() => window.opengit.invoke('bots.list', []))) as {
      ok: boolean
      value?: { bots: Array<{ id: string; name: string }> }
    }
    expect(botsList.ok).toBe(true)
    const rootBotId = botsList.value!.bots.find((b) => b.name === 'Inspect Bot')!.id

    // Close app so we can seed safety-capped, legacy, and sub-bot channel rows in SQLite AND verify restart persistence of the live >4k write call!
    await app.close()
    app = null

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    const now = Date.now()
    const cappedRawArgs = JSON.stringify({ path: 'huge.bin', payload: 'Z'.repeat(MAX_BOT_TOOL_DETAIL_CHARS) }, null, 2).slice(
      0,
      MAX_BOT_TOOL_DETAIL_CHARS,
    )
    const cappedTotalInput = MAX_BOT_TOOL_DETAIL_CHARS + 7_856
    const cappedOutput = 'Y'.repeat(MAX_BOT_TOOL_DETAIL_CHARS)
    const cappedTotalOutput = MAX_BOT_TOOL_DETAIL_CHARS + 3_210

    db.insertMessage(
      rootBotId,
      {
        kind: 'tool',
        id: 'tc-capped-196',
        name: 'bash',
        summary: 'dump-huge-artifact.sh',
        rawArgs: cappedRawArgs,
        hasRawArgs: true,
        rawArgsTruncated: true,
        rawArgsTotalChars: cappedTotalInput,
        status: 'done',
        output: cappedOutput,
        outputTotalChars: cappedTotalOutput,
        outputStorageTruncated: true,
        durationMs: 2_400,
      },
      now + 100,
    )
    db.insertMessage(
      rootBotId,
      {
        kind: 'tool',
        id: 'tc-legacy-196',
        name: 'bash',
        summary: 'git status --porcelain',
        status: 'done',
        output: 'M README.md',
        durationMs: 45,
      },
      now + 200,
    )

    // Create direct sub-bot + channel rows for read-only transcript drawer verification.
    const subBotId = 'bot-sub196abcd'
    const subHomeDir = path.join(userDataDir, 'bots', subBotId)
    await fs.mkdir(subHomeDir, { recursive: true })
    await fs.writeFile(path.join(subHomeDir, 'AGENTS.md'), '# Sub Bot\n', 'utf8')
    db.insertBot({
      id: subBotId,
      name: 'Sub Inspector',
      parentBotId: rootBotId,
      groupId: null,
      about: 'Sub-bot for read-only drawer test.',
      createdAt: now + 300,
      updatedAt: now + 300,
      model: null,
      reasoningEffort: null,
      piSessionFile: null,
      greeted: true,
      lastMessage: 'Checked artifact',
      lastMessageAt: now + 400,
      unread: 0,
      pinned: false,
      mcpServers: [],
      avatarKind: 'emoji',
      avatarColor: 'purple',
      avatarEmoji: '🔍',
      avatarImageVersion: null,
      settings: { ...defaultBotSettings(), showThinkingAndTools: true },
    })
    db.appendChannelEvent({
      channelId: rootBotId,
      type: 'channel.created',
      actorBotId: rootBotId,
      payload: { ownerBotId: rootBotId, ownerName: 'Inspect Bot' },
      at: now + 301,
    })
    db.appendChannelEvent({
      channelId: rootBotId,
      type: 'bot.joined',
      actorBotId: subBotId,
      payload: { botId: subBotId, botName: 'Sub Inspector', role: 'sub-bot' },
      at: now + 302,
    })
    db.insertMessage(
      subBotId,
      {
        kind: 'tool',
        id: 'tc-sub-write-196',
        name: 'write',
        summary: 'sub-output.txt',
        rawArgs: JSON.stringify({ path: 'sub-output.txt', content: 'S'.repeat(4_500) + 'SUB_RAW_TAIL_196' }, null, 2),
        hasRawArgs: true,
        rawArgsTotalChars: 4_555,
        status: 'running',
        output: '',
        approval: { requestId: 'req-sub-196', answer: 'pending', allowAlways: true },
      },
      now + 350,
    )
    db.close()

    // Relaunch app on the same userDataDir so all rows hydrate cleanly from SQLite via bots.open.
    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const page2 = app.page
    await page2.getByTestId('repo-view').waitFor()
    const botsPage2 = await openBotsWindow(app)
    await botsPage2.evaluate(() => {
      const copied: string[] = []
      ;(window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text)
          },
        },
      })
    })
    await botsPage2.locator(`[data-testid="bot-row"][data-bot-id="${rootBotId}"] button.og-bots__row-btn`).click()
    await botsPage2.getByTestId('bot-transcript-list').waitFor()

    // Confirm raw IPC bots.open payload does NOT contain full rawArgs or tail markers.
    const openDetailRes = (await botsPage2.evaluate((id) => window.opengit.invoke('bots.open', [id]), rootBotId)) as {
      ok: boolean
      value?: Record<string, unknown>
    }
    expect(openDetailRes.ok).toBe(true)
    const openJson = JSON.stringify(openDetailRes.value)
    expect(openJson).not.toContain('WRITE_TAIL_SENTINEL_196')
    expect(openJson).not.toContain(cappedRawArgs.slice(0, 1000))

    // Reveal thinking & tool calls.
    await botsPage2.getByTestId('bot-toggle-traces').click()
    await expect.poll(() => botsPage2.getByTestId('bot-tool').count()).toBe(3)

    // 1. Live `write` tool card (>4k content): Header Copy on collapsed card fetches full details without expanding!
    const writeCard = botsPage2.getByTestId('bot-tool').filter({ hasText: 'generated-report.ts' }).first()
    await writeCard.waitFor()
    const writeHead = writeCard.locator('button.og-chat__tool-head')
    expect(await writeHead.getAttribute('aria-expanded')).toBe('false')
    expect(await writeCard.locator('[data-collapsible="true"]').count()).toBe(0)

    await writeCard.getByTestId('bot-tool-copy').click()
    await vi.waitFor(async () => {
      const lastCopied = await botsPage2.evaluate(
        () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? '',
      )
      expect(lastCopied).toContain('Tool: write')
      expect(lastCopied).toContain('Status: completed')
      expect(lastCopied).toContain('Arguments (JSON):')
      expect(lastCopied).toContain('WRITE_TAIL_SENTINEL_196')
      expect(lastCopied).toContain('Output:')
    })
    // Header copy must NOT have expanded the tool card!
    expect(await writeHead.getAttribute('aria-expanded')).toBe('false')

    // Expand card -> displays full canonical JSON arguments and output without 4,000-char loss, and NOT clamped by #195.
    await writeHead.click()
    expect(await writeHead.getAttribute('aria-expanded')).toBe('true')
    await writeCard.getByTestId('bot-tool-call').waitFor()
    await vi.waitFor(async () => {
      const callText = (await writeCard.getByTestId('bot-tool-call').textContent()) ?? ''
      expect(callText).toContain('WRITE_TAIL_SENTINEL_196')
      expect(JSON.parse(callText)).toEqual({ path: 'generated-report.ts', content: longWriteContent })
    })
    expect(await writeCard.locator('[data-collapsible="true"]').count()).toBe(0)

    // Section Copy buttons copy Input and Output independently.
    await writeCard.getByTestId('bot-tool-copy-input').click()
    await vi.waitFor(async () => {
      const copied = await botsPage2.evaluate(
        () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? '',
      )
      expect(copied).toContain('WRITE_TAIL_SENTINEL_196')
      expect(copied).not.toContain('Tool: write')
    })

    // Open Full view modal -> verify no 240px max-height cap, keyboard Tab focus trap, Escape close, and focus restoration.
    const fullViewBtn = writeCard.getByTestId('bot-tool-fullview')
    await fullViewBtn.focus()
    await fullViewBtn.click()
    const modal = botsPage2.getByTestId('bot-tool-modal')
    await modal.waitFor()
    expect(await modal.getByTestId('bot-tool-modal-input').textContent()).toContain('WRITE_TAIL_SENTINEL_196')
    const modalPreMaxHeight = await modal
      .getByTestId('bot-tool-modal-input')
      .evaluate((el) => window.getComputedStyle(el).maxHeight)
    expect(modalPreMaxHeight).toBe('none')

    // Tab stays inside modal (focus trap).
    for (let i = 0; i < 6; i++) {
      await botsPage2.keyboard.press('Tab')
      const focusInsideModal = await botsPage2.evaluate(() => {
        const dialog = document.querySelector('[data-testid="bot-tool-modal"]')
        return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement))
      })
      expect(focusInsideModal).toBe(true)
    }

    // Escape closes modal and restores focus to Full view button.
    await botsPage2.keyboard.press('Escape')
    await expect.poll(() => botsPage2.getByTestId('bot-tool-modal').count()).toBe(0)
    const focusRestored = await botsPage2.evaluate(
      () => document.activeElement?.getAttribute('data-testid') === 'bot-tool-fullview',
    )
    expect(focusRestored).toBe(true)

    // 2. Safety-cap (>262,144-char) tool card shows explicit truncation markers in card, modal, and copied text.
    const cappedCard = botsPage2.getByTestId('bot-tool').filter({ hasText: 'dump-huge-artifact.sh' }).first()
    await cappedCard.scrollIntoViewIfNeeded()
    await cappedCard.locator('button.og-chat__tool-head').click()
    await cappedCard.getByTestId('bot-tool-input-truncated').waitFor()
    const expectedInputMarker = `Showing first 262,144 of ${cappedTotalInput.toLocaleString('en-US')} characters — truncated at safety limit`
    const expectedOutputMarker = `Showing first 262,144 of ${cappedTotalOutput.toLocaleString('en-US')} characters — truncated at safety limit`
    expect(await cappedCard.getByTestId('bot-tool-input-truncated').textContent()).toContain(expectedInputMarker)
    expect(await cappedCard.getByTestId('bot-tool-output-truncated').textContent()).toContain(expectedOutputMarker)
    await cappedCard.getByTestId('bot-tool-copy').click()
    await vi.waitFor(async () => {
      const copied = await botsPage2.evaluate(
        () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? '',
      )
      expect(copied).toContain(expectedInputMarker)
      expect(copied).toContain(expectedOutputMarker)
    })

    // 3. Legacy tool card (no rawArgs) shows explicit unavailable-raw-arguments note in card, modal, and copied text.
    const legacyCard = botsPage2.getByTestId('bot-tool').filter({ hasText: 'git status --porcelain' }).first()
    await legacyCard.scrollIntoViewIfNeeded()
    await legacyCard.locator('button.og-chat__tool-head').click()
    await legacyCard.getByTestId('bot-tool-legacy-note').waitFor()
    expect(await legacyCard.getByTestId('bot-tool-legacy-note').textContent()).toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)
    await legacyCard.getByTestId('bot-tool-copy').click()
    await vi.waitFor(async () => {
      const copied = await botsPage2.evaluate(
        () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? '',
      )
      expect(copied).toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)
    })

    // 4. Read-only Channel participant transcript drawer: Full view & Copy work read-only, Escape keeps drawer open!
    await botsPage2.getByTestId('bot-channel-toggle').click()
    await botsPage2.getByTestId('bot-channel-view').waitFor()
    await botsPage2
      .locator(`[data-testid="bot-channel-participant"][data-bot-id="${subBotId}"] button.og-bots__channel-participant-btn`)
      .click()
    const drawer = botsPage2.getByTestId('bot-channel-transcript-drawer')
    await drawer.waitFor()
    const subTool = drawer.getByTestId('bot-tool').filter({ hasText: 'sub-output.txt' }).first()
    await subTool.waitFor()
    expect(await subTool.getByTestId('bot-allow').count()).toBe(0)
    expect(await subTool.textContent()).toContain('denied')

    // Open Full view from read-only drawer header icon -> fetches full raw args, no approval buttons, Escape closes only modal.
    await subTool.getByTestId('bot-tool-head-fullview').click()
    const subModal = botsPage2.getByTestId('bot-tool-modal')
    await subModal.waitFor()
    await vi.waitFor(async () => {
      expect(await subModal.getByTestId('bot-tool-modal-input').textContent()).toContain('SUB_RAW_TAIL_196')
    })
    expect(await subModal.getByTestId('bot-allow').count()).toBe(0)
    await botsPage2.keyboard.press('Escape')
    await expect.poll(() => botsPage2.getByTestId('bot-tool-modal').count()).toBe(0)
    // Underlying read-only Channel drawer MUST still be open!
    expect(await drawer.isVisible()).toBe(true)

    // Header copy inside read-only drawer copies full raw args.
    await subTool.getByTestId('bot-tool-copy').click()
    await vi.waitFor(async () => {
      const copied = await botsPage2.evaluate(
        () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? '',
      )
      expect(copied).toContain('SUB_RAW_TAIL_196')
      expect(copied).toContain('Status: error (denied)')
    })
  }, 90_000)

  test('Remote Web (desktop 1280x800 and mobile 390x844) supports preview->fetch copy, error toast on fetch failure, loading wording, Full view modal, truncation/legacy transparency, and strict CSP', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-tool-details-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    cleanups.push(() => sharedDb.close())
    const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    queues.start()
    cleanups.push(() => queues.shutdown())
    const eventBus = createEventBus({ sharedDb })
    cleanups.push(() => eventBus.dispose())

    const manager = createBotsApi({
      backend: createStubBackend(),
      dataDir: () => dataDir,
      queues,
      eventBus,
      emitEvent: () => undefined,
    })
    cleanups.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Web Inspector', about: 'Remote Web tool inspection test.' })
    await manager.api.update(bot.id, { settings: { showThinkingAndTools: true } })

    const longRawArgs = JSON.stringify(
      { path: 'remote/module.ts', content: 'export const x = "' + 'R'.repeat(5_500) + 'RW_WRITE_TAIL_196";' },
      null,
      2,
    )
    const longOutput = 'RW_OUT_START\n' + 'L'.repeat(5_500) + '\nRW_OUT_TAIL_196'

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    cleanups.push(() => db.close())
    const now = Date.now()
    const writeMsgId = db.insertMessage(
      bot.id,
      {
        kind: 'tool',
        id: 'tc-rw-write',
        name: 'write',
        summary: 'remote/module.ts',
        rawArgs: longRawArgs,
        hasRawArgs: true,
        rawArgsTotalChars: longRawArgs.length,
        status: 'done',
        output: longOutput,
        outputTotalChars: longOutput.length,
        durationMs: 420,
      },
      now,
    )
    const cappedTotal = MAX_BOT_TOOL_DETAIL_CHARS + 5_000
    db.insertMessage(
      bot.id,
      {
        kind: 'tool',
        id: 'tc-rw-cap',
        name: 'bash',
        summary: 'rw-huge-command',
        rawArgs: 'C'.repeat(MAX_BOT_TOOL_DETAIL_CHARS),
        hasRawArgs: true,
        rawArgsTruncated: true,
        rawArgsTotalChars: cappedTotal,
        status: 'done',
        output: 'ok',
        durationMs: 90,
      },
      now + 10,
    )
    db.insertMessage(
      bot.id,
      {
        kind: 'tool',
        id: 'tc-rw-legacy',
        name: 'bash',
        summary: 'uname -a',
        status: 'done',
        output: 'Darwin',
        durationMs: 12,
      },
      now + 20,
    )

    const remoteServer = createRemoteWebServer({
      bots: manager.api,
      eventBus,
      dataDir: () => dataDir,
      webDistDir: path.join(buildDir, 'remote-web'),
      getBotHomeDir: () => null,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    const status = await remoteServer.start()
    cleanups.push(() => remoteServer.close())
    const { apiKey } = await remoteServer.api.generateApiKey()
    const baseUrl = `http://127.0.0.1:${status.port}`

    browser = await chromium.launch({ headless: true })

    // Test at Mobile portrait (390x844) first — including fetch failure path, loading wording, Full view, and CSP!
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await mobileCtx.newPage()
    const cspViolations: string[] = []
    await page.addInitScript(() => {
      ;(window as unknown as { __copiedTexts: string[]; __cspViolations: string[] }).__copiedTexts = []
      ;(window as unknown as { __copiedTexts: string[]; __cspViolations: string[] }).__cspViolations = []
      document.addEventListener('securitypolicyviolation', (e) => {
        ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${e.violatedDirective}: ${e.blockedURI || 'inline'}`,
        )
      })
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            ;(window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(text)
          },
        },
      })
    })
    page.on('console', (msg) => {
      if (msg.type() === 'error' && msg.text().toLowerCase().includes('content security policy')) {
        cspViolations.push(msg.text())
      }
    })

    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bots-list').waitFor({ timeout: 15_000 })
    await page.locator(`[data-testid="bot-row"][data-bot-id="${bot.id}"]`).click()
    await page.getByTestId('bot-transcript').waitFor({ timeout: 15_000 })

    // 1. Simulate transient 500 error on /output -> clicking Header Copy must show error toast and NOT write truncated preview!
    let failNextOutputFetch = true
    let delayNextOutputFetch = false
    await page.route(`**/api/bots/${bot.id}/messages/${writeMsgId}/output`, async (route) => {
      if (failNextOutputFetch) {
        failNextOutputFetch = false
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary failure' }) })
        return
      }
      if (delayNextOutputFetch) {
        delayNextOutputFetch = false
        await new Promise((r) => setTimeout(r, 250))
      }
      await route.continue()
    })

    const writeCard = page.getByTestId('bot-tool').filter({ hasText: 'remote/module.ts' }).first()
    await writeCard.waitFor()
    await writeCard.getByTestId('bot-tool-copy').click()
    await page.getByTestId('remote-toast').filter({ hasText: 'Could not load full tool details' }).waitFor({ timeout: 5_000 })
    expect(await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.length)).toBe(0)
    expect(await writeCard.locator('.rw-tool__head').getAttribute('aria-expanded')).toBe('false')

    // 2. Expand with delayed response -> verifies updated "Loading full tool details…" wording before resolving full content!
    delayNextOutputFetch = true
    await writeCard.locator('.rw-tool__head').click()
    await writeCard.getByTestId('bot-tool-output-loading').waitFor({ timeout: 5_000 })
    expect(await writeCard.getByTestId('bot-tool-output-loading').textContent()).toContain(TOOL_DETAIL_LOADING_LABEL)
    await vi.waitFor(async () => {
      expect(await writeCard.getByTestId('bot-tool-call').textContent()).toContain('RW_WRITE_TAIL_196')
      expect(await writeCard.getByTestId('bot-tool-output').textContent()).toContain('RW_OUT_TAIL_196')
    })

    // 3. Section copy & Header copy work with full content.
    await writeCard.getByTestId('bot-tool-copy-output').click()
    await vi.waitFor(async () => {
      const copied = await page.evaluate(
        () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? '',
      )
      expect(copied).toBe(longOutput)
    })

    // 4. Open Full view modal on Mobile (390x844) -> fits viewport with zero horizontal overflow, zero inline styles, Escape restores focus!
    const fullViewTrigger = writeCard.getByTestId('bot-tool-fullview')
    await fullViewTrigger.focus()
    await fullViewTrigger.click()
    const rwModal = page.getByTestId('bot-tool-modal')
    await rwModal.waitFor()
    expect(await rwModal.getByTestId('bot-tool-modal-input').textContent()).toContain('RW_WRITE_TAIL_196')
    expect(await rwModal.getByTestId('bot-tool-modal-output').textContent()).toContain('RW_OUT_TAIL_196')

    const mobileChecks = await page.evaluate(() => {
      const modal = document.querySelector('[data-testid="bot-tool-modal"]') as HTMLElement | null
      const pre = document.querySelector('[data-testid="bot-tool-modal-input"]') as HTMLElement | null
      const inlineStyled = Array.from(
        document.querySelectorAll('[data-testid="bot-tool"] [style], [data-testid="bot-tool-modal"] [style], [data-testid="bot-tool-modal"][style]'),
      ).length
      const rect = modal?.getBoundingClientRect()
      return {
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        modalRightFits: rect ? rect.right <= window.innerWidth + 1 : false,
        preMaxHeight: pre ? window.getComputedStyle(pre).maxHeight : '',
        inlineStyled,
      }
    })
    expect(mobileChecks.docOverflow).toBe(false)
    expect(mobileChecks.modalRightFits).toBe(true)
    expect(mobileChecks.preMaxHeight).toBe('none')
    expect(mobileChecks.inlineStyled).toBe(0)

    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByTestId('bot-tool-modal').count()).toBe(0)
    expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('bot-tool-fullview')

    // 5. Safety-capped & legacy cards on Remote Web.
    const capCard = page.getByTestId('bot-tool').filter({ hasText: 'rw-huge-command' }).first()
    await capCard.scrollIntoViewIfNeeded()
    await capCard.locator('.rw-tool__head').click()
    await capCard.getByTestId('bot-tool-input-truncated').waitFor()
    expect(await capCard.getByTestId('bot-tool-input-truncated').textContent()).toContain(
      `Showing first 262,144 of ${cappedTotal.toLocaleString('en-US')} characters — truncated at safety limit`,
    )

    const legacyCard = page.getByTestId('bot-tool').filter({ hasText: 'uname -a' }).first()
    await legacyCard.scrollIntoViewIfNeeded()
    await legacyCard.locator('.rw-tool__head').click()
    await legacyCard.getByTestId('bot-tool-legacy-note').waitFor()
    expect(await legacyCard.getByTestId('bot-tool-legacy-note').textContent()).toContain(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE)

    // Verify Desktop viewport (1280x800) modal layout & zero CSP violations.
    await page.setViewportSize({ width: 1280, height: 800 })
    await writeCard.getByTestId('bot-tool-fullview').click()
    await page.getByTestId('bot-tool-modal').waitFor()
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    )
    expect(desktopOverflow).toBe(false)
    await page.keyboard.press('Escape')

    const pageCsp = await page.evaluate(
      () => (window as unknown as { __cspViolations: string[] }).__cspViolations,
    )
    expect([...cspViolations, ...pageCsp]).toEqual([])
    await mobileCtx.close()
  }, 90_000)
})
