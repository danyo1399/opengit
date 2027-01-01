import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { configureAi, launchApp, openBotsWindow, releaseDataFolder, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface StandInTurn {
  messages: Array<{ role?: string; content?: unknown }>
  stream?: boolean
}

const INSPECTOR_RESPONSE_REQUEST_ID = 'E2E_INSPECTOR_RESPONSE_ID'
const INSPECTOR_FORBIDDEN_COOKIE = 'E2E_FORBIDDEN_COOKIE=do-not-store'
const INSPECTOR_FORBIDDEN_AUTHORIZATION = 'E2E_FORBIDDEN_AUTHORIZATION'

async function expandCapturedHttpHeaders(page: LaunchedApp['page']): Promise<string> {
  const card = page.getByTestId('ai-inspector-http-headers')
  await card.waitFor()
  await expect.poll(() => card.getAttribute('data-state')).toBe('captured')
  const toggle = card.locator('.og-ai-inspector__card-toggle')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
  const attempt = card.locator('[data-testid^="ai-inspector-http-attempt-"]').first()
  await attempt.waitFor()
  const requestText = await attempt.locator('pre').nth(0).innerText()
  const responseText = await attempt.locator('pre').nth(1).innerText()
  expect(requestText).toContain('content-type')
  expect(responseText).toContain('x-request-id')
  expect(responseText).toContain(INSPECTOR_RESPONSE_REQUEST_ID)
  const text = await card.innerText()
  expect(text).not.toContain('set-cookie')
  expect(text).not.toContain('authorization')
  expect(text).not.toContain(INSPECTOR_FORBIDDEN_COOKIE)
  expect(text).not.toContain(INSPECTOR_FORBIDDEN_AUTHORIZATION)
  return text
}

async function startInspectorStandInAi() {
  let requestCount = 0
  const longResponseTail = `E2E_LONG_BODY_${'Z'.repeat(2400)}_E2E_FULL_RESPONSE_END`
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
      requestCount++
      const body = JSON.parse(raw) as StandInTurn
      const messages = body.messages ?? []
      const serializedAll = JSON.stringify(messages)
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')
      const lastUserText = JSON.stringify(lastUser?.content ?? '')
      const hasToolResult = messages.some((m) => m.role === 'tool')

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-request-id': INSPECTOR_RESPONSE_REQUEST_ID,
        'set-cookie': INSPECTOR_FORBIDDEN_COOKIE,
        authorization: INSPECTOR_FORBIDDEN_AUTHORIZATION,
      })

      // Handle compaction summarization helper calls
      if (serializedAll.includes('<conversation>') || serializedAll.includes('context summarization assistant')) {
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-e2e-compact-${requestCount}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: '## Goal\nE2E compacted summary.\n\n## Critical Context\n- Preserved inspector turn.' },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-e2e-compact-${requestCount}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 180, completion_tokens: 32, total_tokens: 212 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      if (lastUserText.includes('MULTI_STEP_INSPECTOR_TURN') && !hasToolResult) {
        res.end(
          [
            `data: ${JSON.stringify({
              id: 'chatcmpl-e2e-step1',
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', reasoning_content: 'E2E_THINKING_STEP1: checking rules first.' },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'chatcmpl-e2e-step1',
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_e2e_rules_1',
                        type: 'function',
                        function: { name: 'list_rules', arguments: JSON.stringify({ query: 'architecture' }) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'chatcmpl-e2e-step1',
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 320, completion_tokens: 48, total_tokens: 368 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      const replyText = lastUserText.includes('MULTI_STEP_INSPECTOR_TURN')
        ? `Multi-step answer ready: ${longResponseTail}`
        : `Simple reply #${requestCount}`

      res.end(
        [
          `data: ${JSON.stringify({
            id: `chatcmpl-e2e-${requestCount}`,
            model: 'stand-in',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', reasoning_content: 'E2E_THINKING_STEP2: synthesizing final answer.' },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-e2e-${requestCount}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-e2e-${requestCount}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 410, completion_tokens: 180, total_tokens: 590 },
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
    longResponseTail,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Bots AI request/response recording and activity-log inspector E2E', () => {
  test('records multi-step bot turn untruncated, opens inspector with structured/raw views, respects preference toggle, survives restart, and clears on log clear', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-ai-inspector-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const attachmentFile = path.join(userDataDir, 'context-note.txt')
    await fs.writeFile(attachmentFile, 'E2E_ATTACHMENT_BODY_TOKEN: keep modules cohesive.')

    const ai = await startInspectorStandInAi()
    cleanups.push(() => ai.close())

    const consoleErrors: string[] = []
    const cspViolations: string[] = []
    const captureDiagnostics = (targetPage: LaunchedApp['page']) => {
      targetPage.on('console', (message) => {
        if (message.type() !== 'error') return
        consoleErrors.push(message.text())
        if (/content security policy|\bcsp\b/i.test(message.text())) cspViolations.push(message.text())
      })
      targetPage.on('pageerror', (error) => consoleErrors.push(error.message))
    }

    app = await launchApp({ userDataDir })
    let { page } = app
    captureDiagnostics(page)
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, ai.url, 'stand-in', 'openai', '', { reasoning: true })

    // Create a bot with a unique profile marker
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    captureDiagnostics(botsPage)
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('Trace Bot')
    await dialog.getByLabel('About').fill('E2E_PROFILE_MARKER: inspect prompt composition thoroughly.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Trace Bot').waitFor()

    const botListRes = (await page.evaluate(() => window.opengit.invoke('bots.list', []))) as {
      ok: boolean
      value?: { bots: Array<{ id: string; name: string }> }
    }
    const botId = botListRes.ok ? botListRes.value?.bots.find((b) => b.name === 'Trace Bot')?.id : undefined
    expect(botId).toBeTruthy()

    // Send a multi-step prompt with a text attachment (creates <attachments-manifest> + inline <file>)
    await page.evaluate(
      ([id, filePath]) =>
        window.opengit.invoke('bots.prompt', [
          id,
          'MULTI_STEP_INSPECTOR_TURN please check rules and summarize',
          { attachments: [{ path: filePath }] },
        ]),
      [botId!, attachmentFile] as const,
    )

    // Wait for the multi-step turn's final response to appear in the transcript and verify no wrapper leaks into UI bubbles
    await botsPage.getByTestId('bot-transcript').getByText('E2E_FULL_RESPONSE_END').waitFor({ timeout: 20_000 })
    const transcriptText = await botsPage.getByTestId('bot-transcript').innerText()
    expect(transcriptText).toContain('MULTI_STEP_INSPECTOR_TURN please check rules and summarize')
    expect(transcriptText).not.toContain('[Message from ')

    // Open Activity log -> Bots scope
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()

    const aiRows = page.locator('[data-testid="activity-entry"][data-ai-exchange-id]')
    await expect.poll(() => aiRows.count()).toBe(2)
    expect(await aiRows.first().innerText()).toContain('Trace Bot')
    expect(await aiRows.first().innerText()).toContain('Chat')
    expect(await aiRows.first().innerText()).toContain('HTTP 200')

    // Click first exchange row -> opens inspector showing Triggered by (user prompt), New in this request, help legend, Request + Response
    await aiRows.first().click()
    await page.getByTestId('ai-exchange-inspector').waitFor()
    const initialExchangeId = await aiRows.first().getAttribute('data-ai-exchange-id')
    expect(initialExchangeId).toBeTruthy()
    const initialHeaderText = await expandCapturedHttpHeaders(page)

    const overviewText = await page.getByTestId('ai-inspector-overview').innerText()
    expect(overviewText).toContain('Trace Bot')
    expect(overviewText).toContain('stand-in')
    expect(overviewText).toContain('#1: 200')

    // Triggered by card for request 1: User prompt with wrappers & jump action
    const triggerStep1 = page.getByTestId('ai-inspector-triggered-by')
    expect(await triggerStep1.getAttribute('data-trigger-kind')).toBe('user')
    const triggerStep1Text = await triggerStep1.innerText()
    expect(triggerStep1Text).toContain('User prompt')
    expect(triggerStep1Text).toContain('MULTI_STEP_INSPECTOR_TURN')
    expect(triggerStep1Text).toContain('Attachments manifest')
    expect(triggerStep1Text).toContain('Origin wrapper')
    expect(triggerStep1Text).not.toContain('[Message from ')
    expect(await page.getByTestId('ai-inspector-trigger-origin').count()).toBe(0)
    expect(await page.getByTestId('ai-inspector-jump-trigger').innerText()).toContain('Jump to message #1')
    expect(await page.getByTestId('ai-inspector-new-badge').count()).toBe(1)

    // Inline help legend explains request model clearly
    await page.getByTestId('ai-inspector-help-toggle').click()
    const helpText = await page.getByTestId('ai-inspector-help-legend').innerText()
    expect(helpText).toContain('One entry = one provider API request')
    expect(helpText).toContain('compactionSummary')
    expect(helpText).toContain('chars ÷ 4')
    expect(helpText).toContain('Response → Usage')
    await page.getByTestId('ai-inspector-help-toggle').click()
    expect(await page.getByTestId('ai-inspector-help-legend').count()).toBe(0)

    const requestText = await page.getByTestId('ai-inspector-request').innerText()
    expect(requestText).toContain('AGENTS.md')
    expect(requestText).toContain('E2E_PROFILE_MARKER: inspect prompt composition thoroughly.')
    expect(requestText).toContain('list_rules')
    expect(requestText).toContain('Attachments manifest')
    expect(requestText).toContain('Origin wrapper')
    expect(requestText).toContain('[Message from the user:]')
    expect(requestText).toContain('User text')
    expect(requestText).toContain('E2E_ATTACHMENT_BODY_TOKEN: keep modules cohesive.')

    // Search inside inspector highlights matches
    await page.getByTestId('ai-inspector-search').fill('E2E_PROFILE_MARKER')
    await expect.poll(() => page.getByTestId('ai-inspector-match-count').innerText()).toContain('match')
    await page.getByTestId('ai-inspector-search').fill('')

    // Response tab: thinking, tool call with arguments, usage, stop reason
    await page.getByRole('radio', { name: 'Response', exact: true }).click()
    const responseStep1 = await page.getByTestId('ai-inspector-response').innerText()
    expect(responseStep1).toContain('E2E_THINKING_STEP1: checking rules first.')
    expect(responseStep1).toContain('list_rules')
    expect(responseStep1).toContain('"query": "architecture"')
    expect(responseStep1).toContain('toolUse')

    // Raw JSON tab + Copy JSON
    await page.getByRole('radio', { name: 'Raw JSON', exact: true }).click()
    const rawStep1 = await page.getByTestId('ai-inspector-raw').innerText()
    expect(rawStep1).toContain('Exact provider request payload (before_provider_request)')
    expect(rawStep1).toContain('Canonical full request context (context_with_system)')
    expect(rawStep1).toContain('E2E_PROFILE_MARKER')

    await page.getByTestId('ai-inspector-copy-json').click()
    await page.getByText('Exchange JSON copied').waitFor()
    await expect
      .poll(async () => {
        const res = (await page.evaluate(() => window.opengit.invoke('app.readClipboardText', []))) as {
          ok: boolean
          value?: string
        }
        return res.ok ? (res.value ?? '') : ''
      })
      .toContain('E2E_PROFILE_MARKER')

    // Close inspector with Escape and open step 2 to confirm tool continuation trigger, earlier context collapse/expand/search, jump, and untruncated long response
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByTestId('ai-exchange-inspector').count()).toBe(0)

    await aiRows.nth(1).click()
    await page.getByTestId('ai-exchange-inspector').waitFor()

    // Request 2 Triggered by card: tool continuation with list_rules & call_e2e_rules_1
    const triggerStep2 = page.getByTestId('ai-inspector-triggered-by')
    expect(await triggerStep2.getAttribute('data-trigger-kind')).toBe('tool_result')
    const triggerStep2Text = await triggerStep2.innerText()
    expect(triggerStep2Text).toContain('Tool continuation')
    expect(triggerStep2Text).toContain('list_rules')
    expect(triggerStep2Text).toContain('call_e2e_rules_1')
    expect(await page.getByTestId('ai-inspector-jump-trigger').innerText()).toContain('Jump to message #3')

    // Earlier context (2 messages) collapsed by default; new toolResult message #3 visible with New in this request badge
    const earlierToggle = page.getByTestId('ai-inspector-earlier-context-toggle')
    expect(await earlierToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await earlierToggle.innerText()).toContain('Earlier context (2 messages)')
    expect(await page.getByTestId('ai-inspector-earlier-list').count()).toBe(0)
    expect(await page.getByTestId('ai-inspector-message-2').innerText()).toContain('New in this request')
    expect(await page.getByTestId('ai-inspector-message-2').innerText()).toContain('No saved rules matched "architecture".')

    // Searching historical user prompt text auto-expands earlier context and shows match breakdown
    await page.getByTestId('ai-inspector-search').fill('MULTI_STEP_INSPECTOR_TURN')
    await expect.poll(() => page.getByTestId('ai-inspector-earlier-list').count()).toBe(1)
    expect(await page.getByTestId('ai-inspector-match-count').innerText()).toContain('earlier')
    expect(await page.getByTestId('ai-inspector-message-0').innerText()).toContain('Earlier context')
    await page.getByTestId('ai-inspector-search').fill('')
    expect(await page.getByTestId('ai-inspector-earlier-list').count()).toBe(0)

    // Manual expand/collapse of earlier context
    await earlierToggle.click()
    expect(await earlierToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await page.getByTestId('ai-inspector-message-0').innerText()).toContain('MULTI_STEP_INSPECTOR_TURN')
    await earlierToggle.click()
    expect(await earlierToggle.getAttribute('aria-expanded')).toBe('false')

    // Response tab + Jump to message #3 switches back to Request tab and highlights message #3
    await page.getByRole('radio', { name: 'Response', exact: true }).click()
    const responseStep2 = await page.getByTestId('ai-inspector-response').innerText()
    expect(responseStep2).toContain('E2E_THINKING_STEP2: synthesizing final answer.')
    expect(responseStep2).toContain(ai.longResponseTail)
    expect(responseStep2.toLowerCase()).toContain('tool results visible in transcript')
    expect(responseStep2).toContain('No saved rules matched "architecture".')

    await page.getByTestId('ai-inspector-jump-trigger').click()
    await page.getByTestId('ai-inspector-request').waitFor()
    expect(await page.getByTestId('ai-inspector-message-2').isVisible()).toBe(true)
    await page.keyboard.press('Escape')

    // Trigger manual compaction and verify Compaction source shows helper trigger card (no chat user prompt)
    await page.evaluate(
      (id) => window.opengit.invoke('bots.compact', [id, 'Focus on E2E inspector verification.']),
      botId!,
    )
    await expect.poll(() => aiRows.count()).toBe(3)
    expect(await aiRows.nth(2).innerText()).toContain('Compaction')
    await aiRows.nth(2).click()
    await page.getByTestId('ai-exchange-inspector').waitFor()
    expect(await page.getByTestId('ai-inspector-source').innerText()).toContain('Compaction')
    expect(await page.getByTestId('ai-inspector-triggered-by').getAttribute('data-trigger-kind')).toBe('compaction')
    expect(await page.getByTestId('ai-inspector-triggered-by').innerText()).toContain('Compaction summarization')
    expect(await page.getByTestId('ai-inspector-triggered-by').innerText()).toContain('Focus on E2E inspector verification.')
    expect(await page.getByTestId('ai-inspector-no-trigger-message').innerText()).toContain('No chat user prompt')
    await page.keyboard.press('Escape')

    // Toggle preference off in Preferences › Bots › Diagnostics -> new turn does NOT record a 3rd exchange
    await page.getByRole('button', { name: 'Preferences' }).first().click()
    await page.getByRole('button', { name: 'Bots', exact: true }).click()
    await page.getByRole('tab', { name: 'Diagnostics', exact: true }).click()
    const toggle = page.getByTestId('bots-record-ai-exchanges')
    await toggle.waitFor()
    expect(await toggle.getAttribute('aria-checked')).toBe('true')
    await toggle.click()
    expect(await toggle.getAttribute('aria-checked')).toBe('false')

    await page.evaluate(
      (id) => window.opengit.invoke('bots.prompt', [id, 'Prompt while recording is off']),
      botId!,
    )
    // Wait until bot settles
    await expect
      .poll(async () => {
        const res = (await page.evaluate(
          (id) => window.opengit.invoke('bots.open', [id]),
          botId!,
        )) as { ok: boolean; value?: { transcript: { items: Array<{ text?: string }>; busy: boolean } } }
        return Boolean(
          res.ok &&
            res.value &&
            !res.value.transcript.busy &&
            res.value.transcript.items.some((i) => i.text?.includes('Simple reply')),
        )
      })
      .toBe(true)

    await page.getByRole('tab', { name: 'Activity log' }).click()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()
    expect(await aiRows.count()).toBe(3)

    // Restart the Electron app and confirm persisted exchanges survive restart and remain inspectable
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    app = await launchApp({ userDataDir })
    page = app.page
    captureDiagnostics(page)
    await page.getByTestId('welcome-view').waitFor()
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()

    const persistedRows = page.locator('[data-testid="activity-entry"][data-ai-exchange-id]')
    await expect.poll(() => persistedRows.count()).toBe(3)

    const persistedRow = page.locator(`[data-testid="activity-entry"][data-ai-exchange-id="${initialExchangeId!}"]`)
    await persistedRow.click()
    await page.getByTestId('ai-exchange-inspector').waitFor()
    const persistedHeaderText = await expandCapturedHttpHeaders(page)
    expect(persistedHeaderText).toBe(initialHeaderText)
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByTestId('ai-exchange-inspector').count()).toBe(0)

    await persistedRows.nth(1).click()
    await page.getByTestId('ai-exchange-inspector').waitFor()
    expect(await page.getByTestId('ai-inspector-triggered-by').getAttribute('data-trigger-kind')).toBe('tool_result')
    await page.getByRole('radio', { name: 'Response', exact: true }).click()
    expect(await page.getByTestId('ai-inspector-response').innerText()).toContain('E2E_FULL_RESPONSE_END')
    await page.keyboard.press('Escape')

    // Clearing the Bots activity log deletes persisted exchanges too
    await page.getByTestId('activity-clear').click()
    await page.getByText('Nothing in the log yet').waitFor()
    expect(await persistedRows.count()).toBe(0)

    const remainingPersisted = (await page.evaluate(() => window.opengit.invoke('bots.listAiExchanges', []))) as {
      ok: boolean
      value?: unknown[]
    }
    expect(remainingPersisted.ok).toBe(true)
    expect(remainingPersisted.value).toEqual([])
    expect(cspViolations).toEqual([])
    expect(consoleErrors).toEqual([])
  }, 90_000)
})
