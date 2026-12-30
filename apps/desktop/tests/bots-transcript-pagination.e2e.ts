import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE, defaultBotSettings } from '../src/shared/bots'
import { openBotsDb } from '../src/main/botsDb'
import { configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function startSimpleAiServer(replyText: string) {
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
      const parsed = JSON.parse(raw || '{}') as { stream?: boolean }
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }] })}\n\n`,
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Bots paginated transcript hydration E2E (issue #144)', () => {
  test('hydrates only latest page of 520 messages, prepends older pages preserving scroll & keys, jumps to unloaded search/pin messages, and appends live stream', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-pagination-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const ai = await startSimpleAiServer('Live streaming reply after pagination!')
    cleanups.push(() => ai.close())

    const TOTAL_MESSAGES = 520
    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    const ids: number[] = []
    try {
      seed.insertBot({
        id: 'bot-large',
        name: 'Archive Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Handles very long transcripts.',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: `Assistant turn #${TOTAL_MESSAGES}`,
        lastMessageAt: 1_700_000_000_000 + TOTAL_MESSAGES * 1000,
        unread: 0,
      })
      for (let i = 1; i <= TOTAL_MESSAGES; i++) {
        const at = 1_700_000_000_000 + i * 1000
        if (i === 12) {
          ids.push(
            seed.insertMessage(
              'bot-large',
              { kind: 'assistant', text: 'Early milestone EARLY_SEARCH_TOKEN_ALPHA recorded here.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === 20) {
          ids.push(
            seed.insertMessage(
              'bot-large',
              { kind: 'assistant', text: 'Pinned architecture EARLY_PINNED_CHECKLIST_OMEGA item.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i % 2 === 1) {
          ids.push(seed.insertMessage('bot-large', { kind: 'user', text: `User turn #${i}`, at }, at))
        } else {
          ids.push(
            seed.insertMessage(
              'bot-large',
              { kind: 'assistant', text: `Assistant turn #${i}`, thinking: '', streaming: false, at },
              at,
            ),
          )
        }
      }
      seed.pinMessage('bot-large', ids[19], { kind: 'user' }, 1_700_000_025_000)
    } finally {
      seed.close()
    }

    const searchTargetId = String(ids[11]) // #12
    const pinnedTargetId = String(ids[19]) // #20
    const firstInitialId = String(ids[TOTAL_MESSAGES - BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE]) // #421
    const latestInitialId = String(ids[TOTAL_MESSAGES - 1]) // #520

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, ai.url, 'stand-in')

    // Open Bots window and select Archive Bot.
    const botsPage = await openBotsWindow(app)
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-large"]').click()

    // Verify IPC BotDetail payload itself contains only the latest page (100 items) and accurate pagination metadata.
    const ipcDetail = (await botsPage.evaluate(() => window.opengit.invoke('bots.open', ['bot-large']))) as {
      ok: boolean
      value?: {
        transcript: { items: unknown[] }
        transcriptPage?: { hasMore: boolean; hasNewer: boolean; loadedCount: number; oldestMessageId: number | null; newestMessageId: number | null }
      }
    }
    expect(ipcDetail.ok).toBe(true)
    expect(ipcDetail.value?.transcript.items).toHaveLength(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(ipcDetail.value?.transcriptPage).toEqual({
      hasMore: true,
      hasNewer: false,
      oldestMessageId: Number(firstInitialId),
      newestMessageId: Number(latestInitialId),
      loadedCount: BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE,
    })

    // Wait for transcript to hydrate and verify ONLY the latest page (100 items) is loaded,
    // while virtualization keeps rendered DOM nodes strictly bounded.
    const transcript = botsPage.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    expect(await transcript.getAttribute('data-loaded-count')).toBe(String(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE))
    const initialRenderedCount = await transcript.locator('[data-message-id]').count()
    expect(initialRenderedCount).toBeGreaterThan(0)
    expect(initialRenderedCount).toBeLessThan(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(await transcript.locator(`[data-message-id="${searchTargetId}"]`).count()).toBe(0)
    expect(await transcript.locator(`[data-message-id="${pinnedTargetId}"]`).count()).toBe(0)

    // Load older button is visible at the top of the transcript.
    const loadOlderBtn = botsPage.getByTestId('bot-load-older-btn')
    await loadOlderBtn.waitFor({ state: 'visible' })

    // Scroll to the top of the transcript so #421 enters the virtualized window,
    // tag its DOM node to verify stable React key identity across prepend, then click "Load older messages".
    await transcript.evaluate((el) => {
      el.scrollTop = 0
    })
    await transcript.locator(`[data-message-id="${firstInitialId}"]`).waitFor({ state: 'visible' })
    await transcript.evaluate((el, anchorId) => {
      const node = el.querySelector(`[data-message-id="${anchorId}"]`)
      ;(window as unknown as { __anchorNode?: Element | null }).__anchorNode = node
    }, firstInitialId)

    await loadOlderBtn.click()

    // Wait until 200 items are loaded while rendered DOM nodes remain bounded.
    await expect.poll(() => transcript.getAttribute('data-loaded-count')).toBe('200')

    // Verify zero duplicates, bounded DOM, exact same DOM node reference for #421 (stable key), and preserved scroll position (> 200).
    const afterPrepend = await transcript.evaluate((el, anchorId) => {
      const nodes = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]'))
      const renderedIds = nodes.map((n) => n.dataset.messageId ?? '')
      const uniqueCount = new Set(renderedIds).size
      const currentNode = el.querySelector(`[data-message-id="${anchorId}"]`)
      const sameNode =
        currentNode !== null &&
        currentNode === (window as unknown as { __anchorNode?: Element | null }).__anchorNode
      return { totalRendered: renderedIds.length, uniqueCount, sameNode, scrollTop: el.scrollTop }
    }, firstInitialId)
    expect(afterPrepend.totalRendered).toBeGreaterThan(0)
    expect(afterPrepend.totalRendered).toBeLessThan(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(afterPrepend.uniqueCount).toBe(afterPrepend.totalRendered)
    expect(afterPrepend.sameNode).toBe(true)
    expect(afterPrepend.scrollTop).toBeGreaterThan(200)

    // Search for an unloaded far-older message (#12) and jump to it.
    await botsPage.getByTestId('bot-search-toggle').click()
    await botsPage.getByTestId('bot-search-input').fill('EARLY_SEARCH_TOKEN_ALPHA')
    const searchHit = botsPage.getByTestId('bot-search-result').first()
    await searchHit.waitFor({ state: 'visible' })
    await searchHit.click()

    // Around-window loads #12, highlights it, and shows "Jump to latest" banner.
    const jumpedSearchRow = transcript.locator(`[data-message-id="${searchTargetId}"]`)
    await jumpedSearchRow.waitFor({ state: 'visible' })
    await expect
      .poll(async () => jumpedSearchRow.evaluate((el) => el.classList.contains('og-bots__row--highlight')))
      .toBe(true)
    await botsPage.getByTestId('bot-jump-to-latest-banner').waitFor({ state: 'visible' })

    // Jump back to latest page.
    await botsPage.getByTestId('bot-jump-to-latest-btn').click()
    await expect.poll(() => botsPage.getByTestId('bot-jump-to-latest-banner').count()).toBe(0)
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    expect(await transcript.locator(`[data-message-id="${pinnedTargetId}"]`).count()).toBe(0)

    // Open pinned bar and jump to unloaded older pinned message (#20).
    await botsPage.getByTestId('bot-pinned-bar').click()
    await botsPage.getByTestId('bot-pinned-item-jump').first().click()
    const jumpedPinRow = transcript.locator(`[data-message-id="${pinnedTargetId}"]`)
    await jumpedPinRow.waitFor({ state: 'visible' })
    await expect
      .poll(async () => jumpedPinRow.evaluate((el) => el.classList.contains('og-bots__row--highlight')))
      .toBe(true)
    await botsPage.getByTestId('bot-jump-to-latest-banner').waitFor({ state: 'visible' })

    // Jump back to latest and verify live streaming appends cleanly.
    await botsPage.getByTestId('bot-jump-to-latest-btn').click()
    await expect.poll(() => botsPage.getByTestId('bot-jump-to-latest-banner').count()).toBe(0)

    await botsPage.getByTestId('bot-input').fill('Live follow-up message')
    await botsPage.getByTestId('bot-send').click()
    await expect.poll(async () => (await transcript.textContent()) ?? '').toContain('Live follow-up message')
    await expect
      .poll(async () => (await transcript.textContent()) ?? '')
      .toContain('Live streaming reply after pagination!')
  })
})
