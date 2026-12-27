import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, releaseDataFolder, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

interface StandInRequest {
  messages?: Array<{ role?: string; content?: unknown }>
}

async function startActivityStateStandInAi() {
  let reqNum = 0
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
      reqNum++
      const body = JSON.parse(raw) as StandInRequest
      const messages = body.messages ?? []
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')
      const lastUserText = JSON.stringify(lastUser?.content ?? '')
      const isToolContinuation = messages.at(-1)?.role === 'tool'

      // Failed AI request so the exchange entry itself has ok: false and matches filter + Errors only.
      if (lastUserText.includes('FORCE_STATE_PROBE_AI_ERROR') && !isToolContinuation) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              message: `state-probe provider failure #${reqNum}`,
              type: 'server_error',
            },
          }),
        )
        return
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' })

      // Batch failed mutating tool calls so Bots scope has many scrollable, expandable error rows.
      if (lastUserText.includes('SEED_BATCH_PROBE_ERRORS') && !isToolContinuation) {
        const countMatch = lastUserText.match(/COUNT=(\d+)/)
        const count = countMatch ? Number(countMatch[1]) : 28
        const toolCalls = Array.from({ length: count }, (_, idx) => ({
          index: idx,
          id: `call_probe_${reqNum}_${idx + 1}`,
          type: 'function',
          function: {
            name: 'remove_skill',
            arguments: JSON.stringify({ name: `state-probe-missing-${reqNum}-${String(idx + 1).padStart(2, '0')}` }),
          },
        }))
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-batch-${reqNum}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: { role: 'assistant', tool_calls: toolCalls }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-batch-${reqNum}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 150, completion_tokens: 90, total_tokens: 240 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      const replyText = `Stand-in reply #${reqNum} with INSPECTOR_SEARCH_TOKEN and ${'X'.repeat(1600)}`
      res.end(
        [
          `data: ${JSON.stringify({
            id: `chatcmpl-ok-${reqNum}`,
            model: 'stand-in',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', reasoning_content: `Reasoning trace #${reqNum} for state persistence.` },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-ok-${reqNum}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-ok-${reqNum}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 180, completion_tokens: 120, total_tokens: 300 },
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join(''),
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

async function waitForBotSettled(page: LaunchedApp['page'], botId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const res = (await page.evaluate((id) => window.opengit.invoke('bots.open', [id]), botId)) as {
          ok: boolean
          value?: { transcript: { busy: boolean } }
        }
        return Boolean(res.ok && res.value && !res.value.transcript.busy)
      },
      { timeout: 25_000 },
    )
    .toBe(true)
}

describe('Activity log view state preservation across view switches E2E', () => {
  test('preserves Bots scope, bot filter, text filter, Errors only, expanded entry, scroll offset, and open AI Request Inspector across tab switches, handles live appends without scroll yank, and resets on close/clear/profile switch', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-activity-view-state-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# activity state e2e\n')
      f.commit('Initial commit', '2026-12-01T10:00:00Z')
    })

    const ai = await startActivityStateStandInAi()
    cleanups.push(() => ai.close())

    app = await launchApp({ userDataDir, openPath: fixture.dir })
    let { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await configureAi(page, ai.url, 'stand-in', 'openai', '', { reasoning: true })

    // Create two bots so the Bots dropdown has multiple options.
    const createBot = async (name: string, about: string): Promise<string> => {
      const res = (await page.evaluate(
        ([botName, botAbout]) => window.opengit.invoke('bots.create', [{ name: botName, about: botAbout }]),
        [name, about] as const,
      )) as { ok: boolean; value?: { id: string } }
      expect(res.ok).toBe(true)
      return res.value!.id
    }

    const alphaBotId = await createBot('Alpha Bot', 'ALPHA_BOT_MARKER: preserve activity state carefully.')
    const betaBotId = await createBot('Beta Bot', 'BETA_BOT_MARKER: secondary bot for filter testing.')

    // Seed Alpha Bot with 5 failed tool entries, then 1 failed AI exchange (near the top so it stays in view when scrolled up),
    // then 24 more failed tool entries so the list overflows substantially (all matching 'state-probe' & Errors only).
    await page.evaluate(
      (id) => window.opengit.invoke('bots.prompt', [id, 'SEED_BATCH_PROBE_ERRORS COUNT=5']),
      alphaBotId,
    )
    await waitForBotSettled(page, alphaBotId)

    await page.evaluate(
      (id) => window.opengit.invoke('bots.prompt', [id, 'FORCE_STATE_PROBE_AI_ERROR trigger inspectable failed exchange']),
      alphaBotId,
    )
    await waitForBotSettled(page, alphaBotId)

    await page.evaluate(
      (id) => window.opengit.invoke('bots.prompt', [id, 'SEED_BATCH_PROBE_ERRORS COUNT=24']),
      alphaBotId,
    )
    await waitForBotSettled(page, alphaBotId)

    // Seed Beta Bot with 1 failed AI exchange so switching bot filters and clearing Alpha Bot still leaves Beta Bot entries.
    await page.evaluate(
      (id) => window.opengit.invoke('bots.prompt', [id, 'FORCE_STATE_PROBE_AI_ERROR beta entry']),
      betaBotId,
    )
    await waitForBotSettled(page, betaBotId)

    // Open Activity log -> Bots scope.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()

    // Select Alpha Bot, set filter = 'state-probe', toggle Errors only = true.
    const botSelect = page.getByTestId('activity-bot-select')
    await botSelect.waitFor()
    await botSelect.selectOption(alphaBotId)
    expect(await botSelect.inputValue()).toBe(alphaBotId)

    const filterInput = page.getByRole('textbox', { name: 'Filter the activity log' })
    await filterInput.fill('state-probe')

    const errorsOnlyBtn = page.getByTestId('activity-errors-only')
    await errorsOnlyBtn.click()
    expect(await errorsOnlyBtn.getAttribute('aria-pressed')).toBe('true')

    // Confirm we have 29 failed tool entries + 1 failed AI exchange entry = 30 matching rows.
    const rows = page.getByTestId('activity-entry')
    await expect.poll(() => rows.count()).toBe(30)

    // Expand one of the non-AI error rows near the top (row #3).
    const targetRow = rows.nth(2)
    const expandedEntryId = await targetRow.getAttribute('data-entry-id')
    expect(expandedEntryId).toBeTruthy()
    await targetRow.click()
    await page.getByTestId('activity-error-detail').waitFor()

    // Ensure the list overflows and scroll up well away from the bottom (keeping the AI exchange row #6 in viewport).
    const list = page.getByTestId('activity-list')
    const scrollInfo = await list.evaluate((el) => {
      const maxScroll = el.scrollHeight - el.clientHeight
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, maxScroll }
    })
    expect(scrollInfo.maxScroll).toBeGreaterThan(80)

    const chosenScrollTop = Math.min(72, Math.floor(scrollInfo.maxScroll / 3))
    await list.evaluate((el, top) => {
      el.scrollTop = top
      el.dispatchEvent(new Event('scroll'))
    }, chosenScrollTop)
    await expect.poll(() => list.evaluate((el) => Math.round(el.scrollTop))).toBe(chosenScrollTop)

    // Open the AI Request Inspector on Alpha Bot's failed AI exchange row (already in view, so scrollTop stays intact).
    const alphaAiRow = page.locator('[data-testid="activity-entry"][data-ai-exchange-id]').first()
    const alphaExchangeId = await alphaAiRow.getAttribute('data-ai-exchange-id')
    expect(alphaExchangeId).toBeTruthy()
    await alphaAiRow.click()
    await page.getByTestId('ai-exchange-inspector').waitFor()
    expect(Math.abs((await list.evaluate((el) => Math.round(el.scrollTop))) - chosenScrollTop)).toBeLessThanOrEqual(4)

    // Observe the inspector drawer root to prove UI updates never unmount/remount the inspector or flash loading.
    await page.evaluate(() => {
      const drawer = document.querySelector('.og-ai-inspector-drawer')
      const inspectorEl = document.querySelector('[data-testid="ai-exchange-inspector"]')
      const holder = window as unknown as {
        __inspectorEl?: Element | null
        __inspectorDrawerMutations?: number
        __inspectorObserver?: MutationObserver
      }
      holder.__inspectorEl = inspectorEl
      holder.__inspectorDrawerMutations = 0
      holder.__inspectorObserver?.disconnect()
      if (drawer) {
        const observer = new MutationObserver(() => {
          holder.__inspectorDrawerMutations = (holder.__inspectorDrawerMutations ?? 0) + 1
        })
        observer.observe(drawer, { childList: true })
        holder.__inspectorObserver = observer
      }
    })

    // Customize inspector UI state: switch to Raw JSON tab, collapse all, expand only Canonical context card,
    // toggle 'How to read this' legend open, and scroll the inspector body.
    await page.getByRole('radio', { name: 'Raw JSON', exact: true }).click()
    await page.getByTestId('ai-inspector-raw').waitFor()
    await page.getByTestId('ai-inspector-collapse-all').click()

    const rawProviderToggle = page.getByTestId('ai-inspector-raw-provider').locator('.og-ai-inspector__card-toggle')
    const rawCanonicalToggle = page.getByTestId('ai-inspector-raw-canonical').locator('.og-ai-inspector__card-toggle')
    expect(await rawProviderToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await rawCanonicalToggle.getAttribute('aria-expanded')).toBe('false')

    await rawCanonicalToggle.click()
    expect(await rawCanonicalToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await rawProviderToggle.getAttribute('aria-expanded')).toBe('false')

    await page.getByTestId('ai-inspector-help-toggle').click()
    await page.getByTestId('ai-inspector-help-legend').waitFor()

    const inspectorBody = page.getByTestId('ai-inspector-body')
    const inspectorMaxScroll = await inspectorBody.evaluate((el) => el.scrollHeight - el.clientHeight)
    const chosenInspectorScroll = inspectorMaxScroll > 40 ? Math.min(120, Math.floor(inspectorMaxScroll / 2)) : 0
    if (chosenInspectorScroll > 0) {
      await inspectorBody.evaluate((el, top) => {
        el.scrollTop = top
        el.dispatchEvent(new Event('scroll'))
      }, chosenInspectorScroll)
      await expect.poll(() => inspectorBody.evaluate((el) => Math.round(el.scrollTop))).toBe(chosenInspectorScroll)
    }

    // Verify zero inspector remounts / loading flashes across tab switch, collapse all, card expand, help toggle, and scroll.
    const stabilityCheck = await page.evaluate(() => {
      const holder = window as unknown as {
        __inspectorEl?: Element | null
        __inspectorDrawerMutations?: number
        __inspectorObserver?: MutationObserver
      }
      holder.__inspectorObserver?.disconnect()
      return {
        sameElement: document.querySelector('[data-testid="ai-exchange-inspector"]') === holder.__inspectorEl,
        drawerMutations: holder.__inspectorDrawerMutations ?? -1,
      }
    })
    expect(stabilityCheck).toEqual({ sameElement: true, drawerMutations: 0 })

    // Switch away to the repository tab (with inspector still open!) and trigger a new live error entry while away.
    const repoTab = page.locator('[data-tab-id^="repo:"]').first()
    await repoTab.click()
    await page.getByTestId('repo-view').waitFor()
    expect(await page.getByTestId('activity-view').count()).toBe(0)

    await page.evaluate(
      (id) => window.opengit.invoke('bots.prompt', [id, 'SEED_BATCH_PROBE_ERRORS COUNT=1']),
      alphaBotId,
    )
    await waitForBotSettled(page, alphaBotId)

    // Return to Activity log tab -> verify ALL state is restored AND live entry did not yank scroll to bottom.
    await page.getByRole('tab', { name: 'Activity log' }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByTestId('ai-exchange-inspector').waitFor()

    expect(await page.getByRole('radio', { name: 'Bots', exact: true }).getAttribute('aria-checked')).toBe('true')
    expect(await page.getByTestId('activity-bot-select').inputValue()).toBe(alphaBotId)
    expect(await page.getByRole('textbox', { name: 'Filter the activity log' }).inputValue()).toBe('state-probe')
    expect(await page.getByTestId('activity-errors-only').getAttribute('aria-pressed')).toBe('true')

    // New live entry appended while away (30 -> 31 rows) without resetting expanded row or scroll position.
    await expect.poll(() => page.getByTestId('activity-entry').count()).toBe(31)
    expect(await page.getByTestId('activity-error-detail').count()).toBe(1)
    const restoredListTop = await page.getByTestId('activity-list').evaluate((el) => Math.round(el.scrollTop))
    expect(Math.abs(restoredListTop - chosenScrollTop)).toBeLessThanOrEqual(4)

    // Inspector tab, card expansion map, help legend, and body scroll position all restored.
    expect(await page.getByRole('radio', { name: 'Raw JSON', exact: true }).getAttribute('aria-checked')).toBe('true')
    expect(
      await page.getByTestId('ai-inspector-raw-provider').locator('.og-ai-inspector__card-toggle').getAttribute('aria-expanded'),
    ).toBe('false')
    expect(
      await page.getByTestId('ai-inspector-raw-canonical').locator('.og-ai-inspector__card-toggle').getAttribute('aria-expanded'),
    ).toBe('true')
    expect(await page.getByTestId('ai-inspector-help-legend').count()).toBe(1)
    if (chosenInspectorScroll > 0) {
      await expect
        .poll(() => page.getByTestId('ai-inspector-body').evaluate((el) => Math.round(el.scrollTop)))
        .toBeGreaterThanOrEqual(chosenInspectorScroll - 4)
    }

    // Also verify inspector search query accepts sequential typing without remounting/dropping focus and survives tab switches.
    const inspectorSearch = page.getByTestId('ai-inspector-search')
    await page.evaluate(() => {
      const drawer = document.querySelector('.og-ai-inspector-drawer')
      const inspectorEl = document.querySelector('[data-testid="ai-exchange-inspector"]')
      const holder = window as unknown as {
        __inspectorEl?: Element | null
        __inspectorDrawerMutations?: number
        __inspectorObserver?: MutationObserver
      }
      holder.__inspectorEl = inspectorEl
      holder.__inspectorDrawerMutations = 0
      holder.__inspectorObserver?.disconnect()
      if (drawer) {
        const observer = new MutationObserver(() => {
          holder.__inspectorDrawerMutations = (holder.__inspectorDrawerMutations ?? 0) + 1
        })
        observer.observe(drawer, { childList: true })
        holder.__inspectorObserver = observer
      }
    })
    await inspectorSearch.click()
    await inspectorSearch.pressSequentially('ALPHA_BOT_MARKER')
    expect(await inspectorSearch.inputValue()).toBe('ALPHA_BOT_MARKER')
    const typingStability = await page.evaluate(() => {
      const holder = window as unknown as {
        __inspectorEl?: Element | null
        __inspectorDrawerMutations?: number
        __inspectorObserver?: MutationObserver
      }
      holder.__inspectorObserver?.disconnect()
      const input = document.querySelector('[data-testid="ai-inspector-search"]')
      return {
        focused: document.activeElement === input,
        sameElement: document.querySelector('[data-testid="ai-exchange-inspector"]') === holder.__inspectorEl,
        drawerMutations: holder.__inspectorDrawerMutations ?? -1,
      }
    })
    expect(typingStability).toEqual({ focused: true, sameElement: true, drawerMutations: 0 })
    await expect.poll(() => page.getByTestId('ai-inspector-match-count').innerText()).toContain('match')

    await repoTab.click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tab', { name: 'Activity log' }).click()
    await page.getByTestId('ai-exchange-inspector').waitFor()

    expect(await page.getByTestId('ai-inspector-search').inputValue()).toBe('ALPHA_BOT_MARKER')
    expect(await page.getByTestId('ai-inspector-match-count').innerText()).toContain('match')

    // Explicit inspector close persists as closed across tab switches.
    await page.getByTestId('ai-inspector-close').click()
    await expect.poll(() => page.getByTestId('ai-exchange-inspector').count()).toBe(0)

    // While viewing and scrolled up, another live entry arrives and must NOT yank scroll to bottom.
    await page.evaluate(
      (id) => window.opengit.invoke('bots.prompt', [id, 'SEED_BATCH_PROBE_ERRORS COUNT=1']),
      alphaBotId,
    )
    await waitForBotSettled(page, alphaBotId)
    await expect.poll(() => page.getByTestId('activity-entry').count()).toBe(32)
    const afterLiveTop = await page.getByTestId('activity-list').evaluate((el) => Math.round(el.scrollTop))
    expect(Math.abs(afterLiveTop - chosenScrollTop)).toBeLessThanOrEqual(4)

    await repoTab.click()
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tab', { name: 'Activity log' }).click()
    await page.getByTestId('activity-view').waitFor()
    expect(await page.getByTestId('ai-exchange-inspector').count()).toBe(0)
    const afterReopenTop = await page.getByTestId('activity-list').evaluate((el) => Math.round(el.scrollTop))
    expect(Math.abs(afterReopenTop - chosenScrollTop)).toBeLessThanOrEqual(4)

    // Clearing Alpha Bot's log clears stale expanded state and falls back selectedBotId while keeping scope/filter/Errors only.
    await page.getByTestId('activity-clear').click()
    await expect.poll(() => page.getByTestId('activity-bot-select').inputValue()).toBe('')
    expect(await page.getByTestId('activity-error-detail').count()).toBe(0)
    expect(await page.getByRole('radio', { name: 'Bots', exact: true }).getAttribute('aria-checked')).toBe('true')
    expect(await page.getByRole('textbox', { name: 'Filter the activity log' }).inputValue()).toBe('state-probe')
    expect(await page.getByTestId('activity-errors-only').getAttribute('aria-pressed')).toBe('true')
    // Beta Bot's failed AI exchange remains visible under All bots.
    await expect.poll(() => page.locator('[data-testid="activity-entry"][data-ai-exchange-id]').count()).toBe(1)

    // Open Beta Bot's exchange, then clear all bots -> inspector closes and log clears.
    await page.locator('[data-testid="activity-entry"][data-ai-exchange-id]').first().click()
    await page.getByTestId('ai-exchange-inspector').waitFor()
    await page.getByTestId('ai-inspector-close').click()
    await page.getByTestId('activity-clear').click()
    await page.getByText('Nothing in the log yet').waitFor()

    // Profile isolation: create a second profile and launch in it -> Activity view starts clean with no leaked state.
    const createProfileRes = (await page.evaluate(() =>
      window.opengit.invoke('app.createProfile', [
        { name: 'Work', authorName: 'Ada Lovelace', email: 'ada@example.com', syncGitconfig: false },
      ]),
    )) as { ok: boolean }
    expect(createProfileRes.ok).toBe(true)

    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ userDataDir, profile: 'work' })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()

    expect(await page.getByRole('radio', { name: 'Application', exact: true }).getAttribute('aria-checked')).toBe('true')
    expect(await page.getByRole('textbox', { name: 'Filter the activity log' }).inputValue()).toBe('')
    expect(await page.getByTestId('activity-errors-only').getAttribute('aria-pressed')).toBe('false')
    expect(await page.getByTestId('ai-exchange-inspector').count()).toBe(0)
    expect(await page.getByTestId('activity-error-detail').count()).toBe(0)
  }, 90_000)
})
