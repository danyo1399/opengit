import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { cleanupFixtures, createFixture } from './fixture'
import { createFakeInteractiveAntigravityBin, type FakeInteractiveAgyScript } from './fakeInteractiveAgy'
import { AI_KEY, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await app?.close()
  app = null
  await browser?.close()
  browser = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupFixtures()
})

interface FakeCliInvocation {
  argv: string[]
  cwd: string
  prompt: string
  conversationArg: string | null
  modelArg: string | null
  effortArg: string | null
  hasPlugin: boolean
  envHookPresent: boolean
}

async function createFakeAntigravityBin(dir: string) {
  const handle = await createFakeInteractiveAntigravityBin(dir, 'fake-agy-e2e.mjs')
  return {
    binPath: handle.binPath,
    logPath: handle.turnLogPath,
    scriptPath: handle.scriptPath,
    setScript: (script: FakeInteractiveAgyScript) => handle.setScript(script),
    readProcesses: () => handle.readProcesses(),
    readTurns: () => handle.readTurns(),
    async readInvocations(): Promise<FakeCliInvocation[]> {
      const [procs, turns] = await Promise.all([handle.readProcesses(), handle.readTurns()])
      const byPid = new Map(procs.map((p) => [p.pid, p]))
      return turns
        .filter((t) => t.kind === 'prompt')
        .map((turn) => {
          const proc = byPid.get(turn.pid) ?? procs.at(-1)
          return {
            argv: proc?.argv ?? [],
            cwd: proc?.cwd ?? turn.cwd,
            prompt: turn.prompt,
            conversationArg: proc?.conversationArg ?? null,
            modelArg: proc?.modelArg ?? turn.modelArg,
            effortArg: proc?.effortArg ?? turn.effortArg,
            hasPlugin: proc?.hasPlugin ?? false,
            envHookPresent: proc?.envHookPresent ?? false,
          }
        })
    },
  }
}

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string }>
  lastUser: string
}

type FakeAiTurnReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  return ''
}

async function startMultiTurnAi(reply: (req: RecordedChatRequest) => FakeAiTurnReply) {
  let reqCount = 0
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
      const parsed = JSON.parse(raw) as { messages?: Array<{ role?: string; content?: unknown }> }
      const msgs = (parsed.messages ?? []).map((m) => ({ role: m.role ?? '', text: extractText(m.content) }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const lastUser = msgs.filter((m) => m.role === 'user').at(-1)?.text ?? ''
      const rawReply = reply({ system, messages: msgs, lastUser })
      const answer: Exclude<FakeAiTurnReply, string> = typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply
      reqCount += 1

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (answer.type === 'tool_call') {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${reqCount}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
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
        )
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${reqCount}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}\n\n`,
        )
        res.end('data: [DONE]\n\n')
        return
      }
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${reqCount}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'stand-in',
          choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }],
        })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${reqCount}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'stand-in',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('CLI-agent-backed bots E2E (Issue #173)', () => {
  test('Desktop UI: creates Antigravity CLI bot, hides Pi-only controls, streams prompt + video attachment + MCP tool, edits model/effort, keeps CLI Sessions hidden, and preserves conversation continuity', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli-backed bots e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-e2e-bin-'))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))
    const fakeCli = await createFakeAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-desktop-conv-1',
      mcpStartupDelayMs: 500,
      turns: [
        {
          mcpCalls: [{ name: 'notify_user', args: { title: 'Clip inspected', body: 'Found banner flicker at 0:03.' } }],
          response: 'Inspected clip.mp4: banner flickers at 0:03.',
        },
        {
          delayMs: 350,
          response: 'Second turn used updated model gemini-2.5-flash and effort low.',
        },
        {
          response: 'Third turn queued mid-turn and drained in FIFO order.',
        },
      ],
    })

    app = await launchApp({
      openPath: fixture.dir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: fakeCli.binPath },
    })
    const { page } = app

    // 1. Open Bots window and create an Antigravity CLI-backed bot through the modal UI.
    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()

    const dialog = botsPage.getByRole('dialog')
    await dialog.getByLabel('Name').fill('Antigravity Clip Bot')
    await dialog.getByLabel('About').fill('Inspects videos natively via Antigravity CLI.')
    await dialog.getByTestId('bot-backend-select').selectOption('cli-agent')

    await dialog.getByTestId('bot-cli-harness-identity').waitFor()
    expect(await dialog.getByLabel('Model', { exact: true }).count()).toBe(0)
    await dialog.getByTestId('bot-cli-model').fill('gemini-2.5-pro')
    await dialog.getByTestId('bot-cli-reasoning').selectOption('high')
    await dialog.getByRole('button', { name: 'Create' }).click()

    // 2. Verify CLI badge in header & sidebar list, and Pi-only controls hidden.
    await botsPage.getByTestId('bot-cli-header-badge').waitFor()
    expect(await botsPage.getByTestId('bot-cli-header-badge').textContent()).toContain('Antigravity')
    expect(await botsPage.getByTestId('bot-cli-model-display').textContent()).toContain('gemini-2.5-pro')
    expect(await botsPage.getByTestId('bot-cli-effort-display').textContent()).toMatch(/high/i)
    expect(await botsPage.getByTestId('bot-model').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-reasoning').count()).toBe(0)

    // Verify CLI badge also appears in the Bots sidebar list.
    await botsPage.getByTestId('bot-cli-badge').first().waitFor()
    expect(await botsPage.getByTestId('bot-cli-badge').first().textContent()).toContain('gemini-2.5-pro')
    expect(await botsPage.getByTestId('bot-cli-badge').first().getAttribute('title')).toMatch(/antigravity/i)

    // 3. Send a prompt with a video attachment via IPC (exercising real attachment storage + CLI turn + MCP tool).
    const cliBotId = await page.evaluate(async () => {
      const res = (await window.opengit.invoke('bots.list', [])) as {
        ok: boolean
        value: { bots: Array<{ id: string; name: string }> }
      }
      const bot = res.value.bots.find((b) => b.name === 'Antigravity Clip Bot')!
      await window.opengit.invoke('bots.prompt', [
        bot.id,
        'Please inspect clip.mp4 for regressions.',
        {
          attachments: [
            {
              name: 'clip.mp4',
              mimeType: 'video/mp4',
              size: 16,
              data: 'MDAwMDAwMTg2Njc0Nzk3MA==',
            },
          ],
        },
      ])
      return bot.id
    })

    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Inspected clip.mp4: banner flickers at 0:03.' })
      .waitFor({ timeout: 10_000 })

    // Verify MCP tool call mirrored into chat and CLI Sessions / Agents remain completely empty (FR-5).
    const cliSessionsCount = await page.evaluate(async () => {
      const res = (await window.opengit.invoke('cliAgents.list', [])) as { ok: boolean; value: { sessions?: unknown[] } | unknown[] }
      const val = res.value
      return Array.isArray(val) ? val.length : (val?.sessions?.length ?? 0)
    })
    expect(cliSessionsCount).toBe(0)

    const invs1 = await fakeCli.readInvocations()
    expect(invs1).toHaveLength(1)
    expect(invs1[0].modelArg).toBe('gemini-2.5-pro')
    expect(invs1[0].effortArg).toBe('high')
    expect(invs1[0].prompt).toContain('clip.mp4')
    expect(invs1[0].envHookPresent).toBe(false)
    // Issue #239: Turn 1 waited for startup MCP tools/list before prompt dispatch!
    const turns1 = (await fakeCli.readTurns()).filter((t) => t.kind === 'prompt')
    expect(turns1[0].mcpToolsReadyAtPrompt).toBe(true)
    expect(turns1[0].mcpReadyAt).toBeTypeOf('number')
    expect(turns1[0].receivedAt!).toBeGreaterThanOrEqual(turns1[0].mcpReadyAt!)

    // 4. Open Edit Bot dialog: backend is fixed, edit CLI model & effort, save.
    await botsPage.getByTestId('bot-cli-configure').click()
    const editDialog = botsPage.getByRole('dialog')
    await editDialog.getByTestId('bot-backend-fixed').waitFor()
    expect(await editDialog.getByTestId('bot-backend-select').count()).toBe(0)
    await editDialog.getByTestId('bot-cli-model').fill('gemini-2.5-flash')
    await editDialog.getByTestId('bot-cli-reasoning').selectOption('low')
    await editDialog.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => botsPage.getByTestId('bot-cli-model-display').textContent()).toContain('gemini-2.5-flash')

    // 5. Send turn 2 (350ms delay) and immediately queue turn 3 -> verify Steer button is hidden and both turns finish with --conversation continuity!
    await botsPage.getByTestId('bot-input').fill('Follow-up after model edit')
    await botsPage.getByTestId('bot-send').click()
    await page.evaluate(async (id: string) => {
      await window.opengit.invoke('bots.prompt', [id, 'Mid-turn queued follow-up'])
    }, cliBotId)
    expect(await botsPage.getByTestId('bot-queued-steer').count()).toBe(0)

    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Third turn queued mid-turn and drained in FIFO order.' })
      .waitFor({ timeout: 10_000 })

    const invsAll = await fakeCli.readInvocations()
    expect(invsAll).toHaveLength(3)
    expect(invsAll[1].conversationArg).toBe('agy-desktop-conv-1')
    expect(invsAll[1].modelArg).toBe('gemini-2.5-flash')
    expect(invsAll[1].effortArg).toBe('low')
    expect(invsAll[2].conversationArg).toBe('agy-desktop-conv-1')

    // Verify turns 2 & 3 ran in ONE persistent process (only 2 total processes: initial + 1 clean restart after model edit!).
    const procsBeforeTerminal = await fakeCli.readProcesses()
    expect(procsBeforeTerminal).toHaveLength(2)
    // Issue #239: Model-edit restart rotated the MCP session URL and Turn 2 waited for the new process's tools/list!
    expect(procsBeforeTerminal[0].mcpUrl).toBeTruthy()
    expect(procsBeforeTerminal[1].mcpUrl).toBeTruthy()
    expect(procsBeforeTerminal[1].mcpUrl).not.toBe(procsBeforeTerminal[0].mcpUrl)
    const promptTurnsAll = (await fakeCli.readTurns()).filter((t) => t.kind === 'prompt')
    expect(promptTurnsAll).toHaveLength(3)
    expect(promptTurnsAll[1].mcpToolsReadyAtPrompt).toBe(true)
    expect(promptTurnsAll[2].mcpToolsReadyAtPrompt).toBe(true)

    // 6. Issue #176: Open persistent CLI terminal view -> attaches to EXISTING PTY (no 3rd process!),
    // shows scrollback + per-bot --log-file diagnostics, starts read-only, toggles to interactive, runs /compact,
    // closes view leaving bot alive, and triggers Reset conversation preserving history!
    await botsPage.getByTestId('bot-cli-open-terminal').click()
    await botsPage.getByTestId('bot-cli-terminal-view').waitFor({ timeout: 10_000 })
    await expect.poll(() => botsPage.getByTestId('bot-cli-log-file-path').textContent()).toContain('antigravity.log')
    expect(await botsPage.getByTestId('bot-cli-terminal-control-toggle').getAttribute('data-control-mode')).toBe('readonly')
    await expect
      .poll(() => botsPage.getByTestId('bot-cli-terminal-text').textContent())
      .toContain('Third turn queued mid-turn and drained in FIFO order.')
    // Still 2 processes total (attached to existing PTY, never spawned a duplicate!).
    expect((await fakeCli.readProcesses())).toHaveLength(2)

    // Toggle to interactive control and invoke native /compact directly through the terminal!
    await botsPage.getByTestId('bot-cli-terminal-control-toggle').click()
    expect(await botsPage.getByTestId('bot-cli-terminal-control-toggle').getAttribute('data-control-mode')).toBe(
      'interactive',
    )
    await botsPage.getByTestId('bot-cli-terminal-send-compact').click()
    await expect
      .poll(() => botsPage.getByTestId('bot-cli-terminal-text').textContent(), { timeout: 10_000 })
      .toContain('Conversation compacted')

    // Close terminal view -> returns to chat showing compaction notice, and process stays alive!
    await botsPage.getByTestId('bot-cli-terminal-back').click()
    await botsPage
      .getByTestId('bot-notice')
      .filter({ hasText: 'Conversation compacted.' })
      .waitFor({ timeout: 10_000 })
    expect((await fakeCli.readProcesses())).toHaveLength(2)

    // Trigger unified New conversation from bot menu -> confirm -> transcript cleared with transient empty state!
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: /New conversation/i }).click()
    const confirmDialog = botsPage.getByRole('dialog')
    await confirmDialog.getByRole('button', { name: 'New conversation' }).click()
    await botsPage.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })
    expect(await botsPage.getByTestId('bot-message-assistant').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-notice').count()).toBe(0)
  })

  test('Desktop E2E (Issue #191): parallel Antigravity-style tool calls with omitted transcript IDs and POSIX hook relay render one row per call, clear all spinners, and record one metric per call', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# issue 191 desktop e2e\n')
      f.commit('Initial', '2026-12-29T10:00:00Z')
    })
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-191-desktop-e2e-'))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))
    const fakeCli = await createFakeAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-191-desktop-conv',
      useHookRelay: true,
      turns: [
        {
          omitTranscriptToolIds: true,
          toolSteps: [
            {
              thinking: 'Running parallel reads, a failing command, and an MCP rule save.',
              hookBeforeTranscript: true,
              reverseHookOrder: true,
              deferToolResults: true,
              parallelCalls: true,
              nativeCalls: [
                {
                  name: 'read_file',
                  args: { Path: '/repo/alpha.ts' },
                  hookCallId: 'call_e2e_alpha',
                  output: 'ALPHA_CONTENT_191',
                },
                {
                  name: 'read_file',
                  args: { Path: '/repo/beta.ts' },
                  hookCallId: 'call_e2e_beta',
                  output: 'BETA_CONTENT_191',
                },
                {
                  name: 'run_command',
                  args: { CommandLine: 'false' },
                  hookCallId: 'call_e2e_cmd',
                  output: 'EXIT_1_ERROR_191',
                  exitCode: 1,
                },
              ],
              mcpCalls: [
                {
                  name: 'add_rule',
                  args: { content: 'Issue 191 E2E rule.' },
                  hookCallId: 'call_e2e_rule',
                },
              ],
            },
          ],
          response: 'Parallel Antigravity calls finished with zero duplicates.',
        },
      ],
    })

    app = await launchApp({
      openPath: fixture.dir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: fakeCli.binPath },
    })
    const { page } = app

    const botId = await page.evaluate(async () => {
      const created = (await window.opengit.invoke('bots.create', [
        {
          name: 'Parallel Antigravity Bot',
          about: 'Verifies one-row-per-call rendering.',
          backend: 'cli-agent',
          harnessId: 'antigravity',
        },
      ])) as { ok: boolean; value: { id: string } }
      return created.value.id
    })

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${botId}"]`).click()
    await botsPage.getByTestId('bot-cli-header-badge').waitFor()

    // Reveal thinking & tool calls so every tool row is rendered in the transcript.
    await botsPage.getByTestId('bot-toggle-traces').click()
    expect(await botsPage.getByTestId('bot-toggle-traces').getAttribute('aria-pressed')).toBe('true')

    await botsPage.getByTestId('bot-input').fill('Inspect alpha.ts, beta.ts, run check, and save rule.')
    await botsPage.getByTestId('bot-send').click()

    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Parallel Antigravity calls finished with zero duplicates.' })
      .waitFor({ timeout: 15_000 })

    // Assert EXACTLY 4 tool rows rendered, ZERO running/spinning rows, 3 done + 1 error!
    await expect.poll(() => botsPage.getByTestId('bot-tool').count()).toBe(4)
    expect(await botsPage.locator('[data-testid="bot-tool"].og-chat__tool--running').count()).toBe(0)
    expect(await botsPage.locator('[data-testid="bot-tool"].og-chat__tool--done').count()).toBe(3)
    expect(await botsPage.locator('[data-testid="bot-tool"].og-chat__tool--error').count()).toBe(1)

    // Issue #197: verify canonical names (read, bash) and friendly summaries (zero raw JSON headers).
    const toolNames = await botsPage.locator('[data-testid="bot-tool"] .og-chat__tool-name').allTextContents()
    expect(toolNames.filter((n) => n === 'read')).toHaveLength(2)
    expect(toolNames.filter((n) => n === 'bash')).toHaveLength(1)
    expect(toolNames.filter((n) => n === 'add_rule')).toHaveLength(1)
    expect(toolNames).not.toContain('read_file')
    expect(toolNames).not.toContain('run_command')

    const toolSummaries = await botsPage.getByTestId('bot-tool-summary').allTextContents()
    expect(toolSummaries).toContain('/repo/alpha.ts')
    expect(toolSummaries).toContain('/repo/beta.ts')
    expect(toolSummaries).toContain('false')
    expect(toolSummaries.every((s) => !s.trim().startsWith('{'))).toBe(true)

    // Expand every tool row and confirm expected outputs, Command section label on bash, and raw provider args.
    const toolCount = await botsPage.getByTestId('bot-tool').count()
    for (let i = 0; i < toolCount; i++) {
      await botsPage.getByTestId('bot-tool').nth(i).locator('.og-chat__tool-head').click()
    }
    const bashCard = botsPage.locator('[data-testid="bot-tool"]', { hasText: 'bash' }).first()
    await expect.poll(() => bashCard.locator('.og-chat__tool-section-label').first().textContent()).toContain('Command')
    await expect.poll(() => bashCard.getByTestId('bot-tool-call').textContent()).toContain('"CommandLine": "false"')

    const renderedOutputs = await botsPage.getByTestId('bot-tool-output').allTextContents()
    expect(renderedOutputs.some((text) => text.includes('ALPHA_CONTENT_191'))).toBe(true)
    expect(renderedOutputs.some((text) => text.includes('BETA_CONTENT_191'))).toBe(true)
    expect(renderedOutputs.some((text) => text.includes('EXIT_1_ERROR_191'))).toBe(true)

    // Verify tool metrics dashboard reports exactly 4 tool calls with canonical names & sandbox/builtin classification.
    const toolsMetrics = await page.evaluate(async (id: string) => {
      const nowMs = Date.now()
      const res = (await window.opengit.invoke('bots.getToolsMetricsDashboard', [
        { from: nowMs - 86_400_000, to: nowMs + 60_000, botIds: [id] },
      ])) as {
        ok: boolean
        value: {
          kpis: { totalCalls: number }
          tools: Array<{
            toolName: string
            category: string
            source: string
            calls: number
            okCount: number
            errorCount: number
          }>
        }
      }
      return res.value
    }, botId)
    expect(toolsMetrics.kpis.totalCalls).toBe(4)
    expect(toolsMetrics.tools.find((t) => t.toolName === 'read')).toMatchObject({
      category: 'sandbox',
      source: 'builtin',
      calls: 2,
      okCount: 2,
      errorCount: 0,
    })
    expect(toolsMetrics.tools.find((t) => t.toolName === 'bash')).toMatchObject({
      category: 'sandbox',
      source: 'builtin',
      calls: 1,
      okCount: 0,
      errorCount: 1,
    })
    expect(toolsMetrics.tools.find((t) => t.toolName === 'add_rule')).toMatchObject({ calls: 1, okCount: 1, errorCount: 0 })
    expect(toolsMetrics.tools.find((t) => t.toolName === 'read_file' || t.toolName === 'run_command')).toBeUndefined()
  })

  test('Desktop E2E: parent Pi bot creates Antigravity CLI sub-bot, sends video attachment via message_bot, receives respond_to_message over MCP, and continues same CLI conversation on follow-up', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli sub-bot delegation e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-subbot-e2e-'))
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ext-clip-e2e-'))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(externalDir, { recursive: true, force: true }))

    const externalVideo = path.join(externalDir, 'repro-video.mp4')
    await fs.writeFile(externalVideo, Buffer.from('FAKE_E2E_VIDEO_DATA'))

    const fakeCli = await createFakeAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-subbot-e2e-99',
      turns: [
        {
          mcpCalls: [
            {
              name: 'respond_to_message',
              args: { text: 'CLIP_RESULT_1: modal overlaps toolbar at 0:05.' },
            },
          ],
          response: 'Replied to parent with first analysis.',
        },
        {
          mcpCalls: [
            {
              name: 'respond_to_message',
              args: { text: 'CLIP_RESULT_2: overlap happens only on narrow viewport.' },
            },
          ],
          response: 'Replied to parent with follow-up detail.',
        },
      ],
    })

    let subBotId = ''
    let callSeq = 0
    const aiEndpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        const idMatch = /\(id:\s*([a-z0-9-]+)/i.exec(last.text)
        if (idMatch && !subBotId) {
          subBotId = idMatch[1]
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'message_bot',
            args: {
              botId: subBotId,
              text: 'Inspect repro-video.mp4 and report what breaks.',
              attachments: [{ path: externalVideo, name: 'repro-video.mp4', store: false }],
            },
          }
        }
        return 'Delegated video task to Antigravity sub-bot.'
      }
      if (req.lastUser.includes('DELEGATE_VIDEO')) {
        return {
          type: 'tool_call',
          id: `tc-${++callSeq}`,
          name: 'create_bot',
          args: {
            template: 'Antigravity Video Helper Preset',
            name: 'Antigravity Video Helper',
            about: 'Inspects videos natively.',
          },
        }
      }
      if (req.lastUser.includes('CLIP_RESULT_1')) {
        return {
          type: 'tool_call',
          id: `tc-${++callSeq}`,
          name: 'message_bot',
          args: {
            botId: subBotId,
            text: 'Follow-up: does that overlap happen on wide viewports too?',
          },
        }
      }
      if (req.lastUser.includes('CLIP_RESULT_2')) {
        return 'FINAL_SUMMARY: Antigravity sub-bot confirmed overlap is narrow-viewport only.'
      }
      return 'Parent acknowledged.'
    })
    cleanups.push(() => aiEndpoint.close())

    app = await launchApp({
      openPath: fixture.dir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: fakeCli.binPath },
    })
    const { page } = app

    await configureAi(page, aiEndpoint.url, 'stand-in', 'openai', AI_KEY)

    const parentId = await page.evaluate(async () => {
      const tplRes = (await window.opengit.invoke('botTemplates.create', [
        {
          name: 'Antigravity Video Helper Preset',
          about: 'CLI-backed video analysis template.',
          backend: 'cli-agent',
          cliHarnessId: 'antigravity',
          cliModel: 'gemini-2.5-pro',
          cliReasoningEffort: 'medium',
          assignToAllBots: true,
        },
      ])) as { ok: boolean; error?: string }
      if (!tplRes.ok) throw new Error(`botTemplates.create failed: ${tplRes.error}`)
      const created = (await window.opengit.invoke('bots.create', [
        { name: 'Video Coordinator', about: 'Delegates video tasks.' },
      ])) as { ok: boolean; value: { id: string } }
      await window.opengit.invoke('bots.prompt', [created.value.id, 'DELEGATE_VIDEO'])
      return created.value.id
    })

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'FINAL_SUMMARY: Antigravity sub-bot confirmed overlap is narrow-viewport only.' })
      .waitFor({ timeout: 15_000 })

    // Verify sub-bot ran with staged path (NOT raw external path) and ran BOTH turns in ONE persistent process!
    const invs = await fakeCli.readInvocations()
    expect(invs).toHaveLength(2)
    expect(invs[0].prompt).toContain('repro-video.mp4')
    expect(invs[0].prompt).not.toContain(externalVideo)
    expect(invs[0].modelArg).toBe('gemini-2.5-pro')
    expect(invs[0].effortArg).toBe('medium')
    expect(invs[1].prompt).toContain('wide viewports')
    expect((await fakeCli.readProcesses())).toHaveLength(1)

    // Zero managed CLI Sessions created.
    expect(
      await page.evaluate(async () => {
        const res = (await window.opengit.invoke('cliAgents.list', [])) as { ok: boolean; value: { sessions?: unknown[] } | unknown[] }
        const val = res.value
        return Array.isArray(val) ? val.length : (val?.sessions?.length ?? 0)
      }),
    ).toBe(0)
  })

  test('Desktop E2E: surfaces clear unavailable error when Antigravity CLI is not installed and disables composer/attachments even when a Pi default model is configured', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli unavailable e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const aiEndpoint = await startMultiTurnAi(() => 'Pi reply')
    cleanups.push(() => aiEndpoint.close())
    app = await launchApp({
      openPath: fixture.dir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: '__UNAVAILABLE__' },
    })
    const { page } = app

    // Configure a Pi defaultModel to ensure unavailable CLI bots NEVER fall back to Pi's defaultModel (FR-2).
    await configureAi(page, aiEndpoint.url, 'stand-in', 'openai', AI_KEY)

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog')
    await dialog.getByLabel('Name').fill('Unavailable CLI Bot')
    await dialog.getByTestId('bot-backend-select').selectOption('cli-agent')
    await dialog.getByTestId('bot-cli-unavailable-warning').waitFor()
    await dialog.getByRole('button', { name: 'Create' }).click()

    await botsPage.getByTestId('bot-cli-unavailable-banner').waitFor()
    expect(await botsPage.getByTestId('bot-cli-unavailable-banner').textContent()).toMatch(/antigravity cli/i)
    expect(await botsPage.getByTestId('bot-attach').isDisabled()).toBe(true)
    expect(await botsPage.getByTestId('bot-send').isDisabled()).toBe(true)
  })

  test('Remote Web E2E: creates, views, chats with, and edits an Antigravity CLI-backed bot with Pi-only controls hidden', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-cli-bot-'))
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-cli-bin-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))

    const fakeCli = await createFakeAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-rw-conv-1',
      useHookRelay: true,
      turns: [
        {
          omitTranscriptToolIds: true,
          hookBeforeTranscript: true,
          deferToolResults: true,
          parallelMcpCalls: true,
          nativeCalls: [
            { name: 'read_file', args: { Path: '/repo/rw-1.ts' }, hookCallId: 'call_rw_1', output: 'RW_FILE_1' },
            { name: 'read_file', args: { Path: '/repo/rw-2.ts' }, hookCallId: 'call_rw_2', output: 'RW_FILE_2' },
          ],
          mcpCalls: [{ name: 'add_rule', args: { content: 'Remote Web CLI rule.' }, hookCallId: 'call_rw_mcp' }],
          response: 'Remote Web CLI turn mirrored live via SSE.',
        },
        { response: 'Remote Web follow-up resumed cleanly.' },
      ],
    })

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })

    const piModel: AgentModelInfo = {
      provider: 'openai',
      id: 'gpt-4o',
      name: 'GPT-4o',
      reasoning: true,
      images: false,
    }
    const stubPiBackend: AiBackend = {
      async listCatalogProviders() {
        return []
      },
      async listAvailableModels() {
        return [piModel]
      },
      async listChatModels() {
        return [piModel]
      },
      async resolveModel() {
        return piModel
      },
      async complete() {
        return { text: '', model: piModel }
      },
      async runReadOnlyTask() {
        return { text: '', model: piModel }
      },
      async syncSettings() {},
      shutdown() {},
      async createChatSession(sessionOpts): Promise<AgentChatSessionHandle> {
        const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
        return {
          get model() {
            return piModel
          },
          get isStreaming() {
            return false
          },
          get sessionFile() {
            return sessionOpts.sessionFile
          },
          subscribe(l) {
            listeners.add(l)
            return () => listeners.delete(l)
          },
          async prepareAttachments() {
            return { text: '', images: [], shown: [] }
          },
          async syncModel() {},
          async prompt() {},
          async steer() {},
          async setModel() {
            return piModel
          },
          setReasoningEffort(effort) {
            return effort
          },
          async abort() {},
          dispose() {
            listeners.clear()
          },
        }
      },
    }

    const botsSvc = createBotsApi({
      backend: stubPiBackend,
      dataDir: () => dataDir,
      toolCatalog: new BotToolRegistry(),
      queues,
      eventBus,
      antigravityCliBin: fakeCli.binPath,
      emitEvent: () => undefined,
    })
    queues.start()

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots: botsSvc.api,
      getBotHomeDir: (botId) => botsSvc.getBotContext(botId)?.homeDir ?? null,
      eventBus,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      queues.shutdown()
      botsSvc.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByRole('button', { name: /connect|sign in/i }).click()

    // Create Antigravity CLI bot via Remote Web New Bot dialog.
    await page.getByTestId('bots-new').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name').fill('Remote CLI Bot')
    await dialog.getByTestId('bot-backend-select').selectOption('cli-agent')
    await dialog.getByTestId('bot-cli-harness-identity').waitFor()
    await dialog.getByTestId('bot-cli-model').fill('gemini-2.5-pro')
    await dialog.getByTestId('bot-cli-reasoning').selectOption('high')
    await dialog.getByRole('button', { name: /create/i }).click()

    // Verify CLI header controls shown and Pi model/reasoning controls hidden.
    await page.getByTestId('bot-cli-header-badge').waitFor({ timeout: 10_000 })
    expect(await page.getByTestId('bot-model').count()).toBe(0)
    expect(await page.getByTestId('bot-reasoning').count()).toBe(0)

    // Send a prompt and verify live SSE mirrored output + Issue #191 one-row-per-call tool rendering with zero spinners!
    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-toggle-traces').click()
    await page.getByTestId('bot-input').fill('Hello from Remote Web')
    await page.getByTestId('bot-send').click()
    await page
      .getByTestId('markdown-view')
      .filter({ hasText: 'Remote Web CLI turn mirrored live via SSE.' })
      .first()
      .waitFor({ timeout: 10_000 })
    await expect.poll(() => page.getByTestId('bot-tool').count()).toBe(3)
    expect(await page.locator('[data-testid="bot-tool"].rw-tool--running').count()).toBe(0)
    expect(await page.locator('[data-testid="bot-tool"] .rw-spin').count()).toBe(0)
    expect(await page.locator('[data-testid="bot-tool"].rw-tool--done').count()).toBe(3)
    // Issue #197: Remote Web displays canonical names & friendly summaries (zero raw JSON headers).
    const rwToolNames = await page.locator('[data-testid="bot-tool"] .rw-tool__name').allTextContents()
    expect(rwToolNames.filter((n) => n === 'read')).toHaveLength(2)
    expect(rwToolNames).not.toContain('read_file')
    const rwToolSummaries = await page.locator('[data-testid="bot-tool"] .rw-tool__summary').allTextContents()
    expect(rwToolSummaries).toContain('/repo/rw-1.ts')
    expect(rwToolSummaries).toContain('/repo/rw-2.ts')
    expect(rwToolSummaries.every((s) => !s.trim().startsWith('{'))).toBe(true)

    // Open Edit Bot dialog: backend fixed, update CLI model/effort, send follow-up -> resumes same conversation!
    await page.getByTestId('bot-cli-configure').click()
    const editDialog = page.getByRole('dialog')
    await editDialog.getByTestId('bot-backend-fixed').waitFor()
    await editDialog.getByTestId('bot-cli-model').fill('gemini-2.5-flash')
    await editDialog.getByTestId('bot-cli-reasoning').selectOption('medium')
    await editDialog.getByRole('button', { name: /save/i }).click()

    await page.getByTestId('bot-input').fill('Follow-up from Remote Web')
    await page.getByTestId('bot-send').click()
    await page
      .getByTestId('markdown-view')
      .filter({ hasText: 'Remote Web follow-up resumed cleanly.' })
      .first()
      .waitFor({ timeout: 10_000 })

    const invs = await fakeCli.readInvocations()
    expect(invs).toHaveLength(2)
    expect(invs[0].modelArg).toBe('gemini-2.5-pro')
    expect(invs[0].effortArg).toBe('high')
    expect(invs[1].conversationArg).toBe('agy-rw-conv-1')
    expect(invs[1].modelArg).toBe('gemini-2.5-flash')
    expect(invs[1].effortArg).toBe('medium')

    // Issue #176 Remote Web: trigger Compact conversation & Reset conversation from bot header menu!
    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-menu-compact').click()
    await expect
      .poll(async () => (await fakeCli.readTurns()).filter((t) => t.kind === 'compact').length, { timeout: 10_000 })
      .toBe(1)

    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-menu-new-conversation').click()
    await page.getByTestId('confirm-ok').click()
    await page.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })
    expect(await page.getByTestId('markdown-view').count()).toBe(0)
  })
})
