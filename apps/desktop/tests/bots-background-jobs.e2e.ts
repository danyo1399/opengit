import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string; toolCallId?: string }>
  lastUser: string
  lastToolResult: string | null
  tools: string[]
}

type FakeAiTurnReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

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
      const lastMsg = msgs.at(-1)
      const lastToolResult = lastMsg?.role === 'tool' ? lastMsg.text : null
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
        lastToolResult,
        tools,
      }
      requests.push(record)
      const rawReply = reply(record)
      const answer: Exclude<FakeAiTurnReply, string> =
        typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply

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
          return
        }
        res.end(
          [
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
          choices: [
            { message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' },
          ],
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

async function openBackgroundJobsView(launched: LaunchedApp): Promise<void> {
  await launched.electron.evaluate(({ BrowserWindow, Menu }) => {
    const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
    const item = viewMenu.submenu!.items.find((entry) => entry.label === 'Background jobs')!
    const win =
      BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('window=bots')) ??
      BrowserWindow.getAllWindows()[0]
    item.click(undefined as never, win, win.webContents)
  })
  await launched.page.getByTestId('jobs-view').waitFor()
}

describe('Bots background tool execution E2E (issue #130)', () => {
  test('bot launches a slow background command, answers a user message while it runs, and reports the result when woken', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-bg-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const releaseFile = path.join(userDataDir, 'release-build.txt')
    const scriptPath = path.join(userDataDir, 'slow-build.cjs')
    // Cross-platform node script that stays running until `releaseFile` appears and computes the output dynamically.
    await fs.writeFile(
      scriptPath,
      [
        `const fs = require('node:fs');`,
        `const gate = ${JSON.stringify(releaseFile)};`,
        `const timer = setInterval(() => {`,
        `  if (fs.existsSync(gate)) {`,
        `    clearInterval(timer);`,
        `    console.log('BUILD_RESULT_OK_' + (40 + 2));`,
        `    process.exit(0);`,
        `  }`,
        `}, 40);`,
      ].join('\n'),
      'utf8',
    )
    const slowBuildCmd = `node "${scriptPath}"`

    let launchedJob = false
    const endpoint = await startMultiTurnAi((req) => {
      if (req.lastToolResult !== null) {
        return 'Started the slow build in the background. Ask me anything while it runs!'
      }
      if (!launchedJob && req.lastUser.includes('Run the slow build')) {
        launchedJob = true
        return {
          type: 'tool_call',
          id: 'call_bg_1',
          name: 'run_in_background',
          args: { command: slowBuildCmd, timeoutMs: 30_000 },
        }
      }
      if (req.lastUser.includes('What is 2 + 2')) {
        return '2 + 2 = 4 (still keeping an eye on your background build).'
      }
      if (req.lastUser.includes('BUILD_RESULT_OK_42')) {
        return 'Your background build finished successfully with BUILD_RESULT_OK_42.'
      }
      return 'Fallback reply.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Open Bots window and create a bot.
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Build Bot')
    await createDialog.getByLabel('About').fill('Run builds in the background and stay responsive.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Build Bot').waitFor()

    // 1. Bot launches the slow command in the background and returns immediately.
    await botsPage.getByTestId('bot-input').fill('Run the slow build')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').getByText('Started the slow build in the background.').waitFor()

    // Verify both background tools were advertised to the model.
    expect(endpoint.requests[0].tools).toContain('run_in_background')
    expect(endpoint.requests[0].tools).toContain('cancel_background')

    const listJobs = async (states: string[]) =>
      page.evaluate(async (s) => {
        const res = (await window.opengit.invoke('jobs.list', [{ kinds: ['bot.command'], states: s }])) as {
          ok: boolean
          value?: Array<{ id: string; target: string | null; state: string }>
        }
        return res.value ?? []
      }, states)

    // Confirm the job is still running while the bot is idle and responsive.
    const runningJobs = await listJobs(['running'])
    expect(runningJobs).toHaveLength(1)
    expect(runningJobs[0].target).toContain('Build Bot · ')

    // 2. Send a user message while the background command is still running -> bot responds immediately!
    await botsPage.getByTestId('bot-input').fill('What is 2 + 2?')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').getByText('2 + 2 = 4').waitFor()

    // Still running before we release the gate file!
    const stillRunning = await listJobs(['running'])
    expect(stillRunning).toHaveLength(1)

    // 3. Release the slow command -> job finishes -> bot wakes automatically and reports the result!
    await fs.writeFile(releaseFile, 'go\n', 'utf8')
    await botsPage.getByTestId('bot-message-system').getByText(/BUILD_RESULT_OK_42/).waitFor({ timeout: 15_000 })
    await botsPage
      .getByTestId('bot-message-assistant')
      .getByText('Your background build finished successfully with BUILD_RESULT_OK_42.')
      .waitFor({ timeout: 15_000 })

    const doneJobs = await listJobs(['done'])
    expect(doneJobs).toHaveLength(1)
  })

  test('running bot background job names the owning bot in Background jobs view and can be cancelled mid-run', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-bg-cancel-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const longCmd = `node -e "console.log('waiting'); setTimeout(() => {}, 60000)"`

    let launched = false
    const endpoint = await startMultiTurnAi((req) => {
      if (req.lastToolResult !== null) {
        return 'Launched long background task.'
      }
      if (!launched && req.lastUser.includes('Start long task')) {
        launched = true
        return {
          type: 'tool_call',
          id: 'call_bg_cancel',
          name: 'run_in_background',
          args: { command: longCmd, timeoutMs: 60_000 },
        }
      }
      if (req.lastUser.includes('cancelled')) {
        return 'Understood — the background task was cancelled.'
      }
      return 'Fallback.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Create bot and start a long-running background job.
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Cancel Bot')
    await createDialog.getByLabel('About').fill('Handle cancellations cleanly.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Cancel Bot').waitFor()

    await botsPage.getByTestId('bot-input').fill('Start long task')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').getByText('Launched long background task.').waitFor()

    // Open Background jobs view from View menu and verify owning bot is named in the running row.
    await openBackgroundJobsView(app)
    const jobRow = page.locator('[data-testid="job-row"][data-job-kind="bot.command"]').first()
    await jobRow.waitFor()
    await expect.poll(() => jobRow.getAttribute('data-job-state')).toBe('running')
    await expect.poll(() => jobRow.getByTestId('job-target').textContent()).toContain('Cancel Bot · ')

    // Cancel the running job mid-run from the Background jobs view.
    await jobRow.getByTestId('job-cancel').click()
    await expect.poll(() => jobRow.getAttribute('data-job-state')).toBe('cancelled')

    // Close the Background jobs tab and observe the headless wake result in the dedicated Bots window.
    await page.getByRole('button', { name: 'Close Background jobs' }).click()
    await botsPage.getByTestId('bots-pane').waitFor()

    // Bot is woken with the cancellation notice and responds cleanly.
    await botsPage.getByTestId('bot-message-system').getByText(/cancelled/i).first().waitFor({ timeout: 15_000 })
    await botsPage
      .getByTestId('bot-message-assistant')
      .getByText('Understood — the background task was cancelled.')
      .waitFor({ timeout: 15_000 })
  })

  test('attributes bot workflow/routine/command jobs and lets bots manage jobs via list_jobs, get_job, cancel_job, and retry_job with audit and internal-job protection', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-job-tools-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    // Script that fails on attempt 1 (creating marker file) and succeeds on retry!
    const retryMarker = path.join(userDataDir, 'retry-marker.txt')
    const flakyScript = path.join(userDataDir, 'flaky.cjs')
    await fs.writeFile(
      flakyScript,
      [
        `const fs = require('node:fs');`,
        `const marker = ${JSON.stringify(retryMarker)};`,
        `if (!fs.existsSync(marker)) {`,
        `  fs.writeFileSync(marker, '1');`,
        `  console.error('FIRST_RUN_FAIL');`,
        `  process.exit(1);`,
        `}`,
        `console.log('RETRY_RUN_OK');`,
        `process.exit(0);`,
      ].join('\n'),
      'utf8',
    )

    const slowCmd = `node -e "setTimeout(() => {}, 60000)"`
    const flakyCmd = `node "${flakyScript}"`

    // Track captured job IDs across the bot's multi-step tool loop.
    let stage = 0
    const toolResults: Array<{ stage: number; text: string }> = []
    let slowJobId = ''
    let flakyJobId = ''
    let workflowJobId = ''

    const extractFirstJobId = (text: string, kind: string): string => {
      const re = new RegExp(`\\(${kind.replace('.', '\\.')}\\)\\s+id=([0-9a-f-]+)`)
      return re.exec(text)?.[1] ?? ''
    }

    const endpoint = await startMultiTurnAi((req) => {
      // Turn 1: launch slow command + flaky command via run_in_background.
      if (req.lastUser.includes('Launch test jobs')) {
        if (stage === 0) {
          stage = 1
          return {
            type: 'tool_call',
            id: 'call_start_slow',
            name: 'run_in_background',
            args: { command: slowCmd, timeoutMs: 60_000 },
          }
        }
        if (stage === 1 && req.lastToolResult !== null) {
          toolResults.push({ stage: 1, text: req.lastToolResult })
          slowJobId = /job `([0-9a-f-]+)`/i.exec(req.lastToolResult)?.[1] ?? ''
          stage = 2
          return {
            type: 'tool_call',
            id: 'call_start_flaky',
            name: 'run_in_background',
            args: { command: flakyCmd, timeoutMs: 30_000 },
          }
        }
        if (stage === 2 && req.lastToolResult !== null) {
          toolResults.push({ stage: 2, text: req.lastToolResult })
          flakyJobId = /job `([0-9a-f-]+)`/i.exec(req.lastToolResult)?.[1] ?? ''
          stage = 3
          return 'Launched both background commands.'
        }
      }

      // Turn 2: exercise list_jobs, get_job, cancel_job (internal + non-internal), retry_job (internal + non-internal).
      if (req.lastUser.includes('Inspect and manage jobs')) {
        if (stage === 3) {
          stage = 4
          return {
            type: 'tool_call',
            id: 'call_list_default',
            name: 'list_jobs',
            args: { mineOnly: true, search: 'Ops Manager', sortBy: 'updatedAt', sortDir: 'desc', limit: 20 },
          }
        }
        if (stage === 4 && req.lastToolResult !== null) {
          toolResults.push({ stage: 4, text: req.lastToolResult })
          stage = 5
          return {
            type: 'tool_call',
            id: 'call_list_internal',
            name: 'list_jobs',
            args: { mineOnly: true, includeInternal: true, kinds: ['workflow.advance'] },
          }
        }
        if (stage === 5 && req.lastToolResult !== null) {
          toolResults.push({ stage: 5, text: req.lastToolResult })
          workflowJobId = extractFirstJobId(req.lastToolResult, 'workflow.advance')
          stage = 6
          return {
            type: 'tool_call',
            id: 'call_get_own',
            name: 'get_job',
            args: { jobId: flakyJobId },
          }
        }
        if (stage === 6 && req.lastToolResult !== null) {
          toolResults.push({ stage: 6, text: req.lastToolResult })
          stage = 7
          return {
            type: 'tool_call',
            id: 'call_cancel_internal',
            name: 'cancel_job',
            args: { jobId: workflowJobId },
          }
        }
        if (stage === 7 && req.lastToolResult !== null) {
          toolResults.push({ stage: 7, text: req.lastToolResult })
          stage = 8
          return {
            type: 'tool_call',
            id: 'call_retry_internal',
            name: 'retry_job',
            args: { jobId: workflowJobId },
          }
        }
        if (stage === 8 && req.lastToolResult !== null) {
          toolResults.push({ stage: 8, text: req.lastToolResult })
          stage = 9
          return {
            type: 'tool_call',
            id: 'call_cancel_slow',
            name: 'cancel_job',
            args: { jobId: slowJobId },
          }
        }
        if (stage === 9 && req.lastToolResult !== null) {
          toolResults.push({ stage: 9, text: req.lastToolResult })
          stage = 10
          return {
            type: 'tool_call',
            id: 'call_retry_flaky',
            name: 'retry_job',
            args: { jobId: flakyJobId },
          }
        }
        if (stage === 10 && req.lastToolResult !== null) {
          toolResults.push({ stage: 10, text: req.lastToolResult })
          stage = 11
          return 'Finished inspecting and managing all background jobs.'
        }
      }

      return 'Acknowledged wake.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    // Create bot "Ops Manager".
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Ops Manager')
    await createDialog.getByLabel('About').fill('Manage background jobs and routines.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Ops Manager').waitFor()

    // Look up bot ID.
    const botsListRes = await page.evaluate(() =>
      window.opengit.invoke<{ bots: Array<{ id: string; name: string }> }>('bots.list', []),
    )
    expect(botsListRes.ok).toBe(true)
    const botId = botsListRes.ok ? botsListRes.value.bots.find((b) => b.name === 'Ops Manager')!.id : ''
    expect(botId).toBeTruthy()

    // Create a scheduled routine for Ops Manager -> creates a routine.fire job attributed to Ops Manager.
    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    const routineRes = await page.evaluate(
      ([id, at]) =>
        window.opengit.invoke('bots.createRoutine', [
          id,
          {
            name: 'Nightly Audit',
            instructions: 'Check status.',
            schedule: { kind: 'once', at },
          },
        ]),
      [botId, futureIso] as const,
    )
    expect(routineRes.ok).toBe(true)

    // Create and run a bot-triggered workflow -> creates an internal workflow.advance job attributed to Ops Manager.
    const wfRes = await page.evaluate(
      (id) =>
        window.opengit.invoke<{ id: string }>('workflows.create', [
          {
            name: 'Bot Ops Flow',
            description: 'Bot-triggered workflow',
            code: 'return { ok: true };',
            enabled: true,
            authorKind: 'bot',
            authorBotId: id,
            runAsBotId: id,
          },
        ]),
      botId,
    )
    expect(wfRes.ok).toBe(true)
    const wfId = wfRes.ok ? wfRes.value.id : ''

    const wfRunRes = await page.evaluate(
      ([workflowId, actorBotId]) =>
        window.opengit.invoke<{ id: string }>('workflows.run', [
          workflowId,
          {},
          { trigger: { kind: 'bot', actorBotId } },
        ]),
      [wfId, botId] as const,
    )
    expect(wfRunRes.ok).toBe(true)
    const wfRunId = wfRunRes.ok ? wfRunRes.value.id : ''

    await expect
      .poll(async () => {
        const res = await page.evaluate(
          (id) => window.opengit.invoke<{ run: { status: string } }>('workflows.getRun', [id]),
          wfRunId,
        )
        return res.ok ? res.value.run.status : null
      })
      .toBe('succeeded')

    // Turn 1: Bot launches the slow command and the flaky command.
    await botsPage.getByTestId('bot-input').fill('Launch test jobs')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').getByText('Launched both background commands.').waitFor({ timeout: 15_000 })

    // Verify all 4 new job tools were advertised to the bot model.
    expect(endpoint.requests[0].tools).toEqual(
      expect.arrayContaining(['list_jobs', 'get_job', 'cancel_job', 'retry_job']),
    )

    // Wait for the flaky command to fail on its first run and slow command to be running.
    await expect
      .poll(async () => {
        const res = await page.evaluate(() =>
          window.opengit.invoke<Array<{ id: string; state: string }>>('jobs.list', [{ includeInternal: true }]),
        )
        if (!res.ok) return null
        const flaky = res.value.find((j) => j.id === flakyJobId)?.state
        const slow = res.value.find((j) => j.id === slowJobId)?.state
        return `${slow}:${flaky}`
      })
      .toBe('running:failed')

    // Wait for the wake turn from the flaky failure to settle before sending Turn 2.
    await botsPage.getByTestId('bot-message-assistant').getByText('Acknowledged wake.').first().waitFor({ timeout: 15_000 })

    // Turn 2: Bot executes list_jobs (default + includeInternal), get_job, cancel_job (internal & slow), retry_job (internal & flaky).
    await botsPage.getByTestId('bot-input').fill('Inspect and manage jobs')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .getByText('Finished inspecting and managing all background jobs.')
      .waitFor({ timeout: 15_000 })

    const byStage = new Map(toolResults.map((r) => [r.stage, r.text]))

    // Stage 4: list_jobs default excludes workflow.advance, finds bot.command & routine.fire attributed to Ops Manager.
    const listDefaultText = byStage.get(4) ?? ''
    expect(listDefaultText).toContain('bot.command')
    expect(listDefaultText).toContain('routine.fire')
    expect(listDefaultText).toContain('Created by Ops Manager')
    expect(listDefaultText).not.toContain('workflow.advance')

    // Stage 5: list_jobs with includeInternal: true finds workflow.advance attributed to Ops Manager.
    const listInternalText = byStage.get(5) ?? ''
    expect(listInternalText).toContain('workflow.advance')
    expect(listInternalText).toContain('Created by Ops Manager')
    expect(workflowJobId).toBeTruthy()

    // Stage 6: get_job returns safe details for flakyJobId with creator provenance.
    const getJobText = byStage.get(6) ?? ''
    expect(getJobText).toContain(flakyJobId)
    expect(getJobText).toContain('Created by Ops Manager')
    expect(getJobText).toContain('State: failed')

    // Stage 7 & 8: cancel_job and retry_job reject internal workflow.advance jobs with actionable guidance.
    expect(byStage.get(7) ?? '').toContain('cancel_workflow_run')
    expect(byStage.get(7) ?? '').toContain('Workflows view')
    expect(byStage.get(8) ?? '').toContain('Workflows view')

    // Stage 9 & 10: cancel_job cancelled slowJobId and retry_job requeued flakyJobId.
    expect(byStage.get(9) ?? '').toContain('Cancelled background job')
    expect(byStage.get(10) ?? '').toContain('Requeued background job')

    // Verify retried flaky job now completes as `done` and slow job is `cancelled`!
    await expect
      .poll(async () => {
        const res = await page.evaluate(() =>
          window.opengit.invoke<Array<{ id: string; state: string }>>('jobs.list', [{ includeInternal: true }]),
        )
        if (!res.ok) return null
        const flaky = res.value.find((j) => j.id === flakyJobId)?.state
        const slow = res.value.find((j) => j.id === slowJobId)?.state
        return `${slow}:${flaky}`
      })
      .toBe('cancelled:done')

    // Verify bot activity log recorded audited cancel_job and retry_job mutations under scope: 'bot'.
    const botActivityRes = await page.evaluate(() =>
      window.opengit.invoke<Array<{ label: string; detail: string; ok: boolean }>>('app.activityLog', ['bot']),
    )
    expect(botActivityRes.ok).toBe(true)
    if (botActivityRes.ok) {
      const entries = botActivityRes.value
      expect(
        entries.some(
          (e) => e.ok && e.label.includes('Cancel background job') && e.detail.includes(slowJobId) && e.detail.includes('Ops Manager'),
        ),
      ).toBe(true)
      expect(
        entries.some(
          (e) => e.ok && e.label.includes('Retry background job') && e.detail.includes(flakyJobId) && e.detail.includes('Ops Manager'),
        ),
      ).toBe(true)
    }

    // Open Background jobs view and confirm bot.command, routine.fire, and (after toggle) workflow.advance all show "Created by Ops Manager".
    await openBackgroundJobsView(app)
    const cmdRow = page.locator(`[data-testid="job-row"][data-job-id="${flakyJobId}"]`)
    await cmdRow.waitFor()
    expect(await cmdRow.getByTestId('job-created-by').textContent()).toBe('Created by Ops Manager')

    const routineRow = page.locator('[data-testid="job-row"][data-job-kind="routine.fire"]').first()
    await routineRow.waitFor()
    expect(await routineRow.getByTestId('job-created-by').textContent()).toBe('Created by Ops Manager')

    await page.getByTestId('jobs-show-internal').click()
    const wfRow = page.locator(`[data-testid="job-row"][data-job-id="${workflowJobId}"]`)
    await wfRow.waitFor()
    expect(await wfRow.getByTestId('job-created-by').textContent()).toBe('Created by Ops Manager')
  })
})
