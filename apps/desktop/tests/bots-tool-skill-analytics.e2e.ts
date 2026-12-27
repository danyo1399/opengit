import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { configureAi, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface StandInTurn {
  messages?: Array<{ role?: string; content?: unknown }>
}

async function startToolSkillStandInAi() {
  let requestSeq = 0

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
      const toolResultsSinceUser =
        lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool').length : 0

      res.writeHead(200, { 'content-type': 'text/event-stream' })

      const emitToolCalls = (
        calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
      ) => {
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-ts-${requestSeq}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: calls.map((c, idx) => ({
                      index: idx,
                      id: c.id,
                      type: 'function',
                      function: {
                        name: c.name,
                        arguments: JSON.stringify(c.args),
                      },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-ts-${requestSeq}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
      }

      // 1. Trigger list_skills (filtered), get_skill (hit + miss), run_skill_script (ok), and read (ok + error)
      if (lastUserText.includes('RUN_TOOL_SKILL_SUITE_E2E') && toolResultsSinceUser === 0) {
        emitToolCalls([
          { id: `call_list_${requestSeq}`, name: 'list_skills', args: { query: 'release' } },
          { id: `call_get_hit_${requestSeq}`, name: 'get_skill', args: { name: 'release-helper' } },
          { id: `call_get_miss_${requestSeq}`, name: 'get_skill', args: { name: 'missing-skill-xyz' } },
          {
            id: `call_script_ok_${requestSeq}`,
            name: 'run_skill_script',
            args: { skill: 'release-helper', script: 'check.mjs', args: ['--mode', 'dry-run'] },
          },
          { id: `call_read_err_${requestSeq}`, name: 'read', args: { path: 'definitely-does-not-exist-162.txt' } },
        ])
        return
      }

      // 2. Live refresh turn: unfiltered list_skills call
      if (lastUserText.includes('LIVE_SKILL_LIST_E2E') && toolResultsSinceUser === 0) {
        emitToolCalls([{ id: `call_live_list_${requestSeq}`, name: 'list_skills', args: {} }])
        return
      }

      // 3. Metrics-off turn: calls list_skills while metrics recording is paused
      if (lastUserText.includes('PAUSED_SKILL_CALL_E2E') && toolResultsSinceUser === 0) {
        emitToolCalls([{ id: `call_paused_list_${requestSeq}`, name: 'list_skills', args: {} }])
        return
      }

      let replyText = `TOOL_SKILL_REPLY_${requestSeq}`
      if (lastUserText.includes('RUN_TOOL_SKILL_SUITE_E2E')) replyText = 'SUITE_COMPLETE_E2E'
      else if (lastUserText.includes('LIVE_SKILL_LIST_E2E')) replyText = 'LIVE_SKILL_LIST_DONE'
      else if (lastUserText.includes('PAUSED_SKILL_CALL_E2E')) replyText = 'PAUSED_SKILL_CALL_DONE'

      res.end(
        [
          `data: ${JSON.stringify({
            id: `chatcmpl-ts-${requestSeq}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: `chatcmpl-ts-${requestSeq}`,
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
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
      { timeout: 30_000 },
    )
    .toBe(true)
}

async function openBotsDashboardViaMenu(electron: LaunchedApp['electron']) {
  await electron.evaluate(({ Menu, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    Menu.getApplicationMenu()!
      .getMenuItemById('view')!
      .submenu!.items.find((item) => item.label === 'Bots Dashboard')!
      .click(undefined as never, win, win.webContents)
  })
}

describe('Bots Dashboard Tool & Skill Usage Analytics E2E (issue #162)', () => {
  test(
    'records tool calls, offered tools, skill lookups, script runs, unused/not-offered/never-called states, period comparisons, live updates, toggle, and CSP',
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-tool-skill-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const scriptFixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-skill-script-fixture-'))
      cleanups.push(() => fs.rm(scriptFixtureDir, { recursive: true, force: true }))
      const scriptFilePath = path.join(scriptFixtureDir, 'check.mjs')
      await fs.writeFile(scriptFilePath, 'console.log("SKILL_SCRIPT_OK_162")\n', 'utf8')

      const ai = await startToolSkillStandInAi()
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

      // Create a bot + two saved skills (one with a runnable script, one never looked up)
      const botRes = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'AnalyticsBot', about: 'Exercises tools and skills.' }]),
      )) as { ok: boolean; value?: { id: string } }
      expect(botRes.ok && botRes.value?.id).toBeTruthy()
      const botId = botRes.value!.id

      const skillWithScriptRes = (await page.evaluate(
        ([id, filePath]) =>
          window.opengit.invoke('bots.saveSkill', [
            id,
            {
              name: 'release-helper',
              description: 'Runs release verification checks.',
              content: '# Release Helper\nRun `check.mjs` via `run_skill_script`.',
              attachmentPaths: [filePath],
            },
          ]),
        [botId, scriptFilePath] as const,
      )) as { ok: boolean; value?: { id: number } }
      expect(skillWithScriptRes.ok && skillWithScriptRes.value?.id).toBeTruthy()

      const neverUsedSkillRes = (await page.evaluate(
        (id) =>
          window.opengit.invoke('bots.saveSkill', [
            id,
            {
              name: 'dormant-checklist',
              description: 'Rarely used checklist.',
              content: '# Dormant\nNever looked up in test.',
            },
          ]),
        botId,
      )) as { ok: boolean; value?: { id: number } }
      expect(neverUsedSkillRes.ok && neverUsedSkillRes.value?.id).toBeTruthy()

      // Run a turn triggering list_skills, get_skill (hit + miss), run_skill_script (ok), and read (error)
      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'RUN_TOOL_SKILL_SUITE_E2E execute checks']),
        botId,
      )
      await waitForBotSettledWithText(page, botId, 'SUITE_COMPLETE_E2E')

      // Open Bots Dashboard
      await openBotsDashboardViaMenu(electron)
      await page.getByTestId('bots-dashboard-view').waitFor({ timeout: 15_000 })

      // Verify accessible tablist with Overview, Tools, Skills tabs
      await page.getByTestId('bots-dashboard-tabs').waitFor()
      expect(await page.getByTestId('bots-dashboard-tab-overview').getAttribute('aria-selected')).toBe('true')

      // Switch to Tools tab
      await page.getByTestId('bots-dashboard-tab-tools').click()
      expect(await page.getByTestId('bots-dashboard-tab-tools').getAttribute('aria-selected')).toBe('true')
      await page.getByTestId('bots-dashboard-tools-panel').waitFor({ timeout: 15_000 })
      await page.getByTestId('bots-dashboard-tools-kpis').waitFor()

      // Strict CSP check on Tools tab (0 inline styles, 0 CSP console errors)
      expect(await page.locator('[data-testid="bots-dashboard-view"] [style]').count()).toBe(0)
      expect(cspErrors).toEqual([])

      // Verify Tools KPIs: 5 total calls (list_skills, get_skill x2, run_skill_script, read)
      const totalCallsVal = Number(await page.getByTestId('kpi-tools-total-calls-value').innerText())
      expect(totalCallsVal).toBe(5)
      expect(Number(await page.getByTestId('kpi-tools-distinct-used-value').innerText())).toBe(4)
      expect(Number(await page.getByTestId('kpi-tools-offered-never-called-value').innerText())).toBeGreaterThan(0)

      // Verify per-tool table includes invoked tools AND unused sections separate offered-never-called from not-offered!
      const toolsTableText = await page.getByTestId('bots-dashboard-tools-table').innerText()
      expect(toolsTableText).toContain('list_skills')
      expect(toolsTableText).toContain('get_skill')
      expect(toolsTableText).toContain('run_skill_script')
      expect(toolsTableText).toContain('read')

      const unusedOfferedText = await page.getByTestId('bots-dashboard-unused-offered').innerText()
      expect(unusedOfferedText).toContain('write') // Offered in normal mode, never called!
      expect(unusedOfferedText).toContain('Offered · never called since recording began')

      const unusedNotOfferedText = await page.getByTestId('bots-dashboard-unused-not-offered').innerText()
      // On macOS, `powershell` is not offered (only `bash` is active); `grep`/`find`/`ls` are read-only tools not offered in normal mode.
      expect(unusedNotOfferedText).toContain('Not offered in period')
      expect(unusedNotOfferedText).toMatch(/powershell|grep|find/)

      // Verify Tools time series chart, groupBy switcher, category filter, and period comparison deltas
      await page.getByTestId('bots-dashboard-tools-series-chart').waitFor()
      await page.getByTestId('bots-dashboard-tools-group-by').selectOption('category')
      await page.getByTestId('bots-dashboard-tools-group-by').selectOption('outcome')
      await page.getByTestId('bots-dashboard-tools-group-by').selectOption('tool')
      await page.getByTestId('bots-dashboard-compare').selectOption('previous')
      await page.getByTestId('kpi-tools-calls-delta').waitFor()
      await page.getByTestId('bots-dashboard-tools-category-filter').selectOption('retrieval')
      await expect
        .poll(async () => Number(await page.getByTestId('kpi-tools-total-calls-value').innerText()))
        .toBe(3) // list_skills + get_skill x2
      await page.getByTestId('bots-dashboard-tools-category-filter').selectOption('')
      await expect
        .poll(async () => Number(await page.getByTestId('kpi-tools-total-calls-value').innerText()))
        .toBe(5)

      // Switch to Skills tab
      await page.getByTestId('bots-dashboard-tab-skills').click()
      expect(await page.getByTestId('bots-dashboard-tab-skills').getAttribute('aria-selected')).toBe('true')
      await page.getByTestId('bots-dashboard-skills-panel').waitFor({ timeout: 15_000 })
      await page.getByTestId('bots-dashboard-skills-kpis').waitFor()

      // Strict CSP check on Skills tab (0 inline styles, 0 CSP console errors)
      expect(await page.locator('[data-testid="bots-dashboard-view"] [style]').count()).toBe(0)
      expect(cspErrors).toEqual([])

      // Verify Skills KPIs
      expect(await page.getByTestId('kpi-skills-total-lookups-value').innerText()).toBe('2')
      expect(await page.getByTestId('kpi-skills-list-calls-value').innerText()).toBe('1')
      expect(await page.getByTestId('kpi-skills-unique-looked-up-value').innerText()).toBe('1')
      expect(await page.getByTestId('kpi-skills-script-runs-value').innerText()).toBe('1')
      expect(await page.getByTestId('kpi-skills-never-looked-up-value').innerText()).toBe('1')
      expect(await page.getByTestId('kpi-skills-hit-miss-value').innerText()).toBe('1 / 1')
      await page.getByTestId('kpi-skills-lookups-delta').waitFor()

      // Verify per-skill table shows both active `release-helper` (with check.mjs script run) and never-looked-up `dormant-checklist`
      const skillsTableText = await page.getByTestId('bots-dashboard-skills-table').innerText()
      expect(skillsTableText).toContain('release-helper')
      expect(skillsTableText).toContain('check.mjs')
      expect(skillsTableText).toContain('dormant-checklist')
      expect(skillsTableText).toContain('Never looked up')
      expect(skillsTableText).not.toContain('missing-skill-xyz')

      // Verify unresolved lookup target (`missing-skill-xyz`) is shown separately!
      const unresolvedText = await page.getByTestId('bots-dashboard-unresolved-skills').innerText()
      expect(unresolvedText).toContain('missing-skill-xyz')

      // Verify Skills time series chart and groupBy switcher
      await page.getByTestId('bots-dashboard-skills-series-chart').waitFor()
      await page.getByTestId('bots-dashboard-skills-group-by').selectOption('outcome')
      await page.getByTestId('bots-dashboard-skills-group-by').selectOption('bot')
      await page.getByTestId('bots-dashboard-skills-group-by').selectOption('skill')

      // Verify LIVE REFRESH on Skills tab when a new list_skills turn completes
      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'LIVE_SKILL_LIST_E2E']),
        botId,
      )
      await waitForBotSettledWithText(page, botId, 'LIVE_SKILL_LIST_DONE')
      await expect
        .poll(() => page.getByTestId('kpi-skills-list-calls-value').innerText())
        .toBe('2')

      // Verify Preferences › Bots › Diagnostics toggle pauses new tool/skill recording while preserving stored data
      await page.getByTestId('bots-dashboard-open-prefs').click()
      await page.getByRole('tab', { name: 'Diagnostics', exact: true }).click()
      const metricsToggle = page.getByTestId('bots-record-ai-metrics')
      await metricsToggle.waitFor()
      expect(await metricsToggle.getAttribute('aria-checked')).toBe('true')
      await metricsToggle.click()
      expect(await metricsToggle.getAttribute('aria-checked')).toBe('false')

      await page.evaluate(
        (id) => window.opengit.invoke('bots.prompt', [id, 'PAUSED_SKILL_CALL_E2E']),
        botId,
      )
      await waitForBotSettledWithText(page, botId, 'PAUSED_SKILL_CALL_DONE')

      await page.getByRole('tab', { name: 'Bots Dashboard' }).click()
      await page.getByTestId('bots-dashboard-paused-banner').waitFor()
      await page.getByTestId('bots-dashboard-tab-skills').click()
      await page.getByTestId('bots-dashboard-skills-kpis').waitFor()
      expect(await page.getByTestId('kpi-skills-list-calls-value').innerText()).toBe('2') // Unchanged!
      await page.getByTestId('bots-dashboard-tab-tools').click()
      await page.getByTestId('bots-dashboard-tools-kpis').waitFor()
      expect(Number(await page.getByTestId('kpi-tools-total-calls-value').innerText())).toBe(6) // 5 initial + 1 live refresh, paused call excluded!
      expect(cspErrors).toEqual([])
    },
    120_000,
  )

  test('renders degraded DB banner cleanly on Tools and Skills tabs when bots.sqlite is corrupted', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-tool-skill-degraded-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    await fs.writeFile(path.join(userDataDir, 'bots.sqlite'), 'CORRUPTED_SQLITE_BYTES_162')

    app = await launchApp({ userDataDir })
    const { page, electron } = app
    await page.getByTestId('welcome-view').waitFor()

    await openBotsDashboardViaMenu(electron)
    await page.getByTestId('bots-dashboard-view').waitFor({ timeout: 15_000 })
    await page.getByTestId('bots-dashboard-degraded').waitFor({ timeout: 15_000 })

    await page.getByTestId('bots-dashboard-tab-tools').click()
    await page.getByTestId('bots-dashboard-degraded').waitFor({ timeout: 10_000 })

    await page.getByTestId('bots-dashboard-tab-skills').click()
    await page.getByTestId('bots-dashboard-degraded').waitFor({ timeout: 10_000 })
  }, 60_000)
})
