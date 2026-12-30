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

interface ControlledStreamServer {
  url: string
  waitForFirstStreamChunk: () => Promise<void>
  releaseStreamRest: () => void
  close: () => Promise<void>
}

async function startControlledStreamAiServer(options: {
  firstChunk: string
  restChunks: string[]
  followUpReply: string
}): Promise<ControlledStreamServer> {
  let turnCount = 0
  let firstChunkSent!: () => void
  const firstChunkPromise = new Promise<void>((resolve) => {
    firstChunkSent = resolve
  })
  let releaseRest!: () => void
  const releaseRestPromise = new Promise<void>((resolve) => {
    releaseRest = resolve
  })

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
          return
        }
        const parsed = JSON.parse(raw || '{}') as { stream?: boolean }
        turnCount++
        if (!parsed.stream) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'stand-in',
              choices: [{ message: { role: 'assistant', content: options.followUpReply }, finish_reason: 'stop' }],
            }),
          )
          return
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        const sendDelta = (content: string) => {
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
          )
        }

        if (turnCount === 1) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: options.firstChunk }, finish_reason: null }] })}\n\n`,
          )
          firstChunkSent()
          await releaseRestPromise
          for (const chunk of options.restChunks) {
            sendDelta(chunk)
          }
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
          return
        }

        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: options.followUpReply }, finish_reason: null }] })}\n\n`,
        )
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    waitForFirstStreamChunk: () => firstChunkPromise,
    releaseStreamRest: () => releaseRest(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Bots transcript virtualization & streaming optimization E2E (issue #145)', () => {
  test('virtualizes 1,200-message transcript with bounded DOM, preserves prepend anchor, handles non-yanking streaming settling to exact Markdown, queued dock, and virtualized search/pin jumps', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-virtual-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const ai = await startControlledStreamAiServer({
      firstChunk: '## Streamed Summary\n\nFirst part ',
      restChunks: [
        'with **exact bold** ',
        'and a code block:\n\n```ts\nconst virtualized = true\n```\n\n',
        'STREAM_FINAL_SENTINEL',
      ],
      followUpReply: 'Queued follow-up handled cleanly.',
    })
    cleanups.push(() => ai.close())

    const TOTAL_MESSAGES = 1200
    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    const ids: number[] = []
    try {
      seed.insertBot({
        id: 'bot-virtual-1200',
        name: 'Virtual Scale Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests dynamic-height transcript virtualization at scale.',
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
        if (i === 15) {
          ids.push(
            seed.insertMessage(
              'bot-virtual-1200',
              { kind: 'assistant', text: 'Far-older searchable VIRT_SEARCH_OLD_15 marker.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === 25) {
          ids.push(
            seed.insertMessage(
              'bot-virtual-1200',
              { kind: 'assistant', text: 'Far-older pinned VIRT_PIN_OLD_25 marker.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === 950) {
          ids.push(
            seed.insertMessage(
              'bot-virtual-1200',
              { kind: 'assistant', text: 'Loaded-unmounted searchable VIRT_SEARCH_LOADED_950 marker.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === 1195) {
          ids.push(
            seed.insertMessage(
              'bot-virtual-1200',
              {
                kind: 'tool',
                id: 'tool-1195',
                name: 'read',
                summary: 'README.md',
                status: 'done',
                output: 'Large tool output line 1\nLarge tool output line 2\nLarge tool output line 3',
                at,
              },
              at,
            ),
          )
        } else if (i >= TOTAL_MESSAGES - 9 && i % 2 === 0) {
          // Tall bottom items (~450px each, much taller than 84px estimate) to verify jumping to bottom
          // re-scrolls to the true bottom after tall newly mounted bottom items measure.
          const paragraphs = Array.from(
            { length: 6 },
            (_, p) =>
              `Tall bottom block #${i} paragraph ${p + 1}: Multi-line content ensuring this message measures substantially taller than the default estimated row height.`,
          ).join('\n\n')
          ids.push(
            seed.insertMessage(
              'bot-virtual-1200',
              {
                kind: 'assistant',
                text: `### Tall Bottom Turn #${i}\n\n${paragraphs}`,
                thinking: '',
                streaming: false,
                at,
              },
              at,
            ),
          )
        } else if (i % 10 === 0) {
          // Variable-height long Markdown block.
          ids.push(
            seed.insertMessage(
              'bot-virtual-1200',
              {
                kind: 'assistant',
                text: `### Section #${i}\n\nLonger markdown message #${i} with multiple lines.\n\n- Bullet A for #${i}\n- Bullet B for #${i}\n\n\`\`\`ts\nexport const turn_${i} = ${i}\n\`\`\``,
                thinking: `Hidden reasoning for turn ${i}`,
                streaming: false,
                at,
              },
              at,
            ),
          )
        } else if (i % 2 === 1) {
          ids.push(seed.insertMessage('bot-virtual-1200', { kind: 'user', text: `User turn #${i}`, at }, at))
        } else {
          ids.push(
            seed.insertMessage(
              'bot-virtual-1200',
              { kind: 'assistant', text: `Assistant turn #${i}`, thinking: '', streaming: false, at },
              at,
            ),
          )
        }
      }
      seed.pinMessage('bot-virtual-1200', ids[24], { kind: 'user' }, 1_700_000_030_000)
    } finally {
      seed.close()
    }

    const oldSearchId = String(ids[14]) // #15 (unloaded initially)
    const oldPinId = String(ids[24]) // #25 (unloaded initially)
    const loadedUnmountedSearchId = String(ids[949]) // #950 (loaded after 2 prepends, unmounted when at bottom)
    const firstInitialId = String(ids[TOTAL_MESSAGES - BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE]) // #1101
    const latestInitialId = String(ids[TOTAL_MESSAGES - 1]) // #1200

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, ai.url, 'stand-in')

    const botsPage = await openBotsWindow(app)
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-virtual-1200"]').click()

    const transcript = botsPage.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })

    // 1. Bounded rendered DOM on initial page (100 loaded, tool #1195 hidden -> 99 visible).
    const initialRendered = await transcript.locator('[data-message-id]').count()
    expect(initialRendered).toBeGreaterThan(0)
    expect(initialRendered).toBeLessThan(50)

    // 2. Scroll to top -> #1101 mounts, tag node, prepend 3 older pages (up to ~400 loaded messages) -> DOM remains strictly bounded!
    await transcript.evaluate((el) => {
      el.scrollTop = 0
    })
    await transcript.locator(`[data-message-id="${firstInitialId}"]`).waitFor({ state: 'visible' })
    await transcript.evaluate((el, anchorId) => {
      ;(window as unknown as { __vAnchor?: Element | null }).__vAnchor = el.querySelector(
        `[data-message-id="${anchorId}"]`,
      )
    }, firstInitialId)

    await botsPage.getByTestId('bot-load-older-btn').click()
    await expect.poll(async () => Number(await transcript.getAttribute('data-loaded-count'))).toBeGreaterThanOrEqual(198)

    const afterPrepend1 = await transcript.evaluate((el, anchorId) => {
      const node = el.querySelector(`[data-message-id="${anchorId}"]`)
      return {
        sameNode: node !== null && node === (window as unknown as { __vAnchor?: Element | null }).__vAnchor,
        scrollTop: el.scrollTop,
        renderedCount: el.querySelectorAll('[data-message-id]').length,
      }
    }, firstInitialId)
    expect(afterPrepend1.sameNode).toBe(true)
    expect(afterPrepend1.scrollTop).toBeGreaterThan(200)
    expect(afterPrepend1.renderedCount).toBeLessThan(50)

    // Load two more older pages (~400 visible items loaded) and verify DOM stays bounded at top and bottom!
    for (const expectedMin of [298, 398]) {
      await transcript.evaluate((el) => {
        el.scrollTop = 0
      })
      await botsPage.getByTestId('bot-load-older-btn').click()
      await expect
        .poll(async () => Number(await transcript.getAttribute('data-loaded-count')))
        .toBeGreaterThanOrEqual(expectedMin)
    }

    const loadedCount400 = Number(await transcript.getAttribute('data-loaded-count'))
    expect(loadedCount400).toBeGreaterThanOrEqual(398)
    expect(await transcript.locator('[data-message-id]').count()).toBeLessThan(50)

    // Scroll back to bottom -> latest tall message #1200 mounts, measures, and lands at true bottom (distanceFromBottom <= 4)!
    await botsPage.getByTestId('bot-scroll-bottom').click()
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    await expect
      .poll(() =>
        transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
      )
      .toBeLessThanOrEqual(4)
    expect(await transcript.locator('[data-message-id]').count()).toBeLessThan(50)

    // 3. Search jump to a LOADED-BUT-UNMOUNTED message (#950) inside the 400-item virtualized list!
    expect(await transcript.locator(`[data-message-id="${loadedUnmountedSearchId}"]`).count()).toBe(0)
    await botsPage.getByTestId('bot-search-toggle').click()
    await botsPage.getByTestId('bot-search-input').fill('VIRT_SEARCH_LOADED_950')
    await botsPage.getByTestId('bot-search-result').first().click()
    const jumpedLoaded = transcript.locator(`[data-message-id="${loadedUnmountedSearchId}"]`)
    await jumpedLoaded.waitFor({ state: 'visible' })
    await expect
      .poll(() => jumpedLoaded.evaluate((el) => el.classList.contains('og-bots__row--highlight')))
      .toBe(true)

    // Return to bottom and toggle "Show thinking & tool calls" -> hidden tool #1195 appears and expands cleanly.
    await botsPage.getByTestId('bot-scroll-bottom').click()
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    await botsPage.getByTestId('bot-toggle-traces').click()
    const toolRow = transcript.getByTestId('bot-tool').first()
    await toolRow.waitFor({ state: 'visible' })
    await toolRow.locator('.og-chat__tool-head').click()
    await toolRow.getByTestId('bot-tool-output').waitFor({ state: 'visible' })
    await botsPage.getByTestId('bot-toggle-traces').click()

    // 4. Streaming: send prompt, pause mid-stream, tag existing bubble #1200, queue a follow-up, scroll up, release stream!
    await botsPage.getByTestId('bot-scroll-bottom').click().catch(() => undefined)
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    await transcript.evaluate((el, id) => {
      ;(window as unknown as { __existingBubble?: Element | null }).__existingBubble = el.querySelector(
        `[data-message-id="${id}"]`,
      )
    }, latestInitialId)

    await botsPage.getByTestId('bot-input').fill('Start controlled stream')
    await botsPage.getByTestId('bot-send').click()
    await ai.waitForFirstStreamChunk()

    // Mid-stream: cheap streaming text is visible, existing bubble #1200 was NOT remounted!
    await transcript.getByTestId('markdown-streaming').waitFor({ state: 'visible' })
    const sameDuringStream = await transcript.evaluate((el, id) => {
      const cur = el.querySelector(`[data-message-id="${id}"]`)
      return cur !== null && cur === (window as unknown as { __existingBubble?: Element | null }).__existingBubble
    }, latestInitialId)
    expect(sameDuringStream).toBe(true)

    // Queue a follow-up while streaming -> queued dock & composer remain intact!
    await botsPage.getByTestId('bot-input').fill('Queued while streaming')
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-queued').waitFor({ state: 'visible' })
    expect(await botsPage.getByTestId('bot-queued-item').count()).toBe(1)

    // Scroll up mid-stream to read older messages -> streaming completion must NOT yank scrollTop back to bottom!
    const scrolledUpTop = await transcript.evaluate((el) => {
      const target = Math.max(0, el.scrollTop - 1200)
      el.scrollTop = target
      return el.scrollTop
    })
    await botsPage.getByTestId('bot-scroll-bottom').waitFor({ state: 'visible' })

    ai.releaseStreamRest()

    // Wait for both the streamed turn and queued follow-up to finish (queued dock clears).
    await expect.poll(() => botsPage.getByTestId('bot-queued').count()).toBe(0)

    // User was NOT yanked to bottom!
    const scrollAfterStream = await transcript.evaluate((el) => ({
      scrollTop: el.scrollTop,
      distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
    }))
    expect(Math.abs(scrollAfterStream.scrollTop - scrolledUpTop)).toBeLessThan(150)
    expect(scrollAfterStream.distanceFromBottom).toBeGreaterThan(400)

    // Now click scroll-to-bottom and verify exact settled Markdown output (heading, bold, code block + copy button)!
    await botsPage.getByTestId('bot-scroll-bottom').click()
    const settledStreamBubble = transcript
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'STREAM_FINAL_SENTINEL' })
    await settledStreamBubble.waitFor({ state: 'visible' })
    expect(await settledStreamBubble.locator('h2').textContent()).toBe('Streamed Summary')
    expect(await settledStreamBubble.locator('strong').textContent()).toBe('exact bold')
    expect(await settledStreamBubble.getByTestId('markdown-code-copy').count()).toBe(1)
    expect(await transcript.getByText('Queued follow-up handled cleanly.').count()).toBeGreaterThanOrEqual(1)

    // 5. Search & pin jump to UNLOADED far-older messages (#15 and #25) across 1,200-message DB.
    await botsPage.getByTestId('bot-search-toggle').click()
    await botsPage.getByTestId('bot-search-input').fill('VIRT_SEARCH_OLD_15')
    await botsPage.getByTestId('bot-search-result').first().click()
    const jumpedOldSearch = transcript.locator(`[data-message-id="${oldSearchId}"]`)
    await jumpedOldSearch.waitFor({ state: 'visible' })
    await expect
      .poll(() => jumpedOldSearch.evaluate((el) => el.classList.contains('og-bots__row--highlight')))
      .toBe(true)

    await botsPage.getByTestId('bot-pinned-bar').click()
    await botsPage.getByTestId('bot-pinned-item-jump').first().click()
    const jumpedOldPin = transcript.locator(`[data-message-id="${oldPinId}"]`)
    await jumpedOldPin.waitFor({ state: 'visible' })
    await expect
      .poll(() => jumpedOldPin.evaluate((el) => el.classList.contains('og-bots__row--highlight')))
      .toBe(true)
  })

  test('scrolls smoothly through tall messages and overflowing tool rows without clamping jumps or compositing bleed', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-virtual-scroll-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const dbPath = path.join(userDataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let latestId = ''
    try {
      seed.insertBot({
        id: 'bot-virtual-scroll',
        name: 'Smooth Scroll Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests desktop virtualized scroll stability across tall messages and overflowing tool cards.',
        model: null,
        reasoningEffort: null,
        settings: { ...defaultBotSettings(), showThinkingAndTools: true },
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Done.',
        lastMessageAt: 1_700_000_500_000,
        unread: 0,
      })

      let ts = 1_700_000_001_000
      for (let i = 1; i <= 35; i++) {
        seed.insertMessage(
          'bot-virtual-scroll',
          { kind: i % 2 ? 'user' : 'assistant', text: `Earlier message #${i}`, thinking: '', streaming: false, at: ts++ },
          ts,
        )
      }
      const tallBody = Array.from(
        { length: 22 },
        (_, p) =>
          `### Tall Section ${p + 1}\n\n- Detailed bullet ${p + 1} with \`code_${p}\` and verification notes.`,
      ).join('\n\n')
      seed.insertMessage(
        'bot-virtual-scroll',
        { kind: 'assistant', text: tallBody, thinking: 'Reasoning trace', thinkingDurationMs: 2200, streaming: false, at: ts++ },
        ts,
      )
      seed.insertMessage(
        'bot-virtual-scroll',
        { kind: 'user', text: 'Follow-up question after tall response', at: ts++ },
        ts,
      )
      const medBody = Array.from(
        { length: 4 },
        (_, p) => `### Step ${p + 1}\n\n- Bullet A for step ${p + 1}\n- Bullet B for step ${p + 1}`,
      ).join('\n\n')
      seed.insertMessage(
        'bot-virtual-scroll',
        { kind: 'assistant', text: medBody, thinking: 'More reasoning', thinkingDurationMs: 4400, streaming: false, at: ts++ },
        ts,
      )
      // 38 overflowing ToolItems at the tail so scrolling upward mounts short unmeasured rows near bottom
      // and scrolling downward unmounts the tall message simultaneously with mounting ToolItems.
      for (let t = 1; t <= 38; t++) {
        seed.insertMessage(
          'bot-virtual-scroll',
          {
            kind: 'tool',
            id: `tool-tail-${t}`,
            name: 'bash',
            summary: `very-long-command-that-overflows-the-tool-header-summary-width-and-tests-async-overflow-measurement-step-${t}-src/components/chat/deep/file.ts`,
            status: 'done',
            output: 'ok',
            at: ts++,
          },
          ts,
        )
      }
      const id = seed.insertMessage(
        'bot-virtual-scroll',
        { kind: 'assistant', text: 'Done.', thinking: '', streaming: false, at: ts++ },
        ts,
      )
      latestId = String(id)
    } finally {
      seed.close()
    }

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app)
    await botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-virtual-scroll"]').click()

    const transcript = botsPage.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestId}"]`).waitFor({ state: 'visible' })

    // Verify Desktop stacking isolation, paint clipping, scoped spacer vars, and async tool overflow tooltip.
    const layoutChecks = await botsPage.evaluate(() => {
      const controls = document.querySelector<HTMLElement>('.og-chat__controls')
      const body = document.querySelector<HTMLElement>('.og-chat__body')
      const wrap = document.querySelector<HTMLElement>('.og-chat__transcript-wrap')
      const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
      if (!controls || !body || !wrap || !vlist) return null
      const controlsStyle = getComputedStyle(controls)
      const bodyStyle = getComputedStyle(body)
      const wrapStyle = getComputedStyle(wrap)
      return {
        controlsZ: Number(controlsStyle.zIndex),
        controlsIsolation: controlsStyle.isolation,
        bodyZ: Number(bodyStyle.zIndex),
        bodyOverflow: bodyStyle.overflow,
        bodyContain: bodyStyle.contain,
        wrapOverflow: wrapStyle.overflow,
        wrapContain: wrapStyle.contain,
        vlistTop: Number.parseInt(vlist.style.getPropertyValue('--og-vlist-bots-top') || '0', 10),
        docRootTop: document.documentElement.style.getPropertyValue('--og-vlist-bots-top'),
      }
    })
    expect(layoutChecks).not.toBeNull()
    expect(layoutChecks!.controlsZ).toBeGreaterThan(layoutChecks!.bodyZ)
    expect(layoutChecks!.controlsIsolation).toBe('isolate')
    expect(layoutChecks!.bodyOverflow).toBe('hidden')
    expect(layoutChecks!.bodyContain).toContain('paint')
    expect(layoutChecks!.wrapOverflow).toBe('hidden')
    expect(layoutChecks!.wrapContain).toContain('paint')
    expect(layoutChecks!.vlistTop).toBeGreaterThan(0)
    expect(layoutChecks!.docRootTop).toBe('')

    // Overflowing tool summary tooltip still populates asynchronously via useEffect.
    await expect
      .poll(() => transcript.getByTestId('bot-tool-summary').last().getAttribute('data-tip'))
      .toContain('very-long-command-that-overflows')

    // Scroll up 22 steps across the tall message, then back down 24 steps so the tall message unmounts
    // while overflowing ToolItems mount near the bottom. Verify zero anchor drift on both frames.
    const steps = [
      ...Array.from({ length: 22 }, () => -200),
      ...Array.from({ length: 24 }, () => 200),
    ]
    let rangeTransitions = 0
    for (const deltaY of steps) {
      const check = await transcript.evaluate(async (el, delta) => {
        const scrollerRect = el.getBoundingClientRect()
        const rows = Array.from(el.querySelectorAll<HTMLElement>('.og-vlist__item[data-vlist-key]'))
        const anchorEl = rows.find((row) => {
          const rect = row.getBoundingClientRect()
          return rect.bottom > scrollerRect.top + 4 && rect.top < scrollerRect.bottom - 4
        })
        const anchorKey = anchorEl?.dataset.vlistKey ?? null
        const offsetBefore = anchorEl ? anchorEl.getBoundingClientRect().top - scrollerRect.top : null
        const beforeTop = el.scrollTop
        const targetTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, beforeTop + delta))
        const appliedDelta = targetTop - beforeTop
        const firstBefore = rows[0]?.dataset.vlistKey
        const lastBefore = rows.at(-1)?.dataset.vlistKey

        el.scrollTop = targetTop
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
        const f1Anchor = anchorKey
          ? el.querySelector<HTMLElement>(`.og-vlist__item[data-vlist-key="${anchorKey}"]`)
          : null
        const f1Offset = f1Anchor ? f1Anchor.getBoundingClientRect().top - el.getBoundingClientRect().top : null
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
        const f2Anchor = anchorKey
          ? el.querySelector<HTMLElement>(`.og-vlist__item[data-vlist-key="${anchorKey}"]`)
          : null
        const f2Offset = f2Anchor ? f2Anchor.getBoundingClientRect().top - el.getBoundingClientRect().top : null
        const rowsAfter = Array.from(el.querySelectorAll<HTMLElement>('.og-vlist__item[data-vlist-key]'))
        const expectedOffset = offsetBefore !== null ? offsetBefore - appliedDelta : null
        return {
          f1Drift: expectedOffset !== null && f1Offset !== null ? Math.abs(f1Offset - expectedOffset) : 0,
          f2Drift: expectedOffset !== null && f2Offset !== null ? Math.abs(f2Offset - expectedOffset) : 0,
          rangeChanged:
            rowsAfter[0]?.dataset.vlistKey !== firstBefore || rowsAfter.at(-1)?.dataset.vlistKey !== lastBefore,
        }
      }, deltaY)
      if (check.rangeChanged) rangeTransitions++
      expect(check.f1Drift).toBeLessThan(8)
      expect(check.f2Drift).toBeLessThan(8)
    }
    expect(rangeTransitions).toBeGreaterThanOrEqual(10)
  })
})
