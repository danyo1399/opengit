import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { openBotsDb } from '../src/main/botsDb'
import { defaultBotSettings } from '../src/shared/bots'
import { launchApp, openBotsWindow, type LaunchedApp } from './harness'

// Valid 1x1 red PNG bytes (68 bytes).
const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

describe('Bots lazy subviews, media thumbnails, and on-demand tool outputs E2E (issue #146)', () => {
  test('hydrates slim initial detail for 1,000+ message bot, renders lazy thumbnail & deleted chip before Attachments opens, expands truncated tool output on demand, and lazy-loads subviews', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-lazy-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const botId = 'bot-lazy-desktop'
    const botHome = path.join(userDataDir, 'bots', botId)
    const attDir = path.join(botHome, 'attachments')
    await fs.mkdir(attDir, { recursive: true })
    const imgPath = path.join(attDir, 'chart.png')
    await fs.writeFile(imgPath, PNG_1X1_BYTES)

    const TOTAL_MESSAGES = 1_050
    const LARGE_TOOL_TAIL = 'DESKTOP_FULL_TOOL_OUTPUT_TAIL_MARKER_146'
    const LARGE_TOOL_OUTPUT = `${'T'.repeat(8_000)}\n${LARGE_TOOL_TAIL}`

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let pinnedMessageId = 0
    try {
      seed.insertBot({
        id: botId,
        name: 'Lazy Scale Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests lazy subviews and large histories.',
        model: null,
        reasoningEffort: null,
        settings: { ...defaultBotSettings(), showThinkingAndTools: true },
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Latest desktop check complete.',
        lastMessageAt: 1_700_000_000_000 + TOTAL_MESSAGES * 1000,
        unread: 0,
      })

      seed.insertAttachment({
        id: 'att-img-live',
        botId,
        messageId: null,
        knowledgeId: null,
        kind: 'image',
        originalName: 'chart.png',
        storedName: 'chart.png',
        storedPath: imgPath,
        originalPath: imgPath,
        mimeType: 'image/png',
        sizeBytes: PNG_1X1_BYTES.length,
        extractionStatus: 'done',
        extractedText: '',
        imageDescription: 'Revenue chart screenshot',
        extractionError: null,
        thumbnailPath: null,
        mediaDurationMs: null,
        mediaWidth: 1,
        mediaHeight: 1,
        createdAt: 1_700_000_000_100,
      })

      seed.upsertKnowledge(botId, {
        kind: 'rule',
        content: 'Always summarize benchmarks cleanly.',
        now: 1_700_000_000_200,
      })
      seed.upsertKnowledge(botId, {
        kind: 'skill',
        name: 'perf-audit',
        description: 'Run memory and payload checks',
        content: 'Check payload size and live window bounds.',
        now: 1_700_000_000_300,
      })
      seed.createRoutine({
        id: 'rtn-nightly',
        botId,
        name: 'Nightly Check',
        instructions: 'Report nightly status.',
        scheduleKind: 'cron',
        runAt: null,
        cronExpression: '0 2 * * *',
        enabled: true,
        nextRunAt: Date.now() + 3_600_000,
        createdAt: 1_700_000_000_400,
        updatedAt: 1_700_000_000_400,
      })

      for (let i = 1; i <= TOTAL_MESSAGES; i++) {
        const at = 1_700_000_000_000 + i * 1000
        if (i === TOTAL_MESSAGES - 3) {
          seed.insertMessage(
            botId,
            {
              kind: 'user',
              text: 'Check the chart and removed doc',
              attachments: [
                {
                  name: 'chart.png',
                  attachmentId: 'att-img-live',
                  attachmentKind: 'image',
                  image: `data:image/png;base64,${PNG_1X1_BYTES.toString('base64')}`,
                  sizeBytes: PNG_1X1_BYTES.length,
                },
                {
                  name: 'deleted-spec.pdf',
                  attachmentId: 'att-already-deleted',
                  attachmentKind: 'document',
                  sizeBytes: 2048,
                },
              ],
              at,
            },
            at,
          )
        } else if (i === TOTAL_MESSAGES - 2) {
          seed.insertMessage(
            botId,
            {
              kind: 'tool',
              id: 'tc-big-output',
              name: 'bash',
              summary: 'cat large-log.txt',
              input: 'cat large-log.txt',
              output: LARGE_TOOL_OUTPUT,
              status: 'done',
            },
            at,
          )
        } else if (i === TOTAL_MESSAGES - 1) {
          pinnedMessageId = seed.insertMessage(
            botId,
            {
              kind: 'assistant',
              text: 'PINNED_DECISION_SUMMARY: keep payloads bounded.',
              thinking: '',
              streaming: false,
              at,
            },
            at,
          )
        } else if (i === TOTAL_MESSAGES) {
          seed.insertMessage(
            botId,
            {
              kind: 'assistant',
              text: 'Latest desktop check complete.',
              thinking: '',
              streaming: false,
              at,
            },
            at,
          )
        } else if (i % 2 === 1) {
          seed.insertMessage(botId, { kind: 'user', text: `History message #${i}`, at }, at)
        } else {
          seed.insertMessage(
            botId,
            { kind: 'assistant', text: `History reply #${i}`, thinking: '', streaming: false, at },
            at,
          )
        }
      }
      seed.pinMessage(botId, pinnedMessageId, { kind: 'user' }, 1_700_002_000_000)
    } finally {
      seed.close()
    }

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()

    // Open Bots window and select the seeded bot.
    const botsPage = await openBotsWindow(app)
    const botRow = botsPage.getByTestId('bot-row').filter({ hasText: 'Lazy Scale Bot' })
    await botRow.waitFor({ state: 'visible', timeout: 15_000 })
    await botRow.click()

    await botsPage.getByTestId('bot-transcript').waitFor({ state: 'visible', timeout: 15_000 })

    // Verify raw IPC bots.open payload is slim (omits subview arrays, no base64, large tool output truncated, bounded bytes).
    const ipcDetail = (await botsPage.evaluate((id) => window.opengit.invoke('bots.open', [id]), botId)) as {
      ok: boolean
      value?: Record<string, unknown>
    }
    expect(ipcDetail.ok).toBe(true)
    const ipcJson = JSON.stringify(ipcDetail.value)
    expect(Buffer.byteLength(ipcJson, 'utf8')).toBeLessThan(128 * 1024)
    expect(ipcJson).not.toContain('data:image/')
    expect(ipcJson).not.toContain(LARGE_TOOL_TAIL)
    expect(ipcDetail.value?.attachments).toBeUndefined()
    expect(ipcDetail.value?.knowledge).toBeUndefined()
    expect(ipcDetail.value?.pins).toBeUndefined()
    expect(ipcDetail.value?.routines).toBeUndefined()

    // Pinned bar displays accurate count & excerpt immediately from slim detail without opening popover.
    await botsPage.getByTestId('bot-pinned-bar').waitFor({ state: 'visible', timeout: 10_000 })
    expect(await botsPage.getByTestId('bot-pinned-count').textContent()).toBe('1')
    expect(await botsPage.getByTestId('bot-pinned-bar-excerpt').textContent()).toContain('PINNED_DECISION_SUMMARY')

    // Deleted attachment chip resolves immediately from referencedAttachments BEFORE Attachments subview is opened!
    await botsPage.getByTestId('chat-attachment-deleted').waitFor({ state: 'visible', timeout: 10_000 })
    expect(await botsPage.getByTestId('chat-attachment-deleted').textContent()).toContain('deleted-spec.pdf')

    // Transcript image uses lazy thumbnail URL (no base64 data URI) and `loading="lazy"`.
    const imgBtn = botsPage.getByTestId('chat-message-image-preview')
    await imgBtn.waitFor({ state: 'visible', timeout: 10_000 })
    const imgEl = imgBtn.locator('img')
    expect(await imgEl.getAttribute('loading')).toBe('lazy')
    const thumbSrc = await imgEl.getAttribute('src')
    expect(thumbSrc).toContain('opengit-media://thumbnail/')
    expect(thumbSrc).not.toContain('data:image/')

    // Clicking the thumbnail opens full-size lightbox.
    await imgBtn.click()
    const modalImg = botsPage.locator('.og-img-preview__img, img[alt="chart.png"]').last()
    await modalImg.waitFor({ state: 'visible', timeout: 10_000 })
    await botsPage.keyboard.press('Escape')

    // Expanding truncated tool card fetches full output on demand and reveals tail marker.
    const toolCard = botsPage.getByTestId('bot-tool').first()
    await toolCard.waitFor({ state: 'visible', timeout: 10_000 })
    await toolCard.locator('.og-chat__tool-head').click()
    const toolOutput = toolCard.getByTestId('bot-tool-output')
    await vi.waitFor(
      async () => {
        expect(await toolOutput.textContent()).toContain(LARGE_TOOL_TAIL)
      },
      { timeout: 10_000 },
    )

    // Open Pinned popover -> lazy-loads pins list.
    await botsPage.getByTestId('bot-pinned-bar').click()
    await botsPage.getByTestId('bot-pinned-popover').waitFor({ state: 'visible', timeout: 10_000 })
    await vi.waitFor(async () => expect(await botsPage.getByTestId('bot-pinned-item').count()).toBe(1))
    await botsPage.getByTestId('bot-pinned-popover-close').click()

    // Open Attachments subview -> lazy-loads stored attachments with lazy-loaded thumbnail.
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor({ state: 'visible', timeout: 10_000 })
    await vi.waitFor(async () => expect(await botsPage.getByTestId('bot-attachment-item').count()).toBe(1))
    expect(await botsPage.getByTestId('bot-attachments-view').locator('img.og-bots__att-thumb').getAttribute('loading')).toBe('lazy')
    await botsPage.getByTestId('bot-attachments-back').click()

    // Open Knowledge subview -> lazy-loads rules and skills.
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor({ state: 'visible', timeout: 10_000 })
    await vi.waitFor(async () => expect(await botsPage.getByTestId('bot-knowledge-item').count()).toBe(2))
    await botsPage.getByTestId('bot-knowledge-back').click()

    // Open Routines subview -> lazy-loads routines.
    await botsPage.getByTestId('bot-routines-toggle').click()
    await botsPage.getByTestId('bot-routines-view').waitFor({ state: 'visible', timeout: 10_000 })
    await vi.waitFor(async () => expect(await botsPage.getByTestId('bot-routine-row').count()).toBe(1))
    expect(await botsPage.getByTestId('bot-routine-name').textContent()).toBe('Nightly Check')
    await botsPage.getByTestId('bot-routines-back').click()

    // Back in chat without regressions.
    await botsPage.getByTestId('bot-transcript').waitFor({ state: 'visible', timeout: 10_000 })
  }, 60_000)
})
