import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface StandInTurn {
  messages?: Array<{ role?: string; content?: unknown }>
  model?: string
}

async function startMetricsStandInAi() {
  let requestSeq = 0
  let betaBotId = ''
  let subBotId = ''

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
      requestSeq++
      const body = JSON.parse(raw) as StandInTurn
      const messages = body.messages ?? []
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
      const lastUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined
      const lastUserText = JSON.stringify(lastUser?.content ?? '')
      const hasToolResult = lastUserIdx >= 0 && messages.slice(lastUserIdx + 1).some((m) => m.role === 'tool')

      res.writeHead(200, { 'content-type': 'text/event-stream' })

      // 1. Alpha -> message_bot -> Beta delegation
      if (lastUserText.includes('DELEGATE_BETA_E2E') && !hasToolResult && betaBotId) {
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_e2e_msg_beta',
                        type: 'function',
                        function: {
                          name: 'message_bot',
                          arguments: JSON.stringify({
                            botId: betaBotId,
                            text: 'BETA_WORK_E2E please compute the report.',
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 300, completion_tokens: 50, total_tokens: 350 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      // 1b. Beta closes its direct-message response obligation via respond_to_message({ noResponse: true })
      if (lastUserText.includes('BETA_WORK_E2E') && !hasToolResult) {
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_e2e_beta_no_resp',
                        type: 'function',
                        function: {
                          name: 'respond_to_message',
                          arguments: JSON.stringify({ noResponse: true }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      // 2. Alpha -> post_team_message -> SubWorker -> team settle delegation
      if (lastUserText.includes('DELEGATE_SUB_E2E') && !hasToolResult && subBotId) {
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_e2e_msg_sub',
                        type: 'function',
                        function: {
                          name: 'post_team_message',
                          arguments: JSON.stringify({
                            text: `@${subBotId} SUB_WORK_E2E finish the child task.`,
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 260, completion_tokens: 40, total_tokens: 300 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      if (lastUserText.includes('SUB_WORK_E2E') && !hasToolResult) {
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_e2e_sub_noresp',
                        type: 'function',
                        function: {
                          name: 'respond_to_team_message',
                          arguments: JSON.stringify({ noResponse: true }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 180, completion_tokens: 30, total_tokens: 210 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      // 3. Response omitting provider usage -> triggers estimated usage fallback badge
      if (lastUserText.includes('NO_USAGE_ESTIMATE_E2E')) {
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    content: 'ESTIMATED_USAGE_DONE without provider token counts in SSE.',
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-metrics-${requestSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      // Standard completion with deterministic provider token usage
      let replyText = `METRIC_REPLY_${requestSeq}`
      let promptTokens = 200
      let completionTokens = 80
      if (lastUserText.includes('DELEGATE_BETA_E2E')) {
        replyText = 'ALPHA_BETA_DELEGATION_DONE'
        promptTokens = 250
        completionTokens = 100
      } else if (lastUserText.includes('BETA_WORK_E2E')) {
        replyText = 'BETA_WORK_COMPLETE'
        promptTokens = 80
        completionTokens = 50
      } else if (lastUserText.includes('DELEGATE_SUB_E2E')) {
        replyText = 'ALPHA_SUB_DISPATCHED'
        promptTokens = 200
        completionTokens = 50
      } else if (lastUserText.includes('SUB_WORK_E2E')) {
        replyText = 'SUB_WORKER_COMPLETE'
        promptTokens = 150
        completionTokens = 50
      } else if (lastUserText.includes('ROUTINE_TASK_E2E')) {
        replyText = 'ROUTINE_RUN_COMPLETE'
        promptTokens = 120
        completionTokens = 30
      } else if (lastUserText.includes('LIVE_REFRESH_E2E')) {
        replyText = 'LIVE_REFRESH_DONE'
        promptTokens = 100
        completionTokens = 40
      } else if (lastUserText.includes('METRICS_ONLY_E2E')) {
        replyText = 'METRICS_ONLY_DONE'
        promptTokens = 90
        completionTokens = 30
      } else if (lastUserText.includes('METRICS_OFF_E2E')) {
        replyText = 'METRICS_OFF_DONE'
        promptTokens = 90
        completionTokens = 30
      }

      res.end(
        [
          `data: ${JSON.stringify({
            id: `chatcmpl-metrics-${requestSeq}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-metrics-${requestSeq}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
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
    setTargets(targets: { betaBotId?: string; subBotId?: string }) {
      if (targets.betaBotId) betaBotId = targets.betaBotId
      if (targets.subBotId) subBotId = targets.subBotId
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function waitForBotSettledWithText(page: LaunchedApp['page'], botId: string, needle: string) {
  await expect
    .poll(
      async () => {
        const res = (await page.evaluate((id) => window.opengit.invoke('bots.open', [id]), botId)) as {
          ok: boolean
          value?: { transcript: { items: Array<{ text?: string }>; busy: boolean } }
        }
        return Boolean(
          res.ok &&
            res.value &&
            !res.value.transcript.busy &&
            res.value.transcript.items.some((item) => item.text?.includes(needle)),
        )
      },
      { timeout: 25_000 },
    )
    .toBe(true)
}

describe('Bots AI usage/cost metrics and Bots Dashboard E2E', () => {
  test(
    'records delegated bot turns, opens Bots Dashboard via View menu, verifies charts/filters/comparisons/causation tree/no double-counting/drilldown/live updates/toggles/CSP',
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-dashboard-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const ai = await startMetricsStandInAi()
      cleanups.push(() => ai.close())

      app = await launchApp({ userDataDir })
      const { page, electron } = app
      const cspErrors: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp|refused to/i.test(msg.text())) {
          cspErrors.push(msg.text())
        }
      })

      await page.getByTestId('welcome-view').waitFor()
      await configureAi(page, ai.url, 'stand-in', 'openai', '')

      // Create Alpha, Beta, and child sub-bot SubWorker under Alpha
      const alphaRes = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Alpha', about: 'Coordinator bot.' }]),
      )) as { ok: boolean; value?: { id: string } }
      const betaRes = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Beta', about: 'Specialist worker bot.' }]),
      )) as { ok: boolean; value?: { id: string } }
      expect(alphaRes.ok && alphaRes.value?.id).toBeTruthy()
      expect(betaRes.ok && betaRes.value?.id).toBeTruthy()
      const alphaId = alphaRes.value!.id
      const betaId = betaRes.value!.id

      const subRes = (await page.evaluate(
        (parentBotId) =>
          window.opengit.invoke('bots.create', [{ name: 'SubWorker', about: 'Child sub-bot.', parentBotId }]),
        alphaId,
      )) as { ok: boolean; value?: { id: string } }
      expect(subRes.ok && subRes.value?.id).toBeTruthy()
      const subId = subRes.value!.id

      ai.setTargets({ betaBotId: betaId, subBotId: subId })

      // 1. Delegated turn: Alpha -> message_bot -> Beta (Alpha: 350 + 350 = 700 tok; Beta: 250 tok; inclusive = 950 tok)
      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'DELEGATE_BETA_E2E please ask Beta']),
        alphaId,
      )
      await waitForBotSettledWithText(page, alphaId, 'ALPHA_BETA_DELEGATION_DONE')
      await waitForBotSettledWithText(page, betaId, 'BETA_WORK_COMPLETE')

      // 2. Sub-bot delegation + sub_bot_settle wake: Alpha -> message_bot -> SubWorker -> settle -> Alpha
      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'DELEGATE_SUB_E2E run child task']),
        alphaId,
      )
      await waitForBotSettledWithText(page, subId, 'SUB_WORKER_COMPLETE')
      // Wait for Alpha's sub_bot_settle follow-up turn to settle as well
      await expect
        .poll(
          async () => {
            const res = (await page.evaluate(() =>
              window.opengit.invoke('bots.getMetricsDashboard', [{ from: Date.now() - 300_000, to: Date.now() + 60_000 }]),
            )) as { ok: boolean; value?: { causeBreakdown: Array<{ causeKind: string; turnCount: number }> } }
            return Boolean(res.ok && res.value?.causeBreakdown.some((c) => c.causeKind === 'sub_bot_settle'))
          },
          { timeout: 25_000 },
        )
        .toBe(true)

      // 3. Routine manual trigger on Beta -> records routine cause
      const routineCreate = (await page.evaluate(
        (botId) =>
          window.opengit.invoke('bots.createRoutine', [
            botId,
            {
              name: 'Daily Metric Check',
              instructions: 'ROUTINE_TASK_E2E inspect status',
              schedule: { kind: 'cron', expression: '0 9 * * *' },
            },
          ]),
        betaId,
      )) as { ok: boolean; value?: { id: string } }
      expect(routineCreate.ok && routineCreate.value?.id).toBeTruthy()
      await page.evaluate(
        ([botId, routineId]) => window.opengit.invoke('bots.runRoutineNow', [botId, routineId]),
        [betaId, routineCreate.value!.id] as const,
      )
      await waitForBotSettledWithText(page, betaId, 'ROUTINE_RUN_COMPLETE')

      // 4. Response with omitted provider usage -> triggers estimated usage fallback
      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'NO_USAGE_ESTIMATE_E2E']),
        betaId,
      )
      await waitForBotSettledWithText(page, betaId, 'ESTIMATED_USAGE_DONE')

      // Open Bots Dashboard via View menu!
      const viewMenuItems = await electron.evaluate(({ Menu }) =>
        Menu.getApplicationMenu()!.getMenuItemById('view')!.submenu!.items.map((item) => item.label),
      )
      expect(viewMenuItems).toContain('Bots Dashboard')

      await electron.evaluate(({ Menu, BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0]
        Menu.getApplicationMenu()!
          .getMenuItemById('view')!
          .submenu!.items.find((item) => item.label === 'Bots Dashboard')!
          .click(undefined as never, win, win.webContents)
      })

      await page.getByTestId('bots-dashboard-view').waitFor({ timeout: 15_000 })
      await page.getByTestId('bots-dashboard-kpis').waitFor({ timeout: 15_000 })

      // Strict CSP check: 0 inline `style` attributes inside dashboard + 0 CSP console errors
      const inlineStyleCount = await page.locator('[data-testid="bots-dashboard-view"] [style]').count()
      expect(inlineStyleCount).toBe(0)
      expect(cspErrors).toEqual([])

      // Verify unknown cost & estimated usage badges (custom stand-in model never fabricates $0!)
      await page.getByTestId('badge-unknown-cost').waitFor()
      await page.getByTestId('badge-estimated-usage').waitFor()
      expect(await page.getByTestId('kpi-total-cost-value').innerText()).toContain('Unknown')

      // Verify charts, metric toggle, groupBy, buckets, presets, and period comparison
      await page.getByTestId('bots-dashboard-series-chart').waitFor()
      await page.getByTestId('bots-dashboard-share-bar').waitFor()
      await page.getByTestId('bots-dashboard-metric-cost').click()
      await page.getByTestId('bots-dashboard-metric-tokens').click()
      await page.getByTestId('bots-dashboard-group-by').selectOption('cause')
      await page.getByTestId('bots-dashboard-group-by').selectOption('bot')
      await page.getByTestId('bots-dashboard-bucket').selectOption('hour')
      await page.getByTestId('bots-dashboard-preset-24h').click()
      await page.getByTestId('bots-dashboard-compare').selectOption('previous')
      await page.getByTestId('bots-dashboard-preset-7d').click()

      // Verify causation breakdown includes User prompt, Bot message, Sub-bot settle, Routine
      const causeText = await page.getByTestId('bots-dashboard-cause-table').innerText()
      expect(causeText).toContain('User prompt')
      expect(causeText).toContain('Bot message')
      expect(causeText).toContain('Sub-bot settle')
      expect(causeText).toContain('Routine')

      // Verify parent -> child delegation edges table includes Alpha -> Beta and Alpha -> SubWorker
      const edgesText = await page.getByTestId('bots-dashboard-edges-table').innerText()
      expect(edgesText).toContain('Alpha')
      expect(edgesText).toContain('Beta')
      expect(edgesText).toContain('SubWorker')

      // Verify Direct vs Delegated share legend shows Unknown (never fake $0.00) for unpriced stand-in model
      const rootLegend = await page.getByTestId('share-legend-root').innerText()
      const delegatedLegend = await page.getByTestId('share-legend-delegated').innerText()
      expect(rootLegend).toContain('Unknown')
      expect(rootLegend).not.toContain('$0.00')
      expect(delegatedLegend).toContain('Unknown')
      expect(delegatedLegend).not.toContain('$0.00')

      // Verify bot leaderboard shows direct vs delegated vs inclusive (including Inclusive cost column) without double counting
      const leaderboardText = await page.getByTestId('bots-dashboard-bot-leaderboard').innerText()
      expect(leaderboardText).toContain('Inclusive cost')
      expect(leaderboardText).toContain('Alpha')
      expect(leaderboardText).toContain('Beta')
      expect(leaderboardText).toContain('SubWorker')

      // Verify filters (causeKind, model, parentBotId on 7d range where useRollupsBeforeRaw is true) narrow KPIs cleanly and Reset restores full totals
      const initialRequestsText = await page.getByTestId('kpi-requests-value').innerText()
      await page.getByTestId('bots-dashboard-filter-model').selectOption('stand-in')
      await page.getByTestId('bots-dashboard-filter-parent-bot').selectOption(alphaId)
      await expect
        .poll(() => page.getByTestId('kpi-requests-value').innerText())
        .not.toBe(initialRequestsText)
      await page.getByTestId('bots-dashboard-reset-filters').click()
      await expect
        .poll(() => page.getByTestId('kpi-requests-value').innerText())
        .toBe(initialRequestsText)

      await page.getByTestId('bots-dashboard-filter-cause').selectOption('bot_message')
      await expect
        .poll(() => page.getByTestId('kpi-requests-value').innerText())
        .not.toBe(initialRequestsText)
      await page.getByTestId('bots-dashboard-reset-filters').click()
      await expect
        .poll(() => page.getByTestId('kpi-requests-value').innerText())
        .toBe(initialRequestsText)

      // Causation Explorer: verify direct vs inclusive no-double-count on Alpha -> Beta trace
      const traceRows = page.getByTestId('bots-dashboard-trace-row')
      await expect.poll(() => traceRows.count()).toBeGreaterThanOrEqual(3)

      // Select the Alpha -> Beta trace (2 turns, Alpha root + Beta child)
      const traceCount = await traceRows.count()
      let foundDelegatedTrace = false
      for (let i = 0; i < traceCount; i++) {
        const rowTraceId = await traceRows.nth(i).getAttribute('data-trace-id')
        await traceRows.nth(i).click()
        await expect
          .poll(() => page.getByTestId('bots-dashboard-trace-detail').innerText())
          .toContain(rowTraceId!.slice(0, 13))
        const detailText = await page.getByTestId('bots-dashboard-trace-detail').innerText()
        if (detailText.includes('Beta') && detailText.includes('Alpha') && detailText.includes('Bot message')) {
          foundDelegatedTrace = true
          // Alpha root: Direct 700 tok, Beta child: Direct 250 tok -> Root Inclusive 950 tok (NO double-counting!)
          const nodes = page.getByTestId('bots-dashboard-turn-node')
          expect(await nodes.count()).toBe(2)
          const rootDirect = await nodes.nth(0).getByTestId('turn-direct-metrics').innerText()
          const rootInclusive = await nodes.nth(0).getByTestId('turn-inclusive-metrics').innerText()
          const childDirect = await nodes.nth(1).getByTestId('turn-direct-metrics').innerText()
          const childInclusive = await nodes.nth(1).getByTestId('turn-inclusive-metrics').innerText()
          expect(rootDirect).toContain('700 tok')
          expect(rootInclusive).toContain('950 tok')
          expect(childDirect).toContain('250 tok')
          expect(childInclusive).toContain('250 tok')

          // Drill-down to AI Request Inspector works and does not break existing inspector!
          await nodes.nth(0).getByTestId('turn-inspect-exchange').first().click()
          await page.getByTestId('ai-exchange-inspector').waitFor({ timeout: 15_000 })
          expect(await page.getByTestId('ai-inspector-overview').innerText()).toContain('Alpha')
          await page.keyboard.press('Escape')
          await expect.poll(() => page.getByTestId('ai-exchange-inspector').count()).toBe(0)
          break
        }
      }
      expect(foundDelegatedTrace).toBe(true)

      // Switch back to Bots Dashboard tab & verify LIVE REFRESH when a new prompt runs
      const readRequestCount = async () =>
        Number((await page.getByTestId('kpi-requests-value').innerText()).match(/(\d+)\s+req/)?.[1] ?? 0)
      await page.getByRole('tab', { name: 'Bots Dashboard' }).click()
      await page.getByTestId('bots-dashboard-view').waitFor()
      const beforeLiveReq = await readRequestCount()
      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'LIVE_REFRESH_E2E']),
        betaId,
      )
      await waitForBotSettledWithText(page, betaId, 'LIVE_REFRESH_DONE')
      await expect.poll(() => readRequestCount()).toBe(beforeLiveReq + 1)

      // Preferences › Bots › Diagnostics: disable full AI exchange capture while keeping lightweight metrics ON
      await page.getByTestId('bots-dashboard-open-prefs').click()
      await page.getByRole('tab', { name: 'Diagnostics', exact: true }).click()
      const fullCaptureToggle = page.getByTestId('bots-record-ai-exchanges')
      const metricsToggle = page.getByTestId('bots-record-ai-metrics')
      await fullCaptureToggle.waitFor()
      await metricsToggle.waitFor()
      expect(await fullCaptureToggle.getAttribute('aria-checked')).toBe('true')
      expect(await metricsToggle.getAttribute('aria-checked')).toBe('true')

      const exchangesBeforeOff = (await page.evaluate(() =>
        window.opengit.invoke('bots.listAiExchanges', []),
      )) as { ok: boolean; value?: unknown[] }
      const exchangeCountBefore = exchangesBeforeOff.value?.length ?? 0

      // Turn full capture OFF, keep metrics ON
      await fullCaptureToggle.click()
      expect(await fullCaptureToggle.getAttribute('aria-checked')).toBe('false')
      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'METRICS_ONLY_E2E']),
        betaId,
      )
      await waitForBotSettledWithText(page, betaId, 'METRICS_ONLY_DONE')

      const exchangesAfterMetricsOnly = (await page.evaluate(() =>
        window.opengit.invoke('bots.listAiExchanges', []),
      )) as { ok: boolean; value?: unknown[] }
      expect(exchangesAfterMetricsOnly.value?.length).toBe(exchangeCountBefore)

      await page.getByRole('tab', { name: 'Bots Dashboard' }).click()
      await expect.poll(() => readRequestCount()).toBe(beforeLiveReq + 2)

      // Turn metrics recording OFF -> existing metrics preserved, new prompt NOT recorded, status pill shows paused
      await page.getByTestId('bots-dashboard-open-prefs').click()
      await page.getByRole('tab', { name: 'Diagnostics', exact: true }).click()
      await metricsToggle.click()
      expect(await metricsToggle.getAttribute('aria-checked')).toBe('false')

      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'METRICS_OFF_E2E']),
        betaId,
      )
      await waitForBotSettledWithText(page, betaId, 'METRICS_OFF_DONE')

      await page.getByRole('tab', { name: 'Bots Dashboard' }).click()
      await expect
        .poll(() => page.getByTestId('bots-dashboard-recording-status').innerText())
        .toContain('Recording paused')
      expect(await readRequestCount()).toBe(beforeLiveReq + 2)

      // Also verify Bots window header shortcut opens/focuses Bots Dashboard in the primary window
      await page.getByRole('button', { name: 'New tab' }).click()
      const botsPage = await openBotsWindow(app)
      await botsPage.getByTestId('bots-open-dashboard').click()
      await page.getByTestId('bots-dashboard-view').waitFor()
    },
    120_000,
  )

  test('renders degraded DB banner cleanly without crashing when bots.sqlite is corrupted', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-dashboard-degraded-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    await fs.writeFile(path.join(userDataDir, 'bots.sqlite'), 'CORRUPTED_SQLITE_BYTES_E2E')

    app = await launchApp({ userDataDir })
    const { page, electron } = app
    await page.getByTestId('welcome-view').waitFor()

    await electron.evaluate(({ Menu, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      Menu.getApplicationMenu()!
        .getMenuItemById('view')!
        .submenu!.items.find((item) => item.label === 'Bots Dashboard')!
        .click(undefined as never, win, win.webContents)
    })

    await page.getByTestId('bots-dashboard-view').waitFor({ timeout: 15_000 })
    await page.getByTestId('bots-dashboard-degraded').waitFor({ timeout: 15_000 })
  }, 60_000)

  test('renders Cache Health charts, Model Leaderboard Cache column, Cache Anomalies drill-down, side-by-side diffs, and degraded metrics-only inspector', async () => {
    let reqSeq = 0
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
        reqSeq++
        const body = JSON.parse(raw) as StandInTurn
        const messages = body.messages ?? []
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')
        const lastUserText = JSON.stringify(lastUser?.content ?? '')

        let replyText = `CACHE_REPLY_${reqSeq}`
        let usage: Record<string, unknown> = {
          prompt_tokens: 1_000,
          completion_tokens: 50,
          total_tokens: 1_050,
          prompt_tokens_details: { cached_tokens: 0 },
        }

        if (lastUserText.includes('CACHE_TURN_1_WARM')) {
          replyText = 'CACHE_TURN_1_DONE'
          usage = {
            prompt_tokens: 1_000,
            completion_tokens: 50,
            total_tokens: 1_050,
            prompt_tokens_details: { cached_tokens: 800 },
          }
        } else if (lastUserText.includes('CACHE_TURN_2_HIT')) {
          replyText = 'CACHE_TURN_2_DONE'
          usage = {
            prompt_tokens: 1_200,
            completion_tokens: 50,
            total_tokens: 1_250,
            prompt_tokens_details: { cached_tokens: 1_000 },
          }
        } else if (lastUserText.includes('CACHE_TURN_3_ANOMALY_MISS')) {
          replyText = 'CACHE_TURN_3_DONE'
          // Stable prefix, same model, within TTL, cached_tokens drops to 0 -> provider_cache_miss_with_stable_prefix anomaly!
          usage = {
            prompt_tokens: 1_400,
            completion_tokens: 50,
            total_tokens: 1_450,
            prompt_tokens_details: { cached_tokens: 0 },
          }
        } else if (lastUserText.includes('CACHE_TURN_4_SYS_CHANGED')) {
          replyText = 'CACHE_TURN_4_DONE'
          usage = {
            prompt_tokens: 1_600,
            completion_tokens: 50,
            total_tokens: 1_650,
            prompt_tokens_details: { cached_tokens: 0 },
          }
        } else if (lastUserText.includes('CACHE_TURN_5_METRICS_ONLY')) {
          replyText = 'CACHE_TURN_5_DONE'
          usage = {
            prompt_tokens: 1_800,
            completion_tokens: 50,
            total_tokens: 1_850,
            prompt_tokens_details: { cached_tokens: 1_200 },
          }
        }

        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-cache-e2e-${reqSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-cache-e2e-${reqSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage,
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-cache-obs-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir })
    const { page, electron } = app

    const cspErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /content security policy|csp|refused to apply inline style/i.test(msg.text())) {
        cspErrors.push(msg.text())
      }
    })

    await configureAi(page, `http://127.0.0.1:${addr.port}`)

    // Create bot and execute Turns 1 -> 2 (hit) -> 3 (provider miss anomaly)
    const created = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'CacheObsBot', about: 'INITIAL_SYSTEM_ABOUT_V1' }]),
    )) as { ok: boolean; value?: { id: string } }
    expect(created.ok).toBe(true)
    const botId = created.value!.id

    await page.evaluate((id) => window.opengit.invoke('bots.prompt', [id, 'CACHE_TURN_1_WARM']), botId)
    await waitForBotSettledWithText(page, botId, 'CACHE_TURN_1_DONE')

    await page.evaluate((id) => window.opengit.invoke('bots.prompt', [id, 'CACHE_TURN_2_HIT']), botId)
    await waitForBotSettledWithText(page, botId, 'CACHE_TURN_2_DONE')

    await page.evaluate((id) => window.opengit.invoke('bots.prompt', [id, 'CACHE_TURN_3_ANOMALY_MISS']), botId)
    await waitForBotSettledWithText(page, botId, 'CACHE_TURN_3_DONE')

    // Turn 4: update bot's About (mutates AGENTS.md / system prompt) -> system_prompt_changed with side-by-side diff
    await page.evaluate(
      (id) => window.opengit.invoke('bots.update', [id, { about: 'UPDATED_SYSTEM_ABOUT_V2_DIFF_MARKER' }]),
      botId,
    )
    await page.evaluate((id) => window.opengit.invoke('bots.prompt', [id, 'CACHE_TURN_4_SYS_CHANGED']), botId)
    await waitForBotSettledWithText(page, botId, 'CACHE_TURN_4_DONE')

    // Turn 5: turn full AI exchange capture OFF while keeping metrics ON -> degraded metrics-only exchange
    const settingsRes = (await page.evaluate(() =>
      window.opengit.invoke('app.updateSettings', [{ bots: { recordAiExchanges: false, recordAiMetrics: true } }]),
    )) as { ok: boolean }
    expect(settingsRes.ok).toBe(true)
    await page.evaluate((id) => window.opengit.invoke('bots.prompt', [id, 'CACHE_TURN_5_METRICS_ONLY']), botId)
    await waitForBotSettledWithText(page, botId, 'CACHE_TURN_5_DONE')

    // Open Bots Dashboard via View menu
    await electron.evaluate(({ Menu, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      Menu.getApplicationMenu()!
        .getMenuItemById('view')!
        .submenu!.items.find((item) => item.label === 'Bots Dashboard')!
        .click(undefined as never, win, win.webContents)
    })
    await page.getByTestId('bots-dashboard-view').waitFor({ timeout: 15_000 })

    // Verify Cache Health charts, Model Leaderboard Cache column, and Cache Anomalies list
    await page.getByTestId('bots-dashboard-cache-health').waitFor({ timeout: 10_000 })
    await page.getByTestId('bots-dashboard-cache-hit-chart').waitFor()
    await page.getByTestId('bots-dashboard-cache-breakdown-chart').waitFor()
    expect(await page.getByTestId('model-leaderboard-cache').first().innerText()).toMatch(/%/)
    expect(await page.getByTestId('cache-anomalies-count').innerText()).toContain('1 flagged')

    const anomalyRow = page.getByTestId('cache-anomaly-row').first()
    expect(await anomalyRow.innerText()).toContain('CacheObsBot')
    expect(await anomalyRow.innerText()).toContain('Provider cache miss (stable prefix)')

    // Verify zero inline styles & zero CSP errors in Bots Dashboard
    const dashboardInlineStyles = await page.locator('[data-testid="bots-dashboard-view"] [style]').count()
    expect(dashboardInlineStyles).toBe(0)

    // Drill down from Cache Anomalies into Inspector Cache panel
    await anomalyRow.getByTestId('cache-anomaly-inspect').click()
    await page.getByTestId('ai-exchange-inspector').waitFor({ timeout: 15_000 })
    await page.getByTestId('ai-inspector-cache-panel').waitFor({ timeout: 10_000 })
    expect(await page.getByTestId('ai-inspector-cache-diagnosis-label').innerText()).toContain(
      'Provider cache miss (stable prefix)',
    )
    await page.getByTestId('ai-inspector-cache-anomaly-pill').waitFor()
    expect(await page.getByTestId('cache-hash-row-system').getAttribute('data-status')).toBe('match')
    expect(await page.getByTestId('cache-hash-row-tools').getAttribute('data-status')).toBe('match')
    expect(await page.getByTestId('cache-hash-row-prefix').getAttribute('data-status')).toBe('match')

    // Direct navigation to previous comparable exchange (Turn 2)
    await page.getByTestId('ai-inspector-open-previous-comparable').click()
    await expect
      .poll(() => page.getByTestId('ai-inspector-cache-diagnosis-label').innerText())
      .toContain('Healthy cache hit')

    // Close inspector and return to Bots Dashboard
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByTestId('ai-exchange-inspector').count()).toBe(0)
    await page.getByRole('tab', { name: 'Bots Dashboard' }).click()
    await page.getByTestId('bots-dashboard-view').waitFor()

    // Causation Explorer: inspect Turn 5 (metrics-only, newest trace at top!) -> Degraded metrics-only inspector!
    const traceRows = page.getByTestId('bots-dashboard-trace-row')
    await expect.poll(() => traceRows.count()).toBeGreaterThanOrEqual(5)
    await traceRows.nth(0).click()
    await expect
      .poll(() => page.getByTestId('turn-inspect-exchange').first().innerText())
      .toContain('metrics only')
    await page.getByTestId('turn-cache-badge').first().waitFor()
    await page.getByTestId('turn-inspect-exchange').first().click()
    await page.getByTestId('ai-exchange-inspector-degraded').waitFor({ timeout: 15_000 })
    await page.getByTestId('ai-inspector-metrics-only-pill').waitFor()
    await page.getByTestId('ai-inspector-degraded-banner').waitFor()
    await page.getByTestId('ai-inspector-cache-diffs-unavailable').waitFor()

    // Navigate from degraded Turn 5 back to retained Turn 4 -> side-by-side system prompt diff!
    await page.getByTestId('ai-inspector-open-previous-comparable').click()
    await page.getByTestId('ai-exchange-inspector').waitFor({ timeout: 15_000 })
    await expect
      .poll(() => page.getByTestId('ai-inspector-cache-diagnosis-label').innerText())
      .toContain('System prompt changed')
    expect(await page.getByTestId('cache-hash-row-system').getAttribute('data-status')).toBe('changed')
    const sysDiffCard = page.getByTestId('cache-diff-system')
    await sysDiffCard.waitFor()
    expect(await sysDiffCard.innerText()).toContain('INITIAL_SYSTEM_ABOUT_V1')
    expect(await sysDiffCard.innerText()).toContain('UPDATED_SYSTEM_ABOUT_V2_DIFF_MARKER')

    // Verify zero inline styles in inspector & zero CSP errors across the entire flow
    const inspectorInlineStyles = await page.locator('[data-testid="ai-exchange-inspector"] [style]').count()
    expect(inspectorInlineStyles).toBe(0)
    expect(cspErrors).toEqual([])
  }, 120_000)
})
