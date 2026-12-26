import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, configureAi, launchApp, type LaunchedApp } from './harness'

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
    const win = BrowserWindow.getAllWindows()[0]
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

    // Open Bots panel and create a bot.
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()
    await page.getByTestId('bots-new').click()
    const createDialog = page.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Build Bot')
    await createDialog.getByLabel('Profile').fill('Run builds in the background and stay responsive.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').getByText('Build Bot').waitFor()

    // 1. Bot launches the slow command in the background and returns immediately.
    await page.getByTestId('bot-input').fill('Run the slow build')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').getByText('Started the slow build in the background.').waitFor()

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
    await page.getByTestId('bot-input').fill('What is 2 + 2?')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').getByText('2 + 2 = 4').waitFor()

    // Still running before we release the gate file!
    const stillRunning = await listJobs(['running'])
    expect(stillRunning).toHaveLength(1)

    // 3. Release the slow command -> job finishes -> bot wakes automatically and reports the result!
    await fs.writeFile(releaseFile, 'go\n', 'utf8')
    await page.getByTestId('bot-message-system').getByText(/BUILD_RESULT_OK_42/).waitFor({ timeout: 15_000 })
    await page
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
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()
    await page.getByTestId('bots-new').click()
    const createDialog = page.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Cancel Bot')
    await createDialog.getByLabel('Profile').fill('Handle cancellations cleanly.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').getByText('Cancel Bot').waitFor()

    await page.getByTestId('bot-input').fill('Start long task')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').getByText('Launched long background task.').waitFor()

    // Open Background jobs view from View menu and verify owning bot is named in the running row.
    await openBackgroundJobsView(app)
    const jobRow = page.locator('[data-testid="job-row"][data-job-kind="bot.command"]').first()
    await jobRow.waitFor()
    await expect.poll(() => jobRow.getAttribute('data-job-state')).toBe('running')
    await expect.poll(() => jobRow.getByTestId('job-target').textContent()).toContain('Cancel Bot · ')

    // Cancel the running job mid-run from the Background jobs view.
    await jobRow.getByTestId('job-cancel').click()
    await expect.poll(() => jobRow.getAttribute('data-job-state')).toBe('cancelled')

    // Close the Background jobs tab to return to WelcomeView (where the Bots pane is open) and observe the headless wake result.
    await page.getByRole('button', { name: 'Close Background jobs' }).click()
    await page.getByTestId('bots-panel').waitFor()

    // Bot is woken with the cancellation notice and responds cleanly.
    await page.getByTestId('bot-message-system').getByText(/cancelled/i).first().waitFor({ timeout: 15_000 })
    await page
      .getByTestId('bot-message-assistant')
      .getByText('Understood — the background task was cancelled.')
      .waitFor({ timeout: 15_000 })
  })
})
